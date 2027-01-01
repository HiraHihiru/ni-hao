import type {
  ApiEnvelope,
  AuthSessionData,
  DreamItemDetailResponse,
  DreamQueueResponse,
  DreamReportDetailResponse,
  DreamReportsResponse,
  DreamScheduleResponse,
  GroupPreferencesUpdateInput,
  GroupPreferencesView,
  KbSearchResponse,
  KbSourceDetailResponse,
  KbSourcesResponse,
  LifecycleAction,
  ManagedDreamScheduleView,
  ManagedSettingsView,
  MetaData,
  ModelProbeResult,
  OneBotProbeResult,
  OpsBackupData,
  OpsDiagnoseData,
  OpsHealthData,
  OpsMessagesData,
  OpsTracesData,
  QqOnlineStatusData,
  SetupInitializeInput,
  SetupStatusData,
  TestModelInput,
  TestOneBotInput,
  TestSearchInput,
  TestSearchResult,
  UpdateAccessInput,
  UpdateDirectoriesInput,
  UpdateModelsInput,
  UpdateOneBotInput,
} from "@/types/api";

export class ApiError extends Error {
  readonly code?: string;
  readonly status: number;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function buildQuery(params: Record<string, string | number | boolean | undefined | null>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      sp.set(k, String(v));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : "";
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...init?.headers,
    },
  });

  let payload: ApiEnvelope<T> | null = null;
  try {
    payload = (await res.json()) as ApiEnvelope<T>;
  } catch {
    throw new ApiError(`HTTP ${res.status} (${res.statusText || "Invalid JSON"})`, res.status);
  }

  if (!res.ok || !payload || !payload.ok) {
    const errPayload = payload as { ok: false; error?: string; code?: string } | null;
    throw new ApiError(
      errPayload?.error || `Request failed with status ${res.status}`,
      res.status,
      errPayload?.code
    );
  }

  return payload.data;
}

