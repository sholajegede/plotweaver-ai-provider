import { streamTranscription, transcribe } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createPlotweaver } from '../src/index.js';
import { FakePlotweaver, audioStream, pcm } from './fake.js';

const RATE = 16_000;
const FRAME = RATE * 0.04 * 2;

let fake: FakePlotweaver;
let plotweaver: ReturnType<typeof createPlotweaver>;

beforeEach(async () => {
  fake = await new FakePlotweaver().start();
  plotweaver = createPlotweaver({ apiKey: 'pw-key', baseURL: fake.baseURL });
});

afterEach(() => fake.stop());

describe('transcribe', () => {
  it('uploads the audio and reports the languages heard', async () => {
    const result = await transcribe({
      model: plotweaver.transcription(),
      audio: new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]),
      providerOptions: {
        plotweaver: { domain: 'medical', keyterms: ['Coartem', 'Lonart|lo nat'] },
      },
    });
    expect(result.text).toBe('Ẹ kú àárọ̀. I want to check my balance.');
    expect(result.language).toBe('yo');
    expect(result.durationInSeconds).toBe(3.2);
    expect(result.providerMetadata.plotweaver).toMatchObject({
      requestId: 'req-1',
      languagesDetected: ['yo', 'en'],
    });
    const { fields, file, key } = fake.transcriptions[0]!;
    expect(key).toBe('pw-key');
    expect(file.size).toBe(12);
    expect(fields).toEqual({
      response_format: 'json',
      domain: 'medical',
      keyterms: '["Coartem","Lonart|lo nat"]',
    });
  });

  it('asks for segment timings and maps them', async () => {
    fake.transcriptionResponse = {
      ...fake.transcriptionResponse,
      segments: [{ start: 0, end: 1.9, text: 'Ẹ kú àárọ̀.', language: 'yo', languages: ['yo'] }],
    };
    const result = await transcribe({
      model: plotweaver.transcription(),
      audio: new Uint8Array(12),
      timestampGranularities: ['segment', 'word'],
      providerOptions: { plotweaver: { language: 'sw' } },
    });
    expect(fake.transcriptions[0]?.fields).toMatchObject({ timestamps: 'segment', language: 'sw' });
    expect(result.segments).toEqual([{ text: 'Ẹ kú àárọ̀.', startSecond: 0, endSecond: 1.9 }]);
    expect(result.warnings.map((w) => w.type === 'unsupported' && w.feature)).toEqual([
      'timestampGranularities',
    ]);
  });
});

