import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { createServer } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const adminUiRoot = path.resolve(__dirname, "..");

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (err) => reject(err));
    });
    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          "Browser evaluation failed"
      );
    }
    return res.result?.value;
  }

  async waitFor(predicateExpr, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.evaluate(predicateExpr);
      if (value) return value;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for browser condition: ${predicateExpr}`);
  }

  async screenshot(filePath) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(filePath, Buffer.from(data, "base64"));
  }

  close() {
    this.ws.close();
  }
}

async function launchChrome(cdpPort, userDataDir) {
  const chromeBin = findChromeBinary();
  const proc = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--window-size=1280,860",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
      if (page) {
        return { proc, wsUrl: page.webSocketDebuggerUrl };
      }
    } catch {
      // retry until CDP is ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  proc.kill("SIGKILL");
  throw new Error("Timed out waiting for headless Chrome CDP endpoint");
}

function createGate() {
  let release = () => {};
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const chromeBin = findChromeBinary();
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === "1";

describe("admin-ui interactive WCAG 2.2 SC 4.1.3 verification", { skip: !chromeBin }, () => {
  let vite;
  let chromeProc;
  let cdp;
  let userDataDir;
  let baseUrl;
  let gates = {};
  let mockState = {};

  function resetGates() {
    gates = {
      kbSources: null,
      kbSearch: null,
      kbDelete: null,
      dreamReports: null,
      opsMessages: null,
      opsDiagnose: null,
      opsTraces: null,
      opsTraceDetail: null,
    };
    mockState = {
      deletedOfflineSource: false,
      modelProbeMode: "success",
      testModelCount: 0,
    };
  }

  before(async () => {
    resetGates();
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-ui-a11y-"));

    const mockApiPlugin = {
      name: "mock-admin-api",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const url = new URL(req.url || "/", "http://127.0.0.1");
          if (!url.pathname.startsWith("/api/")) {
            return next();
          }

          let rawBody = "";
          for await (const chunk of req) {
            rawBody += chunk;
          }
          const body = rawBody ? JSON.parse(rawBody) : {};

          const json = (data) => {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true, data }));
          };
          const jsonError = (statusCode, error) => {
            res.statusCode = statusCode;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: false, error }));
          };

          if (url.pathname === "/api/auth/session") {
            return json({ authRequired: false, authenticated: true });
          }
          if (url.pathname === "/api/meta") {
            return json({
              group: "group-demo",
              groups: ["group-demo"],
              groupAliases: { "group-demo": "测试群" },
              readonly: false,
              tracesEnabled: true,
              setupRequired: false,
            });
          }
          if (url.pathname === "/api/ops/health") {
            return json({
              status: "ok",
              group: "group-demo",
              counts: { sources: 2, chunks: 10, messages: 3 },
            });
          }
          if (url.pathname === "/api/ops/qq-status") {
            return json({ online: true, status: "connected" });
          }
          if (url.pathname === "/api/kb/sources") {
            if (gates.kbSources) await gates.kbSources.promise;
            const items = [
              {
                sourceId: "src-1",
                title: "报销流程指南",
                sourceType: "document",
                status: "verified",
                visibility: "private",
                chunkCount: 4,
                updatedAt: Date.now(),
              },
              ...(mockState.deletedOfflineSource
                ? []
                : [
                    {
                      sourceId: "src-offline",
                      title: "历史报销规范",
                      sourceType: "document",
                      status: "rejected",
                      visibility: "private",
                      chunkCount: 7,
                      updatedAt: Date.now(),
                    },
                  ]),
            ];
            return json({
              group: "group-demo",
              items,
              total: items.length,
              hasMore: false,
            });
          }
          if (url.pathname === "/api/kb/sources/src-offline" && req.method === "GET") {
            return json({
              group: "group-demo",
              sourceId: "src-offline",
              title: "历史报销规范",
              sourceType: "document",
              status: "rejected",
              visibility: "private",
              chunkCount: 7,
              totalChars: 256,
              text: "历史报销规范正文内容（已下线，可永久删除）。",
              hasMore: false,
              nextOffset: null,
            });
          }
          if (url.pathname === "/api/kb/sources/src-offline" && req.method === "DELETE") {
            if (gates.kbDelete) await gates.kbDelete.promise;
            mockState.deletedOfflineSource = true;
            return json({
              group: "group-demo",
              sourceId: "src-offline",
              deleted: true,
              title: "历史报销规范",
              deletedChunks: 7,
            });
          }
          if (url.pathname === "/api/kb/search") {
            if (gates.kbSearch) await gates.kbSearch.promise;
            if (body.query === "无结果关键词") {
              return json({ group: "group-demo", results: [] });
            }
            return json({
              group: "group-demo",
              results: [
                {
                  evidenceId: "ev-1",
                  sourceId: "src-1",
                  title: "报销流程指南",
                  locator: "第 1 节",
                  visibility: "private",
                  text: "差旅报销需在归来后 7 个工作日内提交发票。",
                },
                {
                  evidenceId: "ev-2",
                  sourceId: "src-1",
                  title: "报销流程指南",
                  locator: "第 2 节",
                  visibility: "public",
                  text: "交通补贴需附行程单与电子发票。",
                },
              ],
            });
          }
          if (url.pathname === "/api/dream/queue") {
            return json({
              group: "group-demo",
              status: "pending",
              count: 1,
              openGaps: 0,
              items: [
                {
                  id: "item-trunc-1",
                  kind: "gap-fill-kb",
                  status: "pending",
                  title: "报销规则提案",
                  preview: "差旅报销需要在归来后 7 个工作日内提交发票",
                  previewTruncated: true,
                  createdAt: Date.now() - 60000,
                },
              ],
            });
          }
          if (url.pathname === "/api/dream/items/item-trunc-1") {
            return jsonError(500, "模拟网络超时");
          }
          if (url.pathname === "/api/dream/schedule") {
            return json({
              group: "group-demo",
              scope: "group",
              config: {
                enabled: false,
                intervalHours: 24,
                minMessages: 10,
                includeReport: true,
                autoApprove: false,
              },
              runtime: {
                running: false,
                nextRunAt: null,
                model: {
                  configured: true,
                  provider: "openai",
                  model: "gpt-4o-mini",
                  source: "env",
                },
              },
            });
          }
          if (url.pathname.startsWith("/api/dream/reports/")) {
            return json({
              group: "group-demo",
              report: {
                runId: "dream-run-1",
                group: "group-demo",
                date: "2027-01-01",
                startedAt: Date.now() - 5000,
                finishedAt: Date.now(),
                mode: "scheduled",
                messagesProcessed: 18,
                gapsProcessed: 2,
                llmCalls: 1,
                hasReport: true,
                reportMarkdown: "# 群聊日报\n\n## 今日要点\n- 完成无障碍状态消息改造",
              },
            });
          }
          if (url.pathname === "/api/dream/reports") {
            if (gates.dreamReports) await gates.dreamReports.promise;
            return json({
              group: "group-demo",
              count: 1,
              items: [
                {
                  runId: "dream-run-1",
                  group: "group-demo",
                  date: "2027-01-01",
                  startedAt: Date.now() - 5000,
                  finishedAt: Date.now(),
                  mode: "scheduled",
                  messagesProcessed: 18,
                  gapsProcessed: 2,
                  llmCalls: 1,
                  hasReport: true,
                  reportMarkdown: "# 群聊日报\n\n## 今日要点\n- 完成无障碍状态消息改造",
                },
              ],
            });
          }
          if (url.pathname === "/api/ops/messages") {
            if (gates.opsMessages) await gates.opsMessages.promise;
            return json({
              group: "group-demo",
              total: 1,
              hasMore: false,
              items: [
                {
                  messageId: "msg-1001",
                  state: "sent",
                  questionPreview: "差旅报销怎么提交？",
                  stageCount: 3,
                  totalDurationMs: 420,
                  lastRecordedAt: Date.now(),
                },
              ],
            });
          }
          if (url.pathname === "/api/ops/diagnose") {
            if (gates.opsDiagnose) await gates.opsDiagnose.promise;
            return json({
              status: "sent",
              ledgerState: "sent",
              runtimeStatus: "idle",
              heartbeatAgeMs: 120,
              attempts: 1,
              connection: "connected",
              stages: [],
            });
          }
          if (url.pathname === "/api/ops/traces") {
            if (gates.opsTraces) await gates.opsTraces.promise;
            return json({
              total: 1,
              files: [
                {
                  name: "trace-2027-01-01.json",
                  group: "group-demo",
                  messageId: "msg-1001",
                  bytes: 2048,
                  updatedAt: Date.now(),
                },
              ],
            });
          }
          if (url.pathname.startsWith("/api/ops/traces/")) {
            if (gates.opsTraceDetail) await gates.opsTraceDetail.promise;
            return json({
              complete: true,
              replayEligible: true,
              sourceCompatibility: "matching",
              runId: "trace-run-001",
              outcome: { semantic: "answered", delivery: "sent", ledger: "sent" },
              counts: { entries: 4, observations: 2, byPort: { kb: 2, llm: 1 } },
              stages: [],
            });
          }

          if (url.pathname === "/api/settings") {
            return json({
              managedConfigActive: true,
              models: {
                activeProfileId: "primary",
                profiles: [
                  {
                    id: "primary",
                    label: "默认主模型",
                    provider: "openai-compatible",
                    model: "gpt-4o-mini",
                    baseUrl: "https://api.example.com/v1",
                    hasApiKey: true,
                    apiKeyMasked: "sk-****1234",
                  },
                ],
              },
              onebot: {
                enabled: true,
                selfId: "10001",
                groups: ["group-demo"],
                primaryGroup: "group-demo",
                groupAliases: { "group-demo": "测试群" },
                wsUrl: "ws://127.0.0.1:3001",
                hasToken: false,
              },
              webAndAccess: {
                publicWebEnabled: true,
                searchProviders: ["tavily"],
                tavilyKeyCount: 1,
                tavilyMasked: "tvly-****",
                tinyfishKeyCount: 0,
                adminIds: ["10001"],
                channelClearance: "private",
                groupChatSearch: "allowed",
                groupMessageRetentionDays: 30,
                groupPolicies: {},
              },
              directories: {
                workspaceDir: "/tmp/workspace",
                kbDir: "/tmp/workspace/kb",
                dataDir: "/tmp/workspace/data",
              },
            });
          }
          if (url.pathname === "/api/settings/test-model") {
            mockState.testModelCount += 1;
            if (mockState.modelProbeMode === "error") {
              return json({
                reachable: false,
                message: "API Key 无效",
                suggestion: "请检查密钥配置",
              });
            }
            return json({
              reachable: true,
              latencyMs: 42,
              message: "连接正常",
            });
          }
          if (url.pathname === "/api/settings/test-onebot") {
            return json({
              state: "online",
              online: true,
              good: true,
              reason: "握手成功",
            });
          }

          return json({});
        });
      },
    };

    vite = await createServer({
      root: adminUiRoot,
      logLevel: "error",
      plugins: [mockApiPlugin],
      server: { host: "127.0.0.1", port: 0 },
    });
    await vite.listen();
    const addr = vite.httpServer.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const cdpPort = 19222 + Math.floor(Math.random() * 1000);
    const launched = await launchChrome(cdpPort, userDataDir);
    chromeProc = launched.proc;
    cdp = new CdpClient(launched.wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });
  });

  after(async () => {
    if (cdp) cdp.close();
    if (chromeProc) {
      const exited = new Promise((resolve) => chromeProc.once("exit", resolve));
      chromeProc.kill("SIGKILL");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    }
    if (vite) await vite.close();
    if (userDataDir) {
      try {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
    }
  });

  async function activateRadixTab(labelText) {
    await cdp.evaluate(`(() => {
      const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(b => b.textContent?.includes(${JSON.stringify(labelText)}));
      if (!tab) throw new Error('Tab not found: ' + ${JSON.stringify(labelText)});
      tab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
      tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      tab.click();
    })()`);
  }

  it("verifies all 7 live-status states, clipboard success/rejection, and focus preservation", async () => {
    await cdp.send("Page.navigate", { url: baseUrl });
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('知识库'))`, 15000);

    // 1. KnowledgeBaseView: index loading + hybrid search summary (searching -> hits -> empty)
    gates.kbSources = createGate();
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('知识库'));
      btn.click();
    })()`);

    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).some(el => el.textContent?.includes('正在加载知识库索引...'))`);
    gates.kbSources.release();
    gates.kbSources = null;

    await cdp.waitFor(`document.body.textContent?.includes('报销流程指南')`);

    // Switch to 检索测试 tab
    await activateRadixTab("检索测试");
    await cdp.waitFor(`!!document.querySelector('input[placeholder*="输入检索关键词"]')`);

    // Verify LiveStatus is ALREADY pre-mounted before submitting search, and record its DOM identity
    const preMountedSearchLive = await cdp.evaluate(`(() => {
      const input = document.querySelector('input[placeholder*="输入检索关键词"]');
      const form = input.closest('form');
      const liveEl = form.nextElementSibling;
      window.__searchLiveEl = liveEl;
      return Boolean(
        liveEl &&
        liveEl.getAttribute('role') === 'status' &&
        liveEl.getAttribute('aria-live') === 'polite' &&
        liveEl.getAttribute('aria-atomic') === 'true' &&
        liveEl.textContent === ''
      );
    })()`);
    assert.equal(preMountedSearchLive, true, "Hybrid search LiveStatus must be pre-mounted before query submission");

    // Submit a search that returns 2 results while holding gate to verify searching state + focus preservation
    gates.kbSearch = createGate();
    await cdp.evaluate(`(() => {
      const input = document.querySelector('input[placeholder*="输入检索关键词"]');
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSetter.call(input, '报销');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await cdp.waitFor(`!Array.from(document.querySelectorAll('button[type="submit"]')).find(b => b.textContent?.includes('检索')).disabled`);
    await cdp.evaluate(`(() => {
      const submitBtn = Array.from(document.querySelectorAll('button[type="submit"]')).find(b => b.textContent?.includes('检索'));
      submitBtn.focus();
      submitBtn.click();
    })()`);

    await cdp.waitFor(`window.__searchLiveEl.textContent?.includes('正在检索“报销”...')`);
    gates.kbSearch.release();
    gates.kbSearch = null;

    await cdp.waitFor(`window.__searchLiveEl.textContent?.includes('检索完成：共命中 2 条知识片段')`);

    const searchAssertions = await cdp.evaluate(`(() => {
      const form = document.querySelector('input[placeholder*="输入检索关键词"]').closest('form');
      const liveEl = form.nextElementSibling;
      const resultsContainer = liveEl.nextElementSibling;
      return {
        sameNode: liveEl === window.__searchLiveEl,
        resultsHasAriaLive: resultsContainer.hasAttribute('aria-live') || resultsContainer.getAttribute('role') === 'status',
        liveText: liveEl.textContent,
      };
    })()`);
    assert.equal(searchAssertions.sameNode, true, "Search LiveStatus must reuse the same pre-mounted DOM node");
    assert.equal(searchAssertions.resultsHasAriaLive, false, "Search results list must NOT have aria-live");

    if (captureScreenshots) {
      await cdp.screenshot("/tmp/a11y-kb-search.png");
    }

    // Submit a search with 0 matches
    await cdp.evaluate(`(() => {
      const input = document.querySelector('input[placeholder*="输入检索关键词"]');
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSetter.call(input, '无结果关键词');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const form = input.closest('form');
      input.focus();
      form.requestSubmit();
    })()`);
    await cdp.waitFor(`window.__searchLiveEl.textContent?.includes('检索完成：未找到与“无结果关键词”匹配的知识片段')`);
    const focusStayedOnInput = await cdp.evaluate(`document.activeElement === document.querySelector('input[placeholder*="输入检索关键词"]')`);
    assert.equal(focusStayedOnInput, true, "Keyboard focus must stay on search input after search completion");

    // 2. DailyReportCard loading state (under Dream 整理 -> 群聊日报 tab)
    gates.dreamReports = createGate();
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Dream 整理'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="tab"]')).some(b => b.textContent?.includes('群聊日报'))`);
    await activateRadixTab("群聊日报");
    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).some(el => el.textContent?.includes('正在加载群日报记录...'))`);
    gates.dreamReports.release();
    gates.dreamReports = null;
    await cdp.waitFor(`document.body.textContent?.includes('完成无障碍状态消息改造')`);

    // 3. DiagnosticsView: all 4 loading states + TraceDetailPanel clipboard success & rejection
    gates.opsMessages = createGate();
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('消息诊断'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).some(el => el.textContent?.includes('正在读取群聊消息账本...'))`);
    if (captureScreenshots) {
      await cdp.screenshot("/tmp/a11y-diagnostics-loading.png");
    }
    gates.opsMessages.release();
    gates.opsMessages = null;
    await cdp.waitFor(`document.body.textContent?.includes('#msg-1001')`);

    // Click message to trigger diagnosis detail loading
    gates.opsDiagnose = createGate();
    await cdp.evaluate(`(() => {
      const msgBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('#msg-1001'));
      msgBtn.focus();
      msgBtn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).some(el => el.textContent?.includes('正在获取消息诊断数据...'))`);
    const focusStayedOnMessage = await cdp.evaluate(`document.activeElement?.textContent?.includes('#msg-1001')`);
    assert.equal(focusStayedOnMessage, true, "Keyboard focus must remain on message button during diagnosis loading");
    gates.opsDiagnose.release();
    gates.opsDiagnose = null;

    // Switch to 脱敏 Trace 文件 tab to trigger Trace directory scan loading
    gates.opsTraces = createGate();
    await activateRadixTab("脱敏 Trace 文件");
    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).some(el => el.textContent?.includes('正在扫描 Trace 目录...'))`);
    gates.opsTraces.release();
    gates.opsTraces = null;
    await cdp.waitFor(`document.body.textContent?.includes('trace-2027-01-01.json')`);

    // Open Trace drawer to trigger Trace detail loading
    gates.opsTraceDetail = createGate();
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('trace-2027-01-01.json'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="status"][aria-live="polite"][aria-atomic="true"]')).some(el => el.textContent?.includes('正在加载脱敏 Trace...'))`);
    gates.opsTraceDetail.release();
    gates.opsTraceDetail = null;
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('复制 JSON'))`);

    // Test TraceDetailPanel clipboard SUCCESS
    await cdp.evaluate(`(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { window.__copiedText = text; } },
      });
      const copyBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('复制 JSON'));
      window.__copyBtn = copyBtn;
      copyBtn.focus();
      copyBtn.click();
    })()`);

    await cdp.waitFor(`Array.from(document.querySelectorAll('[aria-live="polite"] [role="status"]')).some(el => el.textContent?.includes('Trace 摘要 JSON 已复制'))`);
    const copySuccessState = await cdp.evaluate(`({
      buttonText: window.__copyBtn.textContent?.trim(),
      focusPreserved: document.activeElement === window.__copyBtn,
      copiedHasRunId: String(window.__copiedText || '').includes('trace-run-001'),
    })`);
    assert.match(copySuccessState.buttonText, /已复制/);
    assert.equal(copySuccessState.focusPreserved, true, "Focus must stay on copy JSON button on success");
    assert.equal(copySuccessState.copiedHasRunId, true, "Clipboard should receive raw trace JSON");

    if (captureScreenshots) {
      await cdp.screenshot("/tmp/a11y-trace-copy-success.png");
    }

    // Test TraceDetailPanel clipboard REJECTION
    await cdp.evaluate(`(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { throw new Error('Permission denied'); } },
      });
      window.__copyBtn.focus();
      window.__copyBtn.click();
    })()`);

    await cdp.waitFor(`Array.from(document.querySelectorAll('[aria-live="assertive"] [role="alert"]')).some(el => el.textContent?.includes('复制失败'))`);
    const copyErrorState = await cdp.evaluate(`({
      buttonText: window.__copyBtn.textContent?.trim(),
      focusPreserved: document.activeElement === window.__copyBtn,
    })`);
    assert.match(copyErrorState.buttonText, /复制 JSON/);
    assert.equal(copyErrorState.focusPreserved, true, "Focus must stay on copy JSON button on clipboard failure");

    if (captureScreenshots) {
      await cdp.screenshot("/tmp/a11y-trace-copy-error.png");
    }
  });

  it("verifies QuestCard assertive LiveStatus, ConfirmDialog over Sheet, and persistent StatusBanner announcer", async () => {
    resetGates();
    await cdp.send("Page.navigate", { url: baseUrl });
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('Dream 整理'))`,
      15000
    );

    // 1. Verify persistent LiveAnnouncerProvider sr-only regions are mounted at app root
    const announcerRegions = await cdp.evaluate(`(() => {
      const polite = document.querySelector('[data-live-announcer="polite"]');
      const assertive = document.querySelector('[data-live-announcer="assertive"]');
      return {
        hasPolite: Boolean(
          polite &&
          polite.getAttribute('role') === 'status' &&
          polite.getAttribute('aria-live') === 'polite' &&
          polite.getAttribute('aria-atomic') === 'true'
        ),
        hasAssertive: Boolean(
          assertive &&
          assertive.getAttribute('role') === 'alert' &&
          assertive.getAttribute('aria-live') === 'assertive' &&
          assertive.getAttribute('aria-atomic') === 'true'
        ),
      };
    })()`);
    assert.equal(announcerRegions.hasPolite, true, "Persistent polite announcer must be mounted");
    assert.equal(announcerRegions.hasAssertive, true, "Persistent assertive announcer must be mounted");

    // 2. QuestCard: pre-mounted assertive LiveStatus announces ensureFullDetail() error without moving focus
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Dream 整理'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('展开全文'))`);

    const preMountedQuestAlert = await cdp.evaluate(`(() => {
      const article = Array.from(document.querySelectorAll('article')).find(a => a.textContent?.includes('报销规则提案'));
      const alertEl = article?.querySelector('[role="alert"][aria-live="assertive"][aria-atomic="true"]');
      window.__questAlertEl = alertEl;
      return Boolean(alertEl && alertEl.textContent === '');
    })()`);
    assert.equal(preMountedQuestAlert, true, "QuestCard must pre-mount an empty assertive LiveStatus region");

    await cdp.evaluate(`(() => {
      const expandBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('展开全文'));
      window.__expandBtn = expandBtn;
      expandBtn.focus();
      expandBtn.click();
    })()`);
    await cdp.waitFor(`window.__questAlertEl.textContent?.includes('加载完整内容失败：模拟网络超时')`);

    const questCheck = await cdp.evaluate(`(() => {
      const article = Array.from(document.querySelectorAll('article')).find(a => a.textContent?.includes('报销规则提案'));
      const alertEl = article?.querySelector('[role="alert"][aria-live="assertive"][aria-atomic="true"]');
      return {
        sameNode: alertEl === window.__questAlertEl,
        focusPreserved: document.activeElement === window.__expandBtn,
      };
    })()`);
    assert.equal(questCheck.sameNode, true, "QuestCard must reuse the same pre-mounted alert DOM node");
    assert.equal(questCheck.focusPreserved, true, "Focus must remain on expand button when detail fetch fails");

    if (captureScreenshots) {
      await cdp.screenshot("/tmp/a11y-quest-card-error.png");
    }

    // 3. KnowledgeBaseView: ConfirmDialog over Source Detail Sheet (role=alertdialog, focus management, busy guard)
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('知识库'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.body.textContent?.includes('历史报销规范')`);

    await cdp.evaluate(`(() => {
      const trigger = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('历史报销规范'));
      trigger.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('永久删除'))`);

    await cdp.evaluate(`(() => {
      const deleteBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === '永久删除');
      window.__deleteTriggerBtn = deleteBtn;
      deleteBtn.focus();
      deleteBtn.click();
    })()`);

    await cdp.waitFor(`!!document.querySelector('[role="alertdialog"]')`);
    const dialogOpened = await cdp.evaluate(`(() => {
      const dialog = document.querySelector('[role="alertdialog"]');
      const activeText = document.activeElement?.textContent?.trim();
      return {
        hasTitle: dialog.textContent?.includes('确认永久删除知识源'),
        hasSourceTitle: dialog.textContent?.includes('历史报销规范'),
        hasChunkCount: dialog.textContent?.includes('7'),
        cancelFocused: activeText === '取消',
      };
    })()`);
    assert.equal(dialogOpened.hasTitle, true, "ConfirmDialog must show delete title");
    assert.equal(dialogOpened.hasSourceTitle, true, "ConfirmDialog must include source title");
    assert.equal(dialogOpened.hasChunkCount, true, "ConfirmDialog must include chunk count warning");
    assert.equal(dialogOpened.cancelFocused, true, "ConfirmDialog must move initial focus to Cancel button");

    if (captureScreenshots) {
      await cdp.screenshot("/tmp/a11y-kb-confirm-dialog.png");
    }

    // Pressing Escape must close ConfirmDialog, keep Source Detail Sheet open, and restore focus to delete trigger
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.waitFor(`!document.querySelector('[role="alertdialog"]') && document.activeElement === window.__deleteTriggerBtn`);

    const afterEscape = await cdp.evaluate(`({
      sheetStillOpen: Boolean(document.querySelector('[role="dialog"]')?.textContent?.includes('历史报销规范')),
      focusReturnedToDelete: document.activeElement === window.__deleteTriggerBtn,
    })`);
    assert.equal(afterEscape.sheetStillOpen, true, "Closing ConfirmDialog via Escape must keep Detail Sheet open");
    assert.equal(afterEscape.focusReturnedToDelete, true, "Closing ConfirmDialog via Escape must return focus to delete trigger");

    // Reopen and close via Cancel button -> Detail Sheet stays open & focus returns to delete trigger
    await cdp.evaluate(`(() => { window.__deleteTriggerBtn.click(); })()`);
    await cdp.waitFor(`!!document.querySelector('[role="alertdialog"]')`);
    await cdp.evaluate(`(() => {
      const dialog = document.querySelector('[role="alertdialog"]');
      const cancelBtn = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent?.trim() === '取消');
      cancelBtn.click();
    })()`);
    await cdp.waitFor(`!document.querySelector('[role="alertdialog"]') && document.activeElement === window.__deleteTriggerBtn`);
    const afterCancel = await cdp.evaluate(`({
      sheetStillOpen: Boolean(document.querySelector('[role="dialog"]')?.textContent?.includes('历史报销规范')),
      focusReturnedToDelete: document.activeElement === window.__deleteTriggerBtn,
    })`);
    assert.equal(afterCancel.sheetStillOpen, true, "Closing ConfirmDialog via Cancel must keep Detail Sheet open");
    assert.equal(afterCancel.focusReturnedToDelete, true, "Closing ConfirmDialog via Cancel must return focus to delete trigger");

    // Reopen, gate DELETE request, verify busy blocks dismissal via Escape, then release
    gates.kbDelete = createGate();
    await cdp.evaluate(`(() => { window.__deleteTriggerBtn.click(); })()`);
    await cdp.waitFor(`!!document.querySelector('[role="alertdialog"]')`);
    await cdp.evaluate(`(() => {
      const dialog = document.querySelector('[role="alertdialog"]');
      const confirmBtn = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent?.includes('确认永久删除'));
      confirmBtn.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[role="alertdialog"]')?.textContent?.includes('删除中...')`);

    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await cdp.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    });
    await new Promise((r) => setTimeout(r, 80));
    const stillOpenWhileBusy = await cdp.evaluate(`Boolean(document.querySelector('[role="alertdialog"]'))`);
    assert.equal(stillOpenWhileBusy, true, "ConfirmDialog must block dismissal while deletingSourceId is active");

    gates.kbDelete.release();
    gates.kbDelete = null;
    await cdp.waitFor(`!document.querySelector('[role="alertdialog"]') && !document.querySelector('[role="dialog"]')`);

    // 4. SettingsView: StatusBanner announces via persistent announcer without double speech,
    //    and re-announces identical consecutive probe results via clear-and-reapply cycle.
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('系统设置'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('测试连通性'))`);

    mockState.modelProbeMode = "success";
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('测试连通性'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-live-announcer="polite"]')?.textContent?.includes('模型连通正常（42 ms）')`);

    const probeBannerNoDoubleLive = await cdp.evaluate(`(() => {
      const bannerTitle = Array.from(document.querySelectorAll('div')).find(el => el.textContent === '模型连通正常（42 ms）');
      const bannerRoot = bannerTitle?.closest('.rounded-lg.border');
      return {
        found: Boolean(bannerRoot),
        hasRole: bannerRoot?.hasAttribute('role') ?? false,
        hasAriaLive: bannerRoot?.hasAttribute('aria-live') ?? false,
        politeText: document.querySelector('[data-live-announcer="polite"]')?.textContent ?? '',
      };
    })()`);
    assert.equal(probeBannerNoDoubleLive.found, true, "Model probe StatusBanner must render visually");
    assert.equal(probeBannerNoDoubleLive.hasRole, false, "StatusBanner inside LiveAnnouncerProvider must not duplicate role");
    assert.equal(probeBannerNoDoubleLive.hasAriaLive, false, "StatusBanner inside LiveAnnouncerProvider must not duplicate aria-live");

    if (captureScreenshots) {
      await cdp.evaluate(`(() => {
        const bannerTitle = Array.from(document.querySelectorAll('div')).find(el => el.textContent === '模型连通正常（42 ms）');
        bannerTitle?.closest('.rounded-lg.border')?.scrollIntoView({ block: 'center' });
      })()`);
      await cdp.screenshot("/tmp/a11y-settings-probe.png");
    }

    // Trigger assertive error probe, then trigger identical error probe again and observe clear -> reapply
    mockState.modelProbeMode = "error";
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('测试连通性'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.querySelector('[data-live-announcer="assertive"]')?.textContent?.includes('模型连通失败 API Key 无效')`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('测试连通性') && !b.disabled)`);

    await cdp.evaluate(`(() => {
      const assertive = document.querySelector('[data-live-announcer="assertive"]');
      window.__assertiveMutations = [];
      const observer = new MutationObserver(() => {
        window.__assertiveMutations.push(assertive.textContent || '');
      });
      observer.observe(assertive, { childList: true, subtree: true, characterData: true });
      window.__assertiveObserver = observer;
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('测试连通性'));
      btn.click();
    })()`);

    try {
      await cdp.waitFor(
        `Array.isArray(window.__assertiveMutations) && window.__assertiveMutations.includes('') && window.__assertiveMutations[window.__assertiveMutations.length - 1]?.includes('模型连通失败 API Key 无效')`,
        4000
      );
    } catch (err) {
      const debug = await cdp.evaluate(`({
        mutations: window.__assertiveMutations,
        text: document.querySelector('[data-live-announcer="assertive"]')?.textContent,
        btnText: Array.from(document.querySelectorAll('button')).filter(b => b.textContent?.includes('测试')).map(b => ({ text: b.textContent, disabled: b.disabled })),
      })`);
      throw new Error(`${err.message} | testModelCount=${mockState.testModelCount} | debug=${JSON.stringify(debug)}`);
    } finally {
      await cdp.evaluate(`window.__assertiveObserver?.disconnect()`);
    }
  });
});
