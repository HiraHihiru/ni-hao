import { spawnSync } from 'node:child_process';

export const CHILD_OUTPUT_LIMIT = 256 * 1024;
const closedChildren = new WeakSet();

export function terminateOwnedTree(child) {
  if (!child?.pid || closedChildren.has(child)) return;
  if (process.platform === 'win32') {
    if (child.exitCode === null && !child.signalCode) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    // The group can outlive its leader while descendants still hold our pipes.
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
}

function captureStream(stream, limit) {
  const chunks = [];
  let retainedBytes = 0;
  let totalBytes = 0;
  let truncated = false;
  return {
    push(data) {
      const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
      totalBytes += buffer.length;
      if (buffer.length >= limit) {
        const tail = buffer.subarray(buffer.length - limit);
        chunks.length = 0;
        chunks.push(tail);
        retainedBytes = tail.length;
      } else {
        chunks.push(buffer);
        retainedBytes += buffer.length;
        while (retainedBytes > limit) {
          const excess = retainedBytes - limit;
          const first = chunks[0];
          if (first.length <= excess) { chunks.shift(); retainedBytes -= first.length; }
          else { chunks[0] = first.subarray(excess); retainedBytes -= excess; }
        }
      }
      if (totalBytes > retainedBytes) truncated = true;
      return totalBytes > limit;
    },
    result() { return { text: Buffer.concat(chunks).toString('utf8'), totalBytes, retainedBytes, truncated }; },
  };
}

export function captureChild(child, { limit = CHILD_OUTPUT_LIMIT, timeoutMs = 120_000, signal, onOutput } = {}) {
  const stdout = captureStream(child.stdout, limit);
  const stderr = captureStream(child.stderr, limit);
  let timedOut = false;
  let overflowed = false;
  let cancelled = false;
  let settled = false;
  let captureError;
  let closeFallback;
  const stop = () => {
    terminateOwnedTree(child);
    clearTimeout(closeFallback);
    // On Windows there is no safe way to address a tree after its leader exits.
    // Bound capture lifetime even if an inherited pipe remains open.
    closeFallback = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 1000);
  };
  const abort = () => { if (settled) return; cancelled = true; stop(); };
  if (signal?.aborted) queueMicrotask(abort);
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = timeoutMs ? setTimeout(() => { if (settled) return; timedOut = true; stop(); }, timeoutMs) : undefined;
  const overflow = () => { if (settled || overflowed) return; overflowed = true; stop(); };
  const output = (stream, capture, data) => {
    if (settled || captureError) return;
    const exceeded = capture.push(data);
    try { onOutput?.({ stream, ...capture.result() }); }
    catch (error) { captureError = { error }; stop(); return; }
    if (exceeded) overflow();
  };
  const onStdout = data => output('stdout', stdout, data);
  const onStderr = data => output('stderr', stderr, data);
  child.stdout?.on('data', onStdout);
  child.stderr?.on('data', onStderr);
  return new Promise((resolveDone, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(closeFallback);
      signal?.removeEventListener('abort', abort);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
    };
    child.once('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.once('close', (code, signalName) => {
      closedChildren.add(child);
      if (settled) return;
      settled = true;
      cleanup();
      if (captureError) { reject(captureError.error); return; }
      resolveDone({ code, signal: signalName, timedOut, overflowed, cancelled, stdout: stdout.result(), stderr: stderr.result() });
    });
  });
}
