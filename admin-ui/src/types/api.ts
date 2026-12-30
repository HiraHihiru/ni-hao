export type ApiEnvelope<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code?: string };

export interface AuthSessionData {
  authenticated: boolean;
  authRequired: boolean;
}

export interface MetaCapabilities {
  lifecycle: boolean;
  backup: boolean;
  inventory: boolean;
  traces: boolean;
  qqStatus?: boolean;
  settings?: boolean;
}

export interface MetaLinks {
  onebotWebuiUrl?: string;
  phoenixUiUrl?: string;
}

export interface MetaData {
  group: string;
  groups: string[];
  groupAliases: Record<string, string>;
  readonly: boolean;
  authRequired: boolean;
  setupRequired?: boolean;
  onebotEnabled?: boolean;
  defaultWorkspaceDir?: string;
  workspaceDir?: string;
  manifestPath?: string;
  capabilities: MetaCapabilities;
  links?: MetaLinks;
}

export interface OpsRuntimeDetail {
  pid?: number;
  instanceId?: string;
  model?: string;
  provider?: string;
  gitRevision?: string;
  gitDirty?: boolean;
  startedAt?: string;
  groups?: string[];
  [key: string]: unknown;
}

export interface OpsServiceObservation {
  service: string;
  check: string;
  status: string;
  informational?: boolean;
}

export type QqOnlineState =
  | "online"
  | "offline"
  | "unreachable"
  | "auth-failed"
  | "timeout"
  | "not-configured"
  | "error";

export interface QqOnlineStatusData {
  configured: boolean;
  checkedAt: string;
  state: QqOnlineState;
  online: boolean | null;
  good: boolean | null;
  reason?: string;
}

export interface OpsHealthData {
  group: string;
  groups: string[];
  groupAliases?: Record<string, string>;
  readonly: boolean;
  database: {
    exists: boolean;
    integrity: string;
    scope?: string;
    sources?: number;
    chunks?: number;
    messages?: number;
    states?: Record<string, number>;
    total?: {
      sources: number;
      chunks: number;
      messages: number;
      states: Record<string, number>;
    };
    reason?: string;
  };
  runtime: {
    runtimeStatus: string;
    process: string;
    heartbeatAgeMs: number | null;
    connection: string;
    lastConnection?: string | null;
    lifecycle?: string;
    runtime: OpsRuntimeDetail | null;
  };
  services: {
    configured?: boolean;
    ready?: boolean;
    scope?: string;
    qqLogin?: string;
    messageDelivery?: string;
    modelAndSearch?: string;
    observations?: OpsServiceObservation[];
  };
}

export type LifecycleAction = "start" | "stop" | "restart" | "check-model";

export interface OpsBackupData {
  filename: string;
  kind: string;
  integrity: string;
  sources: number;
  chunks: number;
  messages: number;
}

export interface StageFailureView {
  kind: string;
  code: string;
  phase?: "search" | "page";
  httpStatus?: number;
  errorType?: string;
  errorCode?: string;
  errorParam?: string;
  tool?: string;
  reason?: string;
  field?: string;
}

export interface PageReadFailureView {
  candidate: number;
  code: string;
  httpStatus?: number;
}

export interface SendDiagnosticView {
  reason: string;
  retcode?: number;
  echo?: string;
}

export interface DiagnosticStageView {
  stage?: string;
  name?: string;
  result?: string;
  status?: string;
  durationMs?: number;
  recordedAt?: number;
  evidenceIds?: string[];
  errorCategory?: string;
  failure?: StageFailureView;
  pageFailures?: PageReadFailureView[];
  searchMeta?: SearchMetaView;
  sendDiagnostic?: SendDiagnosticView;
  [key: string]: unknown;
}

export interface ModelUsageItemView {
  provider: string;
  kind?: "turn" | "compaction";
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite30mTokens?: number;
  cacheWrite12hTokens?: number;
  durationMs: number;
}

export interface ModelProgressItemView {
  provider: string;
  startedAt: number;
  durationMs: number;
  headersMs?: number;
  firstEventMs?: number;
  firstProgressMs?: number;
  lastProgressMs?: number;
  terminalMs?: number;
  closedMs?: number;
  httpStatus?: number;
  endReason: string;
}

