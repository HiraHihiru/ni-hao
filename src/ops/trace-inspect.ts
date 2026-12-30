import { validateTranscript } from './captured-replay.ts';
import { isAbsolute } from 'node:path';
import { readCaptureForInspection, readCaptureForInspectionAsync } from './turn-capture.ts';
import { sanitizeFailure, sanitizePageFailures } from '../model/model-failure.ts';
import { sendResultSchema } from './send-diagnostic.ts';
import { modelUsageSchema } from '../model/model-usage.ts';
import { modelProgressSchema } from '../model/model-progress.ts';

export interface TraceInspectOptions { content?: boolean; entryOffset?: number; entryLimit?: number; maxOutputBytes?: number }
const reasons = new Set(['capture-quota', 'capture-serialization', 'span-content-quota', 'span-content-serialization', 'final-bundle-quota', 'recovery-prior-state-unavailable', 'conversation-unavailable', 'memory-time-unavailable', 'memory-state-unavailable', 'initial-memory-quota', 'initial-memory-unavailable', 'final-memory-quota', 'final-memory-unavailable', 'ledger-confirmation-fault-not-recorded', 'dependency-still-pending', 'cancel', 'timeout', 'interrupted']);
const safeReason = (value?: string) => value === undefined ? undefined : reasons.has(value) ? value : 'other';

function validateInspectArgs(filename: string, options: TraceInspectOptions): { offset: number; limit: number; budget: number } {
  if (!isAbsolute(filename) || /^(?:\\\\|\/\/)/.test(filename)) throw new Error('Inspection requires an absolute local capture path');
  const offset = options.entryOffset ?? 0, limit = options.entryLimit ?? 8, budget = options.maxOutputBytes ?? 65536;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 32 || !Number.isSafeInteger(budget) || budget < 2048 || budget > 262144) throw new Error('Invalid inspection bounds');
  return { offset, limit, budget };
}

function normalizeInspectReadError(error: unknown): Error {
  const message = error instanceof Error ? error.message : '';
  return new Error(['Capture checksum mismatch', 'Capture exceeds byte limit'].includes(message) ? message : 'Invalid or unreadable capture');
}

