import { type InferSchema, lazySchema, zodSchema } from '@ai-sdk/provider-utils';
import { z } from 'zod/v4';

export type PlotweaverTranscriptionModelId = 'storm-asr' | (string & {});

const keytermSchema = z.union([
  z.string(),
  z.object({ term: z.string(), sounds_like: z.array(z.string()).optional() }),
]);

export const plotweaverTranscriptionOptionsSchema = lazySchema(() =>
  zodSchema(
    z.object({
      /**
       * The language spoken. Plotweaver detects Yoruba, Hausa, Igbo, Pidgin and Nigerian English
       * itself; set it for the beta languages, such as `'sw'`.
       */
      language: z.string().nullish(),
      /** `'medical'` adds drug names, Nigerian brands, lab tests and prescription short forms. */
      domain: z.enum(['medical']).nullish(),
      /** `'smart'` (default) writes numbers, money and dates as digits; `'verbatim'` as said. */
      format: z.enum(['smart', 'verbatim']).nullish(),
      /**
       * Words the audio may contain. Add how a term is said with `'Lonart|lo nat'` or
       * `{ term: 'Lonart', sounds_like: ['lo nat'] }`.
       */
      keyterms: z.array(keytermSchema).nullish(),
      /** Streaming only: the pause that ends a sentence, 200 to 5000 ms. Default 700. */
      endpointMs: z.number().int().min(200).max(5000).nullish(),
    }),
  ),
);

export type PlotweaverTranscriptionOptions = InferSchema<
  typeof plotweaverTranscriptionOptionsSchema
>;
