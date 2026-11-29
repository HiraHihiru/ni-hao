import { tool } from 'ai';
import { z } from 'zod';
import type { AgentAction, AgentContext, AgentToolPolicy, Evidence } from '../agent/domain.ts';
import { agentActionSchema, agentTerminalSchema, managePreferenceInputSchema } from './model-schema.ts';
import { promptHandle } from '../agent/prompt-context.ts';

export const nativeTools = {
  local_search: tool({ description: 'Search the current group knowledge base first for factual questions (up to 3 distinct queries per turn; stop if a retry with different keywords is still empty).', inputSchema: z.object({ query: z.string().trim().min(1).max(500).optional() }).strict(), strict: false }),
  public_search: tool({ description: 'Search public web information using only the current user request when local knowledge lacks the answer and public web is allowed. Use only for clearly public products, standards, or external facts; never call for private team policies (HR, leave, reimbursement, attendance, approvals, internal permissions) or include private context or credentials.', inputSchema: z.object({ query: z.string().max(160) }).strict(), strict: false }),
  history_search: tool({ description: 'Recall this user’s confirmed past interactions in the current group (optional epoch-ms after/before; empty query returns recent items). Never use public_search for private history.', inputSchema: z.object({ query: z.string().max(500), after: z.number().int().nonnegative().optional(), before: z.number().int().nonnegative().optional() }).strict(), strict: false }),
  history_read: tool({ description: 'Read full text of a current-turn history ID returned by history_search (keep the full turn prefix).', inputSchema: z.object({ id: z.string().min(1).max(100), offset: z.number().int().min(0).max(20000).optional() }).strict(), strict: false }),
  read_url: tool({ description: 'Read a public URL requested by the user or returned by a current source. To jump directly to a specific topic or section on a long page, pass short keywords or a section heading as focus and omit offset (focus only applies at offset=0). To continue reading sequentially or jump to a known section offset from prior feedback, pass offset and omit focus.', inputSchema: z.object({ url: z.string().min(1).max(2048).describe('Public HTTPS URL from the current user message or an acquired web result.'), offset: z.number().int().min(0).max(48000).optional().describe('Character offset for sequential pagination or jumping to a known section offset. Omit or set 0 when passing focus.'), focus: z.string().trim().min(1).max(200).optional().describe('Optional short keywords or section heading to jump to a specific topic on a long page (applies only when offset is omitted or 0); omit to read sequentially from offset.') }).strict(), strict: false }),
  self_info: tool({ description: 'Inspect the configured model, runtime metadata, or available functions of this assistant, or saved expression preferences of the current user. Not for external products, projects, versions, capacity, or concurrency limits.', inputSchema: z.object({ topic: z.enum(['runtime', 'preferences', 'capabilities']) }).strict(), strict: false }),
  source_list: tool({ description: 'List the imported-source catalog of the current group only when the user requests that catalog. Does not read document contents or answer factual questions.', inputSchema: z.object({}).strict(), strict: false }),
  manage_preference: tool({ description: 'Save, update, or forget an expression preference ONLY when the current user explicitly requests managing their own response preference. Omit unused fields and never pass empty strings: operation="remember" takes {operation:"remember", text}; operation="update" takes {operation:"update", id, text}; operation="forget" takes {operation:"forget", target}. Never call for ordinary chat, factual questions, or unrequested auto-memory.', inputSchema: managePreferenceInputSchema, strict: false }),
  finish: tool({ description: 'Deliver the final turn outcome. Use kind="clarify" FIRST (instead of "answered") when the target is ambiguous or evidence splits the answer across distinct product versions/lines/plans the user has not chosen or asked to compare (never leak candidate attribute values in text or options). Use kind="answered" (requires current evidenceIds) when the target is unambiguous or explicitly compared; "chat" (greeting, cross-group refusal, or slash command help); "unknown" (no supporting evidence); "recalled" (requires current historyIds); or "contextual" (self, preferences, user-text, creative, or conversation).', inputSchema: agentTerminalSchema, strict: false }),
};

export const nativeToolIdentity = Object.entries(nativeTools).map(([name, definition]) => ({ name, description: definition.description, strict: definition.strict, schema: z.toJSONSchema(definition.inputSchema as z.ZodType) }));

export function nativeToolsFor(policy: AgentToolPolicy) {
  return Object.fromEntries(Object.entries(nativeTools).filter(([name]) =>
    policy.publicWeb === 'allowed' || (name !== 'public_search' && name !== 'read_url')));
}

const kinds = { local_search: 'local-search', public_search: 'search', history_search: 'history-search', history_read: 'history-read', read_url: 'read-url', self_info: 'self-info', source_list: 'source-list', manage_preference: 'manage-preference' } as const;
export function nativeAction(name: string, input: unknown): unknown {
  if (name === 'finish') return input;
  if (!(name in kinds) || typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  return { ...input, kind: kinds[name as keyof typeof kinds] };
}

export function normalizeAgentAction(value: unknown, evidence: readonly Evidence[], context?: AgentContext): AgentAction {
  const parsed = agentActionSchema.safeParse(value);
  const invalid: AgentAction = { kind: 'invalid', failure: { kind: 'format', code: 'invalid-action' } };
  if (!parsed.success) return invalid;
  const answer = parsed.data;
  if (!context?.prompt) return answer;
  const turn = context.prompt.turn;
  if (answer.kind === 'history-read') {
    const item = context.recalled?.find(hit => promptHandle(turn, hit.id) === answer.id);
    return item ? { ...answer, id: item.id } : invalid;
  }
  if (answer.kind !== 'answered' && answer.kind !== 'recalled') return answer;
  const current = answer.kind === 'answered' ? evidence : context.recalled ?? [];
  const byHandle = new Map(current.map(item => [promptHandle(turn, item.id), item.id]));
  const ids = answer.kind === 'answered' ? answer.evidenceIds : answer.historyIds;
  if (ids.some(id => !byHandle.has(id))) return invalid;
  const resolved = ids.map(id => byHandle.get(id)!);
  return answer.kind === 'answered' ? { ...answer, evidenceIds: resolved } : { ...answer, historyIds: resolved };
}
