import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NoOutputGeneratedError } from 'ai';
import { ChatGPTError } from '@siwc/local';
import { ChatGPTPlanModel } from '../src/chatgpt-provider.ts';
import { Assistant } from '../src/assistant.ts';
import { diagnose } from '../src/diagnostics.ts';
import { ModelFailureError, failureReply, sanitizeFailure } from '../src/model-failure.ts';
import { KnowledgeStore } from '../src/store.ts';
import { groupScope } from '../src/domain.ts';

const event = (id = 1) => ({ post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: id, group_id: 101,
  message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: '模型失败测试' } }] });

test('known ChatGPTError instances keep only a bounded HTTP status', async () => {
  const model = new ChatGPTPlanModel({ async streamResponse() {
    throw new ChatGPTError('subscription_sharing_usage_limit_exceeded', 'Bearer SECRET_CANARY', false, 429, { requestId: 'PRIVATE_REQUEST_ID' });
  } });
  await assert.rejects(model.answer('问题', []), error => error instanceof ModelFailureError
    && error.failure.kind === 'request' && error.failure.code === 'http' && error.failure.httpStatus === 429
    && !JSON.stringify(error).includes('SECRET_CANARY') && !JSON.stringify(error).includes('PRIVATE_REQUEST_ID'));
});

test('forged provider error properties are not trusted', async () => {
  const model = new ChatGPTPlanModel({ async streamResponse() {
    throw { name: 'ChatGPTError', code: 'rate_limit_exceeded', status: 429, message: 'SECRET_CANARY', cause: 'PRIVATE_PROMPT' };
  } });
  await assert.rejects(model.answer('问题', []), error => error instanceof ModelFailureError
    && error.failure.kind === 'request' && error.failure.code === 'request-failed'
    && !JSON.stringify(error).includes('SECRET_CANARY') && !JSON.stringify(error).includes('PRIVATE_PROMPT'));
});

test('known SDK codes map to finite application categories without provider details', async () => {
  for (const [providerCode, expected] of [
    ['sign_in_required', 'authorization'], ['invalid_refresh_token', 'authorization'],
    ['subscription_sharing_usage_limit_exceeded', 'usage-limit'], ['storage_busy', 'connection-busy'],
    ['refresh_not_ready', 'connection-busy'], ['network_error', 'network'], ['stream_interrupted', 'stream'],
    ['SECRET_CANARY', 'request-failed'],
  ]) {
    const model = new ChatGPTPlanModel({ async streamResponse() { throw new ChatGPTError(providerCode!, 'SECRET_CANARY', false, undefined, { requestId: 'PRIVATE_REQUEST_ID' }); } });
    await assert.rejects(model.answer('问题', []), error => error instanceof ModelFailureError
      && error.failure.kind === 'request' && error.failure.code === expected
      && !JSON.stringify(error).includes('SECRET_CANARY') && !JSON.stringify(error).includes('PRIVATE_REQUEST_ID'));
  }
  assert.match(failureReply({ kind: 'request', code: 'http', httpStatus: 429 }), /请求受限/);
  assert.doesNotMatch(failureReply({ kind: 'request', code: 'http', httpStatus: 429 }), /限流|额度|用量/);
  for (const httpStatus of [401, 403]) assert.match(failureReply({ kind: 'request', code: 'http', httpStatus }), /授权/);
});

test('failure sanitizer rebuilds allowed fields and rejects invalid combinations', () => {
  assert.deepEqual(sanitizeFailure({ kind: 'request', code: 'http', httpStatus: 429, message: 'SECRET_CANARY', cause: {} }), { kind: 'request', code: 'http', httpStatus: 429 });
  for (const value of [{ kind: 'request', code: 'http', httpStatus: '429' }, { kind: 'request', code: 'http', httpStatus: 200 }, { kind: 'format', code: 'SECRET_CANARY' }]) assert.equal(sanitizeFailure(value), undefined);
});

test('missing SDK output is an invalid format action and a typed answer failure', async () => {
  const model = new ChatGPTPlanModel({ async streamResponse() {
    throw new NoOutputGeneratedError({ message: 'SECRET_CANARY' });
  } });
  assert.deepEqual(await model.act('问题', [], 1, { toolsUsed: [] }), { kind: 'invalid', failure: { kind: 'format', code: 'no-output' } });
  await assert.rejects(model.answer('问题', []), error => error instanceof ModelFailureError
    && error.failure.kind === 'format' && error.failure.code === 'no-output' && !JSON.stringify(error).includes('SECRET_CANARY'));
});