export interface TraceDetailView {
  schemaVersion?: number;
  mode?: string;
  runId?: string;
  provenance?: string;
  sourceCompatibility?: string;
  integrity?: string;
  complete?: boolean;
  replayEligible?: boolean;
  replayValidation?: string;
  incompleteReason?: string;
  replayReason?: string;
  outcome?: {
    semantic?: string;
    delivery?: string;
    reason?: string;
    ledger?: string;
  };
  counts?: {
    entries?: number;
    observations?: number;
    byPort?: Record<string, number>;
  };
  sends?: Array<{ kind?: string; diagnostic?: SendDiagnosticView }>;
  stages?: DiagnosticStageView[];
  modelUsage?: ModelUsageItemView[];
  modelProgress?: ModelProgressItemView[];
  outputTruncated?: boolean;
  [key: string]: unknown;
}

export interface OpsDiagnoseData {
  status: string;
  runtimeStatus?: string;
  process?: string;
  heartbeatAgeMs?: number | null;
  connection?: string;
  lifecycle?: unknown;
  ledgerState?: unknown;
  attempts?: number | null;
  stages?: DiagnosticStageView[];
  modelUsage?: ModelUsageItemView[] | Record<string, unknown> | null;
  modelProgress?: ModelProgressItemView[] | Record<string, unknown> | null;
  runtime?: OpsRuntimeDetail | null;
  [key: string]: unknown;
}

export interface TraceFileItem {
  name: string;
  bytes: number;
  updatedAt: string;
  group?: string;
  messageId?: string;
}

export type MessageLedgerState = "processing" | "sending" | "sent" | "uncertain" | "failed";

export interface RecentMessageItem {
  messageId: string;
  state: MessageLedgerState;
  attempts: number;
  questionPreview: string;
  stageCount: number;
  totalDurationMs: number;
  lastRecordedAt: number | null;
  lastErrorCategory: string | null;
}

export interface OpsMessagesData {
  group: string;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: RecentMessageItem[];
}

export interface OpsTracesData {
  group?: string;
  total: number;
  totalAll?: number;
  files: TraceFileItem[];
}

export interface KbSourceItem {
  sourceId: string;
  title: string;
  kind: string;
  visibility: string;
  status: string;
  sourceType: string;
  origin?: string;
  url?: string;
  chunkCount: number;
}

export interface KbSourcesResponse {
  group: string;
  total: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  items: KbSourceItem[];
}

export interface KbSourceDetailResponse extends KbSourceItem {
  group: string;
  offset: number;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  text: string;
}

export interface KbSearchResultItem {
  evidenceId: string;
  sourceId: string;
  title: string;
  locator: string;
  text: string;
  kind: string;
  visibility: string;
  url?: string;
  origin?: string;
}

export interface KbSearchResponse {
  group: string;
  clearance: string;
  count: number;
  results: KbSearchResultItem[];
}

export interface DreamOpenGapsSummary {
  totalOpen: number;
  bySignal: Record<string, number>;
}

export interface DreamQueueItem {
  id: string;
  group?: string;
  runId?: string;
  kind: string;
  status: string;
  title?: string;
  draftSourceId?: string | null;
  targetSourceId?: string;
  mergeMode?: string;
  preview?: string;
  previewTruncated?: boolean;
  payload?: {
    kind?: string;
    topic?: string;
    summary?: string;
    suggestedTitle?: string;
    draftMarkdown?: string;
    question?: string;
    context?: string;
    observedAnswer?: string;
    expectedBehavior?: string;
    qaPairs?: Array<{ question: string; answer: string }>;
    rubric?: Array<{ id: string; criterion: string; severity: string }>;
    sourceId?: string;
    sourceTitle?: string;
    targetHeading?: string;
    tags?: string[];
    faqQueries?: string[];
    targetSourceId?: string;
    mergeMode?: string;
    [key: string]: unknown;
  };
  evidenceRefs?: string[];
  createdAt?: number | string;
  reviewedAt?: number | string | null;
  reviewedBy?: string | null;
  [key: string]: unknown;
}

export type DreamScheduleFrequency = "daily" | "interval";

export interface ManagedTracingView {
  enabled: boolean;
  endpoint: string;
}

