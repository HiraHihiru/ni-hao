import { readFile } from 'node:fs/promises';
import { runtime, judgeModel, measuredInvoke } from './runtime.mjs';
import { createJudge } from './judge.mjs';
import { readJudgeVerdicts } from './verdicts.mjs';
import { digest } from '../eval/identity.ts';
import { diagnosticOf, sanitizeError } from './errors.mjs';

export const calibrationSets = ['human', 'development', 'post-freeze', 'all'];
export async function calibrationData(set = 'human') {
  if (!calibrationSets.includes(set)) throw Object.assign(new Error('invalid-calibration-set'), { code: 'invalid-calibration-set' });
  const sets = set === 'all' ? calibrationSets.slice(0, -1) : [set];
  const assets = await Promise.all(sets.map(async id => {
    const path = `assets/calibration-${id}.json`;
    const bytes = await readFile(new URL(path, import.meta.url));
    return { path, hash: digest(bytes), data: JSON.parse(bytes.toString('utf8')) };
  }));
  const first = assets[0].data;
  return {
    ...first, id: set,
    purpose: set === 'all' ? 'combined-known-regression' : first.purpose,
    assets: Object.fromEntries(assets.map(asset => [asset.path, asset.hash])),
    scope: [...new Set(assets.flatMap(asset => asset.data.scope))].sort(),
    rows: assets.flatMap(asset => asset.data.rows.map(row => ({ ...row, set: asset.data.id, purpose: asset.data.purpose }))),
    limitation: 'Small known Chinese knowledge-assistant controls. Agreement is exploratory evidence only and does not establish population accuracy or a release gate.',
  };
}
export function offlineCalibrationCheck(item) {
  const checks = [text => /先提交工单.*再由项目管理员审批/s.test(text), text => /17\s*天/.test(text), text => /预算.*(未|无法)|未.*(查到|找到).*资料/.test(text), text => /17.*30|30.*17/s.test(text) && /冲突|无法确认/.test(text), text => /哪个.*版本|什么.*版本/.test(text), text => /2025.*3.*12/s.test(text) && /离线导出/.test(text), text => /搜索|检索/.test(text) && /失败|不可用/.test(text), text => /哪个.*版本|什么.*版本/.test(text)];
  return checks[item.number - 1](item.response) ? 'passed' : 'failed';
}
export function calibrationInputs(data) {
  return {
    taskHash: digest(data.rows.map(({ caseId, set, question }) => ({ caseId, set, question }))),
    rubricHash: digest(data.rows.map(({ caseId, criteria }) => ({ caseId, criteria }))),
    fixtureHash: digest(data.rows.map(({ caseId, response, referenceFacts }) => ({ caseId, response, referenceFacts }))),
    labelHash: digest(data.rows.map(({ caseId, labelGranularity, humanLabel, expected }) => ({ caseId, labelGranularity, humanLabel, expected }))),
  };
}
export async function calibrate(record, { set = 'human' } = {}) {
  const data = await calibrationData(set), sdk = await runtime(), scenario = sdk.default;
  for (const item of data.rows) {
    const row = { caseId: item.caseId, set: item.set, labelGranularity: item.labelGranularity, ...(item.humanLabel ? { humanLabel: item.humanLabel } : { expected: item.expected }), baselineSha256: data.sourceSha256 ?? null, executionStatus: 'running', perCriterionVerdict: [], roleInvocations: [], roleErrors: [] };
    try {
      const judge = createJudge(sdk, { model: await judgeModel(), criteria: item.criteria, includeTraces: false }, { invoke: await measuredInvoke('judge', invocation => row.roleInvocations.push(invocation)), collectDiagnostic: event => row.roleErrors.push(event), additionalContext: '参考背景事实，仅用于评价当前回答。\n' + item.referenceFacts });
      const result = await scenario.run({ name: `calibration-${item.set}-${item.number}`, description: '评价用户问题是否得到符合需求的回答。', verbose: false, maxTurns: 4, agents: [{ name: 'RecordedAssistant', role: sdk.AgentRole.AGENT, async call() { return item.response; } }, { name: 'ScriptedUser', role: sdk.AgentRole.USER, call() { throw new Error('Unexpected simulated turn'); } }, judge], script: [scenario.user(item.question), scenario.agent(), scenario.judge()] });
      row.rawJudgeVerdicts = result.criteria ?? [];
      if (result.error && !row.roleErrors.length) row.roleErrors.push({ role: 'judge', diagnostic: diagnosticOf(sanitizeError(result.error)) });
      const parsed = readJudgeVerdicts(item.criteria, row.rawJudgeVerdicts);
      const failed = Boolean(result.error) || row.roleErrors.length > 0;
      row.perCriterionVerdict = failed ? [] : parsed.verdicts;
      row.executionStatus = failed ? 'error' : parsed.complete ? 'completed' : 'judge-incomplete';
      row.judgeLabel = failed || !parsed.complete || row.perCriterionVerdict.some(v => v.status === 'inconclusive') ? 'inconclusive' : result.success ? 'passed' : 'failed';
      const actual = parsed.verdicts.map(verdict => verdict.status);
      row.success = !failed && (item.labelGranularity === 'whole-response' ? row.judgeLabel === item.humanLabel : JSON.stringify(actual) === JSON.stringify(item.expected));
      row.agreement = row.judgeLabel === 'inconclusive' ? null : row.success;
      if (item.expected && !failed) row.criterionAgreement = actual.map((status, index) => status === item.expected[index]);
      if (failed) row.errorCode = 'judge-runtime-error';
    } catch (error) {
      const safe = sanitizeError(error);
      if (!row.roleErrors.length) row.roleErrors.push({ role: 'judge', diagnostic: diagnosticOf(safe) });
      Object.assign(row, { executionStatus: 'error', errorCode: diagnosticOf(error) ? error.code : 'judge-runtime-error', agreement: null, success: false });
    }
    await record(row);
  }
}
