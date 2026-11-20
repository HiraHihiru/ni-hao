import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Assistant } from '../src/agent/assistant.ts';
import { KnowledgeStore } from '../src/knowledge/store.ts';
import { DemoModel } from '../src/model/model.ts';
import { groupScope } from '../src/agent/domain.ts';
import type { SendResult } from '../src/agent/domain.ts';
import { sendResultSchema } from '../src/ops/send-diagnostic.ts';
import { configureCapture, readCapture, sourceRevision, TurnCapture, turnContext } from '../src/ops/turn-capture.ts';
import { replayCapture } from '../src/ops/captured-replay.ts';

const group = groupScope('101');
const raw = { post_type: 'message', message_type: 'group', self_id: 42, user_id: 7, message_id: 9, group_id: 101, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'question' } }] };
const echo = 'onebot-m012ab-1';

// @ts-expect-error Unknown delivery cannot acknowledge receipt.
const invalidPair: SendResult = { kind: 'unknown', diagnostic: { reason: 'acknowledged' } };
void invalidPair;

test('send schema accepts legacy results and only matching certainty pairs', () => {
  const reasons = ['acknowledged', 'unavailable', 'rejected', 'timeout', 'disconnected', 'closed', 'write-error', 'invalid-ack'] as const;
  for (const kind of ['confirmed', 'failed', 'unknown'] as const) {
    const result = kind === 'confirmed' ? { kind, messageId: '1' } : { kind };
    assert(sendResultSchema.safeParse(result).success);
    for (const reason of reasons) {
      const expected = kind === 'confirmed' ? reason === 'acknowledged' : kind === 'failed' ? ['unavailable', 'rejected'].includes(reason) : !['acknowledged', 'unavailable', 'rejected'].includes(reason);
      assert.equal(sendResultSchema.safeParse({ ...result, diagnostic: { reason, echo } }).success, expected, `${kind}/${reason}`);
    }
  }
});

test('untrusted wrong pair keeps Assistant uncertainty, session state and no-resend in off, observe and capture modes', async () => {
  for (const mode of ['off', 'observe', 'capture'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-send-pair-'));
    const store = new KnowledgeStore(join(dir, 'db.sqlite'));
    const captureDir = join(dir, 'captures');
    const manager = mode === 'capture' ? await configureCapture(captureDir, 'http://127.0.0.1:19998/v1/traces') : undefined;
    let sends = 0;
    const observed = new TurnCapture({ schemaVersion: 1, runId: randomUUID(), revision: sourceRevision(), question: { key: '42:101:9', group, messageId: '9', text: 'question' }, selfId: '42', agent: false, supplement: false, provenance: 'incoming', complete: true, replayable: false, entries: [], observations: [] });
    try {
      const app = new Assistant({ store, model: new DemoModel(), groups: new Set([group]), selfId: '42', transport: { async send() {
        sends++;
        return JSON.parse(JSON.stringify({ kind: 'unknown', diagnostic: { reason: 'acknowledged', echo } })) as SendResult;
      } } });
      const result = mode === 'observe' ? await turnContext.run(observed, () => app.handle(raw)) : await app.handle(raw);
      assert.equal(result.kind, 'uncertain');
      assert.equal((await app.handle(raw)).kind, 'duplicate');
      assert.equal(sends, 1);
      assert.equal(store.messageRecord(group, '9')?.state, 'uncertain');
      const stages = store.diagnostics(group, '9')!;
      assert.equal(stages.at(-1)?.stage, 'send');
      assert.equal(stages.at(-1)?.result, 'uncertain');
      assert.equal(stages.at(-1)?.sendDiagnostic, undefined);
      const db = new DatabaseSync(store.databasePath());
      try {
        assert.equal(db.prepare("SELECT send_diagnostic_json FROM message_diagnostics WHERE stage='send' AND result='uncertain'").get()?.send_diagnostic_json, null);
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM conversations').get()?.count, 0);
      } finally { db.close(); }
      if (mode !== 'off') {
        const body = mode === 'capture' ? readCapture(join(captureDir, readdirSync(captureDir).find(name => name.endsWith('.json'))!)) : observed.body;
        assert.deepEqual(body.entries.find(entry => entry.port === 'send')?.result, { kind: 'unknown' });
        assert.doesNotMatch(JSON.stringify(body.observations), /acknowledged/);
        if (mode === 'capture') assert.equal((await replayCapture(join(captureDir, readdirSync(captureDir).find(name => name.endsWith('.json'))!))).status, 'matched');
      }
    } finally { await manager?.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('SQLite drops metadata inconsistent with stage and result on write and readonly read', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-send-pair-store-'));
  const filename = join(dir, 'db.sqlite');
  const store = new KnowledgeStore(filename);
  try {
    store.claim({ key: '42:101:9', group, messageId: '9', text: 'question' });
    for (const [stage, result] of [['send', 'uncertain'], ['send', 'started'], ['model', 'confirmed']] as const) {
      store.recordTrace('42:101:9', { stage, result, durationMs: 1, evidenceIds: [], sendDiagnostic: { reason: 'acknowledged', echo } });
    }
    assert.equal(store.diagnostics(group, '9')?.length, 3);
    assert(store.diagnostics(group, '9')?.every(event => !event.sendDiagnostic));
  } finally { store.close(); }
  try {
    const db = new DatabaseSync(filename);
    assert(db.prepare('SELECT send_diagnostic_json FROM message_diagnostics').all().every(row => row.send_diagnostic_json === null));
    db.prepare('UPDATE message_diagnostics SET send_diagnostic_json=?').run(JSON.stringify({ reason: 'acknowledged', echo }));
    db.close();
    const before = readFileSync(filename);
    const readonly = new KnowledgeStore(filename, { readonly: true });
    try {
      const events = readonly.diagnostics(group, '9')!;
      assert.deepEqual(events.map(event => [event.stage, event.result]), [['send', 'uncertain'], ['send', 'started'], ['model', 'confirmed']]);
      assert(events.every(event => !event.sendDiagnostic));
    } finally { readonly.close(); }
    assert.deepEqual(readFileSync(filename), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
