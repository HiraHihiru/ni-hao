import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { compareReports, loadReport, loadReview, reviewTemplate, summarize } from './reports.ts';

export function main(args = process.argv.slice(2)): number {
  try {
    const [command, ...rest] = args;
    const { values } = parseArgs({ args: rest, strict: true, options: Object.fromEntries(['report', 'review', 'overlay-review', 'out', 'baseline', 'candidate', 'baseline-review', 'candidate-review', 'treatment', 'min-trials', 'expected-task-hash'].map(name => [name, { type: 'string' as const }])) });
    const allowed = command === 'compare' ? ['baseline', 'candidate', 'baseline-review', 'candidate-review', 'treatment', 'out', 'min-trials', 'expected-task-hash'] : command === 'review-template' ? ['report', 'out'] : command === 'summary' ? ['report', 'review', 'overlay-review', 'out', 'min-trials', 'expected-task-hash'] : ['report', 'review', 'out'];
    if (!values.out || Object.keys(values).some(name => !allowed.includes(name))) throw new Error('INVALID_INPUT');
    if (values['overlay-review'] && !values.review) throw new Error('INVALID_INPUT');
    const minTrials = values['min-trials'] !== undefined ? Number(values['min-trials']) : undefined;
    if (minTrials !== undefined && (!Number.isInteger(minTrials) || minTrials < 1 || minTrials > 3)) throw new Error('INVALID_INPUT');
    const gatePolicy = minTrials !== undefined || values['expected-task-hash'] !== undefined ? { ...(minTrials !== undefined ? { minTrials } : {}), ...(values['expected-task-hash'] ? { expectedTaskHash: values['expected-task-hash'] } : {}) } : undefined;
    let result: unknown;
    if (command === 'compare') {
      if (!values.baseline || !values.candidate || !['code', 'prompt', 'model', 'none'].includes(values.treatment ?? '')) throw new Error('INVALID_INPUT');
      const baseline = loadReport(values.baseline), candidate = loadReport(values.candidate);
      result = compareReports(baseline, candidate, values.treatment as 'code' | 'prompt' | 'model' | 'none', values['baseline-review'] ? loadReview(baseline, values['baseline-review']) : undefined, values['candidate-review'] ? loadReview(candidate, values['candidate-review']) : undefined, gatePolicy);
    } else {
      if (!values.report || !['summary', 'review-template', 'review-import'].includes(command ?? '') || (command === 'review-import' && !values.review)) throw new Error('INVALID_INPUT');
      const report = loadReport(values.report);
      const baseReview = values.review ? loadReview(report, values.review) : undefined;
      const overlayReview = values['overlay-review'] ? loadReview(report, values['overlay-review']) : undefined;
      result = command === 'review-template' ? reviewTemplate(report) : command === 'review-import' ? baseReview! : summarize(report, baseReview, gatePolicy, overlayReview);
    }
    const output = resolve(values.out); mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
    process.stdout.write(JSON.stringify({ status: 'recorded', output }) + '\n'); return 0;
  } catch {
    process.stderr.write(JSON.stringify({ errorCode: 'invalid-input-or-output' }) + '\n'); return 2;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
