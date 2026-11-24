import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { digest } from './identity.ts';
import { caseSchema, deterministicCheckSchema } from './run.ts';

const text = z.string().trim().min(1).max(16000);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const caseInput = z.object({ schemaVersion: z.literal(1), id: z.string().regex(/^[a-z0-9-]{1,64}$/),
  provenance: z.enum(['synthetic', 'real', 'not-yet-asked']),
  source: z.object({ kind: z.enum(['feedback', 'capture', 'eval', 'random-sample']), reference: text, sha256: sha.optional() }).strict(),
  question: text, context: text, observedAnswer: text.optional(), referenceFacts: text.optional(), expectedBehavior: text,
  environmentHash: sha.optional(),
  privacy: z.object({ redacted: z.boolean(), reviewedBy: text }).strict(),
  status: z.enum(['proposed', 'triaged']),
  attribution: z.enum(['candidate-routing', 'retrieval', 'answer', 'tool', 'delivery', 'judge', 'rubric', 'environment', 'unknown']),
  purpose: z.enum(['development', 'regression', 'challenge', 'holdout']), knownToDevelopers: z.boolean(),
  failureTags: z.array(z.string().regex(/^[a-z0-9-]{1,48}$/)).max(8).optional(),
  rubric: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,64}$/), criterion: text, severity: z.enum(['critical', 'quality']), check: deterministicCheckSchema.optional() }).strict()).min(1).max(12),
  review: z.object({ reviewer: text, reason: text }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.purpose === 'holdout' && value.knownToDevelopers) ctx.addIssue({ code: 'custom', message: 'Known development material cannot be holdout' });
  if (value.status === 'triaged' && (!value.review || !value.privacy.redacted || !value.referenceFacts || !value.environmentHash)) ctx.addIssue({ code: 'custom', message: 'Triage requires human review, redaction, reference facts and bound environment' });
  if (new Set(value.rubric.map(r => r.id)).size !== value.rubric.length) ctx.addIssue({ code: 'custom', message: 'Duplicate rubric' });
});
export function createCaseRecord(input: unknown) {
  const data = caseInput.parse(input);
  return { ...data, fingerprint: digest({ provenance: data.provenance, question: data.question, context: data.context, referenceFacts: data.referenceFacts }), contentHash: digest(data) };
}
export function validateCaseRecord(input: unknown) {
  const envelope = z.object({ fingerprint: sha, contentHash: sha }).passthrough().parse(input);
  const { fingerprint, contentHash, ...data } = envelope;
  const parsed = createCaseRecord(data);
  if (fingerprint !== parsed.fingerprint || contentHash !== parsed.contentHash) throw new Error('CASE_INTEGRITY');
  return parsed;
}
export function promoteCase(input: unknown, taskInput: unknown) {
  const record = validateCaseRecord(input), task = caseSchema.parse(taskInput);
  if (record.status !== 'triaged' || !record.review || record.attribution === 'unknown') throw new Error('CASE_NOT_TRIAGED');
  if (!task.turns.some(turn => turn.text === record.question)) throw new Error('QUESTION_MISMATCH');
  const target = task.turns.find(turn => turn.text === record.question)!;
  if (digest(target.rubric) !== digest(record.rubric)) throw new Error('RUBRIC_MISMATCH');
  if (record.environmentHash !== taskEnvironmentHash(task)) throw new Error('ENVIRONMENT_MISMATCH');
  const stableSourceToken = record.source.sha256 ?? digest({ kind: record.source.kind, reference: record.source.reference });
  const inheritedProvenance = {
    origin: (record.source.kind === 'capture' ? 'captured-turn' : record.provenance === 'real' ? 'redacted-real' : 'synthetic') as 'captured-turn' | 'redacted-real' | 'synthetic',
    sourceId: stableSourceToken,
    ...(record.source.kind === 'capture' ? { captureId: stableSourceToken } : {}),
    derivedFrom: record.id,
  };
  if (task.provenance?.sourceId && task.provenance.sourceId !== inheritedProvenance.sourceId) throw new Error('PROVENANCE_MISMATCH');
  if (task.provenance?.captureId && inheritedProvenance.captureId && task.provenance.captureId !== inheritedProvenance.captureId) throw new Error('PROVENANCE_MISMATCH');
  const promotedTask = caseSchema.parse({
    ...task,
    provenance: {
      ...task.provenance,
      ...inheritedProvenance,
    },
  });
  return { schemaVersion: 1, caseId: record.id, caseHash: digest(record), taskId: promotedTask.id, taskHash: digest(promotedTask), provenance: record.provenance,
    purpose: record.purpose, knownToDevelopers: record.knownToDevelopers, reviewedBy: record.review.reviewer, task: promotedTask,
    suite: { schemaVersion: 2, provenance: record.provenance === 'real' ? 'redacted-real' : 'synthetic-only', version: `${record.id.slice(0, 61)}-v1`, purpose: record.purpose, cases: [promotedTask] } };
}
export function taskEnvironmentHash(task: z.infer<typeof caseSchema>) {
  return digest({
    ...(task.referenceTime ? { referenceTime: task.referenceTime } : {}),
    sources: task.sources,
    fixture: task.fixture ?? null,
    boundaries: task.turns.map(turn => turn.boundaries),
    ...(task.turns.some(turn => turn.goldSources) ? { goldSources: task.turns.map(turn => turn.goldSources ?? null) } : {}),
  });
}
function read(path: string) {
  const bytes = readFileSync(path);
  if (bytes.length > 2 * 1024 * 1024) throw new Error('CASE_TOO_LARGE');
  return JSON.parse(bytes.toString('utf8')) as unknown;
}
export function main(args = process.argv.slice(2)) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { input: { type: 'string' }, case: { type: 'string' }, task: { type: 'string' }, out: { type: 'string' } } });
    if (!values.out || positionals.length !== 1) throw new Error('INVALID_ARGS');
    let result: unknown;
    if (positionals[0] === 'add' && values.input && !values.case && !values.task) result = createCaseRecord(read(values.input));
    else if (positionals[0] === 'environment' && values.task && !values.case && !values.input) result = { environmentHash: taskEnvironmentHash(caseSchema.parse(read(values.task))) };
    else if (positionals[0] === 'inspect' && values.case && !values.input && !values.task) {
      const record = validateCaseRecord(read(values.case));
      result = { id: record.id, contentHash: record.contentHash, fingerprint: record.fingerprint, status: record.status, provenance: record.provenance, attribution: record.attribution, purpose: record.purpose };
    } else if (positionals[0] === 'promote' && values.case && values.task && !values.input) result = promoteCase(read(values.case), read(values.task));
    else throw new Error('INVALID_ARGS');
    const output = resolve(values.out); mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ status: 'RECORDED', output })); return 0;
  } catch { console.error(JSON.stringify({ errorCode: 'casebank-invalid-input-or-existing-output' })); return 2; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
