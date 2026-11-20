import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

export function cleanEnvironment(source = process.env) {
  const env = { ...source };
  for (const key of Object.keys(env)) if (/^(LANGWATCH|OTEL_|PHOENIX|ONEBOT_|QQBOT_TRACE_)/i.test(key)) delete env[key];
  return { ...env, SCENARIO_BROWSER: 'never', SCENARIO_HEADLESS: 'true', SCENARIO_DISABLE_SIMULATION_REPORT_INFO: 'true', OTEL_TRACES_EXPORTER: 'none', OTEL_METRICS_EXPORTER: 'none', OTEL_LOGS_EXPORTER: 'none' };
}
export class Session {
  constructor({ deadlineMs = 240000, worker = new URL('../eval/scenario-worker.mjs', import.meta.url), env = cleanEnvironment(), offline = false } = {}) {
    this.id = 0; this.pending = new Map(); this.closed = false; this.bytes = 0;
    const guard = new URL('../.agents/skills/verify-qqbot/scripts/network-guard.mjs', import.meta.url).href;
    const candidateEnv = cleanEnvironment(env);
    for (const key of Object.keys(candidateEnv)) if (/^QQBOT_SCENARIO_(JUDGE|SIMULATOR)_/i.test(key)) delete candidateEnv[key];
    this.child = spawn(process.execPath, [...(offline ? ['--import', guard] : []), fileURLToPath(worker)], { env: candidateEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.closePromise = new Promise(resolve => this.child.once('close', (code, signal) => { this.closed = true; this.closeInfo = { code, signal }; this.rejectAll('worker-closed'); resolve(this.closeInfo); }));
    this.child.once('error', () => this.rejectAll('worker-start-failed'));
    for (const stream of [this.child.stdout, this.child.stderr]) stream.on('data', chunk => { this.bytes += chunk.length; if (this.bytes > 2 * 1024 * 1024) this.stop('worker-output-limit'); });
    this.child.stderr.resume();
    createInterface({ input: this.child.stdout }).on('line', line => {
      try { const reply = JSON.parse(line), pending = this.pending.get(reply.id); if (!pending) return this.stop('worker-protocol'); this.pending.delete(reply.id); clearTimeout(pending.timer); reply.ok ? pending.resolve(reply.result) : pending.reject(Object.assign(new Error(reply.code), { code: reply.code })); }
      catch { this.stop('worker-protocol'); }
    });
    this.deadlineMs = deadlineMs;
  }
  rejectAll(code) { for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(Object.assign(new Error(code), { code })); } this.pending.clear(); }
  stop(code) { this.rejectAll(code); if (!this.closed) this.child.kill(); }
  call(kind, payload = null) {
    if (this.closed) return Promise.reject(Object.assign(new Error('worker-closed'), { code: 'worker-closed' }));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.stop('worker-timeout'), this.deadlineMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, kind, payload }) + '\n', error => { if (error) this.stop('worker-write-failed'); });
    });
  }
  start(scenarioId, mode, badFixture = false) { return this.call('start', { scenarioId, mode, badFixture }); }
  turn(text) { return this.call('turn', { text }); }
  evidence() { return this.call('evidence'); }
  async close() {
    let acknowledged = false, errorCode;
    try { if (!this.closed) acknowledged = (await this.call('close'))?.closed === true; } catch (error) { errorCode = error.code; this.stop('worker-cleanup'); }
    this.child.stdin.end();
    let forcedKill = false;
    const timer = setTimeout(() => { forcedKill = true; this.child.kill(); }, 1000);
    await this.closePromise; clearTimeout(timer);
    return { pid: this.child.pid, closed: this.closed, acknowledged, forcedKill, ...(errorCode ? { errorCode } : {}), ...this.closeInfo, success: acknowledged && !forcedKill && this.closeInfo.code === 0 && this.closeInfo.signal === null };
  }
}
