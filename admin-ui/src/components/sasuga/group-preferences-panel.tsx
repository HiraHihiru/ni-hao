import * as React from "react";
import {
  Bot,
  Database,
  Layers,
  Loader2,
  Save,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import type { GroupPreferencesView, MetaData } from "@/types/api";
import { api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { HudFrame } from "@/components/sasuga/hud-frame";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useToast } from "@/components/ui/toast";

interface GroupPreferencesPanelProps {
  meta: MetaData | null;
  readonly: boolean;
  refreshTick: number;
}

interface PreferenceTemplate {
  id: string;
  label: string;
  defaultPersona: string;
  hardPolicy: string;
}

const PREFERENCE_TEMPLATES: PreferenceTemplate[] = [
  {
    id: "tech",
    label: "技术交流群",
    defaultPersona:
      "保持专业、克制、结构化的工程师风格。优先给出可直接验证的命令、代码片段与关键结论，避免冗长寒暄。",
    hardPolicy:
      "禁止编造未验证的 API、文件路径或命令参数；不确定时必须明确说明需要核对。",
  },
  {
    id: "neko",
    label: "轻松猫娘群",
    defaultPersona:
      "语气轻快可爱，适当带一点猫娘口癖（如“喵~”），对群友保持友好耐心，同时把正事讲清楚。",
    hardPolicy:
      "涉及故障排查、权限操作或关键事实结论时，必须先给出清晰准确的技术说明，不可因卖萌省略关键步骤或风险提示。",
  },
  {
    id: "ops",
    label: "正式运维群",
    defaultPersona:
      "采用简洁、严谨、低噪的运维值守口吻：先给结论与影响面，再列排查步骤、回滚方案与观测指标。",
    hardPolicy:
      "严禁建议未经过确认的破坏性操作（如直接删库、强制清理状态）；任何变更建议都需附带验证与回滚前提。",
  },
];

const DEFAULT_LIMITS = {
  defaultPersonaMaxChars: 800,
  hardPolicyMaxChars: 800,
};

function formatGroupLabel(group: string, aliases?: Record<string, string>): string {
  const alias = aliases?.[group]?.trim();
  if (alias && alias !== group) {
    return `${alias} (${group})`;
  }
  return group;
}

function formatUpdatedAt(ts: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) {
    return "尚未保存";
  }
  try {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return String(ts);
  }
}