export interface ManagedDreamScheduleView {
  enabled: boolean;
  frequency: DreamScheduleFrequency;
  dailyTime: string;
  intervalHours: number;
  mode: "all" | "gaps" | "group";
  groups: string[];
  sinceHours: number;
  maxMessages: number;
  maxGaps: number;
  maxLlmCalls: number;
  demo: boolean;
  includeReport?: boolean;
  armedAt?: string;
  lastRunAt?: string;
  lastStatus?: "ok" | "error" | "skipped";
  lastSummary?: string;
}

export interface DreamGroupCursorView {
  lastReceivedAt: number;
  lastRowId: number;
  lastMessageId?: string;
  updatedAt: number;
}

export interface DreamModelInfoView {
  source: "managed-dpapi" | "env" | "unconfigured";
  profileId?: string;
  profileLabel?: string;
  model?: string;
}

export interface DreamScheduleResponse {
  group?: string;
  scope?: "group" | "global-fallback" | "default";
  config: ManagedDreamScheduleView;
  runtime: {
    running: boolean;
    nextRunAt: string | null;
    model: DreamModelInfoView;
  };
}

export interface DreamQueueResponse {
  group: string;
  status: string;
  count: number;
  openGaps: DreamOpenGapsSummary | number;
  items: DreamQueueItem[];
  cursor?: DreamGroupCursorView | null;
  lastRun?: Record<string, unknown> | null;
  modelInfo?: DreamModelInfoView;
}

export interface DreamItemDetailResponse {
  group: string;
  item: DreamQueueItem;
}

export interface DreamReportItem {
  runId: string;
  group: string;
  mode: string;
  startedAt: number;
  finishedAt: number;
  date: string;
  gapsProcessed: number;
  messagesProcessed: number;
  llmCalls: number;
  reportMarkdown?: string;
  hasReport?: boolean;
}

export interface DreamReportDetailResponse {
  group: string;
  report: DreamReportItem & { reportMarkdown: string };
}

export interface DreamReportsResponse {
  group: string;
  count: number;
  items: DreamReportItem[];
}

export type ModelVendor = "openai" | "deepseek" | "custom";
export type ModelToolMode = "native" | "json";
export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface ModelProfileView {
  id: string;
  label: string;
  provider?: "openai" | string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyHint?: string;
  toolMode?: ModelToolMode;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  timeoutMs?: number;
}

export interface ModelProfileInput {
  id: string;
  label: string;
  provider?: "openai";
  baseUrl: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
  toolMode?: ModelToolMode;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  supportsVision?: boolean;
  timeoutMs?: number;
}

export interface ManagedOneBotSettingsView {
  enabled: boolean;
  selfId: string;
  groups: string[];
  primaryGroup?: string;
  groupAliases?: Record<string, string>;
  wsUrl?: string;
  hasToken: boolean;
  tokenHint?: string;
  webuiUrl?: string;
  longReplyForwardEnabled?: boolean;
  longReplyForwardThreshold?: number;
}

export type SearchProviderId = "tavily" | "tinyfish";

export interface ManagedSearchProviderItem {
  id: SearchProviderId;
  enabled: boolean;
}

export interface TestSearchInput {
  provider: SearchProviderId;
  apiKey?: string;
  query?: string;
}

export interface TestSearchResult {
  ok: boolean;
  provider: SearchProviderId;
  keyCount: number;
  resultCount?: number;
  latencyMs: number;
  code?: string;
  httpStatus?: number;
  message?: string;
}

export interface SearchProviderAttemptView {
  provider: string;
  status: string;
  httpStatus?: number;
  candidateCount?: number;
  code?: string;
}

export interface SearchMetaView {
  provider?: string;
  attempts?: SearchProviderAttemptView[];
}

export interface GroupAccessOverrideView {
  publicWeb?: "allowed" | "forbidden";
  channelClearance?: "public" | "private";
  recentGroupMaxMinutes?: number;
  recentGroupTaintMode?: "balanced" | "strict";
  groupChatSearch?: "allowed" | "forbidden";
}

