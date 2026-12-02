import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureChild, terminateOwnedTree } from '../.agents/skills/verify-qqbot/scripts/child-capture.mjs';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const guards = ['scripts/boundary-guard.ts', 'scripts/test-guard.ts', 'scripts/arch-guard.ts'].map(name => join(app, name));
const tests = ['boundary-guard', 'test-guard', 'arch-guard', 'followup-runtime', 'citation-boundary', 'public-web', 'native-model'].map(name => join(app, 'test', `${name}.test.ts`));
const guard = join(app, '.agents/skills/verify-qqbot/scripts/network-guard.mjs');
assert(Number(process.versions.node.split('.')[0]) >= 24, 'Fast verification requires Node.js 24 or newer');
for (const path of [guard, ...guards, ...tests]) assert(statSync(path).isFile(), `Missing verification file: ${path}`);

const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OPENAI_|COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_|QQBOT_TRACE_|QQBOT_MANAGED_)/i.test(key) || key === 'NODE_OPTIONS' || key === 'NODE_TEST_CONTEXT') delete env[key];
env.QQBOT_VERIFY_NETWORK = 'strict';
const signal = new AbortController();
const interrupt = () => signal.abort();
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
async function runChild(args) {
  const child = spawn(process.execPath, args, {
    cwd: app, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
  });
  try {
    const result = await captureChild(child, { timeoutMs: 120000, limit: 2 * 1024 * 1024, signal: signal.signal });
    process.stdout.write(result.stdout.text);
    process.stderr.write(result.stderr.text);
    if (result.timedOut || result.overflowed || result.cancelled || result.signal) {
      process.stderr.write('Fast verification did not complete within its process and output bounds\n');
      return 1;
    }
    return result.code ?? 1;
  } finally {
    terminateOwnedTree(child);
  }
}
try {
  let code = 0;
  for (const script of guards) {
    code = await runChild([script]);
    if (code !== 0) break;
  }
  if (code === 0) code = await runChild(['--import', pathToFileURL(guard).href, '--test', '--test-concurrency=1', ...tests]);
  process.exitCode = code;
} finally {
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
}
