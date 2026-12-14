import {
  type Experimental_SpeechModelV4StreamOptions as SpeechModelV4StreamOptions,
  type Experimental_SpeechModelV4StreamPart as SpeechModelV4StreamPart,
  type Experimental_SpeechModelV4StreamResult as SpeechModelV4StreamResult,
  type Experimental_StreamingSpeechModelV4 as StreamingSpeechModelV4,
  InvalidArgumentError,
  type SharedV4Headers,
  type SharedV4Warning,
  type SpeechModelV4,
} from '@ai-sdk/provider';
import {
  type ResponseHandler,
  combineHeaders,
  createBinaryResponseHandler,
  parseProviderOptions,
  postJsonToApi,
} from '@ai-sdk/provider-utils';
import { Resampler, decodeWav } from './audio.js';
import type { PlotweaverConfig } from './plotweaver-config.js';
import { plotweaverFailedResponseHandler } from './plotweaver-error.js';
import {
  type PlotweaverSpeechModelId,
  type PlotweaverSpeechOptions,
  plotweaverSpeechOptionsSchema,
} from './plotweaver-speech-options.js';
import { SentenceSplitter } from './sentences.js';

/** Languages Plotweaver streams as raw 24 kHz PCM while it speaks. */
export const NIGERIAN_LANGUAGES: ReadonlySet<string> = new Set(['yo', 'ha', 'ig', 'pcm', 'en']);

const STREAM_RATE = 24_000;

const streamBodyHandler: ResponseHandler<ReadableStream<Uint8Array>> = async ({ response }) => {
  if (!response.body) throw new Error('Plotweaver returned no audio');
  return { value: response.body };
};

interface SpeechRequest {
  text: string;
  language: string;
  voice: string | undefined;
  options: PlotweaverSpeechOptions | undefined;
}

export class PlotweaverSpeechModel implements SpeechModelV4, StreamingSpeechModelV4 {
  readonly specificationVersion = 'v4';

  constructor(
    readonly modelId: PlotweaverSpeechModelId,
    private readonly config: PlotweaverConfig,
  ) {}

  get provider(): string {
    return this.config.provider;
  }

  async doGenerate(
    options: Parameters<SpeechModelV4['doGenerate']>[0],
  ): Promise<Awaited<ReturnType<SpeechModelV4['doGenerate']>>> {
    const warnings: SharedV4Warning[] = [];
    const language = this.#language(options.language);
    this.#warnUnsupported(options, warnings);
    const plotweaver = await this.#options(options.providerOptions);
    const streams = NIGERIAN_LANGUAGES.has(language);

    let format = options.outputFormat ?? 'wav';
    if (format !== 'wav' && format !== 'pcm') {
      warnings.push({
        type: 'unsupported',
        feature: 'outputFormat',
        details: `Plotweaver returns wav, or raw 24 kHz pcm for yo, ha, ig, pcm and en; got ${format}, returning wav.`,
      });
      format = 'wav';
    }
    if (format === 'pcm' && !streams) {
      warnings.push({
        type: 'unsupported',
        feature: 'outputFormat',
        details: `Raw pcm is only available for yo, ha, ig, pcm and en; returning wav for ${language}.`,
      });
      format = 'wav';
    }

    const body = this.#body(
      { text: options.text, language, voice: options.voice, options: plotweaver },
      warnings,
    );
    const timestamp = this.config._internal?.currentDate?.() ?? new Date();
    const { value: audio, responseHeaders } = await postJsonToApi({
      url: this.config.url(format === 'pcm' ? '/speech/stream' : '/speech'),
      headers: combineHeaders(await this.config.headers(), options.headers),
      body,
      failedResponseHandler: plotweaverFailedResponseHandler,
      successfulResponseHandler: createBinaryResponseHandler(),
      abortSignal: options.abortSignal,
      fetch: this.config.fetch,
    });