test('hostile provider exceptions never enter replies, traces, storage, or diagnosis', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-model-failure-'));
  const database = join(directory, 'knowledge.sqlite');
  const store = new KnowledgeStore(database);
  const group = groupScope('101');
  try {
    const model = new ChatGPTPlanModel({ async streamResponse() {
      throw { name: 'ChatGPTError', code: 'rate_limit_exceeded', status: 429, message: 'Bearer SECRET_CANARY', cause: 'PRIVATE_PROMPT' };
    } });
    const replies: string[] = [];
    const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', transport: { async send(_q, text) { replies.push(text); return { kind: 'confirmed', messageId: '1' }; } } });
    await app.handle(event());
    const stored = JSON.stringify(store.diagnostics(group, '1'));
    const diagnosis = JSON.stringify(diagnose(database, '101', '1'));
    for (const value of [replies.join('\n'), stored, diagnosis]) {
      assert.doesNotMatch(value, /SECRET_CANARY|PRIVATE_PROMPT|rate_limit_exceeded/);
    }
    assert.match(replies[0]!, /模型请求未完成/);
    assert.match(stored, /request-failed/);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('supplement deadlines identify the actual stage and do not call it a model timeout', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-supplement-timeout-'));
  const store = new KnowledgeStore(join(directory, 'knowledge.sqlite'));
  const group = groupScope('101');
  let reply = '';
  try {
    const app = new Assistant({ store, groups: new Set([group]), selfId: '42', turnTimeoutMs: 30,
      model: { async answer() { return { kind: 'unknown' }; } },
      supplement: { async retrieve(_q, _query, signal) {
        return new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('SECRET_CANARY')), { once: true }));
      } },
      transport: { async send(_q, text) { reply = text; return { kind: 'confirmed', messageId: 'ok' }; } },
    });
    const keepAlive = setTimeout(() => {}, 200);
    try { await app.handle(event()); } finally { clearTimeout(keepAlive); }
    assert.match(reply, /公开检索超时/);
    assert.doesNotMatch(reply, /模型|SECRET_CANARY/);
    assert(store.diagnostics(group, '1')?.some(stage => stage.stage === 'supplement' && stage.failure?.kind === 'request' && stage.failure.code === 'timeout'));
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('legacy diagnostics stay readable and malformed failure metadata drops only the detail', () => {
  const directory = mkdtempSync(join(tmpdir(), 'qqbot-legacy-diagnostics-'));
  const database = join(directory, 'legacy.sqlite');
  const db = new DatabaseSync(database);
  db.exec("CREATE TABLE messages(key TEXT PRIMARY KEY,scope TEXT NOT NULL,message_id TEXT NOT NULL,question TEXT NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 1); CREATE TABLE message_diagnostics(message_key TEXT NOT NULL REFERENCES messages(key) ON DELETE CASCADE,sequence INTEGER NOT NULL,stage TEXT NOT NULL,result TEXT NOT NULL,duration_ms INTEGER NOT NULL,evidence_ids TEXT NOT NULL,error_category TEXT,recorded_at INTEGER NOT NULL,PRIMARY KEY(message_key,sequence)); INSERT INTO messages VALUES('42:101:1','101','1','旧问题','sent',1); INSERT INTO message_diagnostics VALUES('42:101:1',1,'model','failed',1,'[]','model',1); INSERT INTO message_diagnostics VALUES('42:101:1',2,'send','confirmed',1,'[]',NULL,2);");
  db.close();
  const group = groupScope('101');
  try {
    const before = readFileSync(database);
    const filesBefore = readdirSync(directory);
    const readonly = new KnowledgeStore(database, { readonly: true });
    const old = readonly.diagnostics(group, '1');
    readonly.close();
    assert.equal(old?.length, 2);
    assert.equal(old?.[0]?.failure, undefined);
    assert.deepEqual(readFileSync(database), before);
    assert.deepEqual(readdirSync(directory), filesBefore);

    const migrated = new KnowledgeStore(database);
    migrated.close();
    const check = new DatabaseSync(database, { readOnly: true });
    assert(check.prepare('PRAGMA table_info(message_diagnostics)').all().some(row => row.name === 'failure_json'));
    check.close();
    const migratedAgain = new KnowledgeStore(database);
    migratedAgain.close();
    const checkAgain = new DatabaseSync(database, { readOnly: true });
    assert(checkAgain.prepare('PRAGMA table_info(message_diagnostics)').all().filter(row => row.name === 'failure_json').length === 1);
    checkAgain.close();

    const raw = new DatabaseSync(database);
    raw.prepare('UPDATE message_diagnostics SET failure_json=? WHERE sequence=1').run('{malformed');
    raw.close();
    const reopened = new KnowledgeStore(database, { readonly: true });
    const preserved = reopened.diagnostics(group, '1');
    reopened.close();
    assert.equal(preserved?.length, 2);
    assert.equal(preserved?.[0]?.failure, undefined);
    assert.equal(preserved?.[1]?.result, 'confirmed');
    const injected = new DatabaseSync(database);
    injected.prepare('UPDATE message_diagnostics SET failure_json=? WHERE sequence=1').run(JSON.stringify({ kind: 'request', code: 'http', httpStatus: 429, message: 'SECRET_CANARY', requestId: 'PRIVATE_REQUEST_ID' }));
    injected.close();
    const sanitized = new KnowledgeStore(database, { readonly: true });
    assert.deepEqual(sanitized.diagnostics(group, '1')?.[0]?.failure, { kind: 'request', code: 'http', httpStatus: 429 });
    assert.doesNotMatch(JSON.stringify(sanitized.diagnostics(group, '1')), /SECRET_CANARY|PRIVATE_REQUEST_ID/);
    sanitized.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
