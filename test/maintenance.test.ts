import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { MessageState } from '../src/agent/domain.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const maintenance = join(root, 'src', 'ops', 'maintenance.ts');

function run(args: string[], cwd = root) {
  return spawnSync(process.execPath, [maintenance, ...args], { cwd, encoding: 'utf8', timeout: 20000 });
}

async function waitForFile(filename: string, timeoutMs: number, stopped: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filename)) {
    if (stopped()) throw new Error(`Process stopped before creating ${filename}`);
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${filename}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function addMessage(store: KnowledgeStore, key: string, messageId: string, state: MessageState): void {
  const question = { key, group: groupScope('101'), messageId, text: '合成问题内容' };
  assert(store.claim(question));
  if (state === 'processing') return;
  assert(store.transition(key, 'processing', 'sending'));
  if (state === 'sending') return;
  assert(store.transition(key, 'sending', state));
}

function seed(store: KnowledgeStore) {
  const first = store.importSource(groupScope('101'), {
    key: 'agent-memory',
    title: 'Agent memory',
    text: '# Memory\n\n长期记忆保存跨会话信息。\n\n## Retention\n\n短期上下文用于当前会话。',
    kind: 'local',
  });
  const second = store.importSource(groupScope('101'), {
    key: 'citations',
    title: 'Citations',
    text: '# Sources\n\n引用列出实际使用的证据。',
    kind: 'local',
  });
  addMessage(store, '42:101:1', '1', 'processing');
  addMessage(store, '42:101:2', '2', 'sending');
  addMessage(store, '42:101:3', '3', 'sent');
  addMessage(store, '42:101:4', '4', 'uncertain');
  addMessage(store, '42:101:5', '5', 'failed');
  return { sources: 2, chunks: first.chunks + second.chunks, messages: 5 };
}

function expectedInspection(counts: { sources: number; chunks: number; messages: number }) {
  return {
    integrity: 'ok' as const,
    sources: counts.sources,
    chunks: counts.chunks,
    messages: counts.messages,
    states: { processing: 1, sending: 1, sent: 1, uncertain: 1, failed: 1 },
  };
}

function readContents(filename: string) {
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 5000 });
  try {
    const chunks = db.prepare('SELECT s.title AS title, c.text AS text FROM chunks c JOIN sources s ON s.id = c.source_id ORDER BY s.title, c.id').all()
      .map(row => [String(row.title), String(row.text)]);
    const messages = db.prepare('SELECT question, state FROM messages ORDER BY key').all()
      .map(row => [String(row.question), String(row.state)]);
    return {
      quick: db.prepare('PRAGMA quick_check').all().map(row => Object.values(row)[0]),
      foreignKeys: db.prepare('PRAGMA foreign_key_check').all().length,
      chunks,
      messages,
    };
  } finally {
    db.close();
  }
}

