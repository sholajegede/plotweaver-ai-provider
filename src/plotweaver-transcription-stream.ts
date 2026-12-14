import type {
  JSONObject,
  SharedV4Warning,
  TranscriptionModelV4StreamOptions,
  TranscriptionModelV4StreamPart,
  TranscriptionModelV4StreamResult,
} from '@ai-sdk/provider';
import {
  type WebSocketConstructor,
  type WebSocketLike,
  convertBase64ToUint8Array,
  readWebSocketMessageText,
  toWebSocketUrl,
} from '@ai-sdk/provider-utils';
import { Framer, concat } from './audio.js';
import type { PlotweaverConfig } from './plotweaver-config.js';
import type {
  PlotweaverTranscriptionModelId,
  PlotweaverTranscriptionOptions,
} from './plotweaver-transcription-options.js';

const FRAME_SECONDS = 0.04;
const MIN_FRAME_SECONDS = 0.02;
const REPLAY_SECONDS = 30;
const MAX_FAILED_CONNECTS = 5;
const STABLE_CONNECTION_MS = 5_000;
const END_TIMEOUT_MS = 10_000;
/** After the input ends with no speech in progress, wait this long for a late final. */
const END_GRACE_MS = 1_000;
const MAX_RETRY_AFTER_MS = 30_000;
/** Plotweaver ended the stream; open a new one and resend what no final covered. */
const RECONNECT_STATUS = new Set([413, 502, 504]);

interface StreamArgs {
  modelId: PlotweaverTranscriptionModelId;
  config: PlotweaverConfig;
  options: TranscriptionModelV4StreamOptions;
  plotweaver: NonNullable<PlotweaverTranscriptionOptions>;
  encoding: 'pcm_s16le' | 'mulaw';
  rate: number;
  headers: Record<string, string | undefined>;
}

interface Final {
  text: string;
  startSecond: number;
  endSecond: number;
  language: string | undefined;
}

/** The error a Plotweaver stream ended with. */
export class PlotweaverStreamError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'PlotweaverStreamError';
    this.status = status;
  }
}

