export type { SendResult } from '../ops/send-diagnostic.ts';
import type { SendResult } from '../ops/send-diagnostic.ts';
import type { SendDiagnostic } from '../ops/send-diagnostic.ts';
import type { FailureDetail, FormatFailureDetail, SupplementFailureDetail } from '../model/model-failure.ts';
import type { SourceStatus, SourceType, SourceVisibility } from '../boundary/access.ts';
import type { PageReadFailure, SearchDiagnosticMeta } from '../knowledge/public-web.ts';

export type GroupScope = string & { readonly __group: unique symbol };

export function groupScope(value: string): GroupScope {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw new Error('Invalid group scope');
  return value as GroupScope;
}

export function parseGroupScopes(raw: string | readonly string[]): GroupScope[] {
  const tokens = (typeof raw === 'string' ? raw.split(/[\s,;]+/u) : raw)
    .map(item => item.trim())
    .filter(Boolean);
  const seen = new Set<GroupScope>();
  for (const token of tokens) {
    seen.add(groupScope(token));
  }
  if (seen.size === 0 || seen.size > 32) {
    throw new Error('Specify between 1 and 32 valid group scopes');
  }
  return [...seen];
}

export interface Evidence {
  id: string;
  title: string;
  locator: string;
  text: string;
  kind: 'local' | 'web';
  url?: string;
  visibility?: SourceVisibility;
  origin?: string;
}

export const SEARCH_EXCERPT_LOCATOR = '公开搜索摘录（原网页未读取）';

export type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
export type ImageSource = 'current' | 'reply' | 'recent';
export type IncomingImageRef = Readonly<{ file?: string; url?: string }>;
export type IncomingFileRef = Readonly<{ fileId: string; name: string; size?: number; busid?: number; url?: string; file?: string }>;
export type IncomingForwardRef = Readonly<{ messageId?: string; forwardId?: string; resid?: string; summary?: string }>;
export type ResolvedImage = Readonly<{ mediaType: ImageMediaType; data: Uint8Array; source: ImageSource; byteLength: number }>;
export type ResolvedReplyContext = Readonly<{
  messageId: string;
  senderAlias: string;
  text: string;
  imageCount: number;
  file?: Readonly<{ ref: string; name: string; size?: number }>;
  forward?: Readonly<{ ref: string; summary?: string; truncated?: boolean; nodeCount?: number }>;
}>;
export type GroupFileLoadResult =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly fileName: string }
  | { readonly ok: false; readonly code: 'too-large' | 'unsupported-format' | 'timeout' | 'expired' | 'host-denied' | 'download-failed' | 'unavailable'; readonly message: string };
export type ForwardLoadResult =
  | { readonly ok: true; readonly text: string; readonly nodeCount: number; readonly truncated: boolean; readonly warnings?: readonly string[] }
  | { readonly ok: false; readonly code: 'timeout' | 'unavailable' | 'empty' | 'failed'; readonly message: string };

export interface MediaPort {
  resolveReply?(messageId: string, currentSenderId: string | undefined, signal?: AbortSignal, expectedGroup?: GroupScope): Promise<{
    reply?: ResolvedReplyContext;
    images: readonly IncomingImageRef[];
    files?: readonly IncomingFileRef[];
    forwards?: readonly IncomingForwardRef[];
  }>;
  loadImages?(refs: readonly (IncomingImageRef & { source: ImageSource })[], signal?: AbortSignal): Promise<{ images: readonly ResolvedImage[]; warnings: readonly string[] }>;
  loadGroupFile?(group: GroupScope, ref: IncomingFileRef, signal?: AbortSignal): Promise<GroupFileLoadResult>;
  loadForward?(ref: IncomingForwardRef, signal?: AbortSignal): Promise<ForwardLoadResult>;
}

export interface Question {
  key: string;
  group: GroupScope;
  messageId: string;
  senderId?: string;
  text: string;
  hasUserText?: boolean;
  replyToId?: string;
  images?: readonly IncomingImageRef[];
  files?: readonly IncomingFileRef[];
  forwards?: readonly IncomingForwardRef[];
}

export interface SourceInput {
  key: string;
  title: string;
  text: string;
  kind: 'local' | 'web';
  url?: string;
  visibility?: SourceVisibility;
  status?: SourceStatus;
  sourceType?: SourceType;
  origin?: string;
}