function buildInspectionReportResult(
  inspected: ReturnType<typeof readCaptureForInspection>,
  options: TraceInspectOptions,
  bounds: { offset: number; limit: number; budget: number },
): { report: Record<string, unknown>; serialized: string } {
  const { offset, limit, budget } = bounds;
  const { body, sourceCompatibility } = inspected;
  let validTranscript = true;
  try { validateTranscript(body); } catch { validTranscript = false; }
  const sends = body.entries.filter(entry => entry.port === 'send').map(entry => sendResultSchema.safeParse(entry.result)).flatMap(parsed => parsed.success ? [{ kind: parsed.data.kind, ...(parsed.data.diagnostic ? { diagnostic: parsed.data.diagnostic } : {}) }] : []);
  const modelUsage = body.observations.flatMap(value => {
    if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'model-usage') return [];
    const { type, ...usage } = value;
    const parsed = modelUsageSchema.safeParse(usage);
    return parsed.success ? [parsed.data] : [];
  });
  const modelProgress = body.observations.flatMap(value => {
    if (!value || typeof value !== 'object' || !('type' in value) || value.type !== 'model-progress') return [];
    const { type, ...progress } = value;
    const parsed = modelProgressSchema.safeParse(progress);
    return parsed.success ? [parsed.data] : [];
  });
  const stages = body.observations.flatMap(value => {
    if (typeof value !== 'object' || value === null) return [];
    const item = value as Record<string, unknown>;
    if (item.type !== 'stage' || !['retrieval', 'model', 'supplement', 'send'].includes(String(item.stage)) || !['started', 'ok', 'empty', 'denied', 'invalid', 'failed', 'cancelled', 'rejected', 'confirmed', 'uncertain', 'answered', 'need-more', 'unknown', 'ready', 'clarify'].includes(String(item.result))) return [];
    const failure = sanitizeFailure(item.failure);
    const pageFailures = item.stage === 'supplement' ? sanitizePageFailures(item.pageFailures) : undefined;
    return [{ stage: item.stage, result: item.result, ...(typeof item.durationMs === 'number' && Number.isFinite(item.durationMs) && item.durationMs >= 0 && item.durationMs <= 600000 ? { durationMs: item.durationMs } : {}), ...(failure ? { failure } : {}), ...(pageFailures ? { pageFailures } : {}) }];
  });
  const incompleteReason = safeReason(body.incompleteReason);
  const replayReason = safeReason(body.replayReason);
  const report: Record<string, unknown> = {
    schemaVersion: 1,
    mode: options.content ? 'content' : 'summary',
    runId: body.runId,
    provenance: body.provenance,
    sourceCompatibility,
    integrity: 'valid',
    complete: body.complete,
    replayEligible: (body.schemaVersion === 11 || body.schemaVersion === 12) && body.memoryTime !== undefined && (!body.question.senderId || (!!body.memoryBefore && !!body.memoryAfter)) && (body.outcome?.delivery !== 'confirmed' || body.commitTime !== undefined) && sourceCompatibility === 'matching' && body.complete && body.replayable && !!body.conversation && !!body.outcome && validTranscript,
    replayValidation: 'not-executed',
    ...(incompleteReason !== undefined ? { incompleteReason } : {}),
    ...(replayReason !== undefined ? { replayReason } : {}),
    ...(body.outcome ? {
      outcome: {
        semantic: body.outcome.semantic,
        delivery: body.outcome.delivery,
        reason: body.outcome.reason,
        ...(body.outcome.ledger !== undefined ? { ledger: body.outcome.ledger } : {}),
      },
    } : {}),
    counts: { entries: body.entries.length, observations: body.observations.length, byPort: Object.fromEntries(['answer', 'act', 'retrieve', 'supplement', 'url-read', 'send'].map(port => [port, body.entries.filter(entry => entry.port === port).length])) },
    sends,
    stages,
    modelUsage,
    modelProgress,
  };
  if (options.content) {
    let truncatedValues = 0;
    const clip = (value: unknown, depth = 0): unknown => {
      if (typeof value === 'string' && value.length > 4096) { truncatedValues++; return value.slice(0, 4096) + '[truncated]'; }
      if (value && typeof value === 'object') {
        if (depth >= 10) { truncatedValues++; return '[depth-truncated]'; }
        const entries = Object.entries(value);
        if (entries.length > 64) truncatedValues++;
        const selected = entries.slice(0, 64).map(([key, child]) => [key.slice(0, 100), clip(child, depth + 1)]);
        return Array.isArray(value) ? selected.map(([, child]) => child) : Object.fromEntries(selected);
      }
      return value;
    };
    const page = body.entries.slice(offset, offset + limit);
    const truncatedEntryIndices: number[] = [];
    const entries = page.map((entry, index) => {
      const clipped = clip(entry) as Record<string, unknown>;
      if (JSON.stringify(clipped) !== JSON.stringify(entry)) truncatedEntryIndices.push(offset + index);
      return { index: offset + index, ...clipped };
    });
    report.content = { ...(clip({ question: body.question, conversation: body.conversation, afterConversation: body.afterConversation, memoryBefore: body.memoryBefore, memoryAfter: body.memoryAfter, memoryTime: body.memoryTime, commitTime: body.commitTime, outcome: body.outcome }) as Record<string, unknown>), entries, observations: clip(body.observations.slice(offset, offset + limit)) };
    report.page = { truncatedEntryIndices, offset, limit, nextEntryOffset: offset + limit < Math.max(body.entries.length, body.observations.length) ? offset + limit : null, truncatedValues, bounded: true };
  }
  let serialized = JSON.stringify(report);
  if (Buffer.byteLength(serialized) + 1 > budget) {
    delete report.content; delete report.stages; delete report.sends; delete report.modelUsage; delete report.modelProgress;
    report.outputTruncated = true;
    report.page = { offset, nextEntryOffset: offset, bounded: true, detail: 'Page exceeds output budget; reduce entry-limit or increase max-output-bytes' };
    serialized = JSON.stringify(report);
  }
  if (Buffer.byteLength(serialized) + 1 > budget) throw new Error('Inspection output exceeds budget');
  return { report, serialized };
}

export function inspectCapture(filename: string, options: TraceInspectOptions = {}): string {
  const bounds = validateInspectArgs(filename, options);
  let inspected: ReturnType<typeof readCaptureForInspection>;
  try { inspected = readCaptureForInspection(filename); } catch (error) {
    throw normalizeInspectReadError(error);
  }
  return buildInspectionReportResult(inspected, options, bounds).serialized;
}

export async function inspectCaptureReportAsync(
  filename: string,
  options: TraceInspectOptions = {},
): Promise<Record<string, unknown>> {
  const bounds = validateInspectArgs(filename, options);
  let inspected: Awaited<ReturnType<typeof readCaptureForInspectionAsync>>;
  try { inspected = await readCaptureForInspectionAsync(filename); } catch (error) {
    throw normalizeInspectReadError(error);
  }
  return buildInspectionReportResult(inspected, options, bounds).report;
}

export async function inspectCaptureAsync(filename: string, options: TraceInspectOptions = {}): Promise<string> {
  const bounds = validateInspectArgs(filename, options);
  let inspected: Awaited<ReturnType<typeof readCaptureForInspectionAsync>>;
  try { inspected = await readCaptureForInspectionAsync(filename); } catch (error) {
    throw normalizeInspectReadError(error);
  }
  return buildInspectionReportResult(inspected, options, bounds).serialized;
}