export interface ManagedWebAndAccessView {
  publicWebEnabled: boolean;
  hasTavilyKey: boolean;
  tavilyKeyHint?: string;
  hasTinyfishKey?: boolean;
  tinyfishKeyHint?: string;
  tavilyKeyCount?: number;
  tinyfishKeyCount?: number;
  searchProviders?: ManagedSearchProviderItem[];
  adminIds: string[];
  channelClearance: "private" | "public";
  groupChatSearch?: "allowed" | "forbidden";
  groupMessageRetentionDays?: number;
  groupPolicies?: Record<string, GroupAccessOverrideView>;
}

export interface ManagedDirectoriesView {
  workspaceDir?: string;
  database?: string;
  logDirectory?: string;
  stateDirectory?: string;
  backupDir?: string;
  captureDir?: string;
  inventoryPath?: string;
}

export interface ManagedSettingsView {
  managedConfigActive: boolean;
  previousConfigPath?: string;
  deploymentId?: string;
  workspaceDir?: string;
  manifestPath?: string;
  models: {
    activeProfileId: string;
    fallbackProfileId?: string;
    dreamProfileId?: string;
    profiles: ModelProfileView[];
  };
  onebot: ManagedOneBotSettingsView;
  webAndAccess: ManagedWebAndAccessView;
  directories: ManagedDirectoriesView;
  tracing?: ManagedTracingView;
  dreamSchedule?: ManagedDreamScheduleView;
}

export interface SetupStatusData {
  setupRequired: boolean;
  defaultWorkspaceDir: string;
  workspaceDir?: string;
  manifestPath?: string;
  readonly?: boolean;
}

export interface SetupInitializeInput {
  workspaceDir?: string;
  deploymentId?: string;
  model: ModelProfileInput;
  onebot?: {
    enabled: boolean;
    selfId?: string;
    groups?: string[];
    primaryGroup?: string;
    groupAliases?: Record<string, string>;
    wsUrl?: string;
    token?: string;
    webuiUrl?: string;
  };
}

export interface UpdateModelsInput {
  activeProfileId: string;
  fallbackProfileId?: string;
  dreamProfileId?: string;
  profiles: ModelProfileInput[];
}

export interface UpdateOneBotInput {
  enabled: boolean;
  selfId?: string;
  groups?: string[];
  primaryGroup?: string;
  groupAliases?: Record<string, string>;
  wsUrl?: string;
  token?: string;
  clearToken?: boolean;
  webuiUrl?: string;
  longReplyForwardEnabled?: boolean;
  longReplyForwardThreshold?: number;
}

export interface UpdateAccessInput {
  publicWebEnabled: boolean;
  tavilyKey?: string;
  clearTavilyKey?: boolean;
  tinyfishKey?: string;
  clearTinyfishKey?: boolean;
  searchProviders?: ManagedSearchProviderItem[];
  adminIds: string[];
  channelClearance: "private" | "public";
  groupChatSearch?: "allowed" | "forbidden";
  groupMessageRetentionDays?: number;
  groupPolicies?: Record<string, GroupAccessOverrideView>;
}

export interface UpdateDirectoriesInput {
  database: string;
  backupDir: string;
  logDirectory: string;
  stateDirectory: string;
  captureDir: string;
  inventoryPath?: string;
}

export interface TestModelInput {
  profileId?: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  toolMode?: ModelToolMode;
  reasoningEffort?: ReasoningEffort;
  maxOutputTokens?: number;
  timeoutMs?: number;
}

export interface ModelProbeResult {
  reachable: boolean;
  latencyMs?: number;
  provider?: string;
  httpStatus?: number;
  code?: string;
  message: string;
  suggestion?: string;
}

export interface TestOneBotInput {
  wsUrl?: string;
  token?: string;
}

export interface OneBotProbeResult {
  configured?: boolean;
  checkedAt?: string;
  state: QqOnlineState;
  online: boolean | null;
  good: boolean | null;
  reason?: string;
}

export interface GroupPreferencesView {
  group: string;
  defaultPersona: string;
  hardPolicy: string;
  revision: number;
  updatedAt: number;
  limits: {
    defaultPersonaMaxChars: number;
    hardPolicyMaxChars: number;
  };
}

export interface GroupPreferencesUpdateInput {
  group?: string;
  defaultPersona: string;
  hardPolicy: string;
}
