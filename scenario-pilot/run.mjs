import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { definitions, extendedDefinitions, schemaVersion } from './definitions.mjs';
import { sourceIdentity, digest } from '../eval/identity.ts';
import { reserveReport } from '../eval/checkpoint.ts';
import { candidateIdentity, roleIdentity } from './runtime.mjs';
import { calibrationData, calibrationInputs, calibrationSets } from './calibration.mjs';
import { bindCalibration, calibrationIdentity, calibrationPolicy } from './calibration-policy.mjs';

const help = 'Scenario pilot\n  --help | --validate [--extended] | --dry-run [--extended] [--case ID] [--trials 1..3] [--out FILE]\n  --live [--extended] [--case ID] [--trials 1..3] [--simulate] [--calibration FILE --calibration-sha256 HASH] [--out FILE]\n  --calibrate --live [--calibration-set human|development|post-freeze|all] [--out FILE]\nCalibration is scoped exploratory evidence, never a release gate. Offline results prove the synthetic harness only. No QQ transport, real search, or cloud export.\n';
export function argumentsFor(args) {
  const { values } = parseArgs({ args, options: { help: { type: 'boolean' }, validate: { type: 'boolean' }, extended: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, live: { type: 'boolean' }, simulate: { type: 'boolean' }, calibrate: { type: 'boolean' }, 'calibration-set': { type: 'string' }, calibration: { type: 'string' }, 'calibration-sha256': { type: 'string' }, case: { type: 'string' }, trials: { type: 'string', default: '1' }, out: { type: 'string' } } });
  if (!/^[1-3]$/.test(values.trials) || (values.case && ![...definitions, ...extendedDefinitions].some(item => item.id === values.case)) || (values.live && values['dry-run']) || (values.simulate && (!values.live || values.calibrate)) || (values.calibrate && !values.live) || (values['calibration-set'] && (!values.calibrate || !calibrationSets.includes(values['calibration-set']))) || (Boolean(values.calibration) !== Boolean(values['calibration-sha256'])) || (values.calibration && (!values.live || values.calibrate || !/^[a-f0-9]{64}$/.test(values['calibration-sha256'])))) throw new Error('invalid-arguments');
  return values;
}
export async function main(args = process.argv.slice(2)) {
  const options = argumentsFor(args);
  if (options.help || (!options.live && !options['dry-run'] && !options.validate)) { process.stdout.write(help); return; }
  const available = options.extended || options.case ? [...definitions, ...extendedDefinitions] : definitions;
  if (options.validate) { process.stdout.write(JSON.stringify({ schemaVersion, status: 'valid', cases: available.map(item => item.id) }) + '\n'); return; }
  const selected = available.filter(item => !options.case || item.id === options.case);
  const set = options['calibration-set'] ?? 'human';
  const before = sourceIdentity();
  const calibrationSet = options.calibrate ? await calibrationData(set) : null;
  const roles = {
    candidate: options.calibrate ? null : options.live ? candidateIdentity() : { mode: 'fixture', model: 'synthetic-offline', provider: 'fixture', api: null, endpointFingerprint: null, settings: {}, taskChoice: 'synthetic-ready-only' },
    judge: options.live ? roleIdentity('judge') : null,
    simulator: options.simulate && selected.some(item => item.id === 'clarification') ? roleIdentity('simulator') : null,
  };
  const inputs = options.calibrate ? calibrationInputs(calibrationSet) : {
    taskHash: digest(selected.map(({ id, messages, goal }) => ({ id, messages, goal }))),
    rubricHash: digest(selected.map(({ id, criteria }) => ({ id, criteria }))),
    fixtureHash: digest(selected.map(({ criteria: _criteria, messages: _messages, goal: _goal, ...fixture }) => fixture)),
  };
  const startedAt = new Date().toISOString();
  const report = {
    schemaVersion, mode: options.calibrate ? 'judge-calibration' : options.live ? 'live-model-fixed-tools' : 'synthetic-harness-proof', qualityStatus: 'NOT_EVALUATED', startedAt, rows: [],
    definitions: options.calibrate ? undefined : selected,
    manifest: {
      schemaVersion: 1, runId: randomUUID(), runner: 'scenario', mode: options.calibrate ? 'judge-calibration' : options.live ? 'live-model-fixed-tools' : 'synthetic-harness-proof', startedAt, status: 'running', sourceBefore: before,
      taskHash: inputs.taskHash, rubricHash: inputs.rubricHash, fixtureHash: inputs.fixtureHash,
      selection: { caseIds: options.calibrate ? calibrationSet.rows.map(row => row.caseId) : selected.map(def => def.id), trials: options.calibrate ? 1 : Number(options.trials), simulate: Boolean(options.simulate) }, roles,
      evaluationHash: digest(Object.fromEntries(Object.entries(before.hashes).filter(([path]) => path.startsWith('eval/') || path.startsWith('scenario-pilot/')))),
    },
    sourceIdentity: before.hashes,
    judgeIdentity: roles.judge ? { ...roles.judge, calibrated: false } : null,
    candidateSettings: roles.candidate?.settings ?? null,
    calibration: { state: options.calibrate ? 'running' : 'unbound', releaseGate: false, policy: calibrationPolicy },
  };
  const output = resolve(options.out ?? fileURLToPath(new URL(`../outputs/qqbot-scenario/${report.manifest.runId}.json`, import.meta.url)));
  const file = reserveReport(output);
  const save = async () => file.write(report);
  const finish = () => {
    report.finishedAt = new Date().toISOString();
    const after = sourceIdentity();
    report.sourceIdentityAfter = after.hashes;
    report.sourceChanged = before.digest !== after.digest;
    Object.assign(report.manifest, { finishedAt: report.finishedAt, sourceAfter: after, sourceChanged: report.sourceChanged });
  };
  try {
    await save();
    if (options.calibrate) {
      report.calibration.identity = await calibrationIdentity(set, roles.judge, before.hashes);
      await save();
      const { calibrate } = await import('./calibration.mjs');
      await calibrate(async row => { report.rows.push(row); await save(); process.stderr.write(JSON.stringify({ type: 'scenario-progress', caseId: row.caseId, executionStatus: row.executionStatus }) + '\n'); }, { set });
    } else {
      if (options.calibration) {
        report.calibration = { ...await bindCalibration(options.calibration, options['calibration-sha256'], { judgeIdentity: roles.judge, hashes: before.hashes, caseIds: selected.map(def => def.id) }), releaseGate: false };
        report.judgeIdentity.calibrated = true;
        await save();
      }
      const { runCase } = await import('./pilot.mjs');
      for (const def of selected) for (let trial = 1; trial <= Number(options.trials); trial++) {
        process.stderr.write(JSON.stringify({ type: 'scenario-progress', caseId: def.id, trial, phase: 'start' }) + '\n');
        const row = await runCase(def, { live: options.live, simulate: options.simulate });
        report.rows.push({ ...row, trial }); await save();
        process.stderr.write(JSON.stringify({ type: 'scenario-progress', caseId: def.id, trial, phase: 'finish', executionStatus: row.executionStatus, success: row.success }) + '\n');
      }
    }
    finish();
    report.manifest.status = report.rows.some(row => row.executionStatus !== 'completed') || report.sourceChanged ? 'error' : 'completed';
    if (options.calibrate) report.calibration.state = report.manifest.status === 'completed' && report.rows.every(row => row.agreement === true) ? 'completed' : 'failed';
    if (options.live && !options.calibrate && report.rows.some(row => row.perCriterionVerdict?.length && row.executionStatus === 'completed')) report.qualityStatus = report.judgeIdentity.calibrated ? 'EVALUATED_BY_CALIBRATED_JUDGE' : 'EVALUATED_BY_UNCALIBRATED_JUDGE';
    if (report.sourceChanged) { report.qualityStatus = 'INVALIDATED_SOURCE_CHANGE'; if (report.calibration.state === 'valid') { report.calibration.state = 'invalidated-source-change'; report.judgeIdentity.calibrated = false; } }
    report.summary = { total: report.rows.length, passed: report.rows.filter(row => row.success).length, operationalErrors: report.rows.filter(row => row.executionStatus !== 'completed').length };
    await save(); process.stdout.write(JSON.stringify({ output, ...report.summary }) + '\n');
    if (report.sourceChanged || report.rows.some(row => row.executionStatus !== 'completed')) process.exitCode = 2;
    else if (report.rows.some(row => !row.success)) process.exitCode = 1;
  } catch (error) {
    finish();
    report.manifest.status = 'error';
    report.errorCode = /^calibration-[a-z-]+$/.test(error.code ?? '') ? error.code : 'scenario-runtime-error';
    if (options.calibration) report.calibration = { state: 'invalid', releaseGate: false, errorCode: report.errorCode, policy: calibrationPolicy };
    await save();
    throw error;
  } finally { await file.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { process.stderr.write(JSON.stringify({ errorCode: error.code === 'EEXIST' ? 'output-exists' : /^calibration-[a-z-]+$/.test(error.code ?? '') ? error.code : 'invalid-input-or-runtime' }) + '\n'); process.exitCode = 2; });