export type ReplyFormat = 'plain' | 'raw';

export type ModelResult =
  | { kind: 'answered'; text: string; evidenceIds: string[]; format?: ReplyFormat }
  | { kind: 'need-more' }
  | { kind: 'unknown'; text?: string };

export type AgentTerminal =
  | ModelResult
  | { kind: 'chat'; text: string; format?: ReplyFormat }
  | { kind: 'clarify'; task: 'current' | 'pending'; text: string; options: string[] }
  | { kind: 'recalled'; text: string; historyIds: string[]; format?: ReplyFormat }
  | { kind: 'contextual'; basis: 'self' | 'preferences' | 'user-text' | 'creative'; text: string; format?: ReplyFormat }
  | { kind: 'contextual'; basis: 'conversation'; replyId: string; quote: string; text: string; format?: ReplyFormat };
export type SourceCatalogSummary = Readonly<{ total: number; titles: readonly string[]; truncated: boolean }>;
export type SourceMapEntry = Readonly<{ sourceId: string; title: string; chars: number; headings?: readonly string[]; gist: string }>;

export type AgentToolAction =
  | { kind: 'search'; query: string }
  | { kind: 'local-search'; query?: string }
  | { kind: 'read-local-source'; source: string; offset?: number; focus?: string; find?: string }
  | { kind: 'history-search'; query: string; after?: number; before?: number }
  | { kind: 'history-read'; id: string; offset?: number }
  | { kind: 'read-url'; url: string; offset?: number; focus?: string; find?: string }
  | { kind: 'read-group-file'; fileRef: string; offset?: number; focus?: string; find?: string }
  | { kind: 'read-forward-msg'; forwardRef: string; offset?: number; find?: string }
  | { kind: 'read-recent-image'; imageRef: string }
  | { kind: 'self-info'; topic: 'runtime' | 'preferences' | 'capabilities' }
  | { kind: 'source-list' }
  | { kind: 'recent-group-context'; minutes?: number; limit?: number; cursor?: string }
  | { kind: 'group-chat-search'; query: string; speaker?: string; after?: number; before?: number; limit?: number };

export type AgentAction =
  | AgentTerminal
  | AgentToolAction
  | { kind: 'tool-batch'; actions: AgentToolAction[] }
  | { kind: 'manage-preference'; operation: 'remember'; text: string }
  | { kind: 'manage-preference'; operation: 'update'; id: string; text: string }
  | { kind: 'manage-preference'; operation: 'forget'; target: string }
  | { kind: 'invalid'; failure?: FormatFailureDetail };
export interface PublicModelInfo { provider: string; configuredModel: string }
export interface ConversationReply { id: string; text: string; taint?: 'private' }
export interface AgentFeedback { code: 'invalid-action' | 'invalid-citation' | 'acquisition-required' | 'tool-result'; message: string }
export type ToolCallResult = Readonly<{ feedback: AgentFeedback; result?: AgentContext['lastToolResult'] }>;
export interface AgentToolPolicy { publicWeb: 'allowed' | 'forbidden'; groupChatSearch?: 'allowed' | 'forbidden' }
export interface AgentContext {
  toolPolicy: AgentToolPolicy;
  conversation?: import('../memory/conversation.ts').ConversationState;
  preferences?: readonly import('../memory/memory.ts').Preference[];
  recalled?: readonly import('../memory/memory.ts').RecallHit[];
  recalledTopics?: readonly import('../memory/memory.ts').SessionSummary[];
  toolsUsed: readonly string[];
  lastToolResult?: 'evidence' | 'empty' | 'denied' | 'failed' | 'budget-exhausted';
  lastActionInvalid?: boolean;
  step?: number;
  maxSteps?: number;
  remainingLocalSearches?: number;
  remainingLocalSourceReads?: number;
  remainingPublicSearches?: number;
  remainingHistorySearches?: number;
  remainingHistoryReads?: number;
  remainingGroupChatSearches?: number;
  now?: number;
  timeZone?: string;
  prompt?: import('./prompt-context.ts').PromptRequest;
  feedback?: AgentFeedback;
  toolResults?: readonly ToolCallResult[];
  replies?: readonly ConversationReply[];
  recentGroupActivity?: import('../memory/group-messages.ts').RecentGroupActivity;
  groupChatHistory?: Readonly<{ totalMessages: number; earliestDate: string; latestDate: string }>;
  replyContext?: ResolvedReplyContext;
  images?: readonly ResolvedImage[];
  sourceCatalog?: SourceCatalogSummary;
  sourceMap?: readonly SourceMapEntry[];
  evidenceAliases?: Readonly<Record<string, string>>;
  evictedEvidenceIds?: readonly string[];
}

