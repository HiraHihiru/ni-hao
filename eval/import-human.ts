import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { digest } from './identity.ts';
import { loadReport, reviewTemplate, importReview } from './reports.ts';

export function importUserCalibration(reportPath: string) {
  const bytes = readFileSync(new URL('../scenario-pilot/assets/calibration-human.json', import.meta.url));
  const data = z.object({ sourceSha256: z.string(), rows: z.array(z.object({ caseId: z.string(), response: z.string(), humanLabel: z.enum(['passed', 'failed']) }).passthrough()) }).passthrough().parse(JSON.parse(bytes.toString('utf8')));
  const report = loadReport(reportPath);
  if (report.reportHash !== data.sourceSha256) throw new Error('HUMAN_LABEL_SOURCE_MISMATCH');
  const template = reviewTemplate(report);
  const judgments = data.rows.map(label => {
    const rows = report.raw.rows.map((row, index) => ({ row, index })).filter(({ row }) => row.caseId === label.caseId &&
      Array.isArray(row.sent) && row.sent.map((send: { text: string }) => send.text).join('\n') === label.response);
    if (rows.length !== 1) throw new Error('AMBIGUOUS_HUMAN_LABEL');
    const located = rows[0]!;
    const targets = template.judgments.filter(target => target.caseId === label.caseId && target.trial === located.row.trial && target.turn === located.row.turn);
    if (targets.length !== 1) throw new Error('WHOLE_RESPONSE_LABEL_CANNOT_EXPAND');
    return { ...targets[0]!, verdict: label.humanLabel === 'passed' ? 'pass' : 'fail', reviewer: 'user-task-one',
      reason: '用户任务一对该原始回答作出的整体判断；该轮只有一个覆盖整体回答的rubric。标签未扩展到其他轮次或多标准。', evidence: [`/rows/${located.index}/sent`] };
  });
  return importReview(report, { ...template, judgments, provenance: { kind: 'user-calibration', sourceHash: digest(bytes), labelGranularity: 'whole-response-single-rubric', sourceReference: 'scenario-pilot/assets/calibration-human.json' } });
}
export function main(args = process.argv.slice(2)) {
  try {
    const { values } = parseArgs({ args, options: { report: { type: 'string' }, out: { type: 'string' } } });
    if (!values.report || !values.out) throw new Error('INVALID_ARGS');
    const review = importUserCalibration(values.report), output = resolve(values.out); mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, JSON.stringify(review, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ output, imported: review.judgments.length })); return 0;
  } catch { console.error(JSON.stringify({ errorCode: 'human-label-binding-failed-or-existing-output' })); return 2; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main();
