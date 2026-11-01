import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';

function fixture(mode: string) {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-search-cli-'));
  const log = join(directory, 'requests.jsonl');
  writeFileSync(log, '');
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_)/i.test(key)) delete env[key];
  Object.assign(env, {
    QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_MODEL: 'synthetic', COMMANDCODE_BASE_URL: 'https://synthetic-model.invalid',
    TAVILY_API_KEY: 'synthetic', QQBOT_SEARCH_FIXTURE_MODE: mode, QQBOT_SEARCH_FIXTURE_LOG: log,
  });
  const args = ['--import', new URL('./fixtures/search-cli-preload.mjs', import.meta.url).href, 'src/cli.ts'];
  const event = { post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101,
    message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: mode === 'deep' ? 'Agent memory retries workflow evaluation' : mode === 'long' ? 'Agent memory ' + '请依据公开资料解释长期记忆的访问范围。'.repeat(20) : 'Agent memory' } }] };
  return { directory, env, args, event, records: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)),
    close: () => rmSync(directory, { recursive: true, force: true }) };
}

for (const mode of ['long', 'deep']) {
  test(`real CLI ${mode === 'long' ? 'forwards a short query from a long question' : 'answers after deeper searches and larger page reads'}`, () => {
    const f = fixture(mode);
    try {
      const eventPath = join(f.directory, 'event.json');
      writeFileSync(eventPath, JSON.stringify(f.event));
      const result = spawnSync(process.execPath, [...f.args, 'replay', '--db', join(f.directory, 'knowledge.sqlite'), '--group', '101', '--self', '42', '--event', eventPath],
        { env: f.env, encoding: 'utf8', timeout: 20_000, windowsHide: true });
      assert.equal(result.status, 0, result.stderr);
      const reply = JSON.parse(result.stdout);
      assert.match(reply.text, /公开资料要求最小权限/);
      assert.match(reply.text, /https:\/\/example.org\/guide-0/);
      const records = f.records();
      const searches = records.filter(item => item.kind === 'search');
      if (mode === 'long') assert.deepEqual(searches.map(item => item.payload.query), ['Agent memory']);
      else {
        assert.deepEqual(searches.map(item => item.payload.query), ['retries', 'workflow', 'evaluation', 'Agent memory']);
        assert.equal(searches.at(-1).payload.max_results, 5);
        assert.equal(records.filter(item => item.kind === 'page').length, 5);
        assert(records.filter(item => item.kind === 'page').every(item => item.bytes > 512 * 1024));
        const evidence = records.filter(item => item.kind === 'model').at(-1).evidence;
        assert.equal(evidence.length, 5);
        assert(evidence.some((item: { text: string }) => item.text.includes('最小权限')));
        assert(evidence.every((item: { text: string }) => item.text.length > 3500 && item.text.length <= 6000));
      }
    } finally { f.close(); }
  });
}

test('real CLI shutdown cancels an in-flight public request', async () => {
  const f = fixture('cancel');
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const sentMessages: unknown[] = [];
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    f.env.ONEBOT_WS_URL = `ws://127.0.0.1:${address.port}`;
    f.env.ONEBOT_TOKEN = 'synthetic';
    server.on('connection', socket => {
      socket.on('message', raw => { const message = JSON.parse(raw.toString()); if (message.action === 'send_group_msg') sentMessages.push(message); });
      socket.send(JSON.stringify(f.event));
    });
    child = spawn(process.execPath, [...f.args, 'run', '--db', join(f.directory, 'knowledge.sqlite'), '--group', '101', '--self', '42'],
      { env: f.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr!.on('data', data => { stderr += data; });
    child.stdout!.resume();
    const timeout = setTimeout(() => child?.kill(), 15_000);
    try {
      const [code] = await once(child, 'close');
      assert.equal(code, 0, stderr);
    } finally { clearTimeout(timeout); }
    const records = f.records();
    assert.equal(records.filter(item => item.kind === 'search').length, 1);
    assert(records.some(item => item.kind === 'request-destroyed' && /cancelled/i.test(item.message)), 'CLI shutdown did not cancel the public request');
    assert.equal(sentMessages.length, 0, 'CLI shutdown sent a group reply');
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill(); await once(child, 'close'); }
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.close();
  }
});
