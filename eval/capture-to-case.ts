import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { readCaptureForInspection } from '../src/ops/turn-capture.ts';
import { createCaseRecord } from './casebank.ts';
import { digest } from './identity.ts';

export function redactText(value: string): string {
  return value
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/gu, '[REDACTED_MOBILE]')
    .replace(/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/gu, '[REDACTED_ID]')
    .replace(/\b(?:sk-[a-zA-Z0-9_-]{16,}|tvly-[a-zA-Z0-9_-]{12,}|ghp_[a-zA-Z0-9]{20,})\b/gu, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{8,}/giu, 'Bearer [REDACTED_TOKEN]')
    .replace(/(?:[A-Za-z]:\\Users\\[^\\\s]+|\/(?:Users|home)\/[^/\s]+)/gu, '[REDACTED_HOME]')
    .replace(/\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, '[REDACTED_EMAIL]');
}

export interface DraftOptions {
  id: string;
  expectedBehavior?: string;
  criterion?: string;
  purpose?: 'development' | 'regression' | 'challenge';
}

export function draftCaseFromCapture(capturePath: string, options: DraftOptions) {
  const bytes = readFileSync(capturePath);
  const { body } = readCaptureForInspection(capturePath);
  const question = redactText(body.question.text).trim() || '[EMPTY_QUESTION]';
  const sentEntry = body.entries.findLast(entry => entry.port === 'send');
  const rawReply = sentEntry && typeof sentEntry.input === 'object' && sentEntry.input && 'text' in sentEntry.input
    ? String((sentEntry.input as { text?: unknown }).text ?? '')
    : '';
  const observedAnswer = rawReply.trim() ? redactText(rawReply).trim() : undefined;
  const ports = body.entries.map(entry => entry.port);
  const contextLines = [
    `captureRunId=${body.runId}`,
    `schemaVersion=${body.schemaVersion}`,
    `provenance=${body.provenance}`,
    `outcome=${body.outcome ? `${body.outcome.semantic}/${body.outcome.delivery}/${body.outcome.reason}` : 'incomplete'}`,
    `ports=${ports.length ? ports.join(',') : 'none'}`,
  ];
  const expectedBehavior = options.expectedBehavior?.trim() || '待人工复核：明确期望回答、拒答或澄清行为';
  const criterion = options.criterion?.trim() || '待人工复核：补充可二元判定的原子检查项';
  return createCaseRecord({
    schemaVersion: 1,
    id: options.id,
    provenance: 'real',
    source: { kind: 'capture', reference: `capture:${basename(capturePath)}`, sha256: digest(bytes) },
    question,
    context: contextLines.join('; '),
    ...(observedAnswer ? { observedAnswer } : {}),
    expectedBehavior,
    privacy: { redacted: false, reviewedBy: 'pending-human-review' },
    status: 'proposed',
    attribution: 'unknown',
    purpose: options.purpose ?? 'regression',
    knownToDevelopers: true,
    rubric: [{ id: 'primary-check', criterion, severity: 'critical' }],
  });
}

export function main(args = process.argv.slice(2)): number {
  try {
    const { values } = parseArgs({
      args,
      options: {
        capture: { type: 'string' },
        id: { type: 'string' },
        out: { type: 'string' },
        expected: { type: 'string' },
        criterion: { type: 'string' },
        purpose: { type: 'string' },
      },
    });
    if (!values.capture || !values.id || !values.out) throw new Error('INVALID_ARGS');
    const purpose = values.purpose as DraftOptions['purpose'] | undefined;
    if (purpose && !['development', 'regression', 'challenge'].includes(purpose)) throw new Error('INVALID_PURPOSE');
    const record = draftCaseFromCapture(resolve(values.capture), {
      id: values.id,
      expectedBehavior: values.expected,
      criterion: values.criterion,
      purpose,
    });
    const output = resolve(values.out);
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ status: 'DRAFTED', id: record.id, output }));
    return 0;
  } catch (error) {
    console.error(JSON.stringify({ errorCode: 'capture-to-case-failed', message: error instanceof Error ? error.message : 'failed' }));
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
