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

function assertAllUnique(values, description) {
  const seen = new Set();
  const duplicates = [];
  for (const val of values) {
    if (seen.has(val)) {
      duplicates.push(val);
    }
    seen.add(val);
  }
  assert.equal(
    duplicates.length,
    0,
    `Expected all ${description} to be unique, found duplicates: ${JSON.stringify(duplicates)} in ${JSON.stringify(values)}`
  );
}

const chromeBin = findChromeBinary();
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === "1";

describe("admin-ui item-scoped accessible labels & landmark-unique browser regression", { skip: !chromeBin }, () => {
  let vite;
  let chromeProc;
  let cdp;
  let userDataDir;
  let baseUrl;

  before(async () => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-ui-scoped-labels-"));

    const mockApiPlugin = {
      name: "mock-admin-api-scoped-labels",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          const url = new URL(req.url || "/", "http://127.0.0.1");
          if (!url.pathname.startsWith("/api/")) {
            return next();
          }

          const json = (data) => {
            res.statusCode = 200;
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ ok: true, data }));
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
              counts: { sources: 4, chunks: 16, messages: 5 },
            });
          }
          if (url.pathname === "/api/ops/qq-status") {
            return json({ online: true, status: "connected" });
          }
          if (url.pathname === "/api/dream/queue") {
            return json({
              group: "group-demo",
              status: "pending",
              count: 3,
              openGaps: 3,
              items: [
                {
                  id: "dream-101",
                  kind: "gap-fill-kb",
                  status: "pending",
                  title: "差旅报销规范补充",
                  preview: "差旅报销需在归来后 7 个工作日内提交发票与审批单。",
                  previewTruncated: true,
                  createdAt: Date.now() - 3600_000,
                },
                {
                  id: "dream-102",
                  kind: "group-distill",
                  status: "pending",
                  title: "差旅报销规范补充",
                  preview: "交通补贴需附电子行程单与电子发票，跨城住宿按标准执行。",
                  previewTruncated: true,
                  createdAt: Date.now() - 7200_000,
                },
                {
                  id: "dream-103",
                  kind: "gap-fill-kb",
                  status: "pending",
                  title: "关于群内高频提问的年度考核与绩效复核标准及申诉时间窗口补充说明文档",
                  payload: {
                    suggestedTitle: "关于群内高频提问的年度考核与绩效复核标准及申诉时间窗口补充说明文档",
                    draftMarkdown: "## 考核时间窗口\n- 每年 Q4 开启自评\n- 申诉需在公示后 5 个工作日内提交",
                  },
                  createdAt: Date.now() - 10_800_000,
                },
              ],
            });
          }
          if (url.pathname === "/api/dream/schedule") {
            return json({
              group: "group-demo",
              scope: "group",
              config: {
                enabled: false,
                frequency: "interval",
                dailyTime: "03:00",
                intervalHours: 24,
                mode: "all",
                groups: ["group-demo"],
                sinceHours: 24,
                maxMessages: 200,
                maxGaps: 20,
                maxLlmCalls: 5,
                demo: false,
                includeReport: true,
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
          if (url.pathname === "/api/dream/reports") {
            return json({ group: "group-demo", count: 0, items: [] });
          }
          if (url.pathname === "/api/kb/sources") {
            return json({
              group: "group-demo",
              total: 4,
              offset: 0,
              limit: 20,
              hasMore: false,
              items: [
                {
                  sourceId: "src-v1",
                  title: "报销流程指南",
                  kind: "guide",
                  sourceType: "document",
                  status: "verified",
                  visibility: "private",
                  chunkCount: 4,
                },
                {
                  sourceId: "src-v2",
                  title: "报销流程指南",
                  kind: "guide",
                  sourceType: "document",
                  status: "verified",
                  visibility: "public",
                  chunkCount: 6,
                },
                {
                  sourceId: "src-d1",
                  title: "入职权限申请清单",
                  kind: "faq",
                  sourceType: "manual",
                  status: "draft",
                  visibility: "private",
                  chunkCount: 2,
                },
                {
                  sourceId: "src-r1",
                  title: "",
                  kind: "faq",
                  sourceType: "manual",
                  status: "rejected",
                  visibility: "private",
                  chunkCount: 1,
                },
              ],
            });
          }
          if (url.pathname === "/api/settings") {
            return json({
              models: {
                activeProfileId: "primary",
                fallbackProfileId: "",
                dreamProfileId: "",
                profiles: [
                  {
                    id: "primary",
                    label: "Primary OpenAI",
                    provider: "openai",
                    baseUrl: "https://api.openai.com/v1",
                    model: "gpt-4o-mini",
                    hasApiKey: true,
                    apiKeyHint: "sk-***",
                    toolMode: "native",
                    reasoningEffort: "low",
                    supportsVision: true,
                  },
                ],
              },
              onebot: {
                enabled: false,
                selfId: "10001",
                groups: ["group-demo"],
                groupAliases: { "测试群": "group-demo" },
                wsUrl: "ws://127.0.0.1:3001",
                hasToken: false,
                tokenHint: null,
                webuiUrl: "",
                longReplyForwardEnabled: false,
                longReplyForwardThreshold: 1500,
              },
              webAndAccess: {
                publicWebEnabled: true,
                hasTavilyKey: true,
                tavilyKeyHint: "tvly-***1234",
                tavilyKeyCount: 1,
                hasTinyfishKey: true,
                tinyfishKeyHint: "sk-tf-***5678",
                tinyfishKeyCount: 2,
                searchProviders: [
                  { id: "tavily", enabled: true },
                  { id: "tinyfish", enabled: true },
                ],
                adminIds: ["10001"],
                channelClearance: "private",
                groupChatSearch: "allowed",
                groupMessageRetentionDays: 30,
                groupPolicies: {},
              },
              directories: {
                workspace: "/tmp/workspace",
                database: "/tmp/workspace/knowledge.sqlite",
                logDirectory: "/tmp/workspace/logs",
                stateDirectory: "/tmp/workspace/state",
                backupDir: "/tmp/workspace/backups",
                captureDir: "/tmp/workspace/captures",
                inventoryPath: "",
              },
              tracing: {
                enabled: false,
                endpoint: "http://127.0.0.1:16006/v1/traces",
              },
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

    const cdpPort = 19322 + Math.floor(Math.random() * 1000);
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

  async function inspectDreamQueueLandmarksAndControls() {
    return cdp.evaluate(`(() => {
      const isVisible = (el) => {
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
      const computeName = (el) => {
        const ariaLabel = el.getAttribute('aria-label');
        if (ariaLabel && ariaLabel.trim()) return ariaLabel.trim();
        const labelledBy = el.getAttribute('aria-labelledby');
        if (labelledBy) {
          const text = labelledBy
            .split(/\\s+/)
            .map((id) => document.getElementById(id)?.textContent?.trim() || '')
            .filter(Boolean)
            .join(' ');
          if (text) return text;
        }
        return (el.textContent || '').replace(/\\s+/g, ' ').trim();
      };

      const regions = Array.from(document.querySelectorAll('[role="region"]'))
        .filter(isVisible)
        .map((el) => ({
          name: computeName(el),
          tabIndex: el.tabIndex,
        }));

      const articles = Array.from(document.querySelectorAll('article')).filter(isVisible);
      const headings = articles.map((article) => {
        const h3 = article.querySelector('h3');
        return {
          id: h3?.id || '',
          articleLabelledBy: article.getAttribute('aria-labelledby') || '',
          text: h3?.textContent?.trim() || '',
        };
      });

      const expandButtons = Array.from(document.querySelectorAll('article button'))
        .filter((el) => isVisible(el) && el.textContent?.trim() === '展开全文')
        .map((el) => ({ visible: el.textContent.trim(), name: computeName(el) }));

      const visibilityTriggers = Array.from(document.querySelectorAll('article [role="combobox"]'))
        .filter(isVisible)
        .map((el) => ({ name: computeName(el) }));

      const editButtons = Array.from(document.querySelectorAll('article button'))
        .filter((el) => isVisible(el) && el.textContent?.trim() === '编辑草稿')
        .map((el) => ({ visible: el.textContent.trim(), name: computeName(el) }));

      const rejectButtons = Array.from(document.querySelectorAll('article button'))
        .filter((el) => isVisible(el) && el.textContent?.trim() === '拒绝')
        .map((el) => ({ visible: el.textContent.trim(), name: computeName(el) }));

      const approveButtons = Array.from(document.querySelectorAll('article button'))
        .filter((el) => isVisible(el) && el.textContent?.trim() === '通过')
        .map((el) => ({ visible: el.textContent.trim(), name: computeName(el) }));

      return {
        isDark: document.documentElement.classList.contains('dark'),
        regions,
        headings,
        expandButtons,
        visibilityTriggers,
        editButtons,
        rejectButtons,
        approveButtons,
      };
    })()`);
  }

  it("verifies unique region landmarks and item-scoped controls across DreamQueueView (light & dark), KnowledgeBaseView, and SettingsView", async () => {
    await cdp.send("Page.navigate", { url: baseUrl });
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('Dream 整理'))`,
      15000
    );

    // 1. DreamQueueView (light theme)
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Dream 整理'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.querySelectorAll('article [role="region"]').length >= 3`);

    for (const expectedTheme of ["light", "dark"]) {
      if (expectedTheme === "dark") {
        await cdp.evaluate(`(() => {
          const themeBtn = Array.from(document.querySelectorAll('button')).find(
            b => b.getAttribute('aria-label')?.includes('深色模式') || b.textContent?.includes('深色模式')
          );
          if (!themeBtn) throw new Error('Dark theme toggle button not found');
          themeBtn.click();
        })()`);
        await cdp.waitFor(`document.documentElement.classList.contains('dark')`);
      }

      const dreamState = await inspectDreamQueueLandmarksAndControls();
      assert.equal(dreamState.isDark, expectedTheme === "dark");

      // Zero landmark-unique violations: every visible region has a non-empty unique accessible name & tabIndex === 0
      assert.ok(dreamState.regions.length >= 3, `Expected at least 3 visible regions in ${expectedTheme} theme`);
      for (const region of dreamState.regions) {
        assert.ok(region.name.length > 0, "Every region must have a non-empty accessible name");
        assert.equal(region.tabIndex, 0, "Every ScrollableRegion must keep tabIndex={0}");
      }
      assertAllUnique(
        dreamState.regions.map((r) => r.name),
        `DreamQueueView (${expectedTheme}) region landmark names`
      );

      // Unique heading IDs wired to articles
      assert.equal(dreamState.headings.length, 3);
      for (const h of dreamState.headings) {
        assert.ok(h.id.length > 0, "QuestCard h3 must have a non-empty id");
        assert.equal(h.articleLabelledBy, h.id, "QuestCard article must reference h3 id via aria-labelledby");
      }
      assertAllUnique(
        dreamState.headings.map((h) => h.id),
        `DreamQueueView (${expectedTheme}) QuestCard heading IDs`
      );

      // Unique item-scoped controls starting with their visible labels
      assert.equal(dreamState.expandButtons.length, 2);
      for (const btn of dreamState.expandButtons) {
        assert.ok(btn.name.startsWith(btn.visible), `Expand button name "${btn.name}" must start with "${btn.visible}"`);
      }
      assertAllUnique(dreamState.expandButtons.map((b) => b.name), "展开全文 button names");

      assert.equal(dreamState.visibilityTriggers.length, 3);
      for (const trigger of dreamState.visibilityTriggers) {
        assert.ok(
          trigger.name.startsWith("提案可见性"),
          `SelectTrigger name "${trigger.name}" must start with "提案可见性"`
        );
      }
      assertAllUnique(dreamState.visibilityTriggers.map((t) => t.name), "提案可见性 SelectTrigger names");

      for (const [label, list] of [
        ["编辑草稿", dreamState.editButtons],
        ["拒绝", dreamState.rejectButtons],
        ["通过", dreamState.approveButtons],
      ]) {
        assert.equal(list.length, 3, `Expected 3 "${label}" buttons`);
        for (const btn of list) {
          assert.ok(btn.name.startsWith(btn.visible), `Button name "${btn.name}" must start with "${btn.visible}"`);
        }
        assertAllUnique(list.map((b) => b.name), `${label} button names`);
      }

      if (captureScreenshots) {
        await cdp.screenshot(`/tmp/a11y-dream-queue-${expectedTheme}.png`);
      }
    }

    // Switch back to light theme for remaining views
    await cdp.evaluate(`(() => {
      const themeBtn = Array.from(document.querySelectorAll('button')).find(
        b => b.getAttribute('aria-label')?.includes('浅色模式') || b.textContent?.includes('浅色模式')
      );
      if (themeBtn) themeBtn.click();
    })()`);
    await cdp.waitFor(`!document.documentElement.classList.contains('dark')`);

    // 2. KnowledgeBaseView (desktop table + mobile cards)
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('知识库'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.body.textContent?.includes('入职权限申请清单')`);

    const inspectKbActions = async () =>
      cdp.evaluate(`(() => {
        const isVisible = (el) => {
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
        };
        const collect = (text) =>
          Array.from(document.querySelectorAll('button'))
            .filter((el) => isVisible(el) && el.textContent?.trim() === text)
            .map((el) => ({
              visible: el.textContent.trim(),
              name: (el.getAttribute('aria-label') || el.textContent || '').trim(),
            }));
        return {
          offline: collect('下线'),
          del: collect('删除'),
          confirmDel: collect('确认删除'),
          cancel: collect('取消'),
        };
      })()`);

    for (const viewport of [
      { label: "desktop", width: 1280, height: 860, mobile: false },
      { label: "mobile", width: 390, height: 844, mobile: true },
    ]) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: viewport.mobile,
      });
      await cdp.waitFor(`(() => {
        const isVisible = (el) => {
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
        };
        return Array.from(document.querySelectorAll('button')).filter(el => isVisible(el) && el.textContent?.trim() === '下线').length === 2;
      })()`);

      const kbInitial = await inspectKbActions();
      assert.equal(kbInitial.offline.length, 2, `Expected 2 visible 下线 buttons on ${viewport.label}`);
      assert.equal(kbInitial.del.length, 2, `Expected 2 visible 删除 buttons on ${viewport.label}`);
      for (const btn of [...kbInitial.offline, ...kbInitial.del]) {
        assert.ok(btn.name.startsWith(btn.visible), `KB button "${btn.name}" must start with "${btn.visible}"`);
        assert.ok(btn.name.length > btn.visible.length, `KB button "${btn.name}" must include source context`);
      }
      assertAllUnique(kbInitial.offline.map((b) => b.name), `KB (${viewport.label}) 下线 buttons`);
      assertAllUnique(kbInitial.del.map((b) => b.name), `KB (${viewport.label}) 删除 buttons`);

      // Click first visible 删除 button to verify 确认删除 and 取消 scoped labels
      await cdp.evaluate(`(() => {
        const isVisible = (el) => {
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
        };
        const delBtn = Array.from(document.querySelectorAll('button')).find(
          (el) => isVisible(el) && el.textContent?.trim() === '删除'
        );
        delBtn.click();
      })()`);
      await cdp.waitFor(`(() => {
        const isVisible = (el) => {
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
        };
        return Array.from(document.querySelectorAll('button')).some(el => isVisible(el) && el.textContent?.trim() === '确认删除');
      })()`);

      const kbConfirm = await inspectKbActions();
      assert.equal(kbConfirm.confirmDel.length, 1);
      assert.equal(kbConfirm.cancel.length, 1);
      assert.ok(kbConfirm.confirmDel[0].name.startsWith("确认删除："));
      assert.ok(kbConfirm.cancel[0].name.startsWith("取消："));

      if (captureScreenshots && viewport.label === "desktop") {
        await cdp.screenshot("/tmp/a11y-kb-scoped-labels.png");
      }

      // Cancel delete confirmation so next viewport starts clean
      await cdp.evaluate(`(() => {
        const isVisible = (el) => {
          const style = window.getComputedStyle(el);
          return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
        };
        const cancelBtn = Array.from(document.querySelectorAll('button')).find(
          (el) => isVisible(el) && el.textContent?.trim() === '取消'
        );
        cancelBtn.click();
      })()`);
    }

    // Restore desktop viewport
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    });

    // 3. SettingsView -> 联网与权限 -> search providers
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('系统设置'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('联网与权限'))`);
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('联网与权限'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.body.textContent?.includes('Tavily Search') && document.body.textContent?.includes('TinyFish Search')`);

    const settingsControls = await cdp.evaluate(`(() => {
      const isVisible = (el) => {
        const style = window.getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
      const enableCheckboxes = Array.from(document.querySelectorAll('label'))
        .filter((el) => isVisible(el) && el.textContent?.trim() === '启用')
        .map((label) => {
          const input = label.querySelector('input[type="checkbox"]');
          return {
            visible: '启用',
            name: (input?.getAttribute('aria-label') || '').trim(),
          };
        });
      const testButtons = Array.from(document.querySelectorAll('button'))
        .filter((el) => isVisible(el) && el.textContent?.trim() === '测试搜索')
        .map((el) => ({
          visible: el.textContent.trim(),
          name: (el.getAttribute('aria-label') || el.textContent || '').trim(),
        }));
      const clearButtons = Array.from(document.querySelectorAll('button'))
        .filter((el) => isVisible(el) && el.textContent?.trim() === '清除')
        .map((el) => ({
          visible: el.textContent.trim(),
          name: (el.getAttribute('aria-label') || el.textContent || '').trim(),
        }));
      return { enableCheckboxes, testButtons, clearButtons };
    })()`);

    for (const [groupName, list] of [
      ["启用 checkbox", settingsControls.enableCheckboxes],
      ["测试搜索 button", settingsControls.testButtons],
      ["清除 button", settingsControls.clearButtons],
    ]) {
      assert.equal(list.length, 2, `Expected 2 ${groupName} controls`);
      for (const ctrl of list) {
        assert.ok(ctrl.name.startsWith(ctrl.visible), `${groupName} "${ctrl.name}" must start with "${ctrl.visible}"`);
        assert.ok(
          ctrl.name.includes("Tavily Search") || ctrl.name.includes("TinyFish Search"),
          `${groupName} "${ctrl.name}" must include provider name`
        );
      }
      assertAllUnique(list.map((c) => c.name), groupName);
    }

    if (captureScreenshots) {
      await cdp.screenshot("/tmp/a11y-settings-search-providers.png");
    }
  });
});
