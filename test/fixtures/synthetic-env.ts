export function syntheticEnv(parent: NodeJS.ProcessEnv, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...parent };
  for (const key of Object.keys(env)) if (/^(OPENAI_|COMMANDCODE_|TAVILY_|ONEBOT_|QQBOT_MODEL_|QQBOT_TRACE_|QQBOT_MANAGED_)/i.test(key)) delete env[key];
  return { ...env, QQBOT_MODEL_PROVIDER: 'commandcode', COMMANDCODE_API_KEY: 'synthetic', COMMANDCODE_MODEL: 'synthetic', COMMANDCODE_BASE_URL: 'https://synthetic-model.invalid', ...overrides };
}
