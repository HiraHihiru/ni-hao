import { z } from 'zod';

export const sendDiagnosticSchema = z.object({
  reason: z.enum(['acknowledged', 'unavailable', 'timeout', 'disconnected', 'closed', 'write-error', 'rejected', 'invalid-ack']),
  echo: z.string().regex(/^onebot-[a-z0-9]{1,16}-[a-z0-9]{1,16}$/).optional(),
  retcode: z.number().int().min(-2147483648).max(2147483647).optional(),
}).strict();
export type SendDiagnostic = z.infer<typeof sendDiagnosticSchema>;
const confirmedDiagnosticSchema = sendDiagnosticSchema.extend({ reason: z.literal('acknowledged') });
const failedDiagnosticSchema = sendDiagnosticSchema.extend({ reason: z.enum(['unavailable', 'rejected']) });
const unknownDiagnosticSchema = sendDiagnosticSchema.extend({ reason: z.enum(['timeout', 'disconnected', 'closed', 'write-error', 'invalid-ack']) });
export const sendResultSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('confirmed'), messageId: z.string(), diagnostic: confirmedDiagnosticSchema.optional() }).strict(),
  z.object({ kind: z.literal('failed'), diagnostic: failedDiagnosticSchema.optional() }).strict(),
  z.object({ kind: z.literal('unknown'), diagnostic: unknownDiagnosticSchema.optional() }).strict(),
]);
export type SendResult = z.infer<typeof sendResultSchema>;

export function sanitizeSendResultDiagnostic(result: SendResult): SendResult {
  const clean = { ...result };
  if (!sanitizeSendDiagnostic(result.diagnostic, result.kind)) delete clean.diagnostic;
  return clean;
}

export function sanitizeSendDiagnostic(value: unknown, kind: unknown): SendDiagnostic | undefined {
  const schema = kind === 'confirmed' ? confirmedDiagnosticSchema : kind === 'failed' ? failedDiagnosticSchema : kind === 'unknown' ? unknownDiagnosticSchema : undefined;
  const parsed = schema?.safeParse(value);
  return parsed?.success ? parsed.data : undefined;
}
export function parseSendDiagnosticJson(value: unknown, stage: unknown, result: unknown): SendDiagnostic | undefined {
  if (stage !== 'send') return;
  if (typeof value !== 'string' || value.length > 512) return;
  try { return sanitizeSendDiagnostic(JSON.parse(value), result === 'uncertain' ? 'unknown' : result); } catch { return; }
}
