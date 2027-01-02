import * as React from "react";
import {
  Activity,
  BookOpen,
  Lock,
  LogOut,
  Moon,
  RefreshCw,
  Settings,
  Sparkles,
  Stethoscope,
  Sun,
} from "lucide-react";
import type { AuthSessionData, MetaData } from "@/types/api";
import { api } from "@/lib/api";
import { buildAliasByGroupId, cn, formatGroupDisplayName } from "@/lib/utils";
import { useTheme } from "@/lib/theme";
import { ToastProvider, useToast } from "@/components/ui/toast";
import { LiveAnnouncerProvider } from "@/components/ui/live-announcer";
import { Badge } from "@/components/ui/badge";
import { BrandMark } from "@/components/ui/brand-mark";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { AuthGate } from "@/views/AuthGate";
import { OpsHudView } from "@/views/OpsHudView";
import { KnowledgeBaseView } from "@/views/KnowledgeBaseView";
import { DreamQueueView } from "@/views/DreamQueueView";
import { DiagnosticsView } from "@/views/DiagnosticsView";
import { SetupWizardView } from "@/views/SetupWizardView";
import { SettingsView } from "@/views/SettingsView";

type NavSection = "ops" | "kb" | "dream" | "diag" | "settings";

interface NavItem {
  id: NavSection;
  label: string;
  shortLabel: string;
  subtitle: string;
  icon: typeof Activity;
}

const NAV_ITEMS: NavItem[] = [
  {
    id: "ops",
    label: "运行总览",
    shortLabel: "总览",
    subtitle: "实时监控 Bot 进程、QQ 在线状态与知识库健康度",
    icon: Activity,
  },
  {
    id: "kb",
    label: "知识库",
    shortLabel: "知识库",
    subtitle: "管理知识源、测试混合检索并导入文档或问答",
    icon: BookOpen,
  },
  {
    id: "dream",
    label: "Dream 整理",
    shortLabel: "Dream",
    subtitle: "提炼群聊记忆、审阅知识提案并查看群聊日报",
    icon: Sparkles,
  },
  {
    id: "diag",
    label: "消息诊断",
    shortLabel: "诊断",
    subtitle: "追踪单条消息处理流水与脱敏 Trace 记录",
    icon: Stethoscope,
  },
  {
    id: "settings",
    label: "系统设置",
    shortLabel: "设置",
    subtitle: "配置模型路由、OneBot 协议端、公网搜索与群偏好",
    icon: Settings,
  },
];

