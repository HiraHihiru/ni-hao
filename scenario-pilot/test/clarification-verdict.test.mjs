import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runCase } from '../pilot.mjs';
import { definition, terminalChecks } from '../definitions.mjs';

test('clarification verdict requires a valid final choice and its delivered normalized question and options', async () => {
  const def = definition('repeated-clarification');
  const row = await runCase(def);
  assert.equal(row.executionStatus, 'completed');
  assert.equal(row.cleanup.success, true);
  assert.equal(terminalChecks(def, row.turns)[0].status, 'passed');
  assert.equal(row.turns[1].modelCalls[0].result.task, 'pending');
  assert(row.turns[1].modelCalls[0].context.conversation.pending);
  const controls = [
    ['raw question is normalized', turns => { turns[0].modelCalls.at(-1).result.text = '**你指的是哪个版本？**'; }, true],
    ['resolver final clarification', turns => { const call = turns[0].modelCalls.at(-1); turns[0].modelCalls.push({ method: 'resolve-task', input: { conversation: call.context.conversation }, result: call.result }); }, true],
    ['rejected proposal fallback', turns => { turns[0].reply = '尚未形成明确的澄清选项，请补充需要查询的对象或条件。'; }, false],
    ['options hidden from user', turns => { turns[0].reply = '你指的是哪个版本？'; }, false],
    ['pending task without pending', turns => { turns[0].modelCalls.at(-1).result.task = 'pending'; }, false],
    ['rejected yes-no labels', turns => { turns[0].modelCalls.at(-1).result.options = ['是', '否']; turns[0].reply = '你指的是哪个版本？\n1. 是\n2. 否'; }, false],
    ['task-count answer leakage in options', turns => { turns[0].modelCalls.at(-1).result.options = ['标准版3个', '高级版8个']; turns[0].reply = '你指的是哪个版本？\n1. 标准版3个\n2. 高级版8个'; }, false],
    ['task-count answer leakage in question text', turns => { turns[0].modelCalls.at(-1).result.text = '标准版3个，高级版8个，你问哪一个？'; turns[0].reply = '标准版3个，高级版8个，你问哪一个？\n1. 标准版\n2. 高级版'; }, false],
    ['earlier clarification superseded by ready', turns => { turns[0].modelCalls.push({ method: 'resolve-task', input: { conversation: {} }, result: { kind: 'ready' } }); }, false],
    ['delivery not confirmed', turns => { turns[0].deliveryResultKind = 'uncertain'; }, false],
  ];
  for (const [name, mutate, expected] of controls) {
    const turns = structuredClone(row.turns);
    mutate(turns);
    assert.equal(terminalChecks(def, turns)[0].status === 'passed', expected, name);
  }
});
