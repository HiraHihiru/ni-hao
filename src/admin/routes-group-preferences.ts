import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { KnowledgeStore } from '../knowledge/store.ts';
import { resolveMcpGroup, type QqbotMcpConfig } from '../mcp/config.ts';
import type { QqbotMcpDeps } from '../mcp/shared.ts';
import { GROUP_PERSONA_MAX_CHARS, GROUP_POLICY_MAX_CHARS } from '../memory/group-preferences.ts';
import type { QqbotAdminConfig } from './config.ts';
import { HttpError, readJsonBody, sendOk } from './http-utils.ts';
import { requireReadyConfig, type MutableAdminState } from './routes-settings.ts';

const updateGroupPreferencesSchema = z.object({
  group: z.string().trim().min(1).max(64).optional(),
  defaultPersona: z.string().trim().max(GROUP_PERSONA_MAX_CHARS),
  hardPolicy: z.string().trim().max(GROUP_POLICY_MAX_CHARS),
}).strict();

const LIMITS = {
  defaultPersonaMaxChars: GROUP_PERSONA_MAX_CHARS,
  hardPolicyMaxChars: GROUP_POLICY_MAX_CHARS,
};

function resolveGroup(config: QqbotAdminConfig & QqbotMcpConfig, requested?: string) {
  try {
    return resolveMcpGroup(config, requested);
  } catch (error) {
    throw new HttpError(400, 'INVALID_GROUP', error instanceof Error ? error.message : 'Invalid group');
  }
}

function handleGet(config: QqbotAdminConfig & QqbotMcpConfig, url: URL, res: ServerResponse): void {
  const targetGroup = resolveGroup(config, url.searchParams.get('group') ?? undefined);
  const store = new KnowledgeStore(config.database, { readonly: true });
  try {
    const record = store.groupPreferences.get(targetGroup);
    sendOk(res, { ...record, limits: LIMITS });
  } finally {
    store.close();
  }
}

async function handlePut(
  config: QqbotAdminConfig & QqbotMcpConfig,
  deps: QqbotMcpDeps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (config.readonly) {
    throw new HttpError(403, 'READONLY', 'Admin server is running in readonly mode');
  }
  const body = updateGroupPreferencesSchema.parse(await readJsonBody(req, 16_384));
  const targetGroup = resolveGroup(config, body.group);
  const store = new KnowledgeStore(config.database);
  try {
    const record = store.groupPreferences.set(
      targetGroup,
      { defaultPersona: body.defaultPersona, hardPolicy: body.hardPolicy },
      (deps.now ?? Date.now)(),
    );
    sendOk(res, { ...record, limits: LIMITS });
  } finally {
    store.close();
  }
}

export function createGroupPreferencesRouter(state: MutableAdminState, deps: QqbotMcpDeps) {
  return async function routeGroupPreferences(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (pathname !== '/api/settings/group-preferences') return false;
    if (method === 'GET') {
      handleGet(requireReadyConfig(state), url, res);
      return true;
    }
    if (method === 'PUT') {
      await handlePut(requireReadyConfig(state), deps, req, res);
      return true;
    }
    return false;
  };
}
