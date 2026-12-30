import { z } from 'zod';
import { hasControlChars, hasUnicodeSingleQuotes, isValidToken } from './workspace-store-helpers.ts';

const adminIdSchema = z.string().trim().refine(
  value => isValidToken(value, true, 32),
  { message: 'adminIds entries must be 1..32 ASCII digits' },
);
const modelIdSchema = z.string().trim().min(1).max(160).refine(
  value => !hasControlChars(value) && !hasUnicodeSingleQuotes(value),
  { message: 'Model ID must not contain control characters or Unicode single quotes' },
);

const reasoningEnum = z.enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const toolModeEnum = z.enum(['native', 'json']);
const searchProviderIdEnum = z.enum(['tavily', 'tinyfish']);
const searchProviderEntrySchema = z.object({ id: searchProviderIdEnum, enabled: z.boolean() }).strict();
const groupAccessOverrideSchema = z.object({
  publicWeb: z.enum(['allowed', 'forbidden']).optional(),
  channelClearance: z.enum(['public', 'private']).optional(),
  recentGroupMaxMinutes: z.number().int().min(1).max(1440).optional(),
  recentGroupTaintMode: z.enum(['balanced', 'strict']).optional(),
  groupChatSearch: z.enum(['allowed', 'forbidden']).optional(),
}).strict();

const modelProfileInputSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  provider: z.literal('openai').optional(),
  baseUrl: z.string().trim().min(1).max(1024),
  model: modelIdSchema,
  apiKey: z.string().max(512).optional(),
  clearApiKey: z.boolean().optional(),
  toolMode: toolModeEnum.optional(),
  reasoningEffort: reasoningEnum.optional(),
  maxOutputTokens: z.number().int().min(256).max(32_768).optional(),
  supportsVision: z.boolean().optional(),
  timeoutMs: z.number().int().min(1000).max(180_000).optional(),
}).strict();

export const initializeSchema = z.object({
  workspaceDir: z.string().trim().max(1024).optional(),
  deploymentId: z.string().trim().min(1).max(64).optional(),
  model: modelProfileInputSchema,
  onebot: z.object({
    enabled: z.boolean(),
    selfId: z.string().trim().max(20).optional(),
    groups: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
    primaryGroup: z.string().trim().min(1).max(64).optional(),
    groupAliases: z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(64)).optional(),
    wsUrl: z.string().trim().max(1024).optional(),
    token: z.string().max(512).optional(),
    webuiUrl: z.string().trim().max(1024).optional(),
  }).strict().optional(),
  webAndAccess: z.object({
    publicWebEnabled: z.boolean().optional(),
    tavilyKey: z.string().max(4096).optional(),
    tinyfishKey: z.string().max(4096).optional(),
    searchProviders: z.array(searchProviderEntrySchema).max(4).optional(),
    adminIds: z.array(adminIdSchema).max(32).optional(),
    channelClearance: z.enum(['public', 'private']).optional(),
  }).strict().optional(),
}).strict();

export const importManifestSchema = z.object({
  manifestPath: z.string().trim().min(1).max(1024),
}).strict();

export const saveModelsSchema = z.object({
  activeProfileId: z.string().trim().min(1).max(64),
  fallbackProfileId: z.string().trim().min(1).max(64).optional(),
  dreamProfileId: z.string().trim().min(1).max(64).optional(),
  profiles: z.array(modelProfileInputSchema).min(1).max(16),
}).strict();

export const saveOneBotSchema = z.object({
  enabled: z.boolean(),
  selfId: z.string().trim().max(20).optional(),
  groups: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
  primaryGroup: z.string().trim().min(1).max(64).optional(),
  groupAliases: z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(64)).optional(),
  wsUrl: z.string().trim().max(1024).optional(),
  token: z.string().max(512).optional(),
  clearToken: z.boolean().optional(),
  webuiUrl: z.string().trim().max(1024).optional(),
  longReplyForwardEnabled: z.boolean().optional(),
  longReplyForwardThreshold: z.number().int().min(400).max(4000).optional(),
}).strict();

export const saveAccessSchema = z.object({
  publicWebEnabled: z.boolean(),
  tavilyKey: z.string().max(4096).optional(),
  clearTavilyKey: z.boolean().optional(),
  tinyfishKey: z.string().max(4096).optional(),
  clearTinyfishKey: z.boolean().optional(),
  searchProviders: z.array(searchProviderEntrySchema).max(4).optional(),
  adminIds: z.array(adminIdSchema).max(32),
  channelClearance: z.enum(['public', 'private']),
  groupChatSearch: z.enum(['allowed', 'forbidden']).optional(),
  groupMessageRetentionDays: z.number().int().min(1).max(365).optional(),
  groupPolicies: z.record(z.string().trim().min(1).max(64), groupAccessOverrideSchema).optional(),
}).strict();

export const saveDirectoriesSchema = z.object({
  database: z.string().trim().min(1).max(1024),
  backupDir: z.string().trim().min(1).max(1024),
  logDirectory: z.string().trim().min(1).max(1024),
  stateDirectory: z.string().trim().min(1).max(1024),
  captureDir: z.string().trim().min(1).max(1024),
  inventoryPath: z.string().trim().max(1024).optional(),
}).strict();

export const saveTracingSchema = z.object({
  enabled: z.boolean(),
  endpoint: z.string().trim().min(1).max(256),
  captureDir: z.string().trim().min(1).max(1024).optional(),
}).strict();

export const testModelSchema = z.object({
  profileId: z.string().trim().min(1).max(64).optional(),
  baseUrl: z.string().trim().min(1).max(1024),
  model: modelIdSchema,
  apiKey: z.string().max(512).optional(),
  clearApiKey: z.boolean().optional(),
  toolMode: toolModeEnum.optional(),
  reasoningEffort: reasoningEnum.optional(),
  maxOutputTokens: z.number().int().min(256).max(32_768).optional(),
  timeoutMs: z.number().int().min(1000).max(180_000).optional(),
}).strict();

export const testOneBotSchema = z.object({
  wsUrl: z.string().trim().max(1024).optional(),
  token: z.string().max(512).optional(),
}).strict();

export const testSearchSchema = z.object({
  provider: searchProviderIdEnum,
  apiKey: z.string().max(4096).optional(),
  query: z.string().trim().min(1).max(200).optional(),
}).strict();
