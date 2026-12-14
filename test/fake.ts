import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type WebSocket, WebSocketServer } from 'ws';

export interface ScriptStep {
  afterAudio: number;
  send: Record<string, unknown>[];
}

export function pcm(seconds: number, sampleRate = 24_000, value = 16): Uint8Array {
  const out = new Uint8Array(Math.floor(seconds * sampleRate) * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < out.length / 2; i++) view.setInt16(i * 2, value, true);
  return out;
}

export function wav(seconds: number, sampleRate: number): Uint8Array {
  const data = pcm(seconds, sampleRate);
  const out = new Uint8Array(44 + data.length);
  const view = new DataView(out.buffer);
  const text = (at: number, s: string) => [...s].forEach((c, i) => (out[at + i] = c.charCodeAt(0)));
  text(0, 'RIFF');
  view.setUint32(4, 36 + data.length, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, data.length, true);
  out.set(data, 44);
  return out;
}

export interface Connection {
  query: Record<string, string>;
  key: string | undefined;
  frames: Uint8Array[];
  messages: Record<string, unknown>[];
}

/** A local stand-in for the parts of the Plotweaver API the provider calls. */
export class FakePlotweaver {
  speech: { path: string; key: string | undefined; json: Record<string, unknown> }[] = [];
  transcriptions: { key: string | undefined; fields: Record<string, string>; file: File }[] = [];
  connections: Connection[] = [];
  scripts: ScriptStep[][] = [];
  transcriptionResponse: Record<string, unknown> = {
    request_id: 'req-1',
    language: null,
    detected_language: 'yo',
    languages_detected: ['yo', 'en'],
    text: 'Ẹ kú àárọ̀. I want to check my balance.',
    audio_duration_s: 3.2,
    model: 'storm-asr-2.0',
  };
  status = 200;
  wsStatus = 200;
  retryAfter: string | undefined;
  wavSampleRate = 22_050;
  baseURL = '';
  #server = createServer((req, res) => void this.#route(req, res));
  #wss = new WebSocketServer({ noServer: true });

  async start(): Promise<this> {
    this.#server.on('upgrade', (req, socket, head) => {
      if (this.wsStatus !== 200) {
        socket.end(`HTTP/1.1 ${this.wsStatus} Refused\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      this.#wss.handleUpgrade(req, socket, head, (ws) => this.#stream(req, ws));
    });
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.baseURL = `http://127.0.0.1:${port}/v1`;
    return this;
  }

  async stop(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const path = (req.url ?? '').split('?')[0] ?? '';
    const key = req.headers['x-api-key'] as string | undefined;
    if (this.status !== 200) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.retryAfter) headers['Retry-After'] = this.retryAfter;
      res.writeHead(this.status, headers);
      return void res.end(
        JSON.stringify({ detail: { code: 'invalid_api_key', message: 'Key not recognised' } }),
      );
    }
    if (path === '/v1/transcriptions') {
      const form = await new Response(body, {
        headers: { 'content-type': req.headers['content-type'] ?? '' },
      }).formData();
      const fields: Record<string, string> = {};
      let file: File | undefined;
      for (const [name, value] of form) {
        if (typeof value === 'string') fields[name] = value;
        else file = value;
      }
      this.transcriptions.push({ key, fields, file: file! });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(JSON.stringify(this.transcriptionResponse));
    }
    if (path !== '/v1/speech/stream' && path !== '/v1/speech') return void res.writeHead(404).end();
    this.speech.push({ path, key, json: JSON.parse(body.toString()) });
    if (path === '/v1/speech') {
      res.writeHead(200, { 'Content-Type': 'audio/wav' });
      return void res.end(wav(0.5, this.wavSampleRate));
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    const audio = pcm(0.5);
    for (let at = 0; at < audio.length; at += 2401) res.write(audio.subarray(at, at + 2401));
    res.end();
  }

  #stream(req: IncomingMessage, ws: WebSocket): void {
    const url = new URL(req.url ?? '', 'http://localhost');
    const connection: Connection = {
      query: Object.fromEntries(url.searchParams),
      key: req.headers['x-api-key'] as string | undefined,
      frames: [],
      messages: [],
    };
    this.connections.push(connection);
    const script = this.scripts.shift() ?? [];
    let audioBytes = 0;
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        connection.messages.push(message);
        const onEnd = script.find((s) => s.afterAudio === -1);
        if (message.event === 'end' && onEnd) {
          for (const event of onEnd.send) ws.send(JSON.stringify(event));
        }
        return;
      }
      connection.frames.push(new Uint8Array(data as Buffer));
      audioBytes += (data as Buffer).length;
      while (script[0] && script[0].afterAudio >= 0 && audioBytes >= script[0].afterAudio) {
        for (const event of script.shift()!.send) {
          ws.send(JSON.stringify(event));
          if (event.event === 'error' || event.event === 'closed') return void ws.close();
        }
      }
    });
  }
}

/** A readable stream that yields `bytes` in uneven chunks, as a microphone would. */
export function audioStream(bytes: Uint8Array, chunk = 1_234): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    async pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
      await new Promise((resolve) => setImmediate(resolve));
    },
  });
}