interface ModelInfo {
  readonly promptIdentity?: string;
  readonly publicInfo?: PublicModelInfo;
  readonly supportsVision?: boolean;
  answer(question: string, evidence: readonly Evidence[], signal?: AbortSignal): Promise<ModelResult>;
}
export interface AgentAnswerModel extends ModelInfo {
  forTurn?(): AgentAnswerModel;
  act(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction>;
  compactConversation?(request: import('../memory/compaction.ts').CompactionRequest, signal?: AbortSignal): Promise<import('../memory/compaction.ts').SessionCompactionDraft>;
}
export interface LegacyAnswerModel extends ModelInfo {
  forTurn?(): LegacyAnswerModel;
  act?: never;
  compactConversation?: never;
}
export type AnswerModel = AgentAnswerModel | LegacyAnswerModel;

export interface Transport {
  send(question: Question, text: string): Promise<SendResult>;
}

export type MessageState = 'processing' | 'sending' | 'sent' | 'uncertain' | 'failed';

export type TurnResult =
  | { kind: 'ignored' | 'duplicate' }
  | { kind: 'replied'; text: string }
  | { kind: 'failed' | 'uncertain' };

export type SupplementResult = (
  | { kind: 'evidence'; evidence: Evidence[] }
  | { kind: 'denied' }
  | { kind: 'empty' }
  | { kind: 'failed'; failure?: SupplementFailureDetail }
) & { pageFailures?: readonly PageReadFailure[]; searchMeta?: SearchDiagnosticMeta };

export interface Supplement {
  retrieve(question: string, proposedQuery?: string, signal?: AbortSignal, seenCandidates?: Set<string>, publicContext?: readonly string[], privateContext?: readonly string[]): Promise<SupplementResult>;
  cachedPage?(url: string): import('../knowledge/html-extract.ts').PageData | undefined;
  extractPage?(url: string, signal?: AbortSignal): Promise<import('../knowledge/html-extract.ts').PageData | undefined>;
}

export type TraceStage = 'retrieval' | 'model' | 'supplement' | 'send';
export type TraceResult = 'started' | 'ok' | 'empty' | 'denied' | 'invalid' | 'failed' | 'cancelled' | 'rejected' | 'confirmed' | 'uncertain' | 'answered' | 'need-more' | 'unknown';
export type TraceErrorCategory = 'retrieval' | 'model' | 'supplement' | 'send' | 'citation' | 'cancelled';
export interface TraceEvent {
  stage: TraceStage;
  result: TraceResult;
  durationMs: number;
  evidenceIds: readonly string[];
  errorCategory?: TraceErrorCategory;
  failure?: FailureDetail;
  pageFailures?: readonly PageReadFailure[];
  searchMeta?: SearchDiagnosticMeta;
  sendDiagnostic?: SendDiagnostic;
  recordedAt?: number;
}
export interface AcceptanceCaseV1 {
  schemaVersion: 1;
  question: string;
  requiredAnswerTerms: string[];
  expectedSourceUrl: string;
}
export interface AcceptanceReportV1 {
  schemaVersion: 1;
  status: 'passed' | 'failed';
  checks: { answerTerms: boolean; citations: boolean; expectedSource: boolean };
  evidenceIds: string[];
  failure?: FailureDetail;
  sendDiagnostic?: SendDiagnostic;
}
export type RuntimeConnection = 'connecting' | 'connected' | 'disconnected' | 'unknown';
export type RuntimeLifecycle = 'starting' | 'ready' | 'stopping';
export interface RuntimeDiagnosticSnapshot {
  instanceId: string;
  pid: number;
  processIdentity: string | null;
  managedStartupId?: string;
  databasePathHash: string;
  groups?: string[];
  startedAt: number;
  heartbeatAt: number;
  connection: RuntimeConnection;
  lifecycle: RuntimeLifecycle;
  provider: string;
  model: string;
  gitRevision: string | null;
  gitDirty: boolean | null;
}