test('inspect reports only integrity, counts and message states from a live WAL database', () => {
  const directory = mkdtempSync(join(tmpdir(), 'maintenance-inspect-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const counts = seed(store);
    const wal = new DatabaseSync(database, { readOnly: true });
    try { assert.equal(wal.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal'); } finally { wal.close(); }
    const result = run(['inspect', '--db', database]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expectedInspection(counts));
    assert(!result.stdout.includes('长期记忆'));
    assert(!result.stdout.includes('合成问题内容'));

    const missing = join(directory, 'missing.sqlite');
    const missingResult = run(['inspect', '--db', missing]);
    assert.notEqual(missingResult.status, 0);
    assert.equal(existsSync(missing), false);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('backup publishes a verified snapshot and refuses to overwrite an existing destination', () => {
  const directory = mkdtempSync(join(tmpdir(), 'maintenance-backup-'));
  const database = join(directory, 'knowledge.sqlite');
  const output = join(directory, 'backup.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const counts = seed(store);
    const sourceBytes = readFileSync(database);
    const sourceRows = readContents(database);

    const result = run(['backup', '--db', database, '--out', output]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { kind: 'created', integrity: 'ok', ...counts });
    assert(!result.stdout.includes('长期记忆'));
    assert(!result.stdout.includes('合成问题内容'));
    assert.deepEqual(readFileSync(database), sourceBytes);
    assert.equal(readdirSync(directory).filter(name => name.startsWith('.qqbot-backup-')).length, 0);

    const snapshot = readContents(output);
    assert.deepEqual(snapshot.quick, ['ok']);
    assert.equal(snapshot.foreignKeys, 0);
    assert.deepEqual(snapshot.chunks, [
      ['Agent memory', '长期记忆保存跨会话信息。'],
      ['Agent memory', '短期上下文用于当前会话。'],
      ['Citations', '引用列出实际使用的证据。'],
    ]);
    assert.deepEqual(snapshot.messages, [
      ['合成问题内容', 'processing'],
      ['合成问题内容', 'sending'],
      ['合成问题内容', 'sent'],
      ['合成问题内容', 'uncertain'],
      ['合成问题内容', 'failed'],
    ]);
    assert.deepEqual(snapshot.chunks, sourceRows.chunks);
    assert.deepEqual(snapshot.messages, sourceRows.messages);

    const verified = run(['verify', '--db', output]);
    assert.equal(verified.status, 0, verified.stderr);
    assert.deepEqual(JSON.parse(verified.stdout), expectedInspection(counts));
    assert(!verified.stdout.includes('长期记忆'));

    const destinationBytes = readFileSync(output);
    const overwrite = run(['backup', '--db', database, '--out', output]);
    assert.notEqual(overwrite.status, 0);
    assert.match(overwrite.stderr, /already exists/i);
    assert.deepEqual(readFileSync(output), destinationBytes);
    assert.deepEqual(readFileSync(database), sourceBytes);
    assert.deepEqual(readContents(database), sourceRows);
    assert.equal(readdirSync(directory).filter(name => name.startsWith('.qqbot-backup-')).length, 0);

    const samePath = run(['backup', '--db', database, '--out', database]);
    assert.notEqual(samePath.status, 0);
    assert.deepEqual(readFileSync(database), sourceBytes);
    assert.equal(readdirSync(directory).filter(name => name.startsWith('.qqbot-backup-')).length, 0);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('backup and verify reject missing, corrupt and non-application databases without creating files', () => {
  const directory = mkdtempSync(join(tmpdir(), 'maintenance-invalid-'));
  try {
    const missing = join(directory, 'missing.sqlite');
    const output = join(directory, 'new.sqlite');
    const missingBackup = run(['backup', '--db', missing, '--out', output]);
    assert.notEqual(missingBackup.status, 0);
    assert.equal(existsSync(missing), false);
    assert.equal(existsSync(output), false);

    const missingVerify = run(['verify', '--db', join(directory, 'absent.sqlite')]);
    assert.notEqual(missingVerify.status, 0);
    assert.equal(existsSync(join(directory, 'absent.sqlite')), false);

    const corrupt = join(directory, 'corrupt.sqlite');
    writeFileSync(corrupt, 'not a sqlite database');
    assert.notEqual(run(['verify', '--db', corrupt]).status, 0);
    const corruptOutput = join(directory, 'corrupt-backup.sqlite');
    const corruptBackup = run(['backup', '--db', corrupt, '--out', corruptOutput]);
    assert.notEqual(corruptBackup.status, 0);
    assert.equal(existsSync(corruptOutput), false);

    const other = join(directory, 'other.sqlite');
    const db = new DatabaseSync(other);
    db.exec('CREATE TABLE unrelated(value TEXT)');
    db.close();
    const otherResult = run(['verify', '--db', other]);
    assert.notEqual(otherResult.status, 0);
    assert.match(otherResult.stderr, /sources|database/i);
    const otherOutput = join(directory, 'other-backup.sqlite');
    const otherBackup = run(['backup', '--db', other, '--out', otherOutput]);
    assert.notEqual(otherBackup.status, 0);
    assert.equal(existsSync(otherOutput), false);
    assert.equal(readdirSync(directory).filter(name => name.startsWith('.qqbot-backup-')).length, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('backup reports a published snapshot when temporary cleanup fails', () => {
  const directory = mkdtempSync(join(tmpdir(), 'maintenance-cleanup-'));
  const database = join(directory, 'knowledge.sqlite');
  const output = join(directory, 'backup.sqlite');
  const preload = join(directory, 'deny-unlink.mjs');
  const store = new KnowledgeStore(database);
  try {
    seed(store);
    const sourceBytes = readFileSync(database);
    writeFileSync(preload, [
      "import { createRequire, syncBuiltinESMExports } from 'node:module';",
      'const require = createRequire(import.meta.url);',
      "const fs = require('node:fs');",
      'const deny = process.env.QQBOT_TEST_DENY_UNLINK;',
      'const realUnlink = fs.unlinkSync;',
      'fs.unlinkSync = function (path) {',
      '  if (String(path).startsWith(deny)) {',
      "    const error = new Error(\"EACCES: permission denied, unlink '\" + path + \"'\");",
      "    error.code = 'EACCES';",
      '    throw error;',
      '  }',
      '  return realUnlink(path);',
      '};',
      'syncBuiltinESMExports();',
      '',
    ].join('\n'));

    const result = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, maintenance, 'backup', '--db', database, '--out', output], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20000,
      env: { ...process.env, QQBOT_TEST_DENY_UNLINK: join(directory, '.qqbot-backup-') },
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /published/i);
    assert.match(result.stderr, /EACCES|permission denied/i);
    assert(result.stderr.includes(output));
    assert.match(result.stderr, /\.qqbot-backup-/);
    assert(!result.stdout.includes('"kind":"created"'));

    assert.equal(existsSync(output), true);
    assert.deepEqual(readFileSync(database), sourceBytes);
    assert(readdirSync(directory).filter(name => name.startsWith('.qqbot-backup-')).length >= 1);
    const verified = run(['verify', '--db', output]);
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(JSON.parse(verified.stdout).integrity, 'ok');
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('concurrent backups to one destination publish exactly one snapshot', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'maintenance-race-'));
  const database = join(directory, 'knowledge.sqlite');
  const output = join(directory, 'shared.sqlite');
  const store = new KnowledgeStore(database);
  try {
    const counts = seed(store);
    const sourceBytes = readFileSync(database);
    const launch = () => new Promise<{ status: number | null; stderr: string }>(resolve => {
      const child = spawn(process.execPath, [maintenance, 'backup', '--db', database, '--out', output], { cwd: root });
      let stderr = '';
      child.stderr.on('data', value => { stderr += String(value); });
      child.on('close', status => resolve({ status, stderr }));
    });
    const results = await Promise.all([launch(), launch()]);
    const succeeded = results.filter(result => result.status === 0);
    const refused = results.filter(result => result.status !== 0);
    assert.equal(succeeded.length, 1, results.map(result => result.stderr).join('\n'));
    assert.equal(refused.length, 1);
    assert.match(refused[0]!.stderr, /already exists/i);
    assert.deepEqual(JSON.parse(run(['verify', '--db', output]).stdout), expectedInspection(counts));
    assert.deepEqual(readFileSync(database), sourceBytes);
    assert.equal(readdirSync(directory).filter(name => name.startsWith('.qqbot-backup-')).length, 0);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a successful write lands while the native backup is paused mid-copy', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'maintenance-live-'));
  const database = join(directory, 'knowledge.sqlite');
  const output = join(directory, 'live.sqlite');
  const started = join(directory, 'backup-started');
  const release = join(directory, 'backup-release');
  const preload = join(directory, 'pause-backup.mjs');
  const store = new KnowledgeStore(database);
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const counts = seed(store);
    writeFileSync(preload, [
      "import { createRequire, syncBuiltinESMExports } from 'node:module';",
      'const require = createRequire(import.meta.url);',
      "const fs = require('node:fs');",
      "const sqlite = require('node:sqlite');",
      'const realBackup = sqlite.backup;',
      'const started = process.env.QQBOT_TEST_BACKUP_STARTED;',
      'const release = process.env.QQBOT_TEST_BACKUP_RELEASE;',
      'sqlite.backup = function (db, path, options) {',
      '  let paused = false;',
      '  return realBackup(db, path, Object.assign({}, options, {',
      '    rate: 1,',
      '    progress: function (info) {',
      '      if (options && options.progress) options.progress(info);',
      '      if (paused) return;',
      '      paused = true;',
      '      fs.writeFileSync(started, info.totalPages + " " + info.remainingPages);',
      '      const sleeper = new Int32Array(new SharedArrayBuffer(4));',
      '      while (!fs.existsSync(release)) Atomics.wait(sleeper, 0, 0, 10);',
      '    },',
      '  }));',
      '};',
      'syncBuiltinESMExports();',
      '',
    ].join('\n'));

    child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, maintenance, 'backup', '--db', database, '--out', output], {
      cwd: root,
      env: { ...process.env, QQBOT_TEST_BACKUP_STARTED: started, QQBOT_TEST_BACKUP_RELEASE: release },
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', value => { stdout += String(value); });
    child.stderr!.on('data', value => { stderr += String(value); });
    const closed = new Promise<number | null>(resolve => child!.on('close', resolve));

    await waitForFile(started, 15000, () => child!.exitCode !== null || child!.signalCode !== null);
    const progress = readFileSync(started, 'utf8').trim().split(' ').map(Number);
    assert((progress[0] ?? 0) > 0);
    assert((progress[1] ?? 0) > 0, 'the backup still had pages to copy when the write committed');
    const wrote = store.claim({ key: '42:101:during-backup', group: groupScope('101'), messageId: 'during-backup', text: '备份进行中的写入' });
    assert.equal(wrote, true, 'the source accepted a write while the backup was paused');
    writeFileSync(release, 'resume');

    const status = await closed;
    assert.equal(status, 0, stderr);
    const created = JSON.parse(stdout);
    assert.equal(created.kind, 'created');
    assert.equal(created.integrity, 'ok');

    const verified = run(['verify', '--db', output]);
    assert.equal(verified.status, 0, verified.stderr);
    const snapshot = JSON.parse(verified.stdout);
    assert.equal(snapshot.integrity, 'ok');
    assert.equal(snapshot.sources, created.sources);
    assert.equal(snapshot.chunks, created.chunks);
    assert.equal(snapshot.messages, created.messages);
    assert(snapshot.messages >= counts.messages);
    const stateTotal = Object.values(snapshot.states as Record<string, number>).reduce((sum, value) => sum + value, 0);
    assert.equal(stateTotal, snapshot.messages);

    assert.equal(store.claim({ key: '42:101:after-backup', group: groupScope('101'), messageId: 'after', text: '备份后写入' }), true);
    assert.equal(readdirSync(directory).filter(name => name.startsWith('.qqbot-backup-')).length, 0);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise(resolve => child!.once('close', resolve));
    }
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