export function GroupPreferencesPanel({
  meta,
  readonly,
  refreshTick,
}: GroupPreferencesPanelProps) {
  const { pushToast } = useToast();

  const groupOptions = React.useMemo(() => {
    const list = [...(meta?.groups ?? [])];
    if (meta?.group && !list.includes(meta.group)) {
      list.unshift(meta.group);
    }
    return list;
  }, [meta?.group, meta?.groups]);

  const [selectedGroup, setSelectedGroup] = React.useState<string>(
    () => meta?.group ?? meta?.groups?.[0] ?? ""
  );
  const [loading, setLoading] = React.useState<boolean>(true);
  const [saving, setSaving] = React.useState<boolean>(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [prefView, setPrefView] = React.useState<GroupPreferencesView | null>(null);
  const [defaultPersona, setDefaultPersona] = React.useState<string>("");
  const [hardPolicy, setHardPolicy] = React.useState<string>("");

  React.useEffect(() => {
    if (groupOptions.length === 0) return;
    setSelectedGroup((prev) => {
      if (prev && groupOptions.includes(prev)) return prev;
      return meta?.group && groupOptions.includes(meta.group)
        ? meta.group
        : groupOptions[0] ?? "";
    });
  }, [groupOptions, meta?.group]);

  React.useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const data = await api.settings.groupPreferences(selectedGroup || undefined);
        if (cancelled) return;
        setPrefView(data);
        setDefaultPersona(data.defaultPersona ?? "");
        setHardPolicy(data.hardPolicy ?? "");
        if (!selectedGroup && data.group) {
          setSelectedGroup(data.group);
        }
      } catch (err) {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : "加载群 Bot 偏好失败");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [selectedGroup, refreshTick]);

  const limits = prefView?.limits ?? DEFAULT_LIMITS;
  const personaOverLimit = defaultPersona.length > limits.defaultPersonaMaxChars;
  const policyOverLimit = hardPolicy.length > limits.hardPolicyMaxChars;
  const overLimit = personaOverLimit || policyOverLimit;

  const applyTemplate = (tpl: PreferenceTemplate) => {
    if (readonly || saving) return;
    setDefaultPersona(tpl.defaultPersona);
    setHardPolicy(tpl.hardPolicy);
    pushToast({
      tone: "info",
      title: `已套用模板「${tpl.label}」`,
      detail: "已填入草稿区，确认无误后请点击「保存本群偏好」生效。",
    });
  };

  const handleSave = async () => {
    if (readonly || saving || overLimit) return;
    setSaving(true);
    try {
      const saved = await api.settings.saveGroupPreferences({
        ...(selectedGroup ? { group: selectedGroup } : {}),
        defaultPersona,
        hardPolicy,
      });
      setPrefView(saved);
      setDefaultPersona(saved.defaultPersona ?? "");
      setHardPolicy(saved.hardPolicy ?? "");
      pushToast({
        tone: "success",
        title: "群 Bot 偏好已保存",
        detail: `群 ${formatGroupLabel(saved.group, meta?.groupAliases)} · Revision #${saved.revision} 已实时生效`,
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "保存群 Bot 偏好失败",
        detail: err instanceof Error ? err.message : "请稍后重试",
      });
    } finally {
      setSaving(false);
    }
  };

  const handleClearAndSave = async () => {
    if (readonly || saving) return;
    setSaving(true);
    try {
      const saved = await api.settings.saveGroupPreferences({
        ...(selectedGroup ? { group: selectedGroup } : {}),
        defaultPersona: "",
        hardPolicy: "",
      });
      setPrefView(saved);
      setDefaultPersona(saved.defaultPersona ?? "");
      setHardPolicy(saved.hardPolicy ?? "");
      pushToast({
        tone: "success",
        title: "已清空本群偏好并保存",
        detail: `群 ${formatGroupLabel(saved.group, meta?.groupAliases)} 已恢复默认行为（Revision #${saved.revision}）`,
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "清空并保存失败",
        detail: err instanceof Error ? err.message : "请稍后重试",
      });
    } finally {
      setSaving(false);
    }
  };

  const activeGroupLabel = selectedGroup
    ? formatGroupLabel(selectedGroup, meta?.groupAliases)
    : prefView?.group
      ? formatGroupLabel(prefView.group, meta?.groupAliases)
      : "默认群";

  return (
    <HudFrame
      tag="GROUP PREFS"
      title={
        <span className="flex min-w-0 items-center gap-2 break-words">
          <Bot className="h-4 w-4 shrink-0 text-cyan-300" />
          <span className="min-w-0 break-words">群 Bot 偏好与裁决规则</span>
        </span>
      }
      subtitle="按群配置默认人设与不可覆盖的硬性规范，即时写入 SQLite 并热生效"
      rightSlot={
        <Badge variant="emerald" className="max-w-full shrink-0">
          <Database className="h-3 w-3 shrink-0" />
          <span className="truncate">SQLite 热生效</span>
        </Badge>
      }
    >
      <div className="min-w-0 space-y-4">
        {/* Group Selector & Status Strip */}
        <div className="grid min-w-0 gap-3 rounded-md border border-cyan-400/15 bg-[#07090f] p-3 md:grid-cols-[minmax(0,280px)_minmax(0,1fr)] md:items-end">
          <div className="min-w-0 space-y-1.5">
            <label className="block text-xs font-medium text-cyan-200">
              目标群聊 (group)
            </label>
            {groupOptions.length > 0 ? (
              <Select
                value={selectedGroup}
                onValueChange={setSelectedGroup}
                disabled={loading && !prefView}
              >
                <SelectTrigger className="h-9 min-w-0 text-xs">
                  <SelectValue placeholder="选择群聊" />
                </SelectTrigger>
                <SelectContent>
                  {groupOptions.map((g) => (
                    <SelectItem key={g} value={g}>
                      {formatGroupLabel(g, meta?.groupAliases)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <div className="flex h-9 min-w-0 items-center rounded-md border border-cyan-400/20 bg-[#0d111a] px-3 font-mono text-xs text-slate-400">
                <span className="truncate">{activeGroupLabel}</span>
              </div>
            )}
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] font-mono text-slate-300">
            <Badge variant="cyan" className="max-w-full">
              SQLite 实时热生效（无需重启 Bot）
            </Badge>
            <Badge variant="neutral">
              Revision #{prefView?.revision ?? 0}
            </Badge>
            <span className="min-w-0 break-words text-slate-400">
              最后更新：{formatUpdatedAt(prefView?.updatedAt ?? 0)}
            </span>
          </div>
        </div>

        {/* Three-tier precedence explanation card */}
        <div className="min-w-0 rounded-md border border-cyan-400/20 bg-[#07090f]/90 p-3">
          <div className="mb-1.5 flex min-w-0 flex-wrap items-center gap-2">
            <Layers className="h-3.5 w-3.5 shrink-0 text-cyan-300" />
            <span className="text-xs font-semibold text-cyan-200">
              三层优先级裁决说明
            </span>
          </div>
          <p className="min-w-0 break-words font-mono text-xs leading-relaxed text-slate-200">
            <span className="text-rose-300">L0 系统安全与事实</span>
            <span className="mx-1.5 text-slate-500">&gt;</span>
            <span className="text-amber-300">L1 群硬性规范</span>
            <span className="mx-1.5 text-slate-500">&gt;</span>
            <span className="text-emerald-300">L2 个人偏好</span>
            <span className="mx-1.5 text-slate-500">&gt;</span>
            <span className="text-cyan-300">L3 群默认人设</span>
          </p>
          <p className="mt-1.5 min-w-0 break-words text-[11px] text-slate-400">
            群成员可通过对话设置个人偏好（L2），它会覆盖群默认人设（L3），但无法绕过管理员在此处设定的群硬性规范（L1）与系统底线（L0）。
          </p>
        </div>

        {/* Quick Templates */}
        <div className="min-w-0 space-y-2">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-xs font-medium text-slate-300">
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-cyan-300" />
              快速预设模板（仅填入草稿，不自动保存）
            </span>
          </div>
          <div className="flex min-w-0 flex-wrap gap-2">
            {PREFERENCE_TEMPLATES.map((tpl) => (
              <TactileButton
                key={tpl.id}
                type="button"
                size="sm"
                variant="outline"
                disabled={readonly || saving}
                onClick={() => applyTemplate(tpl)}
              >
                {tpl.label}
              </TactileButton>
            ))}
          </div>
        </div>

        {loadError ? (
          <div className="min-w-0 break-words rounded-md border border-rose-500/45 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            {loadError}
          </div>
        ) : null}

        {loading && !prefView ? (
          <div className="flex items-center gap-2 rounded-md border border-cyan-400/20 bg-[#07090f] p-4 font-mono text-xs text-cyan-300">
            <Loader2 className="h-4 w-4 animate-spin" />
            正在读取群 Bot 偏好...
          </div>
        ) : (
          <div className="min-w-0 space-y-4">
            {/* Field 1: defaultPersona */}
            <div className="min-w-0 space-y-2 rounded-md border border-cyan-400/15 bg-[#07090f]/75 p-3">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <label
                    htmlFor="group-default-persona"
                    className="text-xs font-semibold text-cyan-200"
                  >
                    群默认人设 / 风格
                  </label>
                  <Badge variant="cyan">L3 · 可被个人偏好覆盖</Badge>
                </div>
                <span
                  className={cn(
                    "font-mono text-[11px]",
                    personaOverLimit ? "text-rose-300" : "text-slate-400"
                  )}
                >
                  {defaultPersona.length} / {limits.defaultPersonaMaxChars}
                </span>
              </div>
              <Textarea
                id="group-default-persona"
                rows={4}
                disabled={readonly || saving}
                value={defaultPersona}
                onChange={(e) => setDefaultPersona(e.target.value)}
                placeholder="例如：保持简洁直接的技术交流语气，优先给出命令与代码结论，少用寒暄..."
                className="min-w-0 break-words font-sans text-xs leading-relaxed"
              />
              {personaOverLimit ? (
                <p className="text-[11px] text-rose-300">
                  已超出最大长度限制（{limits.defaultPersonaMaxChars} 字），请精简后再保存。
                </p>
              ) : null}
            </div>

            {/* Field 2: hardPolicy */}
            <div className="min-w-0 space-y-2 rounded-md border border-amber-400/20 bg-[#07090f]/75 p-3">
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <label
                    htmlFor="group-hard-policy"
                    className="flex items-center gap-1.5 text-xs font-semibold text-amber-200"
                  >
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                    群硬性规范（选填）
                  </label>
                  <Badge variant="amber">L1 · 高于个人偏好 · 不可覆盖</Badge>
                </div>
                <span
                  className={cn(
                    "font-mono text-[11px]",
                    policyOverLimit ? "text-rose-300" : "text-slate-400"
                  )}
                >
                  {hardPolicy.length} / {limits.hardPolicyMaxChars}
                </span>
              </div>
              <Textarea
                id="group-hard-policy"
                rows={4}
                disabled={readonly || saving}
                value={hardPolicy}
                onChange={(e) => setHardPolicy(e.target.value)}
                placeholder="例如：禁止编造未验证的配置路径；涉及线上运维操作必须附带回滚说明..."
                className="min-w-0 break-words border-amber-400/20 font-sans text-xs leading-relaxed focus-visible:border-amber-400/70 focus-visible:ring-amber-400/40"
              />
              {policyOverLimit ? (
                <p className="text-[11px] text-rose-300">
                  已超出最大长度限制（{limits.hardPolicyMaxChars} 字），请精简后再保存。
                </p>
              ) : null}
            </div>

            {/* Actions */}
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <TactileButton
                type="button"
                size="sm"
                variant="emerald"
                disabled={readonly || saving || loading || overLimit}
                onClick={() => void handleSave()}
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                保存本群偏好
              </TactileButton>
              <TactileButton
                type="button"
                size="sm"
                variant="destructive"
                disabled={readonly || saving || loading}
                onClick={() => void handleClearAndSave()}
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空并保存
              </TactileButton>
            </div>
          </div>
        )}
      </div>
    </HudFrame>
  );
}
