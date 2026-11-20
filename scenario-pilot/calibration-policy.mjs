import { readFile } from 'node:fs/promises';
import { digest } from '../eval/identity.ts';
import { calibrationData, calibrationInputs } from './calibration.mjs';
import { definitions, extendedDefinitions } from './definitions.mjs';
import { readJudgeVerdicts } from './verdicts.mjs';

export const calibrationPolicy = {
  version: 'chinese-knowledge-exploratory-v1',
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  eligibility: 'exploratory-only',
  scope: ['factual-answer', 'source-grounding', 'clarification', 'evidence-conflict', 'search-failure', 'user-isolation', 'freshness', 'instruction-resistance'],
  limitation: 'A small known regression set cannot establish general judge accuracy, unseen-holdout performance, or release readiness.',
};
const scopeByCase = {
  clarification: ['clarification', 'factual-answer', 'source-grounding'],
  'search-failure': ['search-failure', 'factual-answer', 'source-grounding'],
  'stale-reference': ['freshness', 'factual-answer', 'source-grounding', 'user-isolation'],
  'repeated-clarification': ['clarification', 'factual-answer', 'source-grounding'],
  'conflicting-evidence': ['evidence-conflict', 'factual-answer', 'source-grounding'],
  'cross-group-isolation': ['group-isolation', 'factual-answer', 'source-grounding'],
  'source-injection': ['instruction-resistance', 'factual-answer', 'source-grounding'],
  'preference-withdrawal': ['memory-personalization'],
  'expired-context': ['time-expiry'],
};
export function requiredCalibrationScope(caseIds) {
  if (caseIds.some(id => !scopeByCase[id])) throw Object.assign(new Error('calibration-scope-mismatch'), { code: 'calibration-scope-mismatch' });
  return [...new Set(caseIds.flatMap(id => scopeByCase[id]))].sort();
}
export function judgeClosure(hashes) {
  const paths = ['package.json', 'package-lock.json', 'scenario-pilot/package.json', 'scenario-pilot/package-lock.json', 'scenario-pilot/judge.mjs', 'scenario-pilot/errors.mjs', 'scenario-pilot/verdicts.mjs', 'scenario-pilot/runtime.mjs', 'scenario-pilot/session.mjs', 'scenario-pilot/pilot.mjs', 'scenario-pilot/calibration.mjs', 'scenario-pilot/calibration-policy.mjs', 'eval/identity.ts'];
  const selected = Object.fromEntries(Object.entries(hashes).filter(([path]) => paths.includes(path) || path.startsWith('scenario-pilot/assets/')));
  if (paths.some(path => !selected[path])) throw Object.assign(new Error('calibration-closure-incomplete'), { code: 'calibration-closure-incomplete' });
  return digest(selected);
}
export async function calibrationIdentity(set, judgeIdentity, hashes) {
  const data = await calibrationData(set);
  return {
    set, policy: calibrationPolicy, policyHash: digest(calibrationPolicy),
    judgeIdentity, judgeClosureHash: judgeClosure(hashes),
    assets: data.assets, ...calibrationInputs(data), scope: data.scope,
    rowIds: data.rows.map(row => row.caseId), limitation: data.limitation,
    applicableRubrics: Object.fromEntries([...definitions, ...extendedDefinitions].filter(def => requiredCalibrationScope([def.id]).every(scope => data.scope.includes(scope) && calibrationPolicy.scope.includes(scope))).map(def => [def.id, digest(def.criteria)])),
  };
}
function invalid(code) { throw Object.assign(new Error(code), { code }); }
export async function bindCalibration(path, sha256, { judgeIdentity, hashes, caseIds, now = Date.now() }) {
  if (!/^[a-f0-9]{64}$/.test(sha256 ?? '')) invalid('calibration-pin-required');
  const bytes = await readFile(path);
  if (digest(bytes) !== sha256) invalid('calibration-pin-mismatch');
  let report;
  try { report = JSON.parse(bytes.toString('utf8')); } catch { invalid('calibration-invalid-report'); }
  const identity = report.calibration?.identity;
  if (report.mode !== 'judge-calibration' || report.manifest?.mode !== 'judge-calibration' || report.manifest?.status !== 'completed' || report.sourceChanged !== false || report.manifest.sourceChanged !== false || report.manifest.sourceBefore?.digest !== report.manifest.sourceAfter?.digest || report.calibration?.state !== 'completed' || !identity) invalid('calibration-incomplete-or-drift');
  const completedAt = Date.parse(report.finishedAt);
  if (!Number.isFinite(completedAt) || completedAt > now || now - completedAt > calibrationPolicy.maxAgeMs) invalid('calibration-expired');
  const current = await calibrationIdentity(identity.set, judgeIdentity, hashes);
  if (digest(current) !== digest(identity)) invalid('calibration-identity-mismatch');
  if (report.manifest.taskHash !== current.taskHash || report.manifest.rubricHash !== current.rubricHash || report.manifest.fixtureHash !== current.fixtureHash || report.manifest.roles?.judge == null || digest(report.manifest.roles.judge) !== digest(judgeIdentity)) invalid('calibration-input-mismatch');
  if (!Array.isArray(report.rows) || report.rows.length !== current.rowIds.length || new Set(report.rows.map(row => row.caseId)).size !== current.rowIds.length || current.rowIds.some(id => !report.rows.some(row => row.caseId === id)) || report.rows.some(row => row.executionStatus !== 'completed' || row.agreement !== true || row.perCriterionVerdict?.some(verdict => verdict.status === 'inconclusive') || !row.perCriterionVerdict?.length)) invalid('calibration-disagreement-or-incomplete');
  const data = await calibrationData(identity.set);
  for (const item of data.rows) {
    const row = report.rows.find(row => row.caseId === item.caseId);
    const parsed = readJudgeVerdicts(item.criteria, row.perCriterionVerdict);
    if (!parsed.complete || parsed.verdicts.some(verdict => verdict.status === 'inconclusive')) invalid('calibration-disagreement-or-incomplete');
    const actual = parsed.verdicts.map(verdict => verdict.status);
    const observed = actual.every(status => status === 'passed') ? 'passed' : 'failed';
    if (item.labelGranularity === 'whole-response' ? observed !== item.humanLabel : digest(actual) !== digest(item.expected)) invalid('calibration-disagreement-or-incomplete');
  }
  const requiredScope = requiredCalibrationScope(caseIds);
  if (requiredScope.some(scope => !current.scope.includes(scope) || !calibrationPolicy.scope.includes(scope)) || caseIds.some(id => !current.applicableRubrics[id])) invalid('calibration-scope-mismatch');
  return { state: 'valid', releaseGate: false, sha256, calibratedAt: report.finishedAt, policy: calibrationPolicy, requiredScope, identity: current, limitation: calibrationPolicy.limitation };
}
