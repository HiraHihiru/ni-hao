import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from '../session.mjs';
import { syntheticEnv } from '../../test/fixtures/synthetic-env.ts';

test('actual Scenario worker records one resolver invocation and preserves resolver errors', async () => {
  for (const fail of [false, true]) {
    const env = syntheticEnv(process.env, { QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_BASE_URL: 'https://scenario-task-choice.invalid', QQBOT_TEST_RESOLVER_FAILURE: String(fail) });
    const session = new Session({ env, offline: true, worker: new URL('../../test/fixtures/scenario-task-choice-worker.mjs', import.meta.url) });
    try {
      const start = await session.start('stale-reference', 'live');
      assert.equal(start.taskChoice, 'required-after-valid-answer-v1');
      const turn = await session.turn('不联网。青枫标准版允许几个并发任务？');
      const calls = turn.modelCalls.filter(call => call.method === 'resolve-task');
      assert.equal(calls.length, 1, JSON.stringify(turn));
      const call = calls[0];
      assert.equal(Object.keys(call.input).sort().join(','), 'conversation,evidence,localQuestion');
      assert(call.input.evidence.length);
      assert(call.durationMs >= 0);
      if (fail) { assert(call.failure); assert.equal(turn.executionStatus, 'failed'); assert(!turn.reply.includes('3个并发任务')); assert(!JSON.stringify(turn).includes('PRIVATE_RESOLVER_ERROR')); }
      else { assert.deepEqual(call.result, { kind: 'ready' }); assert.equal(turn.executionStatus, 'replied'); assert(turn.reply.includes('3个并发任务')); assert.equal(turn.usage.length, 3); }
    } finally { assert.equal((await session.close()).success, true); }
  }
});
