import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, realpathSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join, resolve, basename, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { captureChild, CHILD_OUTPUT_LIMIT, terminateOwnedTree } from './child-capture.mjs';

const skill = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const app = resolve(skill, '../../..');
const proofRoot = resolve(process.env.QQBOT_VERIFY_PROOF_ROOT ?? join(app, 'outputs/qqbot-verification'));
const guard = pathToFileURL(join(skill, 'scripts/network-guard.mjs')).href;
const json = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const parse = path => JSON.parse(readFileSync(path, 'utf8'));
const inside = (parent, child) => { const part = relative(parent, child); return part !== '' && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`); };

function environment(mode, networkLog, label = 'doctor') {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^(COMMANDCODE_|OPENAI_|TAVILY_|ONEBOT_|QQBOT_VERIFY_|QQBOT_MODEL_|QQBOT_TRACE_)/i.test(key)) delete env[key];
  env.NODE_OPTIONS = `--import=${guard}`;
  env.QQBOT_VERIFY_NETWORK = mode;
  env.QQBOT_VERIFY_COMMAND = label;
  if (networkLog) env.QQBOT_VERIFY_NETWORK_LOG = networkLog;
  return env;
}

function git(args) {
  const result = spawnSync('git', ['-C', app, ...args], { encoding: 'utf8', timeout: 10000, windowsHide: true });
  assert.equal(result.status, 0, 'Read-only Git inspection failed');
  return result.stdout;
}

function doctor() {
  assert(Number(process.versions.node.split('.')[0]) >= 24, 'Node.js 24 or newer is required');
  assert.equal(parse(join(app, 'package.json')).name, 'group-knowledge-assistant');
  for (const file of ['src/cli.ts', 'src/model/model-acceptance.ts', 'src/ops/maintenance.ts', 'src/ops/ops-runtime.ts', 'scripts/boundary-guard.ts', 'scripts/boundary-baseline.json', 'scripts/verify-cli.mjs', 'scripts/cache-acceptance.mjs', 'eval/check.ts', 'node_modules/typescript/bin/tsc', 'node_modules/@ai-sdk/openai/package.json', 'test/runtime.test.ts', 'test/openai.test.ts', 'test/diagnostics.test.ts']) assert(existsSync(join(app, file)), `Missing ${file}; run npm ci --ignore-scripts in the application repository`);
  const result = spawnSync(process.execPath, ['src/cli.ts', 'doctor'], { cwd: app, encoding: 'utf8', env: environment('strict'), timeout: 20000, windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  assert.equal(config.modelConfigured, false); assert.equal(config.searchConfigured, false); assert.equal(config.oneBotConfigured, false);
  const source = createHash('sha256');
  for (const file of [...new Set(git(['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean))].sort()) {
    source.update(file); source.update('\0');
    source.update(existsSync(join(app, file)) ? readFileSync(join(app, file)) : '<missing>');
  }
  return { status: 'READY_FOR_OFFLINE_DRIVE', app, node: process.version, commit: git(['rev-parse', 'HEAD']).trim(), dirty: Boolean(git(['status', '--porcelain=v1']).trim()), sourceSha256: source.digest('hex'), configuration: config };
}

function snapshot(database) {
  const db = new DatabaseSync(database, { readOnly: true });
  try { return {
    sources: db.prepare('SELECT id,scope,revision,title FROM sources ORDER BY id').all(),
    chunks: db.prepare('SELECT id,text,locator FROM chunks ORDER BY id').all(),
    messages: db.prepare('SELECT key,scope,state,attempts FROM messages ORDER BY key').all(),
  }; } finally { db.close(); }
}

function clean(manifest) {
  const evidence = realpathSync(manifest.evidence);
  assert(inside(realpathSync(proofRoot), evidence), 'Evidence path is outside this skill proof root');
  assert.equal(parse(join(evidence, 'manifest.json')).runId, manifest.runId, 'Run identity mismatch');
  assert.equal(manifest.activeChild, null, 'A run-owned child is still active; stop that recorded child before cleanup');
  if (existsSync(manifest.scratch)) {
    const scratch = realpathSync(manifest.scratch);
    assert.equal(dirname(scratch), realpathSync(tmpdir()), 'Scratch is outside the temporary directory');
    assert(basename(scratch).startsWith('verify-qqbot-'), 'Unexpected scratch directory');
    assert.equal(parse(join(scratch, '.owner.json')).runId, manifest.runId, 'Scratch is not owned by this run');
    assert(!inside(scratch, evidence) && scratch !== evidence, 'Cleanup would remove evidence');
    rmSync(scratch, { recursive: true, force: false });
  }
  assert(!existsSync(manifest.scratch), 'Scratch survived cleanup');
  json(join(evidence, 'cleanup.json'), { scratchRemoved: true, childrenExited: true, evidenceRetained: true });
  assert(existsSync(join(evidence, 'manifest.json')));
}

async function run() {
  const health = doctor();
  mkdirSync(proofRoot, { recursive: true });
  const evidence = mkdtempSync(join(proofRoot, new Date().toISOString().replace(/[:.]/g, '-') + '-'));
  const manifest = { runId: randomUUID(), app, evidence, scratch: mkdtempSync(join(tmpdir(), 'verify-qqbot-')), commit: health.commit, activeChild: null, commands: [] };
  const save = () => json(join(evidence, 'manifest.json'), manifest);
  json(join(manifest.scratch, '.owner.json'), { runId: manifest.runId }); save(); json(join(evidence, 'doctor.json'), health);
  const refs = git(['show-ref', '--head']); const status = git(['status', '--porcelain=v1']);
  writeFileSync(join(evidence, 'refs-before.txt'), refs); writeFileSync(join(evidence, 'status-before.txt'), status);
  writeFileSync(join(evidence, 'network.jsonl'), ''); writeFileSync(join(evidence, 'canary-network.jsonl'), '');
  const cli = ['src/cli.ts']; const database = join(manifest.scratch, 'knowledge.sqlite');
  const document = join(manifest.scratch, 'memory.md'); const qa = join(manifest.scratch, 'qa.json'); const eventPath = join(manifest.scratch, 'event.json');
  const inputRoot = join(evidence, 'inputs'); mkdirSync(inputRoot);
  const fixture = (path, text) => { writeFileSync(path, text); writeFileSync(join(inputRoot, basename(path)), text); };
  const event = (id, group, text) => fixture(eventPath, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: group, user_id: 7, message_id: id, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text } }] }));
  let active; let interrupted = false;
  async function command(label, args, mode = 'strict', expected = 0, canary = false, timeoutMs = 120000) {
    assert(!interrupted, 'Verification interrupted');
    const prefix = `${String(manifest.commands.length + 1).padStart(2, '0')}-${label}`;
    const entry = { label, args, mode, timeoutMs, pid: null, exitCode: null, signal: null, doctorBefore: doctor().status };
    manifest.commands.push(entry);
    const started = performance.now();
    const streams = { stdout: join(evidence, `${prefix}.stdout.txt`), stderr: join(evidence, `${prefix}.stderr.txt`) };
    for (const path of Object.values(streams)) writeFileSync(path, '');
    process.stderr.write(JSON.stringify({ type: 'verification-progress', phase: 'start', label, index: manifest.commands.length }) + '\n');
    const child = spawn(process.execPath, args, { cwd: app, env: environment(mode, join(evidence, canary ? 'canary-network.jsonl' : 'network.jsonl'), label), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    active = child; entry.pid = child.pid ?? null; manifest.activeChild = entry.pid; save();
    let captured;
    let lastOutput;
    let progressFailure;
    const progressSignal = new AbortController();
    entry.stdoutBytes = 0; entry.stderrBytes = 0;
    const progress = setInterval(() => {
      try {
        save();
        process.stderr.write(JSON.stringify({ type: 'verification-progress', phase: 'running', label, index: manifest.commands.length, durationMs: Math.round(performance.now() - started), stdoutBytes: entry.stdoutBytes, stderrBytes: entry.stderrBytes, lastOutputAgeMs: lastOutput === undefined ? null : Math.round(performance.now() - lastOutput) }) + '\n');
      } catch (error) { progressFailure = { error }; clearInterval(progress); progressSignal.abort(); }
    }, 5000);
    try {
      captured = await captureChild(child, { limit: CHILD_OUTPUT_LIMIT, timeoutMs, signal: progressSignal.signal, onOutput(output) {
        writeFileSync(streams[output.stream], output.text);
        entry[`${output.stream}Bytes`] = output.totalBytes;
        entry[`${output.stream}RetainedBytes`] = output.retainedBytes;
        entry[`${output.stream}Truncated`] = output.truncated;
        lastOutput = performance.now();
      } });
      entry.exitCode = captured.code; entry.signal = captured.signal;
      entry.stdoutBytes = captured.stdout.totalBytes; entry.stderrBytes = captured.stderr.totalBytes;
      entry.stdoutRetainedBytes = captured.stdout.retainedBytes; entry.stderrRetainedBytes = captured.stderr.retainedBytes;
      entry.stdoutTruncated = captured.stdout.truncated; entry.stderrTruncated = captured.stderr.truncated;
      entry.overflowed = captured.overflowed;
      if (progressFailure) throw progressFailure.error;
    } finally {
      clearInterval(progress);
      terminateOwnedTree(child); active = undefined; manifest.activeChild = null;
      entry.durationMs = Math.round(performance.now() - started);
      if (captured) { writeFileSync(streams.stdout, captured.stdout.text); writeFileSync(streams.stderr, captured.stderr.text); }
      save();
      process.stderr.write(JSON.stringify({ type: 'verification-progress', phase: 'finish', label, index: manifest.commands.length, durationMs: entry.durationMs, exitCode: entry.exitCode, status: captured && !captured.timedOut && !captured.overflowed && !captured.cancelled && entry.exitCode === expected ? 'passed' : 'failed' }) + '\n');
    }
    if (captured.timedOut || captured.overflowed || entry.exitCode !== 0) {
      try { entry.doctorAfterFailure = doctor().status; } catch (error) { entry.doctorAfterFailure = error.message; }
      save();
    }
    const logs = `${prefix}.stdout.txt and ${prefix}.stderr.txt`;
    assert(!captured.timedOut, `${label} exceeded the command timeout; inspect ${logs}`);
    assert(!captured.overflowed, `${label} exceeded the ${CHILD_OUTPUT_LIMIT}-byte output limit; retained ${captured.stdout.retainedBytes} stdout and ${captured.stderr.retainedBytes} stderr bytes; inspect ${logs}`);
    assert.equal(entry.exitCode, expected, `${label} failed; inspect ${logs}`);
    return captured.stdout.text;
  }
  const interrupt = () => { interrupted = true; terminateOwnedTree(active); };
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  let failure;
  try {
    await command('guard-canary', ['--input-type=module', '-e', "import {Socket} from 'node:net'; try {await fetch('https://example.invalid/')} catch {} const socket=new Socket(); try {socket.connect({host:'203.0.113.1',port:443})} catch {} socket.destroy();"], 'strict', 0, true);
    const canaries = readFileSync(join(evidence, 'canary-network.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert(canaries.some(row => row.action === 'fetch' && !row.allowed) && canaries.some(row => row.action === 'tcp' && !row.allowed), 'Network guard did not intercept both canaries');
    await command('typecheck', ['node_modules/typescript/bin/tsc', '--noEmit']);
    await command('boundary-guard', ['scripts/boundary-guard.ts']);
    await command('test-guard', ['scripts/test-guard.ts']);
    await command('arch-guard', ['scripts/arch-guard.ts']);
    await command('fast-regressions', ['scripts/verify-fast.mjs']);
    const cacheCase = JSON.parse(await command('cache-case-offline', ['scripts/cache-acceptance.mjs', '--pairs', '1', '--out', join(evidence, 'cache-case.json')]));
    assert.equal(cacheCase.status, 'VERIFIED_WIRE_FIXTURE');
    assert.equal(cacheCase.live, false);
    assert(cacheCase.prefixChecks > 0, 'Cache fixture did not compare request prefixes');
    await command('tests', ['--test', '--test-concurrency=1', ...readdirSync(join(app, 'test')).filter(name => name.endsWith('.test.ts')).map(name => `test/${name}`)], 'loopback', 0, false, 720000);
    const webCase = JSON.parse(await command('web-case-offline', [join(skill, 'scripts/web-case.mjs'), '--case', join(skill, 'cases/web-primary.json'), '--proof', join(evidence, 'web-case')]));
    assert.equal(webCase.status, 'passed', 'Captured offline web QA failed'); assert.equal(webCase.mode, 'offline'); assert.equal(webCase.checks.searchQuery, true); assert.equal(webCase.checks.answerCallWebEvidence, true); assert.equal(webCase.cleanup.scratchRemoved, true); json(join(evidence, 'web-case.json'), webCase);
    const launcher = JSON.parse(await command('windows-launcher', [join(skill, 'scripts/launcher-fixture.mjs'), manifest.scratch, evidence], 'loopback'));
    assert.equal(launcher.status, process.platform === 'win32' ? 'VERIFIED_LOCAL_LAUNCHER' : 'VERIFIED_UNREACHABLE');
    json(join(evidence, 'launcher.json'), launcher);
    fixture(document, '# Agent memory\n\n## 长期记忆\n长期记忆保存跨会话信息。\n');
    assert.equal(JSON.parse(await command('document-import', [...cli, 'import', '--db', database, '--group', '101', document])).kind, 'imported');
    const seeded = snapshot(database); assert.equal(seeded.sources.length, 1); assert(seeded.chunks.length > 0); json(join(evidence, 'database-seeded.json'), seeded);
    event(101, 101, 'Agent memory 长期记忆是什么？');
    const replay = [...cli, 'replay', '--db', database, '--group', '101', '--self', '42', '--event', eventPath, '--demo'];
    const answer = JSON.parse(await command('mention-answer', replay)); assert.equal(answer.kind, 'replied'); assert.match(answer.text, /跨会话/); assert.match(answer.text, /来源/); assert(!answer.text.includes(manifest.scratch));
    const agentEventPath = join(manifest.scratch, 'agent-event.json');
    writeFileSync(agentEventPath, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: 105, message: [{ type: 'at', data: { qq: '42' } }, { type: 'text', data: { text: 'Agent memory 长期记忆是什么？' } }] }));
    const agentReplay = JSON.parse(await command('synthetic-agent-replay', [...cli, 'replay', '--db', database, '--group', '101', '--self', '42', '--event', agentEventPath, '--agent-demo']));
    assert.equal(agentReplay.mode, 'synthetic-agent-and-transport'); assert.equal(agentReplay.kind, 'replied'); assert.match(agentReplay.text, /跨会话/);
    assert.equal(JSON.parse(await command('duplicate-after-restart', replay)).kind, 'duplicate');
    event(102, 102, 'Agent memory 长期记忆是什么？'); assert.equal(JSON.parse(await command('other-group', replay)).kind, 'ignored');
    const messagesBeforeIgnored = snapshot(database).messages.length;
    for (const [label, text, id] of [['ordinal-without-mention', '1', 106], ['new-without-mention', '/new', 107]]) {
      const ignoredEvent = join(manifest.scratch, `${label}.json`);
      fixture(ignoredEvent, JSON.stringify({ post_type: 'message', message_type: 'group', self_id: 42, group_id: 101, user_id: 7, message_id: id, message: [{ type: 'text', data: { text } }] }));
      assert.equal(JSON.parse(await command(label, [...cli, 'replay', '--db', database, '--group', '101', '--self', '42', '--event', ignoredEvent, '--demo'])).kind, 'ignored');
    }
    assert.equal(snapshot(database).messages.length, messagesBeforeIgnored, 'Unaddressed messages changed the message ledger');
    fixture(document, '# Agent memory\n\n## 长期记忆\n长期记忆支持按会话隔离的检索。\n'); assert.equal(JSON.parse(await command('document-update', [...cli, 'import', '--db', database, '--group', '101', document])).kind, 'updated');
    const empty = join(manifest.scratch, 'empty.md'); fixture(empty, '# Empty\n\n');
    await command('document-reject-empty', [...cli, 'import', '--db', database, '--group', '101', empty], 'strict', 1);
    const unsupported = join(manifest.scratch, 'unsupported.pdf'); fixture(unsupported, 'Synthetic unsupported document');
    await command('document-reject-format', [...cli, 'import', '--db', database, '--group', '101', unsupported], 'strict', 1);
    assert.equal(snapshot(database).sources.length, 1, 'Rejected documents changed the knowledge sources');
    event(103, 101, 'Agent memory 长期记忆是什么？'); const updated = JSON.parse(await command('answer-updated-document', replay)); assert.match(updated.text, /按会话隔离/); assert(!updated.text.includes('保存跨会话信息'));
    fixture(qa, JSON.stringify([{ question: 'MCP permissions 如何限制工具权限？', answer: '只给工具授予必需权限，按用途限制访问。', origin: '合成权限资料' }]));
    assert.equal(JSON.parse(await command('curated-qa-import', [...cli, 'import-qa', '--db', database, '--group', '101', qa])).kind, 'imported');
    event(104, 101, 'MCP permissions 如何限制工具权限？'); const qaAnswer = JSON.parse(await command('curated-qa-answer', replay)); assert.match(qaAnswer.text, /授予必需权限/); assert.match(qaAnswer.text, /qa.json/);
    const stored = snapshot(database); json(join(evidence, 'database-after.json'), stored); assert.equal(stored.sources.length, 2); assert.equal(stored.messages.length, 4); assert(stored.messages.every(row => row.state === 'sent')); assert(!JSON.stringify(stored.chunks).includes('保存跨会话信息'));
    const acceptanceDatabase = join(manifest.scratch, 'acceptance.sqlite');
    const acceptanceSnapshot = join(manifest.scratch, 'acceptance-snapshot.json');
    const acceptanceCase = join(manifest.scratch, 'acceptance-case.json');
    const sourceUrl = 'https://app.notion.com/p/00000000000000000000000000000001';
    fixture(acceptanceSnapshot, JSON.stringify({ version: 1, fetchedAt: '2026-10-26T00:00:00Z', pages: [{ id: '00000000000000000000000000000001', title: '合成 Agent 评测体系', url: sourceUrl, lastEditedAt: '2026-10-26T00:00:00Z', markdown: '# Agent 评测体系\n\n四个模块\n\n- 离线评测\n- 在线评测与在线监控\n- Case 挖掘与归因\n- 观测基建' }] }));
    fixture(acceptanceCase, JSON.stringify({ schemaVersion: 1, question: 'Agent 评测体系的四个模块是什么？', requiredAnswerTerms: ['离线评测', '在线评测与在线监控', 'Case 挖掘与归因', '观测基建'], expectedSourceUrl: sourceUrl }));
    assert.equal(JSON.parse(await command('acceptance-import', [...cli, 'import-notion', '--db', acceptanceDatabase, '--group', '101', acceptanceSnapshot])).failed, 0);
    const acceptanceArgs = [...cli, 'model-check', '--db', acceptanceDatabase, '--group', '101', acceptanceCase, '--demo'];
    const acceptance = JSON.parse(await command('representative-model-check', acceptanceArgs));
    assert.equal(acceptance.status, 'passed'); assert.equal(acceptance.mode, 'synthetic-offline-demo');
    const wrongScope = JSON.parse(await command('model-check-wrong-group', [...cli, 'model-check', '--db', acceptanceDatabase, '--group', '102', acceptanceCase, '--demo'], 'strict', 1));
    assert.equal(wrongScope.status, 'failed');
    const diagnostic = JSON.parse(await command('diagnose-readonly', [...cli, 'diagnose', '--db', acceptanceDatabase, '--group', '101', '--message', '999']));
    assert.equal(diagnostic.status, 'not-recorded'); assert.equal(diagnostic.runtimeStatus, 'not-recorded');
    assert.equal(snapshot(acceptanceDatabase).messages.length, 0, 'Read-only acceptance or diagnosis wrote the message ledger');
    json(join(evidence, 'model-acceptance.json'), acceptance); json(join(evidence, 'diagnosis.json'), diagnostic);
    const evalCheck = JSON.parse(await command('eval-check', ['eval/check.ts']));
    assert.equal(evalCheck.ok, true, 'Static eval suite check failed');
    json(join(evidence, 'eval-check.json'), evalCheck);
    const network = readFileSync(join(evidence, 'network.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); assert(network.every(row => row.allowed), 'Unexpected external network attempt');
    assert.equal(network.filter(row => row.mode === 'strict').length, 0, 'A CLI journey attempted network access');
    assert(!interrupted, 'Verification interrupted');
    json(join(evidence, 'network-summary.json'), { monitored: 'Node TCP and fetch entry points; not OS-wide packet capture or child-program network monitoring', loopbackOnly: true, externalAttempts: 0, cliNetworkAttempts: 0, demoModel: 'synthetic', qqTransport: 'synthetic in CLI replay; local WebSocket fixture in protocol tests' });
    json(join(evidence, 'features.json'), { verificationFeedback: { fastRegressions: 'EXECUTED_BEFORE_FULL_BEHAVIOR_SUITE', liveBoundedEvidence: 'EXECUTED_BY_BEHAVIOR_SUITE', outputObserverAndHeartbeatFailureCleanup: 'EXECUTED_BY_BEHAVIOR_SUITE' }, documents: 'VERIFIED_BY_REAL_CLI', replay: 'VERIFIED_BY_REAL_CLI', agentActions: 'VERIFIED_BY_REAL_CLI_WITH_SYNTHETIC_AGENT_MODEL', taskResolution: 'EXECUTED_BY_BEHAVIOR_SUITE', followupRepair: { nativeCliAndReplay: 'EXECUTED_WITH_SYNTHETIC_RESPONSES', scopedReplySourcesAndNoticeLifecycle: 'EXECUTED_BY_BEHAVIOR_SUITE', citationBoundaryAndSearchDedup: 'EXECUTED_BY_BEHAVIOR_SUITE', safeSearchFailurePhases: 'EXECUTED_WITH_SYNTHETIC_SEARCH_AND_PAGES', liveConversationQuality: 'NOT_DRIVEN_REQUIRES_SEPARATE_MODEL_ACCEPTANCE' }, curatedQa: 'VERIFIED_BY_REAL_CLI', tracing: { captureAndReplay: 'EXECUTED_BY_BEHAVIOR_SUITE_WITH_SYNTHETIC_DEPENDENCIES', sdkUsageAndPrivacy: 'EXECUTED_WITH_SYNTHETIC_HTTP_AND_SSE', phoenixPlatform: 'NOT_DRIVEN_REQUIRES_SEPARATE_LOCAL_PHOENIX_ACCEPTANCE', liveCollection: 'NOT_DRIVEN_REQUIRES_AUTHORIZED_PRIVATE_CAPTURE_SESSION' }, openai: { responsesSdkAndBudget: 'EXECUTED_BY_BEHAVIOR_SUITE', deepseekOfficialCompatibility: 'EXECUTED_BY_BEHAVIOR_SUITE', representativeAcceptanceCli: 'VERIFIED_WITH_SYNTHETIC_MODEL', liveApiInference: 'NOT_DRIVEN_REQUIRES_OPENAI_API_KEY_AND_SEPARATE_AUTHORIZED_SESSION' }, promptCaching: { wireComparison: cacheCase.status, lifecycleAndUsage: 'EXECUTED_BY_BEHAVIOR_SUITE', liveProviderComparison: 'NOT_DRIVEN_REQUIRES_OPENAI_API_KEY_AND_SEPARATE_AUTHORIZED_SESSION' }, retrieval: 'ADJACENT_LIST_AND_CONTEXT_BUDGET_REGRESSIONS_EXECUTED', memory: { receivedTimelineAndStablePagination: 'EXECUTED_BY_BEHAVIOR_SUITE_AND_REAL_OFFLINE_CLI', lifecycleRetentionAndDeletion: 'EXECUTED_IN_REAL_SQLITE', nonDestructivePreferences: 'EXECUTED_BY_BEHAVIOR_SUITE', queryToolsAndIsolation: 'EXECUTED_BY_BEHAVIOR_SUITE', confirmedHistoryAndPreferencesCli: 'EXECUTED_BY_REAL_CLI_WITH_SYNTHETIC_MODEL', scopedSnapshotReplay: 'EXECUTED_IN_SCRATCH_SQLITE', liveModelMemoryQuality: 'NOT_DRIVEN_REQUIRES_SEPARATE_MODEL_ACCEPTANCE', liveQQMemory: 'NOT_DRIVEN_REAL_NAPCAT' }, notion: { snapshotCli: 'EXECUTED_BY_BEHAVIOR_SUITE_AND_CLI', livePageFetch: 'NOT_DRIVEN_REQUIRES_AUTHORIZED_NOTION_CONNECTION' }, operations: { maintenanceCli: 'EXECUTED_BY_BEHAVIOR_SUITE', servicesPreflight: 'EXECUTED_BY_BEHAVIOR_SUITE', diagnostics: 'EXECUTED_BY_BEHAVIOR_SUITE_AND_CLI', modelProgressAndDeadlines: 'EXECUTED_WITH_SYNTHETIC_HTTP_AND_SSE', windowsLauncher: launcher.status, manualOps: process.platform === 'win32' ? 'EXECUTED_BY_WINDOWS_BEHAVIOR_SUITE' : 'NOT_DRIVEN_REQUIRES_WINDOWS', liveNapCatLauncher: 'NOT_DRIVEN_BY_OFFLINE_HELPER' }, eval: { suiteIntegrityCheck: 'VERIFIED_BY_REAL_CLI', deterministicAndUnitTests: 'EXECUTED_BY_BEHAVIOR_SUITE', scenarioPilotSuite: 'NOT_DRIVEN_RUN_NPM_TEST_SCENARIO', liveModelAndJudgeEval: 'NOT_DRIVEN_REQUIRES_MODEL_CREDENTIALS' }, web: { capturedTransportOfflineQa: 'VERIFIED_WITH_FAKE_DNS_AND_SEARCH_WIRE', liveSearch: 'NOT_DRIVEN_REQUIRES_TAVILY', liveReplay: 'NOT_DRIVEN_REQUIRES_PROVIDER_CREDENTIALS', publicLinkImport: 'NOT_DRIVEN_REQUIRES_PUBLIC_NETWORK', supportingBoundaryTests: 'EXECUTED' }, qq: 'NOT_DRIVEN_REAL_NAPCAT; local protocol fixture executed' });
  } catch (error) { failure = error; let health; try { health = doctor().status; } catch (doctorError) { health = doctorError.message; } json(join(evidence, 'failure.json'), { message: error.message, doctorAfterFailure: health }); }
  finally {
    process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt);
    try { clean(manifest); const after = git(['show-ref', '--head']); writeFileSync(join(evidence, 'refs-after.txt'), after); const afterStatus = git(['status', '--porcelain=v1']); writeFileSync(join(evidence, 'status-after.txt'), afterStatus); assert.equal(after, refs, 'Git refs changed'); assert.equal(afterStatus, status, 'Application working tree changed'); const finalHealth = doctor(); json(join(evidence, 'doctor-after.json'), finalHealth); assert.equal(finalHealth.sourceSha256, health.sourceSha256, 'Application source content changed during verification'); } catch (error) { failure ??= error; }
  }
  const verdict = { status: failure ? 'FAILED' : 'VERIFIED_OFFLINE', evidence, scratchRemoved: !existsSync(manifest.scratch), liveQQ: 'NOT_VERIFIED', liveTavily: 'NOT_VERIFIED' };
  json(join(evidence, 'result.json'), verdict); console.log(JSON.stringify(verdict));
  assert(existsSync(join(evidence, 'result.json')) && existsSync(join(evidence, 'manifest.json')), 'Cleanup removed proof artifacts');
  if (failure) throw failure;
}

try {
  const action = process.argv[2] ?? 'run';
  if (action === 'doctor') console.log(JSON.stringify(doctor()));
  else if (action === 'run') await run();
  else if (action === 'cleanup') { const directory = resolve(process.argv[3] ?? ''); const manifest = parse(join(directory, 'manifest.json')); assert.equal(realpathSync(directory), realpathSync(manifest.evidence)); clean(manifest); console.log(JSON.stringify({ cleaned: true, evidence: directory })); }
  else throw new Error('Usage: verify.mjs doctor | run | cleanup <evidence-directory>');
} catch (error) { console.error(error.message); process.exitCode = 1; }