export const api = {
  auth: {
    session: () => request<AuthSessionData>("/api/auth/session"),
    login: (token: string) =>
      request<{ authenticated: true }>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ token }),
      }),
    logout: () =>
      request<{ authenticated: false }>("/api/auth/logout", {
        method: "POST",
      }),
  },

  meta: {
    get: (group?: string) => request<MetaData>(`/api/meta${buildQuery({ group })}`),
  },

  ops: {
    health: (group?: string) => request<OpsHealthData>(`/api/ops/health${buildQuery({ group })}`),
    qqStatus: () => request<QqOnlineStatusData>("/api/ops/qq-status"),
    lifecycle: (action: LifecycleAction, timeoutSeconds?: number) =>
      request<Record<string, unknown>>("/api/ops/lifecycle", {
        method: "POST",
        body: JSON.stringify({ action, ...(timeoutSeconds ? { timeoutSeconds } : {}) }),
      }),
    backup: () =>
      request<OpsBackupData>("/api/ops/backup", {
        method: "POST",
      }),
    diagnose: (group: string | undefined, messageId: string) =>
      request<OpsDiagnoseData>(`/api/ops/diagnose${buildQuery({ group, messageId })}`),
    messages: (params: {
      group?: string;
      state?: string;
      offset?: number;
      limit?: number;
    }) => request<OpsMessagesData>(`/api/ops/messages${buildQuery(params)}`),
    traces: (group?: string) =>
      request<OpsTracesData>(`/api/ops/traces${buildQuery({ group })}`),
    traceDetail: (file: string) =>
      request<Record<string, unknown>>(`/api/ops/traces/${encodeURIComponent(file)}`),
  },

  kb: {
    sources: (params: {
      group?: string;
      status?: string;
      visibility?: string;
      sourceType?: string;
      offset?: number;
      limit?: number;
    }) => request<KbSourcesResponse>(`/api/kb/sources${buildQuery(params)}`),

    sourceDetail: (
      sourceId: string,
      params: { group?: string; offset?: number; maxChars?: number }
    ) =>
      request<KbSourceDetailResponse>(
        `/api/kb/sources/${encodeURIComponent(sourceId)}${buildQuery(params)}`
      ),

    patchStatus: (
      sourceId: string,
      body: { group?: string; status: string; visibility?: string }
    ) =>
      request<Record<string, unknown>>(`/api/kb/sources/${encodeURIComponent(sourceId)}/status`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }),

    deleteSource: (sourceId: string, params: { group?: string }) =>
      request<{ group: string; sourceId: string; deleted: boolean; title: string; deletedChunks: number }>(
        `/api/kb/sources/${encodeURIComponent(sourceId)}${buildQuery(params)}`,
        { method: "DELETE" }
      ),

    search: (body: { group?: string; query: string; limit?: number; clearance?: string }) =>
      request<KbSearchResponse>("/api/kb/search", {
        method: "POST",
        body: JSON.stringify(body),
      }),

    importFile: (body: {
      group?: string;
      fileName: string;
      contentBase64: string;
      title?: string;
      key?: string;
      visibility?: string;
      origin?: string;
      aiTagging?: boolean;
    }) =>
      request<Record<string, unknown>>("/api/kb/import", {
        method: "POST",
        body: JSON.stringify({ format: "file", ...body }),
      }),

    importMarkdown: (body: {
      group?: string;
      key: string;
      title: string;
      markdown: string;
      visibility?: string;
      origin?: string;
      aiTagging?: boolean;
    }) =>
      request<Record<string, unknown>>("/api/kb/import", {
        method: "POST",
        body: JSON.stringify({ format: "markdown", ...body }),
      }),

    importUrls: (body: { group?: string; urls: string[] }) =>
      request<Record<string, unknown>>("/api/kb/import", {
        method: "POST",
        body: JSON.stringify({ format: "urls", ...body }),
      }),

    importQa: (body: {
      group?: string;
      key: string;
      title: string;
      records: Array<{ question: string; answer: string; origin?: string }>;
      visibility?: string;
    }) =>
      request<Record<string, unknown>>("/api/kb/import", {
        method: "POST",
        body: JSON.stringify({ format: "qa", ...body }),
      }),
  },

  dream: {
    queue: (params: {
      group?: string;
      status?: string;
      kind?: string;
      view?: "summary" | "full";
      limit?: number;
      gapSinceHours?: number;
    }) => request<DreamQueueResponse>(`/api/dream/queue${buildQuery(params)}`),

    itemDetail: (itemId: string, params?: { group?: string }) =>
      request<DreamItemDetailResponse>(
        `/api/dream/items/${encodeURIComponent(itemId)}${buildQuery(params ?? {})}`
      ),

    reports: (params: { group?: string; limit?: number; includeReport?: boolean }) =>
      request<DreamReportsResponse>(`/api/dream/reports${buildQuery(params)}`),

    reportDetail: (runId: string, params?: { group?: string }) =>
      request<DreamReportDetailResponse>(
        `/api/dream/reports/${encodeURIComponent(runId)}${buildQuery(params ?? {})}`
      ),

    run: (
      body: {
        group?: string;
        mode?: string;
        sinceHours?: number;
        dryRun?: boolean;
        demo?: boolean;
        includeReport?: boolean;
        useCursor?: boolean;
        resetCursor?: boolean;
        maxMessages?: number;
        maxGaps?: number;
        maxLlmCalls?: number;
      },
      options?: { signal?: AbortSignal }
    ) =>
      request<Record<string, unknown>>("/api/dream/run", {
        method: "POST",
        body: JSON.stringify(body),
        ...(options?.signal ? { signal: options.signal } : {}),
      }),

    schedule: (group?: string) =>
      request<DreamScheduleResponse>(`/api/dream/schedule${buildQuery({ group })}`),

    updateSchedule: (body: Partial<ManagedDreamScheduleView> & { group?: string }) =>
      request<DreamScheduleResponse>("/api/dream/schedule", {
        method: "PUT",
        body: JSON.stringify(body),
      }),

    resetCursor: (group?: string) =>
      request<{ group: string; reset: boolean }>("/api/dream/cursor/reset", {
        method: "POST",
        body: JSON.stringify({ ...(group ? { group } : {}) }),
      }),

    review: (
      itemId: string,
      body: {
        group?: string;
        action: "approve" | "reject";
        visibility?: string;
        reviewer?: string;
        title?: string;
        markdown?: string;
      }
    ) =>
      request<Record<string, unknown>>(`/api/dream/items/${encodeURIComponent(itemId)}/review`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
  },

  setup: {
    status: () => request<SetupStatusData>("/api/setup/status"),
    initialize: async (body: SetupInitializeInput) => {
      const res = await request<{ settings: ManagedSettingsView } | ManagedSettingsView>(
        "/api/setup/initialize",
        { method: "POST", body: JSON.stringify(body) }
      );
      return "settings" in res ? res.settings : res;
    },
    importManifest: async (body: { manifestPath: string }) => {
      const res = await request<{ settings: ManagedSettingsView } | ManagedSettingsView>(
        "/api/setup/import-manifest",
        { method: "POST", body: JSON.stringify(body) }
      );
      return "settings" in res ? res.settings : res;
    },
  },

  settings: {
    get: () => request<ManagedSettingsView>("/api/settings"),
    updateModels: async (body: UpdateModelsInput) => {
      const res = await request<{ settings: ManagedSettingsView } | ManagedSettingsView>(
        "/api/settings/models",
        { method: "PUT", body: JSON.stringify(body) }
      );
      return "settings" in res ? res.settings : res;
    },
    updateOneBot: async (body: UpdateOneBotInput) => {
      const res = await request<{ settings: ManagedSettingsView } | ManagedSettingsView>(
        "/api/settings/onebot",
        { method: "PUT", body: JSON.stringify(body) }
      );
      return "settings" in res ? res.settings : res;
    },
    updateAccess: async (body: UpdateAccessInput) => {
      const res = await request<{ settings: ManagedSettingsView } | ManagedSettingsView>(
        "/api/settings/access",
        { method: "PUT", body: JSON.stringify(body) }
      );
      return "settings" in res ? res.settings : res;
    },
    updateDirectories: async (body: UpdateDirectoriesInput) => {
      const res = await request<{ settings: ManagedSettingsView } | ManagedSettingsView>(
        "/api/settings/directories",
        { method: "PUT", body: JSON.stringify(body) }
      );
      return "settings" in res ? res.settings : res;
    },
    updateTracing: async (body: { enabled: boolean; endpoint: string; captureDir?: string }) => {
      const res = await request<{ settings: ManagedSettingsView } | ManagedSettingsView>(
        "/api/settings/tracing",
        { method: "PUT", body: JSON.stringify(body) }
      );
      return "settings" in res ? res.settings : res;
    },
    testModel: (body: TestModelInput) =>
      request<ModelProbeResult>("/api/settings/test-model", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    testOneBot: (body: TestOneBotInput) =>
      request<OneBotProbeResult>("/api/settings/test-onebot", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    testSearch: (body: TestSearchInput) =>
      request<TestSearchResult>("/api/settings/test-search", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    groupPreferences: (group?: string) =>
      request<GroupPreferencesView>(`/api/settings/group-preferences${buildQuery({ group })}`),
    saveGroupPreferences: (body: GroupPreferencesUpdateInput) =>
      request<GroupPreferencesView>("/api/settings/group-preferences", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
  },
};
