import { cleanEnvironment } from './session.mjs';
import { endpointFingerprint } from '../eval/identity.ts';
import { modelRequestSettings, candidateRequestSettings } from '../src/model/model-settings.ts';
import { diagnosticOf, roleBoundary, safeError, sanitizeError } from './errors.mjs';

export async function runtime() {
  for (const key of Object.keys(process.env)) if (/^(LANGWATCH|OTEL_|PHOENIX|QQBOT_TRACE_)/i.test(key)) delete process.env[key];
  Object.assign(process.env, cleanEnvironment());
  const sdk = await import('@langwatch/scenario');
  sdk.setupScenarioTracing({ langwatch: 'disabled', instrumentations: [], traceExporter: { export(_spans, callback) { callback({ code: 0 }); }, async shutdown() {}, async forceFlush() {} } });
  return sdk;
}

export function roleConfiguration(role = 'judge', env = process.env) {
  if (!['judge', 'simulator'].includes(role)) throw safeError('configuration', 'configuration-invalid', {}, 'invalid-model-role');
  const prefix = `QQBOT_SCENARIO_${role.toUpperCase()}_`;
  const api = env[prefix + 'API'] ?? env.QQBOT_SCENARIO_MODEL_API ?? 'chat';
  if (!['chat', 'responses'].includes(api)) throw safeError('configuration', 'configuration-invalid', {}, 'invalid-model-protocol');
  return {
    model: env[prefix + 'MODEL'] ?? env.OPENAI_MODEL ?? 'gpt-6-luna',
    baseURL: env[prefix + 'BASE_URL'] ?? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
    apiKey: env[prefix + 'API_KEY'] ?? env.OPENAI_API_KEY,
    api,
    fallback: Object.fromEntries(['MODEL', 'BASE_URL', 'API_KEY', 'API'].map(key => [key.toLowerCase(), env[prefix + key] === undefined])),
  };
}

export function roleIdentity(role = 'judge', env = process.env) {
  const config = roleConfiguration(role, env);
  const { model, baseURL, api, fallback } = config;
  return {
    provider: 'openai', model, configuredModel: model, sdk: 'ai6', api,
    endpointFingerprint: endpointFingerprint(baseURL),
    settings: { maxRetries: 0, timeoutMs: 120000, telemetry: false, ...roleRequestSettings(config) },
    settingsScope: 'application-controlled-sdk-options', timeoutScope: 'per-http-fetch', retryScope: 'per-sdk-request',
    fallback,
    deployment: { kind: 'environment-alias', revision: 'unknown', limitation: 'Model aliases and endpoint fingerprints do not attest a server deployment revision.' },
  };
}

export function candidateIdentity(env = process.env) {
  const provider = env.QQBOT_MODEL_PROVIDER ?? 'openai';
  const openai = provider === 'openai';
  const settings = modelRequestSettings(env);
  const baseUrl = openai ? env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1' : env.COMMANDCODE_BASE_URL ?? 'https://api.commandcode.ai/provider/v1';
  return {
    taskChoice: 'required-after-valid-answer-v1',
    ...candidateRequestSettings(provider, { baseUrl, ...settings }),
    provider, model: openai ? env.OPENAI_MODEL ?? 'gpt-6-luna' : env.COMMANDCODE_MODEL ?? 'z-ai/glm-5.3-flash', sdk: 'ai7', api: openai ? 'responses' : 'chat',
    endpointFingerprint: endpointFingerprint(baseUrl),
    deployment: { kind: 'environment-alias', revision: 'unknown', limitation: 'Model aliases and endpoint fingerprints do not attest a server deployment revision.' },
  };
}

function roleRequestSettings({ baseURL, api }) {
  if (new URL(baseURL).origin !== 'https://api.deepseek.com') return {};
  return api === 'chat'
    ? { thinking: { type: 'disabled' } }
    : { providerOptions: { openai: { reasoningEffort: 'none', forceReasoning: true } } };
}

export async function judgeModel(role = 'judge') {
  const config = roleConfiguration(role);
  if (!config.apiKey || (!(process.env[`QQBOT_SCENARIO_${role.toUpperCase()}_API_KEY`]) && (process.env.QQBOT_MODEL_PROVIDER ?? 'openai') !== 'openai')) throw safeError('configuration', 'configuration-invalid', {}, 'missing-live-config');
  try { endpointFingerprint(config.baseURL); } catch { throw safeError('configuration', 'configuration-invalid'); }
  const settings = roleRequestSettings(config);
  const { createOpenAI } = await import('@ai-sdk/openai');
  const provider = createOpenAI({ apiKey: config.apiKey, baseURL: config.baseURL, fetch: (input, init) => {
    let request = init;
    if (settings.thinking && new URL(input instanceof Request ? input.url : input).origin === 'https://api.deepseek.com' && init?.method?.toUpperCase() === 'POST' && typeof init.body === 'string' && new Headers(init.headers).get('content-type')?.includes('application/json')) {
      request = { ...init, body: JSON.stringify({ ...JSON.parse(init.body), thinking: settings.thinking }) };
    }
    return fetch(input, { ...request, redirect: 'error', signal: request?.signal ? AbortSignal.any([request.signal, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000) });
  } });
  return safeTestingModel(provider[config.api](config.model), settings.providerOptions);
}

export async function safeTestingModel(model, providerOptions) {
  const { wrapLanguageModel } = await import('ai');
  return wrapLanguageModel({ model, middleware: {
    async transformParams({ params }) {
      return providerOptions ? { ...params, providerOptions: { ...params.providerOptions, openai: { ...params.providerOptions?.openai, ...providerOptions.openai } } } : params;
    },
    async wrapGenerate({ doGenerate }) {
      try { return await doGenerate(); }
      catch (error) {
        const safe = sanitizeError(error, 'request');
        const code = ['http', 'sdk-validation'].includes(diagnosticOf(safe).code) ? 'model-invalid-response' : 'model-request-failed';
        throw sanitizeError(safe, 'request', code);
      }
    },
  } });
}

function usageOf(result) {
  const leaves = result?.steps?.length ? result.steps.map(step => step.usage) : [result?.usage];
  return Object.fromEntries(['inputTokens', 'outputTokens', 'totalTokens'].map(key => {
    const values = leaves.map(usage => usage?.[key]);
    return [key, values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0) ? values.reduce((sum, value) => sum + value, 0) : null];
  }));
}

export async function measuredInvoke(role, collect, invoke) {
  const generate = invoke ?? (await import('ai')).generateText;
  return async params => {
    const started = performance.now();
    let result;
    try {
      result = await generate(params);
      collect?.({ role, status: 'completed', durationMs: performance.now() - started, usage: usageOf(result) });
      return result;
    } catch (error) {
      const safe = sanitizeError(error, 'request');
      collect?.({ role, status: 'error', durationMs: performance.now() - started, usage: usageOf(null), diagnostic: diagnosticOf(safe) });
      throw safe;
    }
  };
}

export async function safeTestingAgent(agent, invoke, collect, collectDiagnostic) {
  const generate = await measuredInvoke('simulator', collect, invoke);
  agent.invokeLLM = async params => {
    try { return await generate({ ...params, maxRetries: 0, experimental_telemetry: { isEnabled: false } }); }
    catch (error) { throw sanitizeError(error, 'request', 'testing-model-protocol-error'); }
  };
  return roleBoundary(agent, 'simulator', collectDiagnostic);
}
