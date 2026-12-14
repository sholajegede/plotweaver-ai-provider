import { NoSuchModelError, type ProviderV4 } from '@ai-sdk/provider';
import {
  type FetchFunction,
  type Resolvable,
  type WebSocketConstructor,
  loadApiKey,
  resolve,
  withUserAgentSuffix,
} from '@ai-sdk/provider-utils';
import { PlotweaverSpeechModel } from './plotweaver-speech-model.js';
import type { PlotweaverSpeechModelId } from './plotweaver-speech-options.js';
import { PlotweaverTranscriptionModel } from './plotweaver-transcription-model.js';
import type { PlotweaverTranscriptionModelId } from './plotweaver-transcription-options.js';
import { VERSION } from './version.js';

export interface PlotweaverProvider extends ProviderV4 {
  /** A speech model. Plotweaver picks the engine for the language and voice unless you pin one. */
  speech(modelId?: PlotweaverSpeechModelId): PlotweaverSpeechModel;
  speechModel(modelId?: PlotweaverSpeechModelId): PlotweaverSpeechModel;
  /** A transcription model: STORM ASR, batch and streaming. */
  transcription(modelId?: PlotweaverTranscriptionModelId): PlotweaverTranscriptionModel;
  transcriptionModel(modelId?: PlotweaverTranscriptionModelId): PlotweaverTranscriptionModel;
}

export interface PlotweaverProviderSettings {
  /** Defaults to the `PLOTWEAVER_API_KEY` environment variable. Keep it on the server. */
  apiKey?: Resolvable<string>;
  /** Default `https://api.plotweaver.app/v1`. */
  baseURL?: string;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Custom fetch, for example for testing. */
  fetch?: FetchFunction;
  /**
   * WebSocket for streaming transcription. Defaults to the `ws` package, because Plotweaver
   * authenticates the stream with a header and a runtime's built-in WebSocket can't send one.
   */
  webSocket?: WebSocketConstructor;
}

export function createPlotweaver(settings: PlotweaverProviderSettings = {}): PlotweaverProvider {
  const baseURL = (settings.baseURL ?? 'https://api.plotweaver.app/v1').replace(/\/+$/, '');
  const config = (provider: string) => ({
    provider,
    url: (path: string) => `${baseURL}${path}`,
    headers: async () =>
      withUserAgentSuffix(
        {
          'X-API-Key': loadApiKey({
            apiKey: settings.apiKey == null ? undefined : await resolve(settings.apiKey),
            environmentVariableName: 'PLOTWEAVER_API_KEY',
            description: 'Plotweaver',
          }),
          ...settings.headers,
        },
        `plotweaver-ai-provider/${VERSION}`,
      ),
    fetch: settings.fetch,
    webSocket: settings.webSocket,
  });

  const speech = (modelId: PlotweaverSpeechModelId = 'auto') =>
    new PlotweaverSpeechModel(modelId, config('plotweaver.speech'));
  const transcription = (modelId: PlotweaverTranscriptionModelId = 'storm-asr') =>
    new PlotweaverTranscriptionModel(modelId, config('plotweaver.transcription'));
  const unsupported =
    (modelType: 'languageModel' | 'embeddingModel' | 'imageModel') => (modelId: string) => {
      throw new NoSuchModelError({
        modelId,
        modelType,
        message: `Plotweaver provides speech and transcription models only, not ${modelType}s.`,
      });
    };

  return {
    specificationVersion: 'v4',
    speech,
    speechModel: speech,
    transcription,
    transcriptionModel: transcription,
    languageModel: unsupported('languageModel'),
    embeddingModel: unsupported('embeddingModel'),
    imageModel: unsupported('imageModel'),
  };
}

/** Default provider, reading the key from `PLOTWEAVER_API_KEY`. */
export const plotweaver = createPlotweaver();