describe('streamTranscription', () => {
  it('streams 40 ms frames and returns partials, finals and the full text', async () => {
    fake.scripts.push([
      { afterAudio: 5 * FRAME, send: [{ event: 'partial', text: 'Ẹ kú' }] },
      {
        afterAudio: 10 * FRAME,
        send: [
          {
            event: 'final',
            utterance_id: 'u1',
            text: 'Ẹ kú àárọ̀.',
            start_s: 0,
            end_s: 0.4,
            language: 'yo',
            languages: ['yo'],
          },
        ],
      },
    ]);
    const result = streamTranscription({
      model: plotweaver.transcription(),
      audio: audioStream(pcm(0.6, RATE)),
      inputAudioFormat: { type: 'audio/pcm', rate: RATE },
      providerOptions: { plotweaver: { language: 'yo', domain: 'medical', endpointMs: 600 } },
    });
    const parts = [];
    for await (const part of result.fullStream) parts.push(part);
    const kinds = parts.map((p) => p.type).filter((t) => t.startsWith('transcript'));
    expect(kinds).toEqual(['transcript-partial', 'transcript-final']);
    const final = parts.find((p) => p.type === 'transcript-final');
    expect(final).toMatchObject({ id: 'u1', text: 'Ẹ kú àárọ̀.', startSecond: 0, endSecond: 0.4 });
    const { frames, query, key, messages } = fake.connections[0]!;
    expect(key).toBe('pw-key');
    expect(query).toEqual({
      sample_rate: '16000',
      encoding: 'pcm_s16le',
      endpoint_ms: '600',
      format: 'smart',
      domain: 'medical',
      language: 'yo',
    });
    expect(frames.slice(0, -1).every((f) => f.length === FRAME)).toBe(true);
    expect(frames.reduce((n, f) => n + f.length, 0)).toBe(0.6 * RATE * 2);
    expect(messages.at(-1)).toEqual({ event: 'end' });
  });

  it('waits for the last sentence after the audio ends', async () => {
    fake.scripts.push([
      { afterAudio: FRAME, send: [{ event: 'speech_started' }] },
      { afterAudio: -1, send: [{ event: 'final', text: 'Sannu.', start_s: 0, end_s: 0.3 }] },
    ]);
    const result = streamTranscription({
      model: plotweaver.transcription(),
      audio: audioStream(pcm(0.3, RATE)),
      inputAudioFormat: { type: 'audio/pcm', rate: RATE },
    });
    expect(await result.text).toBe('Sannu.');
  });

  it('sends keyterms as a configure message', async () => {
    fake.scripts.push([{ afterAudio: -1, send: [{ event: 'final', text: 'Coartem.' }] }]);
    const result = streamTranscription({
      model: plotweaver.transcription(),
      audio: audioStream(pcm(0.2, RATE)),
      inputAudioFormat: { type: 'audio/pcm', rate: RATE },
      providerOptions: { plotweaver: { keyterms: [{ term: 'Lonart', sounds_like: ['lo nat'] }] } },
    });
    await result.text;
    expect(fake.connections[0]?.messages[0]).toEqual({
      event: 'configure',
      keyterms: [{ term: 'Lonart', sounds_like: ['lo nat'] }],
      format: 'smart',
    });
  });

  it('reconnects after a 502, resends unfinished audio and keeps the clock running', async () => {
    fake.scripts.push(
      [
        { afterAudio: 5 * FRAME, send: [{ event: 'final', text: 'One.', start_s: 0, end_s: 0.2 }] },
        { afterAudio: 10 * FRAME, send: [{ event: 'error', status: 502, detail: 'upstream' }] },
      ],
      [{ afterAudio: 5 * FRAME, send: [{ event: 'final', text: 'Two.', start_s: 0, end_s: 0.2 }] }],
    );
    const result = streamTranscription({
      model: plotweaver.transcription(),
      audio: audioStream(pcm(0.8, RATE), FRAME),
      inputAudioFormat: { type: 'audio/pcm', rate: RATE },
    });
    const segments = await result.segments;
    expect(segments).toEqual([
      { text: 'One.', startSecond: 0, endSecond: 0.2 },
      { text: 'Two.', startSecond: 0.2, endSecond: 0.4 },
    ]);
    expect(fake.connections).toHaveLength(2);
    expect(fake.connections[1]!.frames[0]!.length).toBe(FRAME);
  });

  it('takes mu-law audio', async () => {
    fake.scripts.push([{ afterAudio: -1, send: [{ event: 'final', text: 'Hello.' }] }]);
    const result = streamTranscription({
      model: plotweaver.transcription(),
      audio: audioStream(new Uint8Array(8_000 * 0.2).fill(0xff)),
      inputAudioFormat: { type: 'audio/pcmu', rate: 8_000 },
    });
    await result.text;
    expect(fake.connections[0]?.query).toMatchObject({ encoding: 'mulaw', sample_rate: '8000' });
    expect(fake.connections[0]!.frames[0]!.length).toBe(320);
  });

  it('fails with the status when Plotweaver refuses the key', async () => {
    fake.wsStatus = 401;
    const result = streamTranscription({
      model: plotweaver.transcription(),
      audio: audioStream(pcm(0.2, RATE)),
      inputAudioFormat: { type: 'audio/pcm', rate: RATE },
    });
    await expect(result.text).rejects.toThrow(/refused the stream \(401\)/);
  });

  it('rejects audio formats Plotweaver cannot stream', async () => {
    const result = streamTranscription({
      model: plotweaver.transcription(),
      audio: audioStream(pcm(0.1, RATE)),
      inputAudioFormat: { type: 'audio/mpeg' },
    });
    await expect(result.text).rejects.toThrow(/audio\/pcm/);
  });

  it('accepts a custom WebSocket implementation', async () => {
    let used = false;
    class Tracked extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        used = true;
      }
    }
    fake.scripts.push([{ afterAudio: -1, send: [{ event: 'final', text: 'Hello.' }] }]);
    const custom = createPlotweaver({
      apiKey: 'pw-key',
      baseURL: fake.baseURL,
      webSocket: Tracked as never,
    });
    const result = streamTranscription({
      model: custom.transcription(),
      audio: audioStream(pcm(0.1, RATE)),
      inputAudioFormat: { type: 'audio/pcm', rate: RATE },
    });
    await result.text;
    expect(used).toBe(true);
  });
});
