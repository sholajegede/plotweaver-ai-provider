import {
  InvalidArgumentError,
  type JSONObject,
  type SharedV4Warning,
  type TranscriptionModelV4,
  type TranscriptionModelV4StreamOptions,
  type TranscriptionModelV4StreamResult,
} from '@ai-sdk/provider';
import {
  combineHeaders,
  convertBase64ToUint8Array,
  createJsonResponseHandler,
  lazySchema,
  mediaTypeToExtension,
  parseProviderOptions,
  postFormDataToApi,
  zodSchema,
} from '@ai-sdk/provider-utils';
import { z } from 'zod/v4';
import type { PlotweaverConfig } from './plotweaver-config.js';
import { plotweaverFailedResponseHandler } from './plotweaver-error.js';
import { streamPlotweaverTranscription } from './plotweaver-transcription-stream.js';
import {
  type PlotweaverTranscriptionModelId,
  plotweaverTranscriptionOptionsSchema,
} from './plotweaver-transcription-options.js';

const segmentSchema = z.object({
  start: z.number(),
  end: z.number(),
  text: z.string(),
  language: z.string().nullish(),
  languages: z.array(z.string()).nullish(),
  raw_text: z.string().nullish(),
});

const transcriptionResponseSchema = lazySchema(() =>
  zodSchema(
    z
      .object({
        request_id: z.string().nullish(),
        text: z.string(),
        detected_language: z.string().nullish(),
        languages_detected: z.array(z.string()).nullish(),
        audio_duration_s: z.number().nullish(),
        model: z.string().nullish(),
        raw_text: z.string().nullish(),
        keyterms_found: z.array(z.unknown()).nullish(),
        changes: z.array(z.unknown()).nullish(),
        segments: z.array(segmentSchema).nullish(),
      })
      .loose(),
  ),
);

export class PlotweaverTranscriptionModel implements TranscriptionModelV4 {
  readonly specificationVersion = 'v4';

  constructor(
    readonly modelId: PlotweaverTranscriptionModelId,
    private readonly config: PlotweaverConfig,
  ) {}

  get provider(): string {
    return this.config.provider;
  }

  async doGenerate(
    options: Parameters<TranscriptionModelV4['doGenerate']>[0],
  ): Promise<Awaited<ReturnType<TranscriptionModelV4['doGenerate']>>> {
    const warnings: SharedV4Warning[] = [];
    const plotweaver = await parseProviderOptions({
      provider: 'plotweaver',
      providerOptions: options.providerOptions,
      schema: plotweaverTranscriptionOptionsSchema,
    });
    if (plotweaver?.endpointMs != null) {
      warnings.push({
        type: 'unsupported',
        feature: 'providerOptions.plotweaver.endpointMs',
        details: 'endpointMs applies to streaming transcription only.',
      });
    }
    const granularities = options.timestampGranularities ?? [];
    if (granularities.includes('word')) {
      warnings.push({
        type: 'unsupported',
        feature: 'timestampGranularities',
        details: 'Plotweaver returns segment timings, not word timings.',
      });
    }

    const audio =
      typeof options.audio === 'string' ? convertBase64ToUint8Array(options.audio) : options.audio;
    const formData = new FormData();
    formData.append(
      'file',
      new Blob([audio as Uint8Array<ArrayBuffer>], { type: options.mediaType }),
      `audio.${mediaTypeToExtension(options.mediaType)}`,
    );
    formData.append('response_format', 'json');
    if (granularities.includes('segment')) formData.append('timestamps', 'segment');
    if (plotweaver?.language) formData.append('language', plotweaver.language);
    if (plotweaver?.domain) formData.append('domain', plotweaver.domain);
    if (plotweaver?.format) formData.append('format', plotweaver.format);
    if (plotweaver?.keyterms?.length) {
      formData.append('keyterms', JSON.stringify(plotweaver.keyterms));
    }

    const timestamp = this.config._internal?.currentDate?.() ?? new Date();
    const {
      value: response,
      rawValue,
      responseHeaders,
    } = await postFormDataToApi({
      url: this.config.url('/transcriptions'),
      headers: combineHeaders(await this.config.headers(), options.headers),
      formData,
      failedResponseHandler: plotweaverFailedResponseHandler,
      successfulResponseHandler: createJsonResponseHandler(transcriptionResponseSchema),
      abortSignal: options.abortSignal,
      fetch: this.config.fetch,
    });

    const metadata: JSONObject = {
      languagesDetected: response.languages_detected ?? [],
    };
    if (response.request_id) metadata.requestId = response.request_id;
    if (response.raw_text != null) metadata.rawText = response.raw_text;
    if (response.keyterms_found) metadata.keytermsFound = response.keyterms_found as JSONObject[];
    if (response.changes) metadata.changes = response.changes as JSONObject[];

    return {
      text: response.text,
      segments: (response.segments ?? []).map((s) => ({
        text: s.text,
        startSecond: s.start,
        endSecond: s.end,
      })),
      language: response.detected_language ?? undefined,
      durationInSeconds: response.audio_duration_s ?? undefined,
      warnings,
      ...(response.audio_duration_s != null
        ? { usage: { audioSeconds: response.audio_duration_s } }
        : {}),
      response: {
        timestamp,
        modelId: response.model ?? this.modelId,
        headers: responseHeaders,
        body: rawValue,
      },
      providerMetadata: { plotweaver: metadata },
    };
  }

  async doStream(
    options: TranscriptionModelV4StreamOptions,
  ): Promise<TranscriptionModelV4StreamResult> {
    const encoding = (
      { 'audio/pcm': 'pcm_s16le', 'audio/pcmu': 'mulaw' } as Record<string, string | undefined>
    )[options.inputAudioFormat.type];
    const rate = options.inputAudioFormat.rate;
    if (!encoding || rate == null || !Number.isInteger(rate) || rate < 8_000 || rate > 48_000) {
      throw new InvalidArgumentError({
        argument: 'inputAudioFormat',
        message:
          'Plotweaver streaming takes audio/pcm (16-bit little-endian) or audio/pcmu at 8000 to 48000 Hz.',
      });
    }
    const plotweaver = await parseProviderOptions({
      provider: 'plotweaver',
      providerOptions: options.providerOptions,
      schema: plotweaverTranscriptionOptionsSchema,
    });
    return streamPlotweaverTranscription({
      modelId: this.modelId,
      config: this.config,
      options,
      plotweaver: plotweaver ?? {},
      encoding: encoding as 'pcm_s16le' | 'mulaw',
      rate,
      headers: combineHeaders(await this.config.headers(), options.headers),
    });
  }
}
