import { Session } from './session.mjs';
import { runtime, judgeModel, safeTestingAgent, measuredInvoke } from './runtime.mjs';
import { terminalChecks, acquisitionChecks } from './definitions.mjs';
import { readJudgeVerdicts } from './verdicts.mjs';
import { createJudge } from './judge.mjs';
import { diagnosticOf, sanitizeError } from './errors.mjs';

const sessionCodes = new Set(['worker-closed', 'worker-start-failed', 'worker-output-limit', 'worker-protocol', 'worker-timeout', 'worker-write-failed', 'unknown-scenario', 'missing-live-config', 'protocol-or-execution-error']);

export async function runCase(def, { live = false, simulate = false, badFixture = false, sessionOptions } = {}) {
  const started = performance.now();
  const sdk = await runtime(), scenario = sdk.default;
  const session = new Session({ offline: !live, ...sessionOptions }), turns = [];
  const row = { caseId: def.id, mode: live ? 'live-model-fixed-tools' : 'synthetic-harness-proof', turns, userMessages: [], executionStatus: 'running', perCriterionVerdict: [], roleInvocations: [], roleErrors: [] };
  let configuringRole;
  try {
    row.worker = await session.start(def.id, live ? 'live' : 'fixture', badFixture);
    const candidate = { name: 'QQKnowledgeAssistant', role: sdk.AgentRole.AGENT, async call(input) {
      const message = input.messages.filter(item => item.role === 'user').at(-1);
      const text = typeof message.content === 'string' ? message.content : message.content.filter(part => part.type === 'text').map(part => part.text).join('\n');
      row.userMessages.push({ turn: row.userMessages.length + 1, text, origin: simulate && live && def.id === 'clarification' && row.userMessages.length === 1 ? 'simulated' : 'scripted' });
      const turn = await session.turn(text); turns.push(turn); return turn.reply;
    } };
    const agents = [candidate];
    if (simulate && live && def.id === 'clarification') {
      configuringRole = 'simulator';
      agents.push(await safeTestingAgent(sdk.userSimulatorAgent({ model: await judgeModel('simulator') }), undefined, invocation => row.roleInvocations.push(invocation), event => row.roleErrors.push(event)));
      configuringRole = undefined;
    }
    else agents.push({ name: 'ScriptedUser', role: sdk.AgentRole.USER, call() { throw new Error('Unexpected simulated turn'); } });
    const script = def.messages.flatMap((message, index) => [scenario.user(simulate && live && def.id === 'clarification' && index === 1 ? undefined : message), scenario.agent()]);
    if (live) {
      configuringRole = 'judge';
      const { goal: _goal, criteria: _criteria, ...trustedScene } = def;
      const judge = createJudge(sdk, { model: await judgeModel(), criteria: def.criteria, includeTraces: false }, { invoke: await measuredInvoke('judge', invocation => row.roleInvocations.push(invocation)), collectDiagnostic: event => row.roleErrors.push(event), additionalContext: () => '以下是可信场景条件和应用边界实际取证，仅供裁判判断。\n' + JSON.stringify({ trustedScene, turns }) });
      agents.push(judge); script.push(scenario.judge());
      configuringRole = undefined;
    } else script.push(async (state, executor) => { row.perCriterionVerdict = terminalChecks(def, turns); await (row.perCriterionVerdict.every(item => item.status === 'passed') ? scenario.succeed('固定检查通过。') : scenario.fail('固定检查失败。'))(state, executor); });
    const result = await scenario.run({ name: def.id, description: def.goal, agents, script, maxTurns: def.messages.length * 2 + 2, verbose: false });
    if (result.error && !row.roleErrors.length) row.roleErrors.push({ role: 'unknown', diagnostic: diagnosticOf(sanitizeError(result.error)) });
    let judgmentComplete = true;
    if (live) {
      row.rawJudgeVerdicts = result.criteria ?? [];
      const parsed = readJudgeVerdicts(def.criteria, row.rawJudgeVerdicts);
      row.perCriterionVerdict = row.roleErrors.length ? [] : parsed.verdicts;
      judgmentComplete = parsed.complete && !row.roleErrors.length;
    }
    row.mechanicalChecks = acquisitionChecks(def, turns);
    const executionStatus = result.error || row.roleErrors.length ? 'error' : turns.some(turn => ['failed', 'uncertain'].includes(turn.executionStatus)) ? 'candidate-error' : !judgmentComplete ? 'judge-incomplete' : 'completed';
    const semanticSuccess = result.success && judgmentComplete && row.perCriterionVerdict.every(item => item.status === 'passed');
    Object.assign(row, { executionStatus, judgmentComplete, semanticSuccess, success: executionStatus === 'completed' && semanticSuccess && Object.values(row.mechanicalChecks).every(Boolean), reasoning: result.error ? 'scenario-runtime-error' : result.reasoning });
  } catch (error) {
    if (!row.roleErrors.length && (configuringRole || live)) row.roleErrors.push({ role: configuringRole ?? 'unknown', diagnostic: diagnosticOf(sanitizeError(error, configuringRole ? 'configuration' : 'role-call')) });
    Object.assign(row, { executionStatus: 'error', errorCode: diagnosticOf(error) || sessionCodes.has(error.code) ? error.code : 'scenario-runtime-error', success: false });
  }
  finally { row.cleanup = await session.close(); row.durationMs = performance.now() - started; if (!row.cleanup.success) { row.success = false; if (row.executionStatus === 'completed') row.executionStatus = 'cleanup-error'; } }
  return row;
}
