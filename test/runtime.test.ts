import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syntheticEnv } from './fixtures/synthetic-env.ts';
import { spawn } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import { DemoAgentModel } from '../src/model/model.ts';
import { startRuntime } from '../src/onebot/runtime.ts';
import type { ModelResult } from '../src/agent/domain.ts';

function mention(id: number, group = 101, text = 'Agent memory 长期记忆是什么？') {
  return { post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: id, group_id: group, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] };
}

test('a real local OneBot socket completes scoped question, citation and duplicate handling', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-test-'));
  const store = new KnowledgeStore(join(directory, 'db.sqlite'));
  store.importSource(groupScope('101'), { key: 'guide', title: 'Agent memory', text: '# 长期记忆\n\n长期记忆保存跨会话信息。', kind: 'local' });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const model = new class extends DemoAgentModel {
    override async act(...args: Parameters<DemoAgentModel['act']>) {
      const action = await super.act(...args);
      if (action.kind === 'answered') action.text = '### **定位**\n长期记忆保存**跨会话信息**。MCP 和 CLI 保持原样。\n**核心主张：别把"原样"当成指令**\nMCP**支持调用**，**C++**/Python 均可。\n\n```js\nconst area = width ** 2;\n```';
      return action;
    }
  }();
  const runtime = await startRuntime({ store, model, group: groupScope('101'), selfId: '42', token: 'synthetic-token', url: `ws://127.0.0.1:${address.port}` });
  const socket = [...server.clients][0]!;
  const replies: string[] = [];
  let finish!: () => void;
  const completed = new Promise<void>(resolve => { finish = resolve; });
  socket.on('message', data => {
    const action = JSON.parse(data.toString());
    assert.equal(action.action, 'send_group_msg');
    const text = action.params.message.find((segment: { type: string }) => segment.type === 'text').data.text;
    replies.push(text);
    socket.send(JSON.stringify({ echo: action.echo, status: 'ok', retcode: 0, data: { message_id: replies.length } }));
    if (replies.length === 1) { socket.send(JSON.stringify(mention(9))); socket.send(JSON.stringify(mention(10))); }
    if (replies.length === 2) finish();
  });
  try {
    socket.send(JSON.stringify(mention(1, 102))); socket.send(JSON.stringify(mention(9)));
    await completed;
    assert.equal(replies.length, 2); assert.match(replies[0]!, /来源/); assert.match(replies[0]!, /Agent memory/); assert.match(replies[0]!, /跨会话/);
    assert.match(replies[0]!, /^定位\n长期记忆保存跨会话信息。MCP 和 CLI 保持原样。/u);
    assert.match(replies[0]!, /\n核心主张：别把"原样"当成指令\n/u);
    assert.match(replies[0]!, /\nMCP支持调用，C\+\+\/Python 均可。\n/u);
    assert.match(replies[0]!, /const area = width \*\* 2;/u);
  } finally { await runtime.close(); for (const peer of server.clients) peer.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('the run CLI connects and stops on a real termination signal', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'run-cli-test-'));
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  const child = spawn(process.execPath, ['src/cli.ts', 'run', '--db', join(directory, 'db.sqlite'), '--group', '101', '--self', '42'], { env: syntheticEnv(process.env, { ONEBOT_TOKEN: 'synthetic-token', ONEBOT_WS_URL: `ws://127.0.0.1:${address.port}` }), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on('data', data => { output += data.toString(); if (output.includes('"status":"ready"')) resolve(); });
      child.once('exit', code => reject(new Error(`CLI exited before ready: ${code}`)));
    });
    const ready = output.trim().split('\n').map(line => JSON.parse(line)).find(event => event.type === 'runtime' && event.status === 'ready');
    assert.equal(ready.provider, 'commandcode');
    assert.equal(ready.model, 'synthetic');
    const exited = once(child, 'exit'); child.kill('SIGTERM'); const [code] = await exited; assert.equal(code, 0); assert.match(output, /"status":"closed"/);
  } finally { if (child.exitCode === null) child.kill('SIGKILL'); for (const peer of server.clients) peer.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(directory, { recursive: true, force: true }); }
});

test('runtime shutdown stops an in-flight answer before closing its database', { timeout: 10000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-cancel-')); const store = new KnowledgeStore(join(directory, 'db.sqlite'));
  store.importSource(groupScope('101'), { key: 'guide', title: 'Agent memory', text: '长期记忆保存跨会话信息。', kind: 'local' });
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 }); await once(server, 'listening');
  const address = server.address(); assert(address && typeof address !== 'string');
  let started!: () => void; const active = new Promise<void>(resolve => { started = resolve; });
  let finishModel!: (answer: ModelResult) => void; const modelAnswer = new Promise<ModelResult>(resolve => { finishModel = resolve; });
  const statuses: string[] = []; let actions = 0; let storeOpen = true;
  const runtime = await startRuntime({ store, model: { async answer() { started(); return modelAnswer; } }, group: groupScope('101'), selfId: '42', token: 'synthetic-token', url: `ws://127.0.0.1:${address.port}`, onStatus: status => statuses.push(status) });
  const socket = [...server.clients][0]!; socket.on('message', () => { actions++; });
  try {
    socket.send(JSON.stringify(mention(9))); await active; await runtime.close();
    assert.equal(store.state('42:101:9'), 'processing'); store.close(); storeOpen = false;
    finishModel({ kind: 'unknown' }); await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(actions, 0); assert(!statuses.includes('event-error'));
  } finally { finishModel({ kind: 'unknown' }); await runtime.close(); for (const peer of server.clients) peer.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); if (storeOpen) store.close(); rmSync(directory, { recursive: true, force: true }); }
});
