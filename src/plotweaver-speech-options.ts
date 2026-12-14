import { type InferSchema, lazySchema, zodSchema } from '@ai-sdk/provider-utils';
import { z } from 'zod/v4';

/**
 * Plotweaver speech models. Plotweaver picks one for the language and voice when you use
 * `'auto'`; pin one to force it.
 */
export type PlotweaverSpeechModelId =
  'auto' | 'storm-v1' | 'storm-gust' | 'storm-v3' | 'storm-ensemble' | (string & {});

export const plotweaverSpeechOptionsSchema = lazySchema(() =>
  zodSchema(
    z.object({
      /** `'speed'` for the lowest latency, `'quality'` for the most natural voice. Nigerian languages only. */
      mode: z.enum(['speed', 'quality']).nullish(),
      /** Read currency, numbers, units and dates as words. Default true. */
      normalize: z.boolean().nullish(),
      /** Skip quality retries on whole-file languages for lower latency. */
      fast: z.boolean().nullish(),
    }),
  ),
);

export type PlotweaverSpeechOptions = InferSchema<typeof plotweaverSpeechOptionsSchema>;