    return {
      audio,
      warnings,
      request: { body: JSON.stringify(body) },
      response: { timestamp, modelId: this.modelId, headers: responseHeaders },
      providerMetadata: {
        plotweaver: format === 'pcm' ? { format, sampleRate: STREAM_RATE } : { format },
      },
    };
  }

  /**
   * Speaks streamed text, such as a language model's reply, sentence by sentence: each sentence
   * is sent to Plotweaver as soon as it is complete, and its audio streams back as raw PCM.
   */
  async doStream(options: SpeechModelV4StreamOptions): Promise<SpeechModelV4StreamResult> {
    const warnings: SharedV4Warning[] = [];
    const language = this.#language(options.language);
    this.#warnUnsupported(options, warnings);
    const plotweaver = await this.#options(options.providerOptions);
    if (options.outputFormat && options.outputFormat.type !== 'audio/pcm') {
      warnings.push({
        type: 'unsupported',
        feature: 'outputFormat',
        details: `Plotweaver streams raw PCM; got ${options.outputFormat.type}, returning audio/pcm.`,
      });
    }
    const rate =
      options.outputFormat?.type === 'audio/pcm' && options.outputFormat.rate
        ? options.outputFormat.rate
        : STREAM_RATE;
    const audioFormat = { type: 'audio/pcm', rate };
    const headers = combineHeaders(await this.config.headers(), options.headers);
    const timestamp = this.config._internal?.currentDate?.() ?? new Date();
    const abort = new AbortController();
    const signal = options.abortSignal
      ? AbortSignal.any([options.abortSignal, abort.signal])
      : abort.signal;
    const reader = options.text.getReader();
    const speakSentence = this.#speakSentence.bind(this);
    const modelId = this.modelId;
    let done = false;

    const release = () => {
      abort.abort();
      void reader.cancel().catch(() => undefined);
    };

    return {
      request: { body: { language, voice: options.voice, model: this.modelId } },
      response: { timestamp, modelId: this.modelId },
      stream: new ReadableStream<SpeechModelV4StreamPart>({
        async start(controller) {
          const fail = (error: unknown) => {
            if (done) return;
            done = true;
            controller.error(error);
            release();
          };
          options.abortSignal?.addEventListener('abort', () => fail(options.abortSignal!.reason), {
            once: true,
          });
          controller.enqueue({ type: 'stream-start', warnings });

          const queue: { text: string; voice: string | undefined }[] = [];
          let inputDone = false;
          let wake: (() => void) | undefined;
          const notify = () => {
            wake?.();
            wake = undefined;
          };

          const readText = async () => {
            const splitter = new SentenceSplitter();
            let voice = options.voice;
            try {
              for (;;) {
                const { done: ended, value } = await reader.read();
                if (ended) break;
                const partVoice = value.voice ?? options.voice;
                if (partVoice !== voice) {
                  for (const text of splitter.flush()) queue.push({ text, voice });
                  voice = partVoice;
                }
                for (const text of splitter.push(value.text)) queue.push({ text, voice });
                notify();
              }
              for (const text of splitter.flush()) queue.push({ text, voice });
            } finally {
              inputDone = true;
              notify();
            }
          };

          const speak = async () => {
            let characters = 0;
            let sentences = 0;
            let sentMetadata = false;
            for (;;) {
              if (done) return;
              const next = queue.shift();
              if (!next) {
                if (inputDone) break;
                await new Promise<void>((resolve) => (wake = resolve));
                continue;
              }
              characters += [...next.text].length;
              sentences += 1;
              const { chunks, responseHeaders } = await speakSentence(
                { text: next.text, language, voice: next.voice, options: plotweaver },
                rate,
                headers,
                signal,
                warnings,
              );
              if (!sentMetadata) {
                sentMetadata = true;
                controller.enqueue({
                  type: 'response-metadata',
                  timestamp,
                  modelId,
                  headers: responseHeaders,
                });
              }
              for await (const audio of chunks) {
                if (done) return;
                if (audio.length) controller.enqueue({ type: 'audio', audio, audioFormat });
              }
            }
            done = true;
            controller.enqueue({
              type: 'finish',
              usage: { inputCharacters: characters },
              providerMetadata: { plotweaver: { sentences } },
            });
            controller.close();
          };

          void readText().catch(fail);
          void speak().catch(fail);
        },
        cancel() {
          done = true;
          release();
        },
      }),
    };
  }

  async #speakSentence(
    request: SpeechRequest,
    rate: number,
    headers: Record<string, string | undefined>,
    signal: AbortSignal,
    warnings: SharedV4Warning[],
  ): Promise<{ chunks: AsyncIterable<Uint8Array>; responseHeaders?: SharedV4Headers }> {
    const streams = NIGERIAN_LANGUAGES.has(request.language);
    const body = this.#body(request, warnings);
    if (streams) {
      const { value, responseHeaders } = await postJsonToApi({
        url: this.config.url('/speech/stream'),
        headers,
        body,
        failedResponseHandler: plotweaverFailedResponseHandler,
        successfulResponseHandler: streamBodyHandler,
        abortSignal: signal,
        fetch: this.config.fetch,
      });
      return { chunks: resampled(value, STREAM_RATE, rate), responseHeaders };
    }
    const { value, responseHeaders } = await postJsonToApi({
      url: this.config.url('/speech'),
      headers,
      body,
      failedResponseHandler: plotweaverFailedResponseHandler,
      successfulResponseHandler: createBinaryResponseHandler(),
      abortSignal: signal,
      fetch: this.config.fetch,
    });
    const wav = decodeWav(value);
    const resampler = new Resampler(wav.sampleRate, rate);
    const audio = [resampler.push(wav.pcm), resampler.flush()];
    return {
      chunks: (async function* () {
        yield* audio;
      })(),
      responseHeaders,
    };
  }

  #language(language: string | undefined): string {
    if (!language || language === 'auto') {
      throw new InvalidArgumentError({
        argument: 'language',
        message:
          "Plotweaver speech needs a language, such as 'yo', 'ha', 'ig', 'pcm', 'en' or 'sw'.",
      });
    }
    return language.toLowerCase();
  }

  #warnUnsupported(
    options: { speed?: number; instructions?: string },
    warnings: SharedV4Warning[],
  ): void {
    if (options.speed != null) {
      warnings.push({
        type: 'unsupported',
        feature: 'speed',
        details: 'Plotweaver has no speed setting.',
      });
    }
    if (options.instructions != null) {
      warnings.push({
        type: 'unsupported',
        feature: 'instructions',
        details: 'Plotweaver voices take no instructions.',
      });
    }
  }

  async #options(providerOptions: Parameters<SpeechModelV4['doGenerate']>[0]['providerOptions']) {
    return parseProviderOptions({
      provider: 'plotweaver',
      providerOptions,
      schema: plotweaverSpeechOptionsSchema,
    });
  }

  #body(request: SpeechRequest, warnings: SharedV4Warning[]): Record<string, unknown> {
    const streams = NIGERIAN_LANGUAGES.has(request.language);
    const { mode, normalize, fast } = request.options ?? {};
    if (
      mode &&
      !streams &&
      !warnings.some(
        (w) => w.type === 'unsupported' && w.feature === 'providerOptions.plotweaver.mode',
      )
    ) {
      warnings.push({
        type: 'unsupported',
        feature: 'providerOptions.plotweaver.mode',
        details: 'mode applies to yo, ha, ig, pcm and en only.',
      });
    }
    return {
      text: request.text,
      language: request.language,
      normalize: normalize ?? true,
      ...(request.voice ? { voice_id: request.voice } : {}),
      ...(this.modelId !== 'auto' ? { model: this.modelId } : {}),
      ...(mode && streams ? { mode } : {}),
      ...(fast && !streams ? { fast: true } : {}),
    };
  }
}

async function* resampled(
  body: ReadableStream<Uint8Array>,
  from: number,
  to: number,
): AsyncGenerator<Uint8Array> {
  const resampler = new Resampler(from, to);
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const out = resampler.push(value);
      if (out.length) yield out;
    }
  } finally {
    reader.releaseLock();
  }
  const tail = resampler.flush();
  if (tail.length) yield tail;
}