function AdminShell() {
  const { pushToast } = useToast();
  const { theme, toggleTheme } = useTheme();
  const [session, setSession] = React.useState<AuthSessionData | null>(null);
  const [booting, setBooting] = React.useState(true);
  const [meta, setMeta] = React.useState<MetaData | null>(null);
  const [activeGroup, setActiveGroup] = React.useState<string>("");
  const [section, setSection] = React.useState<NavSection>("ops");
  const [refreshTick, setRefreshTick] = React.useState(0);
  const groupSwitchSeqRef = React.useRef(0);

  const loadBootstrap = React.useCallback(async (preferredGroup?: string) => {
    const reqId = ++groupSwitchSeqRef.current;
    try {
      const sess = await api.auth.session();
      if (groupSwitchSeqRef.current !== reqId) return;
      setSession(sess);
      if (sess.authRequired && !sess.authenticated) {
        return;
      }
      const m = await api.meta.get(preferredGroup);
      if (groupSwitchSeqRef.current !== reqId) return;
      setMeta(m);
      setActiveGroup(m.group);
    } catch (err) {
      if (groupSwitchSeqRef.current !== reqId) return;
      pushToast({
        tone: "error",
        title: "控制台初始化失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    } finally {
      setBooting(false);
    }
  }, [pushToast]);

  React.useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  const handleGroupChange = async (nextGroup: string) => {
    if (!nextGroup || nextGroup === activeGroup) return;
    const reqId = ++groupSwitchSeqRef.current;
    setActiveGroup(nextGroup);
    try {
      const m = await api.meta.get(nextGroup);
      if (groupSwitchSeqRef.current !== reqId) return;
      setMeta(m);
    } catch (err) {
      if (groupSwitchSeqRef.current !== reqId) return;
      pushToast({
        tone: "error",
        title: "切换群聊失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    }
  };

  const handleLogout = async () => {
    try {
      await api.auth.logout();
      setSession((prev) => (prev ? { ...prev, authenticated: false } : prev));
    } catch (err) {
      pushToast({
        tone: "error",
        title: "退出登录失败",
        detail: err instanceof Error ? err.message : "未知错误",
      });
    }
  };

  const currentNav = NAV_ITEMS.find((item) => item.id === section) ?? NAV_ITEMS[0];

  React.useEffect(() => {
    const appTitle = "QQBot 控制台";
    if (booting) {
      document.title = `加载中 - ${appTitle}`;
      return;
    }
    if (session?.authRequired && !session.authenticated) {
      document.title = `登录 - ${appTitle}`;
      return;
    }
    if (meta?.setupRequired) {
      document.title = `初始化向导 - ${appTitle}`;
      return;
    }
    document.title = `${currentNav.label} - ${appTitle}`;
  }, [booting, session?.authRequired, session?.authenticated, meta?.setupRequired, currentNav.label]);

  if (booting) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-canvas px-4 text-center">
        <div role="status" aria-live="polite" className="space-y-1">
          <h1 className="text-sm font-semibold text-primary">QQBot 控制台</h1>
          <p className="text-sm text-muted">正在加载 QQBot 控制台…</p>
        </div>
      </main>
    );
  }

  if (session?.authRequired && !session.authenticated) {
    return (
      <AuthGate
        onAuthenticated={() => {
          setBooting(true);
          void loadBootstrap();
        }}
      />
    );
  }

  if (meta?.setupRequired) {
    return (
      <SetupWizardView
        meta={meta}
        onComplete={async () => {
          await loadBootstrap();
          setSection("ops");
        }}
      />
    );
  }

  const groups = meta?.groups ?? (activeGroup ? [activeGroup] : []);
  const aliasByGroupId = buildAliasByGroupId(meta?.groupAliases);

  const activeGroupLabel = activeGroup
    ? formatGroupDisplayName(activeGroup, meta?.groupAliases)
    : "未选择群聊";
  const isDark = theme === "dark";
  const themeToggleLabel = isDark ? "切换到浅色模式" : "切换到深色模式";

  return (
    <div className="min-h-screen bg-canvas text-primary">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-3 focus:z-50 focus:inline-flex focus:items-center focus:rounded-lg focus:bg-accent-hover focus:px-3.5 focus:py-2 focus:text-xs focus:font-medium focus:text-white focus:shadow-[var(--shadow-popover)]"
      >
        跳到主要内容
      </a>

      {/* 桌面侧栏 */}
      <aside
        aria-label="控制台侧边栏"
        className="fixed inset-y-0 left-0 z-30 hidden w-60 flex-col border-r border-default bg-surface md:flex"
      >
        <div className="flex h-14 items-center gap-2.5 border-b border-default px-4">
          <BrandMark size="sm" />
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-primary">QQBot 控制台</div>
            <div className="truncate text-[11px] text-muted">本地运维管理台</div>
          </div>
        </div>

        <nav className="flex-1 space-y-0.5 p-3" aria-label="主导航">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setSection(item.id)}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] transition-colors",
                  active
                    ? "bg-accent-soft font-medium text-accent-fg"
                    : "text-secondary hover:bg-subtle hover:text-primary"
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="space-y-2.5 border-t border-default p-3">
          <div className="min-w-0 px-1">
            <div className="text-[11px] text-muted">当前群聊</div>
            <div className="break-words text-xs font-medium leading-snug text-secondary">
              {activeGroupLabel}
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full justify-start"
            onClick={toggleTheme}
            aria-label={themeToggleLabel}
          >
            {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            <span>{isDark ? "浅色模式" : "深色模式"}</span>
          </Button>
        </div>
      </aside>

      {/* 主内容区 */}
      <div className="flex min-h-screen flex-col pb-20 md:pb-0 md:pl-60">
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-2 border-b border-default bg-surface/85 px-3 backdrop-blur-md sm:gap-3 sm:px-4">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-sm font-semibold leading-tight text-primary md:text-[15px]">
              {currentNav.label}
            </h1>
            <p className="hidden truncate text-xs text-muted md:block">{currentNav.subtitle}</p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            {groups.length > 0 ? (
              <div className="w-28 sm:w-60">
                <Select value={activeGroup} onValueChange={(v) => void handleGroupChange(v)}>
                  <SelectTrigger className="h-8 text-xs" aria-label="选择群聊">
                    <SelectValue placeholder="选择群聊" />
                  </SelectTrigger>
                  <SelectContent>
                    {groups.map((gid) => (
                      <SelectItem key={gid} value={gid}>
                        {aliasByGroupId[gid] ? `${aliasByGroupId[gid]}（${gid}）` : gid}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ) : null}
            {meta?.readonly ? (
              <Badge variant="amber" className="hidden sm:inline-flex">
                <Lock className="h-3 w-3" />
                只读模式
              </Badge>
            ) : null}

            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setRefreshTick((t) => t + 1)}
              aria-label="刷新数据"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">刷新</span>
            </Button>

            <Button
              type="button"
              size="sm"
              variant="outline"
              className="md:hidden"
              onClick={toggleTheme}
              aria-label={themeToggleLabel}
            >
              {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>

            {session?.authRequired ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void handleLogout()}
                aria-label="退出登录"
              >
                <LogOut className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">退出登录</span>
              </Button>
            ) : null}
          </div>
        </header>

        <main id="main-content" tabIndex={-1} className="mx-auto w-full min-w-0 max-w-7xl flex-1 p-4 md:p-6">
          {meta?.readonly ? (
            <div className="mb-4 sm:hidden">
              <Badge variant="amber">
                <Lock className="h-3 w-3" />
                只读模式
              </Badge>
            </div>
          ) : null}
          {section === "ops" && (
            <OpsHudView
              group={activeGroup}
              meta={meta}
              refreshTick={refreshTick}
              onNavigateSettings={() => setSection("settings")}
            />
          )}
          {section === "kb" && (
            <KnowledgeBaseView group={activeGroup} meta={meta} refreshTick={refreshTick} />
          )}
          {section === "dream" && (
            <DreamQueueView group={activeGroup} meta={meta} refreshTick={refreshTick} />
          )}
          {section === "diag" && (
            <DiagnosticsView group={activeGroup} meta={meta} refreshTick={refreshTick} />
          )}
          {section === "settings" && (
            <SettingsView
              group={activeGroup}
              meta={meta}
              refreshTick={refreshTick}
              onGroupChange={(nextGroup) => void handleGroupChange(nextGroup)}
              onReloadBootstrap={() => loadBootstrap(activeGroup)}
            />
          )}
        </main>
      </div>

      {/* 移动端底部 5 项导航（触控区 >= 44px） */}
      <nav
        aria-label="移动端导航"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-5 border-t border-default bg-surface/95 backdrop-blur-md md:hidden"
      >
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "flex min-h-[52px] min-w-0 cursor-pointer flex-col items-center justify-center gap-1 px-0.5 py-1.5 text-[11px] transition-colors focus-visible:-outline-offset-2",
                active ? "bg-accent-soft font-medium text-accent-fg" : "text-muted"
              )}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className="max-w-full truncate">{item.shortLabel}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
}

export default function App() {
  return (
    <LiveAnnouncerProvider>
      <ToastProvider>
        <AdminShell />
      </ToastProvider>
    </LiveAnnouncerProvider>
  );
}
