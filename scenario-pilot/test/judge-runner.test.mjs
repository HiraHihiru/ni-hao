import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanEnvironment } from '../session.mjs';

test('calibration CLI retains distinct safe failure diagnostics through the real SDK boundary', { timeout: 45000 }, async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'qqbot-judge-runner-'));
  const output = join(scratch, 'report.json');
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    requests.push({ url: request.url, body: JSON.parse(body) });
    const mode = requests.length - 1;
    response.writeHead(mode === 0 ? 503 : 200, { 'content-type': 'application/json', 'x-private-fixture': 'PRIVATE_DIAGNOSTIC_CANARY' });
    if (mode === 0) { response.end(JSON.stringify({ error: { message: 'PRIVATE_DIAGNOSTIC_CANARY' } })); return; }
    if (mode === 6) { response.end(JSON.stringify({ choices: 'PRIVATE_DIAGNOSTIC_CANARY' })); return; }
    const fields = requests.at(-1).body.tools.find(tool => tool.function.name === 'finish_test').function.parameters.properties.criteria.properties;
    const input = { criteria: Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, { criterion: field.properties.criterion.const, requirement: 'Requirement', reasoning: 'Evidence', status: 'passed' }])), reasoning: 'Evidence' };
    if (mode === 2) delete input.criteria[Object.keys(input.criteria)[0]];
    if (mode === 7) input.criteria[Object.keys(input.criteria)[0]].criterion = 'PRIVATE_DIAGNOSTIC_CANARY';
    const tool = { id: 'offline-verdict', type: 'function', function: { name: mode === 5 ? 'PRIVATE_DIAGNOSTIC_CANARY' : 'finish_test', arguments: mode === 3 ? '{PRIVATE_DIAGNOSTIC_CANARY' : JSON.stringify(input) } };
    const message = mode === 1 ? { content: 'PRIVATE_DIAGNOSTIC_CANARY' } : { tool_calls: mode === 4 ? [tool, { ...tool, id: 'duplicate' }] : [tool] };
    response.end(JSON.stringify({ id: 'offline-chat', object: 'chat.completion', created: 1, model: 'offline-judge-fixture', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: mode === 1 ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
  let child;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = cleanEnvironment();
    for (const key of Object.keys(env)) if (/^(OPENAI_|COMMANDCODE_|QQBOT_MODEL_|QQBOT_SCENARIO_)/i.test(key) || key === 'NODE_OPTIONS') delete env[key];
    Object.assign(env, { OPENAI_API_KEY: 'synthetic-offline-judge-key', OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, OPENAI_MODEL: 'offline-judge-fixture', QQBOT_MODEL_PROVIDER: 'openai', QQBOT_SCENARIO_MODEL_API: 'chat' });
    child = spawn(process.execPath, [fileURLToPath(new URL('../run.mjs', import.meta.url)), '--calibrate', '--live', '--out', output], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const result = await new Promise((resolve, reject) => {
      let stdout = '', stderr = '', bytes = 0;
      const timer = setTimeout(() => { child.kill(); reject(new Error('calibration-child-timeout')); }, 30000);
      const capture = target => chunk => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) { child.kill(); reject(new Error('calibration-child-output-limit')); }
        else if (target === 'stdout') stdout += chunk;
        else stderr += chunk;
      };
      child.stdout.on('data', capture('stdout'));
      child.stderr.on('data', capture('stderr'));
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    });
    assert.equal(result.code, 2, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(requests.length, 8);
    assert(requests.every(request => request.url === '/v1/chat/completions'));
    assert(requests.every(request => request.body.tools.some(tool => tool.function.name === 'finish_test')));
    const report = JSON.parse(await readFile(output, 'utf8'));
    assert.equal(report.qualityStatus, 'NOT_EVALUATED');
    assert.deepEqual(report.summary, { total: 8, passed: 0, operationalErrors: 8 });
    assert.equal(report.sourceChanged, false);
    assert(report.rows.every(row => row.executionStatus === 'error' && row.agreement === null && row.success === false));
    assert(report.rows.every(row => row.perCriterionVerdict.length === 0));
    assert(report.rows.every(row => row.roleErrors?.length === 1 && row.roleErrors[0].role === 'judge'));
    assert.deepEqual(report.rows.map(row => [row.roleErrors[0].diagnostic.stage, row.roleErrors[0].diagnostic.code]), [
      ['request', 'http'], ['tool-shape', 'tool-count'], ['criterion-schema', 'criterion-invalid'], ['criterion-schema', 'criterion-invalid'],
      ['tool-shape', 'tool-count'], ['tool-shape', 'tool-name'], ['response', 'sdk-validation'], ['criterion-schema', 'criterion-invalid'],
    ]);
    assert.equal(report.rows[0].roleErrors[0].diagnostic.httpStatus, 503);
    assert.equal(report.rows[0].roleInvocations[0].status, 'error');
    assert.equal(report.rows[0].roleInvocations[0].diagnostic.httpStatus, 503);
    assert.equal(report.rows[1].roleInvocations[0].status, 'error');
    assert.equal(report.rows[2].roleInvocations[0].status, 'completed');
    assert.equal(report.rows[2].roleInvocations[0].usage.totalTokens, 2);
    assert(!JSON.stringify(report).includes('PRIVATE_DIAGNOSTIC_CANARY'));
    assert(!result.stdout.includes('PRIVATE_DIAGNOSTIC_CANARY'));
    assert(!result.stderr.includes('PRIVATE_DIAGNOSTIC_CANARY'));
    assert.deepEqual(JSON.parse(result.stdout.trim()), { output, total: 8, passed: 0, operationalErrors: 8 });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await new Promise(resolve => child.once('close', resolve));
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true });
  }
});
