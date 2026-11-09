export type { SendResult } from './send-diagnostic.ts';
import type { SendResult } from './send-diagnostic.ts';
import type { SendDiagnostic } from './send-diagnostic.ts';
import type { FailureDetail, FormatFailureDetail, SupplementFailureDetail } from './model-failure.ts';

export type GroupScope = string & { readonly __group: unique symbol };

export function groupScope(value: string): GroupScope {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw new Error('Invalid group scope');
  return value as GroupScope;
}

export interface Evidence {
  id: string;
  title: string;
  locator: string;
  text: string;
  kind: 'local' | 'web';
  url?: string;
}

export interface Question {
  key: string;
  group: GroupScope;
  messageId: string;
  senderId?: string;
  text: string;
}

export interface SourceInput {
  key: string;
  title: string;
  text: string;
  kind: 'local' | 'web';
  url?: string;
}

export type ModelResult =
  | { kind: 'answered'; text: string; evidenceIds: string[] }
  | { kind: 'need-more' }
  | { kind: 'unknown' };

export type AgentTerminal = ModelResult | { kind: 'chat'; text: string } | { kind: 'clarify'; text: string; options: string[] } | { kind: 'recalled'; text: string; historyIds: string[] } | { kind: 'contextual'; basis: 'self' | 'preferences' | 'user-text' | 'creative'; text: string } | { kind: 'contextual'; basis: 'conversation'; replyId: string; quote: string; text: string };
export type AgentAction = AgentTerminal | { kind: 'search'; query: string } | { kind: 'local-search'; query?: string } | { kind: 'history-search'; query: string; after?: number; before?: number } | { kind: 'history-read'; id: string; offset?: number } | { kind: 'read-url'; url: string; offset?: number } | { kind: 'self-info'; topic: 'runtime' | 'preferences' | 'capabilities' } | { kind: 'source-list' } | { kind: 'invalid'; failure?: FormatFailureDetail };
export interface PublicModelInfo { provider: string; configuredModel: string }
export interface ConversationReply { id: string; text: string }
export interface AgentFeedback { code: 'invalid-action' | 'invalid-citation' | 'acquisition-required' | 'tool-result'; message: string }
export interface AgentContext {
  conversation?: import('./conversation.ts').ConversationState;
  preferences?: readonly import('./memory.ts').Preference[];
  recalled?: readonly import('./memory.ts').RecallHit[];
  toolsUsed: readonly string[];
  lastToolResult?: 'evidence' | 'empty' | 'denied' | 'failed' | 'budget-exhausted';
  lastActionInvalid?: boolean;
  step?: number;
  now?: number;
  prompt?: import('./prompt-context.ts').PromptRequest;
  self?: PublicModelInfo & { capabilities: readonly string[] };
  feedback?: AgentFeedback;
  replies?: readonly ConversationReply[];
}

export interface AnswerModel {
  readonly promptIdentity?: string;
  readonly publicInfo?: PublicModelInfo;
  forTurn?(): AnswerModel;
  answer(question: string, evidence: readonly Evidence[], signal?: AbortSignal): Promise<ModelResult>;
  act?(question: string, evidence: readonly Evidence[], step: number, context: AgentContext, signal?: AbortSignal): Promise<AgentAction>;
}

export interface Transport {
  send(question: Question, text: string): Promise<SendResult>;
}

export type MessageState = 'processing' | 'sending' | 'sent' | 'uncertain' | 'failed';

export type TurnResult =
  | { kind: 'ignored' | 'duplicate' }
  | { kind: 'replied'; text: string }
  | { kind: 'failed' | 'uncertain' };

export type SupplementResult =
  | { kind: 'evidence'; evidence: Evidence[] }
  | { kind: 'denied' }
  | { kind: 'empty' }
  | { kind: 'failed'; failure?: SupplementFailureDetail };

export interface Supplement {
  retrieve(question: string, proposedQuery?: string, signal?: AbortSignal): Promise<SupplementResult>;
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
  startedAt: number;
  heartbeatAt: number;
  connection: RuntimeConnection;
  lifecycle: RuntimeLifecycle;
  provider: string;
  model: string;
  gitRevision: string | null;
  gitDirty: boolean | null;
}
