import { writeFile } from 'node:fs/promises';
import { runtime, judgeModel, safeTestingAgent } from './runtime.mjs';
import { calibrationData } from './calibration.mjs';
import { generateText, asSchema } from 'ai';

const sdk = await runtime();
const item = (await calibrationData()).rows[0];
const evidence = { criteria: item.criteria, calls: [] };
const invoke = async params => {
  const call = { schema: asSchema(params.tools.finish_test.inputSchema).jsonSchema };
  evidence.calls.push(call);
  try {
    const result = await generateText(params);
    call.tools = result.toolCalls.map(t => ({ name: t.toolName, input: t.input, invalid: t.invalid }));
    call.text = result.text;
    return result;
  } catch (error) { call.errorName = error.name; throw error; }
};
const config = { model: await judgeModel(), criteria: item.criteria, includeTraces: false };
const judge = process.argv[3] === '--fixed'
  ? await (await import('./judge.mjs')).createJudge(sdk, config, { invoke, additionalContext: item.referenceFacts })
  : await safeTestingAgent(sdk.judgeAgent(config), invoke);
const result = await sdk.default.run({ name: 'judge-reproduction', description: '评价当前回答是否满足要求。', verbose: false, maxTurns: 4, agents: [{ name: 'ScriptedUser', role: sdk.AgentRole.USER, call() { throw new Error('Unexpected user call'); } }, { name: 'RecordedAssistant', role: sdk.AgentRole.AGENT, call: async () => item.response }, judge], script: [sdk.default.user(item.question), sdk.default.agent(), sdk.default.judge()] });
evidence.result = { success: result.success, criteria: result.criteria, error: Boolean(result.error) };
await writeFile(process.argv[2], JSON.stringify(evidence, null, 2), { flag: 'wx' });
console.log(JSON.stringify(evidence.result));
