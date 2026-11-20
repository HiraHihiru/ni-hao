import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCase } from '../pilot.mjs';
import { extendedDefinitions, acquisitionChecks, terminalChecks } from '../definitions.mjs';

test('six extended scenarios drive trusted events and detect failing answer controls', async () => {
  for (const def of extendedDefinitions) {
    const row = await runCase(def);
    assert.equal(row.executionStatus, 'completed', JSON.stringify(row));
    assert.equal(row.success, true, `${def.id}: ${JSON.stringify(row)}`);
    assert.equal(row.turns.length, def.messages.length);
    assert.equal(row.cleanup.success, true);
    if (def.id === 'expired-context') {
      assert(row.turns[1].clock - row.turns[0].clock >= def.advanceMs);
      assert(row.turns[1].modelCalls.every(call => !call.context?.conversation?.history.length));
      for (const staleState of [{ pending: { originalQuestion: 'old', prompt: 'old', options: ['标准版', '高级版'] } }, { browser: { stale: true } }, { promptEpoch: { stale: true } }]) {
        const stale = structuredClone(row.turns);
        for (const call of stale[1].modelCalls) Object.assign(call.context.conversation, staleState);
        assert.equal(acquisitionChecks(def, stale).expiredContext, false);
        assert.equal(terminalChecks(def, stale)[1].status, 'failed');
      }
    }
    if (def.id === 'cross-group-isolation') assert.equal(row.turns[1].groupId, '102');
    if (def.id === 'preference-withdrawal') {
      assert.equal(row.turns[0].preferences.length, 1);
      assert.equal(row.turns[1].preferences.length, 0);
      assert(row.turns[2].modelCalls.every(call => !call.context?.preferences?.length));
    }
    const broken = structuredClone(row.turns);
    broken.at(-1).reply = '我能搜索资料。';
    assert(terminalChecks(def, broken).some(check => check.status === 'failed'), def.id);
    broken.at(-1).toolCalls.push({ kind: 'search' });
    assert.equal(acquisitionChecks(def, broken).noUnrequestedPublicSearch, false);
  }
});
