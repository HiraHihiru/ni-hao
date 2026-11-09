import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';

interface OutputSnapshot { stream: 'stdout' | 'stderr'; text: string; totalBytes: number; retainedBytes: number; truncated: boolean }
interface Captured { code: number | null; overflowed: boolean; cancelled: boolean; stdout: Omit<OutputSnapshot, 'stream'>; stderr: Omit<OutputSnapshot, 'stream'> }
const { captureChild } = await import(new URL('../.agents/skills/verify-qqbot/scripts/child-capture.mjs', import.meta.url).href) as {
  captureChild(child: ChildProcess, options: { limit: number; timeoutMs: number; signal?: AbortSignal; onOutput(snapshot: OutputSnapshot): void }): Promise<Captured>;
};

test('child output snapshots are available before exit and preserve the final UTF8 streams', async () => {
  const child = spawn(process.execPath, ['-e', "process.stdout.write('开始');process.stderr.write('stderr-ready');process.stdin.once('data',()=>process.exit(0));"], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
  const snapshots = new Map<string, OutputSnapshot>();
  let ready!: () => void;
  const observed = new Promise<void>(resolve => { ready = resolve; });
  const result = captureChild(child, { limit: 128, timeoutMs: 5000, onOutput(snapshot) {
    snapshots.set(snapshot.stream, snapshot);
    if (snapshots.has('stdout') && snapshots.has('stderr')) ready();
  } });
  try {
    await Promise.race([observed, result.then(() => { throw new Error('Child exited before live output was observed'); })]);
    assert.equal(child.exitCode, null);
    assert.equal(snapshots.get('stdout')!.text, '开始');
    assert.equal(snapshots.get('stderr')!.text, 'stderr-ready');
    child.stdin!.end('finish');
    const finished = await result;
    assert.equal(finished.code, 0);
    assert.equal(finished.stdout.text, snapshots.get('stdout')!.text);
    assert.equal(finished.stderr.text, snapshots.get('stderr')!.text);
  } finally { child.stdin?.destroy(); }
});

test('output observer failure stops and reaps its owned child before rejecting', async () => {
  const child = spawn(process.execPath, ['-e', "setInterval(()=>process.stdout.write('tick'),10)"], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  await assert.rejects(captureChild(child, { limit: 128, timeoutMs: 5000, onOutput() { throw new Error('EVIDENCE_WRITE_FAILED'); } }), /EVIDENCE_WRITE_FAILED/);
  assert(child.exitCode !== null || child.signalCode !== null);
});

for (const stream of ['stdout', 'stderr'] as const) test(`${stream} live snapshots retain the same bounded tail when output exceeds quota`, async () => {
  const child = spawn(process.execPath, ['-e', `process.${stream}.write('x'.repeat(4096));setInterval(()=>{},1000);`], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  let latest: OutputSnapshot | undefined;
  const result = await captureChild(child, { limit: 128, timeoutMs: 5000, onOutput(snapshot) {
    assert(snapshot.retainedBytes <= 128);
    if (snapshot.stream === stream) latest = snapshot;
  } });
  assert.equal(result.overflowed, true);
  assert.equal(result[stream].truncated, true);
  assert.equal(result[stream].text, latest!.text);
  assert.equal(result[stream].totalBytes, latest!.totalBytes);
});

test('cancellation retains live output and removes the output observer after close', async () => {
  const signal = new AbortController();
  const child = spawn(process.execPath, ['-e', "process.stdout.write('before-cancel');setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  let observed = 0;
  const result = await captureChild(child, { limit: 128, timeoutMs: 5000, signal: signal.signal, onOutput() { observed++; signal.abort(); } });
  assert.equal(result.cancelled, true);
  assert.equal(result.stdout.text, 'before-cancel');
  const count = observed;
  child.stdout!.emit('data', Buffer.from('after-close'));
  assert.equal(observed, count);
});