export async function streamPlotweaverTranscription({
  modelId,
  config,
  options,
  plotweaver,
  encoding,
  rate,
  headers,
}: StreamArgs): Promise<TranscriptionModelV4StreamResult> {
  const warnings: SharedV4Warning[] = [];
  const bytesPerSample = encoding === 'mulaw' ? 1 : 2;
  const bytesPerSecond = rate * bytesPerSample;
  const frameBytes = Math.round(rate * FRAME_SECONDS) * bytesPerSample;
  const minFrameBytes = Math.round(rate * MIN_FRAME_SECONDS) * bytesPerSample;
  const silence = encoding === 'mulaw' ? 0xff : 0x00;

  const url = toWebSocketUrl(config.url('/transcriptions/stream'));
  url.searchParams.set('sample_rate', String(rate));
  url.searchParams.set('encoding', encoding);
  url.searchParams.set('endpoint_ms', String(plotweaver.endpointMs ?? 700));
  url.searchParams.set('format', plotweaver.format ?? 'smart');
  if (plotweaver.domain) url.searchParams.set('domain', plotweaver.domain);
  if (plotweaver.language) url.searchParams.set('language', plotweaver.language.toLowerCase());

  const WebSocketImpl =
    config.webSocket ?? ((await import('ws')).WebSocket as unknown as WebSocketConstructor);
  const timestamp = config._internal?.currentDate?.() ?? new Date();

  let finished = false;
  let cleanup = () => {};

  const stream = new ReadableStream<TranscriptionModelV4StreamPart>({
    start(controller) {
      const framer = new Framer(frameBytes);
      const finals: Final[] = [];
      let socket: WebSocketLike | undefined;
      let open = false;
      let connecting = false;
      let started = false;
      let inputEnded = false;
      let pendingSpeech = false;
      let fatal: Error | undefined;
      let failures = 0;
      let connectedAt = 0;
      let retryAfterMs = 0;
      let idleClosed = false;
      let endTimer: ReturnType<typeof setTimeout> | undefined;
      let reader: ReadableStreamDefaultReader<Uint8Array | string> | undefined;

      let received = 0;
      const unfinished: Uint8Array[] = [];
      let unfinishedBytes = 0;
      let unfinishedStart = 0;
      let connectionStart = 0;

      cleanup = () => {
        clearTimeout(endTimer);
        options.abortSignal?.removeEventListener('abort', onAbort);
        void (reader ? reader.cancel() : options.audio.cancel()).catch(() => undefined);
        const current = socket;
        socket = undefined;
        if (current && open) {
          try {
            current.close(1000);
          } catch {
            // already closed
          }
        }
      };

      const fail = (error: unknown) => {
        if (finished) return;
        finished = true;
        controller.error(error);
        cleanup();
      };

      const finish = () => {
        if (finished) return;
        finished = true;
        const counts = new Map<string, number>();
        for (const f of finals)
          if (f.language) counts.set(f.language, (counts.get(f.language) ?? 0) + 1);
        const language =
          [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? plotweaver.language ?? undefined;
        const durationInSeconds = received / bytesPerSecond;
        controller.enqueue({
          type: 'finish',
          text: finals.map((f) => f.text).join(' '),
          segments: finals.map(({ text, startSecond, endSecond }) => ({
            text,
            startSecond,
            endSecond,
          })),
          ...(language ? { language } : {}),
          durationInSeconds,
          usage: { audioSeconds: durationInSeconds },
        });
        controller.close();
        cleanup();
      };

      function onAbort() {
        fail(options.abortSignal?.reason ?? new Error('Aborted'));
      }
      options.abortSignal?.addEventListener('abort', onAbort, { once: true });
      if (options.abortSignal?.aborted) return onAbort();

      const forget = (bytes: number) => {
        let left = Math.min(bytes, unfinishedBytes);
        unfinishedStart += left;
        unfinishedBytes -= left;
        while (left > 0 && unfinished.length) {
          const head = unfinished[0]!;
          if (head.length <= left) {
            unfinished.shift();
            left -= head.length;
          } else {
            unfinished[0] = head.subarray(left);
            left = 0;
          }
        }
      };

      const remember = (frame: Uint8Array) => {
        unfinished.push(frame);
        unfinishedBytes += frame.length;
        received += frame.length;
        const limit = bytesPerSecond * REPLAY_SECONDS;
        if (unfinishedBytes > limit) forget(unfinishedBytes - limit);
      };

      const send = (frame: Uint8Array) => {
        remember(frame);
        if (open && socket) socket.send(frame);
        else if (!connecting && !finished) connect();
      };

      const sendEnd = () => {
        if (!open || !socket) return;
        socket.send(JSON.stringify({ event: 'end' }));
        endTimer = setTimeout(finish, pendingSpeech ? END_TIMEOUT_MS : END_GRACE_MS);
      };

      const replay = (ws: WebSocketLike) => {
        const all = concat(unfinished);
        const skip = all.length % frameBytes;
        connectionStart = unfinishedStart + skip;
        for (let at = skip; at < all.length; at += frameBytes)
          ws.send(all.subarray(at, at + frameBytes));
      };

      const handle = (event: Record<string, unknown>) => {
        if (options.includeRawChunks) controller.enqueue({ type: 'raw', rawValue: event });
        const kind = event.event;
        if (kind === 'speech_started') {
          pendingSpeech = true;
        } else if (kind === 'partial') {
          pendingSpeech = true;
          const text = typeof event.text === 'string' ? event.text : '';
          if (text) {
            controller.enqueue({
              type: 'transcript-partial',
              ...(typeof event.utterance_id === 'string' ? { id: event.utterance_id } : {}),
              text,
            });
          }
        } else if (kind === 'final') {
          pendingSpeech = false;
          const text = typeof event.text === 'string' ? event.text : '';
          const offset = connectionStart / bytesPerSecond;
          const startSecond = offset + (typeof event.start_s === 'number' ? event.start_s : 0);
          const endSecond = offset + (typeof event.end_s === 'number' ? event.end_s : 0);
          const language = typeof event.language === 'string' ? event.language : undefined;
          const metadata: JSONObject = {};
          if (language) metadata.language = language;
          for (const [from, to] of [
            ['languages', 'languages'],
            ['raw_text', 'rawText'],
            ['keyterms_found', 'keytermsFound'],
            ['changes', 'changes'],
          ] as const) {
            if (event[from] != null) metadata[to] = event[from] as JSONObject;
          }
          if (text) {
            finals.push({ text, startSecond, endSecond, language });
            controller.enqueue({
              type: 'transcript-final',
              ...(typeof event.utterance_id === 'string' ? { id: event.utterance_id } : {}),
              text,
              startSecond,
              endSecond,
              providerMetadata: { plotweaver: metadata },
            });
          }
          if (typeof event.end_s === 'number') {
            const covered =
              connectionStart + Math.floor(event.end_s * rate) * bytesPerSample - unfinishedStart;
            if (covered > 0) forget(covered);
          }
          if (inputEnded) finish();
        } else if (kind === 'error') {
          const status = Number(event.status ?? 0);
          const detail = String(event.detail ?? 'stream error');
          if (status === 408) {
            idleClosed = true;
          } else if (status === 429) {
            retryAfterMs = Math.min(Number(event.retry_after_s ?? 1) * 1000, MAX_RETRY_AFTER_MS);
          } else if (!RECONNECT_STATUS.has(status)) {
            fatal = new PlotweaverStreamError(`Plotweaver error ${status}: ${detail}`, status);
          }
        }
      };

      function connect() {
        if (finished || connecting) return;
        connecting = true;
        open = false;
        let ws: WebSocketLike;
        try {
          ws = new WebSocketImpl(url, undefined, { headers });
        } catch (error) {
          return fail(error);
        }
        socket = ws;
        let refusal: string | undefined;
        ws.binaryType = 'arraybuffer';
        ws.onopen = () => {
          if (finished || socket !== ws) return;
          connecting = false;
          open = true;
          connectedAt = Date.now();
          if (!started) {
            started = true;
            controller.enqueue({ type: 'stream-start', warnings });
            controller.enqueue({ type: 'response-metadata', timestamp, modelId });
          }
          if (plotweaver.keyterms?.length) {
            ws.send(
              JSON.stringify({
                event: 'configure',
                keyterms: plotweaver.keyterms,
                format: plotweaver.format ?? 'smart',
                ...(plotweaver.domain ? { domain: plotweaver.domain } : {}),
              }),
            );
          }
          replay(ws);
          if (inputEnded) sendEnd();
        };
        ws.onmessage = (message) => {
          void readWebSocketMessageText(message.data)
            .then((text) => {
              if (finished || socket !== ws) return;
              handle(JSON.parse(text) as Record<string, unknown>);
            })
            .catch(fail);
        };
        ws.onerror = (event) => {
          refusal = (event as { message?: string } | undefined)?.message;
        };
        ws.onclose = () => {
          if (finished || socket !== ws) return;
          const wasOpen = open;
          open = false;
          connecting = false;
          socket = undefined;
          if (fatal) return fail(fatal);
          const status = Number(refusal?.match(/\b(\d{3})\b/)?.[1] ?? 0);
          if (!wasOpen && status >= 400 && status < 500 && status !== 408 && status !== 429) {
            return fail(
              new PlotweaverStreamError(`Plotweaver refused the stream (${status})`, status),
            );
          }
          if (inputEnded && !pendingSpeech) return finish();
          failures = wasOpen && Date.now() - connectedAt > STABLE_CONNECTION_MS ? 0 : failures + 1;
          if (failures >= MAX_FAILED_CONNECTS) {
            return fail(
              new PlotweaverStreamError(
                refusal ?? 'Plotweaver stream keeps closing',
                status || undefined,
              ),
            );
          }
          if (idleClosed) {
            // Closed after 30 s without audio; the next audio reconnects.
            idleClosed = false;
            failures = 0;
            return;
          }
          const wait = retryAfterMs || (failures > 1 ? 500 * 2 ** (failures - 2) : 0);
          retryAfterMs = 0;
          setTimeout(connect, wait);
        };
      }

      const pump = async () => {
        reader = options.audio.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done || finished) break;
            const bytes = typeof value === 'string' ? convertBase64ToUint8Array(value) : value;
            for (const frame of framer.push(bytes)) send(frame);
          }
        } finally {
          reader.releaseLock();
          reader = undefined;
        }
        if (finished) return;
        const rest = framer.flush(minFrameBytes, silence);
        if (rest) send(rest);
        inputEnded = true;
        if (open) sendEnd();
        else if (!connecting && unfinishedBytes === 0) finish();
      };

      connect();
      void pump().catch(fail);
    },
    cancel() {
      if (finished) return;
      finished = true;
      cleanup();
    },
  });

  return {
    stream,
    request: { body: url.toString() },
    response: { timestamp, modelId },
  };
}
