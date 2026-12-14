import { experimental_streamSpeech as streamSpeech, generateSpeech } from 'ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPlotweaver } from '../src/index.js';
import { FakePlotweaver } from './fake.js';

let fake: FakePlotweaver;
let plotweaver: ReturnType<typeof createPlotweaver>;

beforeEach(async () => {
  fake = await new FakePlotweaver().start();
  plotweaver = createPlotweaver({ apiKey: 'pw-key', baseURL: fake.baseURL });
});

afterEach(() => fake.stop());

async function* words(text: string) {
  for (const piece of text.match(/.{1,7}/gsu) ?? []) yield piece;
}

describe('generateSpeech', () => {
  it('returns a WAV file and lets Plotweaver pick the engine', async () => {
    const result = await generateSpeech({
      model: plotweaver.speech(),
      text: 'Ẹ kú àárọ̀',
      language: 'yo',
      voice: 'aderonke',
    });
    expect(result.audio.uint8Array.length).toBe(44 + 0.5 * 22_050 * 2);
    expect(fake.speech[0]).toEqual({
      path: '/v1/speech',
      key: 'pw-key',
      json: { text: 'Ẹ kú àárọ̀', language: 'yo', normalize: true, voice_id: 'aderonke' },
    });
  });

  it('sends a pinned engine and provider options', async () => {
    await generateSpeech({
      model: plotweaver.speech('storm-gust'),
      text: 'Sannu',
      language: 'ha',
      providerOptions: { plotweaver: { mode: 'speed', normalize: false } },
    });
    expect(fake.speech[0]?.json).toEqual({
      text: 'Sannu',
      language: 'ha',
      normalize: false,
      model: 'storm-gust',
      mode: 'speed',
    });
  });

  it('returns raw 24 kHz PCM from the streaming endpoint when asked', async () => {
    const result = await generateSpeech({
      model: plotweaver.speech(),
      text: 'Kedu',
      language: 'ig',
      outputFormat: 'pcm',
    });
    expect(fake.speech[0]?.path).toBe('/v1/speech/stream');
    expect(result.audio.uint8Array.length).toBe(0.5 * 24_000 * 2);
    expect(result.providerMetadata.plotweaver).toEqual({ format: 'pcm', sampleRate: 24_000 });
  });

  it('warns about settings Plotweaver does not have', async () => {
    const result = await generateSpeech({
      model: plotweaver.speech(),
      text: 'Habari',
      language: 'sw',
      speed: 1.2,
      instructions: 'cheerful',
      outputFormat: 'mp3',
      providerOptions: { plotweaver: { mode: 'speed' } },
    });
    expect(result.warnings.map((w) => w.type === 'unsupported' && w.feature)).toEqual([
      'speed',
      'instructions',
      'outputFormat',
      'providerOptions.plotweaver.mode',
    ]);
    expect(fake.speech[0]?.json).not.toHaveProperty('mode');
  });

  it('needs a language', async () => {
    await expect(generateSpeech({ model: plotweaver.speech(), text: 'Hello' })).rejects.toThrow(
      /needs a language/,
    );
  });

  it('reports Plotweaver errors with their message', async () => {
    fake.status = 401;
    await expect(
      generateSpeech({ model: plotweaver.speech(), text: 'Hi', language: 'en', maxRetries: 0 }),
    ).rejects.toThrow(/invalid_api_key: Key not recognised/);
  });
});

describe('streamSpeech', () => {
  it('speaks streamed text sentence by sentence as raw PCM', async () => {
    const result = streamSpeech({
      model: plotweaver.speech(),
      text: words('Ẹ kú àárọ̀. Ṣé dáadáa ni? Mo wà'),
      language: 'yo',
      voice: 'aderonke',
    });
    const parts: Uint8Array[] = [];
    for await (const chunk of result.audioStream) parts.push(chunk);
    expect(fake.speech.map((s) => s.json.text)).toEqual(['Ẹ kú àárọ̀.', 'Ṣé dáadáa ni?', 'Mo wà']);
    expect(fake.speech.every((s) => s.path === '/v1/speech/stream')).toBe(true);
    expect(parts.reduce((n, p) => n + p.length, 0)).toBe(3 * 0.5 * 24_000 * 2);
    expect((await result.usage).inputCharacters).toBe([...'Ẹ kú àárọ̀.Ṣé dáadáa ni?Mo wà'].length);
  });

  it('resamples to the rate asked for and decodes whole-file languages', async () => {
    const result = streamSpeech({
      model: plotweaver.speech(),
      text: 'Habari. Karibu.',
      language: 'sw',
      outputFormat: { type: 'audio/pcm', rate: 16_000 },
    });
    let bytes = 0;
    for await (const chunk of result.audioStream) bytes += chunk.length;
    expect(fake.speech.map((s) => s.path)).toEqual(['/v1/speech', '/v1/speech']);
    expect(bytes).toBe(2 * 0.5 * 16_000 * 2);
  });

  it('switches voice when a text part names another one', async () => {
    const result = streamSpeech({
      model: plotweaver.speech(),
      text: [
        { type: 'text', text: 'Ẹ kú àárọ̀. ', voice: 'aderonke' },
        { type: 'text', text: 'Ẹ kú àárọ̀ o', voice: 'tunde' },
      ],
      language: 'yo',
    });
    for await (const chunk of result.audioStream) void chunk;
    expect(fake.speech.map((s) => s.json.voice_id)).toEqual(['aderonke', 'tunde']);
  });

  it('fails the stream when Plotweaver refuses the request', async () => {
    fake.status = 429;
    fake.retryAfter = '2';
    const result = streamSpeech({ model: plotweaver.speech(), text: 'Sannu.', language: 'ha' });
    await expect(async () => {
      for await (const chunk of result.audioStream) void chunk;
    }).rejects.toThrow(/Key not recognised/);
  });
});
