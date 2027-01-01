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
import { cn, formatGroupDisplayName } from "@/lib/utils";
import { TactileButton } from "@/components/sasuga/tactile-button";
import { Badge } from "@/components/ui/badge";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { FormField } from "@/components/ui/form-field";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { StatusBanner } from "@/components/ui/status-banner";
import { useToast } from "@/components/ui/toast";

interface GroupPreferencesPanelProps {
  group?: string;
  onGroupChange?: (nextGroup: string) => void;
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

const PRECEDENCE_TIERS = [
  {
    level: "L0",
    title: "系统底线",
    desc: "安全与事实核验",
    boxClass: "border-danger-border bg-danger-bg text-danger-text",
  },
  {
    level: "L1",
    title: "群硬性规范",
    desc: "管理员锁定，不可覆盖",
    boxClass: "border-warn-border bg-warn-bg text-warn-text",
  },
  {
    level: "L2",
    title: "个人偏好",
    desc: "群成员对话自定",
    boxClass: "border-success-border bg-success-bg text-success-text",
  },
  {
    level: "L3",
    title: "群默认人设",
    desc: "群内默认语气风格",
    boxClass: "border-info-border bg-info-bg text-info-text",
  },
] as const;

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
  group,
  onGroupChange,
  meta,
  readonly,
  refreshTick,
}: GroupPreferencesPanelProps) {
  const { pushToast } = useToast();

  const groupOptions = React.useMemo(() => {
    const list = [...(meta?.groups ?? [])];
    const preferred = group || meta?.group;
    if (preferred && !list.includes(preferred)) {
      list.unshift(preferred);
    }
    return list;
  }, [group, meta?.group, meta?.groups]);

  const [selectedGroup, setSelectedGroup] = React.useState<string>(
    () => group || meta?.group || meta?.groups?.[0] || ""
  );
  const [loading, setLoading] = React.useState<boolean>(true);
  const [saving, setSaving] = React.useState<boolean>(false);
  const [confirmClearOpen, setConfirmClearOpen] = React.useState<boolean>(false);
  const [loadError, setLoadError] = React.useState<string | null>(null);
  const [prefView, setPrefView] = React.useState<GroupPreferencesView | null>(null);
  const [defaultPersona, setDefaultPersona] = React.useState<string>("");
  const [hardPolicy, setHardPolicy] = React.useState<string>("");
  const activeGroupRef = React.useRef(selectedGroup);
  activeGroupRef.current = selectedGroup;

  React.useEffect(() => {
    if (group && group !== selectedGroup) {
      setSelectedGroup(group);
    }
  }, [group, selectedGroup]);

  React.useEffect(() => {
    if (groupOptions.length === 0) return;
    if (group && groupOptions.includes(group)) {
      setSelectedGroup(group);
      return;
    }
    setSelectedGroup((prev) => {
      if (prev && groupOptions.includes(prev)) return prev;
      return meta?.group && groupOptions.includes(meta.group)
        ? meta.group
        : groupOptions[0] ?? "";
    });
  }, [group, groupOptions, meta?.group]);

  React.useEffect(() => {
    let cancelled = false;
    const targetGroup = selectedGroup;
    setConfirmClearOpen(false);
    setPrefView(null);
    setDefaultPersona("");
    setHardPolicy("");
    const load = async () => {
      setLoading(true);
      setLoadError(null);
      try {
        const data = await api.settings.groupPreferences(targetGroup || undefined);
        if (cancelled) return;
        setPrefView(data);
        setDefaultPersona(data.defaultPersona ?? "");
        setHardPolicy(data.hardPolicy ?? "");
        if (!targetGroup && data.group) {
          setSelectedGroup(data.group);
        }
      } catch (err) {
        if (cancelled) return;
        setPrefView(null);
        setDefaultPersona("");
        setHardPolicy("");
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

  const handleSelectGroup = (nextGroup: string) => {
    setSelectedGroup(nextGroup);
    onGroupChange?.(nextGroup);
  };

  const limits = prefView?.limits ?? DEFAULT_LIMITS;
  const personaOverLimit = defaultPersona.length > limits.defaultPersonaMaxChars;
  const policyOverLimit = hardPolicy.length > limits.hardPolicyMaxChars;
  const overLimit = personaOverLimit || policyOverLimit;
  const groupMismatched = Boolean(selectedGroup && prefView?.group && prefView.group !== selectedGroup);
  const saveBlocked = readonly || saving || loading || Boolean(loadError) || !prefView || groupMismatched;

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
    if (saveBlocked || overLimit) return;
    const targetGroup = selectedGroup;
    setSaving(true);
    try {
      const saved = await api.settings.saveGroupPreferences({
        ...(targetGroup ? { group: targetGroup } : {}),
        defaultPersona,
        hardPolicy,
      });
      if (activeGroupRef.current === targetGroup) {
        setPrefView(saved);
        setDefaultPersona(saved.defaultPersona ?? "");
        setHardPolicy(saved.hardPolicy ?? "");
      }
      pushToast({
        tone: "success",
        title: "群 Bot 偏好已保存",
        detail: `群 ${formatGroupDisplayName(saved.group, meta?.groupAliases)} · 修订 #${saved.revision} 已实时生效`,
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
    if (saveBlocked) return;
    const targetGroup = selectedGroup;
    setSaving(true);
    let succeeded = false;
    try {
      const saved = await api.settings.saveGroupPreferences({
        ...(targetGroup ? { group: targetGroup } : {}),
        defaultPersona: "",
        hardPolicy: "",
      });
      succeeded = true;
      if (activeGroupRef.current === targetGroup) {
        setPrefView(saved);
        setDefaultPersona(saved.defaultPersona ?? "");
        setHardPolicy(saved.hardPolicy ?? "");
      }
      pushToast({
        tone: "success",
        title: "已清空本群偏好并保存",
        detail: `群 ${formatGroupDisplayName(saved.group, meta?.groupAliases)} 已恢复默认行为（修订 #${saved.revision}）`,
      });
    } catch (err) {
      pushToast({
        tone: "error",
        title: "清空并保存失败",
        detail: err instanceof Error ? err.message : "请稍后重试",
      });
    } finally {
      setSaving(false);
      if (succeeded) {
        setConfirmClearOpen(false);
      }
    }
  };

  const activeGroupLabel = selectedGroup
    ? formatGroupDisplayName(selectedGroup, meta?.groupAliases)
    : prefView?.group
      ? formatGroupDisplayName(prefView.group, meta?.groupAliases)
      : "默认群";

  return (
    <section className="min-w-0 rounded-xl border border-default bg-surface shadow-[var(--shadow-card)]">
      {/* Header */}
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-default px-5 py-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-default bg-subtle text-accent-fg">
            <Bot className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-[15px] font-semibold text-primary">
              群 Bot 偏好与裁决规则
            </h2>
            <p className="truncate text-xs text-muted">
              按群配置默认人设与不可覆盖的硬性规范，即时写入 SQLite 并热生效
            </p>
          </div>
        </div>
        <Badge variant="emerald" className="shrink-0">
          <Database className="h-3 w-3 shrink-0" />
          <span>SQLite 热生效</span>
        </Badge>
      </header>

      <div className="min-w-0 space-y-5 p-5">
        {/* 群选择器与修订状态横向条 */}
        <div className="flex min-w-0 flex-col gap-3 rounded-xl border border-default bg-subtle p-3.5 md:flex-row md:items-center md:justify-between">
          {groupOptions.length > 0 ? (
            <FormField
              label="目标群聊"
              orientation="horizontal"
              labelClassName="shrink-0 text-xs font-medium text-secondary"
            >
              <Select
                value={selectedGroup}
                onValueChange={handleSelectGroup}
                disabled={loading && !prefView}
              >
                <SelectTrigger className="h-9 w-full min-w-[220px] sm:w-64 text-xs">
                  <SelectValue placeholder="选择群聊" />
                </SelectTrigger>
                <SelectContent>
                  {groupOptions.map((g) => (
                    <SelectItem key={g} value={g}>
                      {formatGroupDisplayName(g, meta?.groupAliases)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </FormField>
          ) : (
            <div className="flex min-w-0 flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
              <span className="shrink-0 text-xs font-medium text-secondary">目标群聊</span>
              <div className="flex h-9 min-w-0 items-center rounded-lg border border-default bg-surface px-3 font-mono text-xs tabular-nums text-secondary">
                <span className="truncate">{activeGroupLabel}</span>
              </div>
            </div>
          )}

          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted">
            <Badge variant="cyan">无需重启 Bot</Badge>
            <Badge variant="neutral">
              <span className="tabular-nums">修订 #{prefView?.revision ?? 0}</span>
            </Badge>
            <span className="min-w-0 break-words tabular-nums">
              最后更新：{formatUpdatedAt(prefView?.updatedAt ?? 0)}
            </span>
          </div>
        </div>

        {/* 四阶优先级裁决步骤卡片 */}
        <div className="min-w-0 space-y-2.5 rounded-xl border border-default bg-subtle/60 p-4">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 shrink-0 text-accent-fg" />
            <span className="text-xs font-semibold text-primary">
              优先级裁决顺序（从高到低）
            </span>
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {PRECEDENCE_TIERS.map((tier, idx) => (
              <div
                key={tier.level}
                className={cn(
                  "flex flex-col gap-1 rounded-lg border px-3 py-2.5",
                  tier.boxClass
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold">
                    {tier.level} · {tier.title}
                  </span>
                  {idx < PRECEDENCE_TIERS.length - 1 ? (
                    <span className="text-[11px]">高于下级</span>
                  ) : null}
                </div>
                <span className="text-[11px]">{tier.desc}</span>
              </div>
            ))}
          </div>

          <p className="text-xs leading-relaxed text-muted">
            群成员可通过对话设置个人偏好（L2），它会覆盖群默认人设（L3），但无法绕过管理员在此处设定的群硬性规范（L1）与系统底线（L0）。
          </p>
        </div>

        {/* 快速预设模板 */}
        <div className="min-w-0 space-y-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-secondary">
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent-fg" />
            <span>快速预设模板（仅填入草稿，不自动保存）</span>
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
          <StatusBanner tone="error" className="min-w-0 break-words">
            {loadError}
          </StatusBanner>
        ) : null}

        {loading && !prefView ? (
          <StatusBanner tone="loading" className="items-center rounded-xl bg-subtle p-4">
            正在读取群 Bot 偏好...
          </StatusBanner>
        ) : (
          <div className="min-w-0 space-y-4">
            {/* Field 1: defaultPersona */}
            <FormField
              label={
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span>群默认人设 / 风格</span>
                  <Badge variant="cyan">L3 · 可被个人偏好覆盖</Badge>
                </span>
              }
              labelClassName="text-xs font-semibold text-primary"
              labelSuffix={
                <span
                  className={cn(
                    "text-xs tabular-nums",
                    personaOverLimit ? "font-medium text-danger-text" : "text-muted"
                  )}
                >
                  {defaultPersona.length} / {limits.defaultPersonaMaxChars}
                </span>
              }
              error={
                personaOverLimit
                  ? `已超出最大长度限制（${limits.defaultPersonaMaxChars} 字），请精简后再保存。`
                  : undefined
              }
              className="min-w-0 space-y-2 rounded-xl border border-default bg-subtle/40 p-4"
            >
              <Textarea
                rows={4}
                disabled={readonly || saving}
                value={defaultPersona}
                onChange={(e) => setDefaultPersona(e.target.value)}
                placeholder="例如：保持简洁直接的技术交流语气，优先给出命令与代码结论，少用寒暄..."
                className="min-w-0 break-words bg-surface text-xs leading-relaxed"
              />
            </FormField>

            {/* Field 2: hardPolicy */}
            <FormField
              label={
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="flex items-center gap-1.5">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-warn-text" />
                    群硬性规范（选填）
                  </span>
                  <Badge variant="amber">L1 · 高于个人偏好 · 不可覆盖</Badge>
                </span>
              }
              labelClassName="text-xs font-semibold text-primary"
              labelSuffix={
                <span
                  className={cn(
                    "text-xs tabular-nums",
                    policyOverLimit ? "font-medium text-danger-text" : "text-muted"
                  )}
                >
                  {hardPolicy.length} / {limits.hardPolicyMaxChars}
                </span>
              }
              error={
                policyOverLimit
                  ? `已超出最大长度限制（${limits.hardPolicyMaxChars} 字），请精简后再保存。`
                  : undefined
              }
              className="min-w-0 space-y-2 rounded-xl border border-warn-border bg-warn-bg/40 p-4"
            >
              <Textarea
                rows={4}
                disabled={readonly || saving}
                value={hardPolicy}
                onChange={(e) => setHardPolicy(e.target.value)}
                placeholder="例如：禁止编造未验证的配置路径；涉及线上运维操作必须附带回滚说明..."
                className="min-w-0 break-words bg-surface text-xs leading-relaxed focus-visible:border-warn-dot"
              />
            </FormField>

            {/* Actions */}
            <div className="flex min-w-0 flex-wrap items-center gap-2 pt-1">
              <TactileButton
                type="button"
                size="sm"
                variant="emerald"
                disabled={saveBlocked || overLimit}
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
                disabled={saveBlocked}
                onClick={() => setConfirmClearOpen(true)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空并保存
              </TactileButton>
            </div>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmClearOpen}
        onOpenChange={setConfirmClearOpen}
        title="确认清空并保存群偏好"
        description={
          <>
            即将立即清空群 <span className="font-medium text-primary">{activeGroupLabel}</span> 在
            SQLite 中持久化的 <code className="font-mono text-xs">defaultPersona</code>（群默认人设）与{" "}
            <code className="font-mono text-xs">hardPolicy</code>（群硬性规范），并恢复为默认行为。此操作将直接覆盖已保存配置。
          </>
        }
        confirmLabel="确认清空并保存"
        busyLabel="清空中..."
        cancelLabel="取消"
        confirmVariant="destructive"
        busy={saving}
        onConfirm={handleClearAndSave}
      />
    </section>
  );
}
