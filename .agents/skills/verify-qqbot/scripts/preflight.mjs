import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const app = resolve(here, '../../../..');
const routeNames = ['publicNetwork', 'notion', 'qqFixture'];
const states = ['present', 'missing', 'unknown'];

export function parseRoutes(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !routeNames.includes(key)) || Object.values(value).some(state => !states.includes(state))) throw new Error('Invalid route declaration');
  return value;
}

export function preflightReport({ scope = 'core', env = process.env, routes = {}, coreReady = false }) {
  if (!['core', 'full'].includes(scope)) throw new Error('Invalid scope');
  parseRoutes(routes);
  const provider = env.QQBOT_MODEL_PROVIDER ?? 'openai';
  const modelKey = provider === 'openai' ? 'OPENAI_API_KEY' : provider === 'commandcode' ? 'COMMANDCODE_API_KEY' : null;
  const prerequisites = [
    { id: 'core-runtime', state: coreReady ? 'present' : 'missing', source: 'doctor' },
    { id: 'model-config', state: modelKey && env[modelKey] ? 'present' : 'missing', source: 'environment-presence' },
    { id: 'search-config', state: env.TAVILY_API_KEY ? 'present' : 'missing', source: 'environment-presence' },
    ...routeNames.map(id => ({ id, state: routes[id] ?? 'unknown', source: routes[id] ? 'declared-route' : 'not-inspected' })),
  ];
  const missing = prerequisites.filter(item => item.state !== 'present').map(item => item.id);
  const ready = coreReady && (scope === 'core' || missing.length === 0);
  return { schemaVersion: 1, scope, status: ready ? 'READY_FOR_DECLARED_SCOPE' : 'PREREQUISITES_INCOMPLETE', prerequisites,
    externalPrerequisitesComplete: missing.length === 0, execution: 'NOT_RUN', changeReadiness: 'NOT_ASSESSED',
    externalCoverage: 'NOT_VERIFIED', blockedForScope: scope === 'core' ? missing.filter(id => id === 'core-runtime') : missing };
}

function main() {
  const { values, positionals } = parseArgs({ options: { scope: { type: 'string', default: 'core' }, routes: { type: 'string' } }, allowPositionals: false, strict: true });
  if (positionals.length) throw new Error('Unexpected arguments');
  let routes = {};
  if (values.routes) {
    if (statSync(values.routes).size > 4096) throw new Error('Route declaration exceeds limit');
    routes = parseRoutes(JSON.parse(readFileSync(values.routes, 'utf8')));
  }
  const doctor = spawnSync(process.execPath, [join(here, 'verify.mjs'), 'doctor'], { cwd: app, encoding: 'utf8', timeout: 30000, windowsHide: true });
  let coreReady = false;
  try { coreReady = doctor.status === 0 && JSON.parse(doctor.stdout).status === 'READY_FOR_OFFLINE_DRIVE'; } catch {}
  const report = preflightReport({ scope: values.scope, routes, coreReady });
  console.log(JSON.stringify(report));
  process.exitCode = report.status === 'READY_FOR_DECLARED_SCOPE' ? 0 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); }
  catch { console.log(JSON.stringify({ schemaVersion: 1, status: 'INVALID_PREFLIGHT_INPUT' })); process.exitCode = 1; }
}
