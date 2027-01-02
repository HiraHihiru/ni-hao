import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const adminUiRoot = path.resolve(__dirname, "..");

let vite;

async function loadModule(relPath) {
  return vite.ssrLoadModule(relPath);
}

describe("admin-ui WCAG 2.2 SC 4.1.3 live status regions", () => {
  before(async () => {
    vite = await createServer({
      root: adminUiRoot,
      logLevel: "error",
      server: { middlewareMode: true },
      appType: "custom",
    });
  });

  after(async () => {
    if (vite) {
      await vite.close();
    }
  });

  it("LiveStatus keeps role=status aria-live=polite pre-mounted when idle and announces when active", async () => {
    const { LiveStatus } = await loadModule("/src/components/ui/live-status.tsx");

    const idleHtml = renderToStaticMarkup(
      React.createElement(LiveStatus, { variant: "centered", message: null, loading: false })
    );
    assert.match(idleHtml, /role="status"/);
    assert.match(idleHtml, /aria-live="polite"/);
    assert.match(idleHtml, /aria-atomic="true"/);
    assert.match(idleHtml, /class="sr-only"/);

    const loadingHtml = renderToStaticMarkup(
      React.createElement(LiveStatus, {
        variant: "centered",
        message: "正在加载测试数据...",
        loading: true,
      })
    );
    assert.match(loadingHtml, /role="status"/);
    assert.match(loadingHtml, /aria-live="polite"/);
    assert.match(loadingHtml, /aria-atomic="true"/);
    assert.match(loadingHtml, /aria-hidden="true"/);
    assert.match(loadingHtml, /正在加载测试数据\.\.\./);

    const alertHtml = renderToStaticMarkup(
      React.createElement(LiveStatus, {
        politeness: "assertive",
        message: "严重错误",
      })
    );
    assert.match(alertHtml, /role="alert"/);
    assert.match(alertHtml, /aria-live="assertive"/);
    assert.match(alertHtml, /aria-atomic="true"/);
    assert.match(alertHtml, /严重错误/);
  });

  it("StatusBanner exposes explicit aria-live matching polite and assertive roles", async () => {
    const { StatusBanner } = await loadModule("/src/components/ui/status-banner.tsx");

    const loadingHtml = renderToStaticMarkup(
      React.createElement(StatusBanner, { tone: "loading", title: "加载中" })
    );
    assert.match(loadingHtml, /role="status"/);
    assert.match(loadingHtml, /aria-live="polite"/);
    assert.match(loadingHtml, /aria-atomic="true"/);

    const errorHtml = renderToStaticMarkup(
      React.createElement(StatusBanner, { tone: "error", title: "加载失败" })
    );
    assert.match(errorHtml, /role="alert"/);
    assert.match(errorHtml, /aria-live="assertive"/);
    assert.match(errorHtml, /aria-atomic="true"/);
  });

  it("DailyReportCard keeps a pre-mounted status region and announces loading state", async () => {
    const { ToastProvider } = await loadModule("/src/components/ui/toast.tsx");
    const { DailyReportCard } = await loadModule("/src/components/sasuga/daily-report-card.tsx");

    const idleHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(DailyReportCard, { reports: [], loading: false })
      )
    );
    assert.match(idleHtml, /role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);

    const loadingHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(DailyReportCard, { reports: [], loading: true })
      )
    );
    assert.match(
      loadingHtml,
      /role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*>[\s\S]*正在加载群日报记录\.\.\./
    );
  });

  it("TraceDetailPanel renders cleanly standalone without ToastProvider and with ToastProvider", async () => {
    const { ToastProvider } = await loadModule("/src/components/ui/toast.tsx");
    const { TraceDetailPanel } = await loadModule("/src/components/sasuga/diagnostic-timeline.tsx");

    const sampleDetail = {
      complete: true,
      replayEligible: true,
      runId: "run-test-1",
      counts: { entries: 1, observations: 1, byPort: {} },
      stages: [],
    };

    const standaloneHtml = renderToStaticMarkup(
      React.createElement(TraceDetailPanel, { detail: sampleDetail })
    );
    assert.match(standaloneHtml, /复制 JSON/);
    assert.match(standaloneHtml, /run-test-1/);

    const wrappedHtml = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(TraceDetailPanel, { detail: sampleDetail })
      )
    );
    assert.match(wrappedHtml, /aria-live="assertive"[^>]*aria-atomic="true"/);
    assert.match(wrappedHtml, /aria-live="polite"[^>]*aria-atomic="true"/);
  });

  it("KnowledgeBaseView pre-mounts polite live status region for index loading", async () => {
    const { ToastProvider } = await loadModule("/src/components/ui/toast.tsx");
    const { KnowledgeBaseView } = await loadModule("/src/views/KnowledgeBaseView.tsx");

    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(KnowledgeBaseView, {
          group: "group-1",
          meta: null,
          refreshTick: 0,
        })
      )
    );
    assert.match(html, /role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);
  });

  it("DiagnosticsView pre-mounts polite live status regions for message ledger and diagnosis detail", async () => {
    const { ToastProvider } = await loadModule("/src/components/ui/toast.tsx");
    const { DiagnosticsView } = await loadModule("/src/views/DiagnosticsView.tsx");

    const html = renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(DiagnosticsView, {
          group: "group-1",
          meta: null,
          refreshTick: 0,
        })
      )
    );
    const statusRegions = html.match(/role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/g) ?? [];
    assert.ok(
      statusRegions.length >= 2,
      `Expected at least 2 pre-mounted status live regions in DiagnosticsView, found ${statusRegions.length}`
    );
  });

  it("LiveAnnouncerProvider mounts permanent polite and assertive sr-only regions", async () => {
    const { LiveAnnouncerProvider } = await loadModule("/src/components/ui/live-announcer.tsx");

    const html = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement("div", null, "app content")
      )
    );
    assert.match(
      html,
      /role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"[^>]*class="sr-only"[^>]*data-live-announcer="polite"/
    );
    assert.match(
      html,
      /role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"[^>]*class="sr-only"[^>]*data-live-announcer="assertive"/
    );
  });

  it("StatusBanner omits duplicate live attributes inside LiveAnnouncerProvider and supports announce=false", async () => {
    const { LiveAnnouncerProvider } = await loadModule("/src/components/ui/live-announcer.tsx");
    const { StatusBanner } = await loadModule("/src/components/ui/status-banner.tsx");

    const insideProviderHtml = renderToStaticMarkup(
      React.createElement(
        LiveAnnouncerProvider,
        null,
        React.createElement(StatusBanner, {
          tone: "error",
          title: "模型连通失败",
          detail: "连接超时",
          "data-testid": "probe-banner",
        })
      )
    );
    const bannerTagMatch = insideProviderHtml.match(/<div[^>]*data-testid="probe-banner"[^>]*>/);
    assert.ok(bannerTagMatch, "Expected StatusBanner root element to render");
    assert.doesNotMatch(bannerTagMatch[0], /role="/);
    assert.doesNotMatch(bannerTagMatch[0], /aria-live="/);

    const optOutHtml = renderToStaticMarkup(
      React.createElement(StatusBanner, {
        tone: "info",
        announce: false,
        title: "静态提示",
        "data-testid": "static-banner",
      })
    );
    const staticTagMatch = optOutHtml.match(/<div[^>]*data-testid="static-banner"[^>]*>/);
    assert.ok(staticTagMatch, "Expected static StatusBanner root element to render");
    assert.doesNotMatch(staticTagMatch[0], /role="/);
    assert.doesNotMatch(staticTagMatch[0], /aria-live="/);
  });

  it("QuestCard pre-mounts an assertive LiveStatus region for detail fetch errors", async () => {
    const { QuestCard } = await loadModule("/src/components/sasuga/quest-card.tsx");

    const html = renderToStaticMarkup(
      React.createElement(QuestCard, {
        item: {
          id: "q-1",
          kind: "gap-fill-kb",
          status: "pending",
          title: "报销流程补充",
          preview: "截断预览内容",
          previewTruncated: true,
          createdAt: Date.now(),
        },
        onReview: async () => {},
        onLoadDetail: async () => {
          throw new Error("network error");
        },
      })
    );
    assert.match(
      html,
      /role="alert"[^>]*aria-live="assertive"[^>]*aria-atomic="true"[^>]*class="sr-only"/
    );
  });
});
