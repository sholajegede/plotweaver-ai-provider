import {
  type InferSchema,
  createJsonErrorResponseHandler,
  lazySchema,
  zodSchema,
} from '@ai-sdk/provider-utils';
import { z } from 'zod/v4';

/**
 * Plotweaver reports errors under `detail`: an object with a code and message, a plain
 * string, or a list of validation issues for a malformed request.
 */
const plotweaverErrorSchema = lazySchema(() =>
  zodSchema(
    z.object({
      detail: z.union([
        z.string(),
        z.object({ code: z.string().nullish(), message: z.string().nullish() }).loose(),
        z.array(
          z
            .object({ msg: z.string(), loc: z.array(z.union([z.string(), z.number()])).nullish() })
            .loose(),
        ),
      ]),
    }),
  ),
);

type PlotweaverErrorData = InferSchema<typeof plotweaverErrorSchema>;

function plotweaverErrorMessage({ detail }: PlotweaverErrorData): string {
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    return detail.map((d) => (d.loc?.length ? `${d.loc.join('.')}: ${d.msg}` : d.msg)).join('; ');
  }
  const message = detail.message ?? 'request failed';
  return detail.code ? `${detail.code}: ${message}` : message;
}

export const plotweaverFailedResponseHandler = createJsonErrorResponseHandler({
  errorSchema: plotweaverErrorSchema,
  errorToMessage: plotweaverErrorMessage,
});
