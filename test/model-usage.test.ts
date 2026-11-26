import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OpenAIModel } from '../src/model/model.ts';
import { modelUsageContext } from '../src/model/model-usage.ts';
import { modelUsage } from '../src/model/model-usage.ts';
import type { ModelUsage } from '../src/model/model-usage.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { Assistant } from '../src/agent/assistant.ts';
import { diagnose } from '../src/ops/diagnostics.ts';
import { groupScope } from '../src/agent/domain.ts';
import { openaiResponse } from './fixtures/openai-response.ts';

test('SDK cache reads, writes and lifetimes remain exact numeric observations with missing values unknown', async () => {
  const results: ModelUsage[] = [];
  for (const details of [{ cached_tokens: 7, cache_write_tokens: 9, cache_write_tokens_details: { ttl_30m_tokens: 6, ttl_12h_tokens: 3 }, private: 'PRIVATE_USAGE_CANARY' }, undefined, { cached_tokens: 0, cache_write_tokens: 0 }]) {
    const model = new OpenAIModel({ apiKey: 'synthetic', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => openaiResponse({ kind: 'unknown' }, 'completed', { input_tokens: 20, output_tokens: 12, input_tokens_details: details }));
    await modelUsageContext.run(usage => results.push(usage), () => model.act('合成问题', [], 1, { toolPolicy: { publicWeb: 'allowed' as const }, toolsUsed: [] }));
  }
  assert.equal(results.length, 3);
  assert.equal(results[0]!.inputTokens, 20);
  assert.equal(results[0]!.cachedInputTokens, 7);
  assert.equal(results[0]!.cacheWriteTokens, 9);
  assert.equal(results[0]!.cacheWrite30mTokens, 6);
  assert.equal(results[0]!.cacheWrite12hTokens, 3);
  assert.equal(results[1]!.cachedInputTokens, undefined);
  assert.equal(results[1]!.cacheWriteTokens, undefined);
  assert.equal(results[2]!.cachedInputTokens, 0);
  assert.equal(results[2]!.cacheWriteTokens, 0);
  assert.doesNotMatch(JSON.stringify(results), /PRIVATE_USAGE_CANARY/);
});

test('capture-disabled Assistant persists numerical cache usage and diagnose exposes it without content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-cache-usage-'));
  const dbFile = join(dir, 'db.sqlite');
  const store = new KnowledgeStore(dbFile);
  const group = groupScope('101');
  const model = new OpenAIModel({ apiKey: 'CONFIG_SECRET_CANARY', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => openaiResponse({ kind: 'chat', text: 'PRIVATE_REPLY_CANARY' }, 'completed', { input_tokens: 20, output_tokens: 12, input_tokens_details: { cached_tokens: 8, cache_write_tokens: 10 } }));
  try {
    const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', transport: { async send() { return { kind: 'confirmed', messageId: 'ok' }; } } });
    const result = await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'PRIVATE_QUESTION_CANARY' } }] });
    assert.equal(result.kind, 'replied');
    const report = diagnose(dbFile, '101', '1');
    assert.equal(report.modelUsage?.length, 1);
    assert.equal(report.modelUsage![0]!.cachedInputTokens, 8);
    assert.equal(report.modelUsage![0]!.cacheWriteTokens, 10);
    assert.equal(report.modelProgress?.length, 1);
    assert.equal(report.modelProgress![0]!.endReason, 'success');
    assert.equal(report.modelProgress![0]!.httpStatus, 200);
    assert.equal(typeof report.modelProgress![0]!.firstEventMs, 'number');
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_QUESTION_CANARY|PRIVATE_REPLY_CANARY|CONFIG_SECRET_CANARY/);
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try {
      const rows = db.prepare('SELECT value FROM model_usage').all();
      assert.equal(rows.length, 1);
      assert.doesNotMatch(JSON.stringify(rows), /PRIVATE_|SECRET_/);
    } finally { db.close(); }
    assert.deepEqual(store.modelUsage(groupScope('102'), '1'), []);
    assert.deepEqual(store.modelProgress(groupScope('102'), '1'), []);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('normalized compatible SDK defaults never turn missing raw counts into measured zeros', () => {
  const usage = { inputTokens: 20, outputTokens: 12, totalTokens: 32, inputTokenDetails: { noCacheTokens: 20, cacheReadTokens: 0, cacheWriteTokens: undefined }, outputTokenDetails: { textTokens: 12, reasoningTokens: 0 }, raw: { prompt_tokens: 20, completion_tokens: 12 } };
  const observed = modelUsage('commandcode', usage, 1);
  assert.equal(observed.inputTokens, 20);
  assert.equal(observed.outputTokens, 12);
  assert.equal(observed.cachedInputTokens, undefined);
  const partial = modelUsage('commandcode', { ...usage, raw: { completion_tokens: 12 } }, 1);
  assert.equal(partial.inputTokens, undefined);
});


test('capture-disabled request failure retains numeric progress without response or configuration text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-failed-progress-'));
  const dbFile = join(dir, 'db.sqlite');
  const store = new KnowledgeStore(dbFile);
  const group = groupScope('101');
  let requests = 0;
  const model = new OpenAIModel({ apiKey: 'CONFIG_SECRET_CANARY', model: 'gpt-6-luna', baseUrl: 'https://example.invalid' }, async () => { requests++; return new Response('PRIVATE_UPSTREAM_CANARY', { status: 429 }); });
  try {
    const app = new Assistant({ store, model, groups: new Set([group]), selfId: '42', transport: { async send() { return { kind: 'confirmed', messageId: 'notice' }; } } });
    await app.handle({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 1, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'PRIVATE_QUESTION_CANARY' } }] });
    const report = diagnose(dbFile, '101', '1');
    assert.equal(requests, 1);
    assert.equal(report.modelProgress?.length, 1);
    assert.equal(report.modelProgress![0]!.endReason, 'failure');
    assert.equal(report.modelProgress![0]!.httpStatus, 429);
    assert.equal(report.modelProgress![0]!.firstEventMs, undefined);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_|CONFIG_SECRET_CANARY/);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
