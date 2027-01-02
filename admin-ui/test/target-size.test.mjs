import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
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

describe("admin-ui WCAG 2.2 SC 2.5.8 CheckboxField and QuestCard SSR contracts", () => {
  let vite;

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

  it("CheckboxField wraps native checkbox inside min-h-6 py-1 label and forwards attributes and custom classes", async () => {
    const { CheckboxField } = await vite.ssrLoadModule("/src/components/ui/checkbox-field.tsx");

    const html = renderToStaticMarkup(
      React.createElement(
        CheckboxField,
        {
          id: "forward-checkbox",
          name: "longReplyForwardEnabled",
          checked: true,
          onChange: () => {},
          className: "font-medium text-secondary",
          inputClassName: "accent-emerald-500",
        },
        "超长回复自动合并转发"
      )
    );

    assert.match(html, /<label[^>]*class="[^"]*\bmin-h-6\b[^"]*\bpy-1\b[^"]*\bfont-medium\b[^"]*\btext-secondary\b[^"]*"/);
    assert.match(html, /<input[^>]*type="checkbox"/);
    assert.match(html, /id="forward-checkbox"/);
    assert.match(html, /name="longReplyForwardEnabled"/);
    assert.match(html, /checked=""/);
    assert.match(html, /class="[^"]*\bfocus-ring\b[^"]*\baccent-emerald-500\b[^"]*"/);
    assert.match(html, /超长回复自动合并转发/);

    const disabledHtml = renderToStaticMarkup(
      React.createElement(
        CheckboxField,
        { disabled: true, checked: false, onChange: () => {} },
        "禁用选项"
      )
    );
    assert.match(disabledHtml, /<label[^>]*class="[^"]*\bcursor-not-allowed\b[^"]*\bopacity-60\b[^"]*"/);
    assert.match(disabledHtml, /<input[^>]*disabled=""/);
  });

  it("QuestCard renders truncated expand action using Button xs with 24px minimum target classes and focus-ring", async () => {
    const { QuestCard } = await vite.ssrLoadModule("/src/components/sasuga/quest-card.tsx");

    const html = renderToStaticMarkup(
      React.createElement(QuestCard, {
        item: {
          id: "dq-trunc-1",
          kind: "gap-fill-kb",
          status: "pending",
          title: "报销流程补充提案",
          preview: "这是一段被截断的预览正文内容",
          previewTruncated: true,
          createdAt: Date.now(),
        },
        onReview: async () => {},
        onLoadDetail: async (id) => ({
          id,
          kind: "gap-fill-kb",
          status: "pending",
          title: "报销流程补充提案",
          payload: { draftMarkdown: "完整内容" },
        }),
      })
    );

    assert.match(
      html,
      /<button[^>]*class="[^"]*\bfocus-ring\b[^"]*\bmin-h-6\b[^"]*\bmin-w-6\b[^"]*\btext-accent-fg\b[^"]*"[^>]*type="button"[^>]*>展开全文<\/button>/
    );
  });
});

const chromeBin = findChromeBinary();
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === "1";

describe("admin-ui WCAG 2.2 SC 2.5.8 browser target-size verification", { skip: !chromeBin }, () => {
  let vite;
  let chromeProc;
  let cdp;
  let userDataDir;
  let baseUrl;
  let setupRequired = false;

  before(async () => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-ui-target-size-"));

    const mockSettings = {
      managedConfigActive: true,
      workspaceDir: "/tmp/demo-workspace",
      models: {
        activeProfileId: "primary",
        profiles: [
          {
            id: "primary",
            label: "默认主模型",
            vendor: "openai",
            model: "gpt-4o-mini",
            baseUrl: "https://api.openai.com/v1",
            hasApiKey: true,
            apiKeyHint: "sk-****1234",
            toolMode: "auto",
            reasoningEffort: "default",
            maxOutputTokens: 2048,
            supportsVision: false,
            timeoutMs: 60000,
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
        hasToken: true,
        tokenHint: "tok-****",
        longReplyForwardEnabled: true,
        longReplyForwardThreshold: 900,
      },
      webAndAccess: {
        publicWebEnabled: false,
        hasTavilyKey: false,
        hasTinyfishKey: false,
        adminIds: ["10001"],
        channelClearance: "private",
      },
      directories: {
        workspaceDir: "/tmp/demo-workspace",
      },
      tracing: {
        enabled: false,
        endpoint: "http://127.0.0.1:6006/v1/traces",
      },
    };

    const mockApiPlugin = {
      name: "mock-admin-api-target-size",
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
              setupRequired,
              defaultWorkspaceDir: "/tmp/demo-workspace",
            });
          }
          if (url.pathname === "/api/setup/status") {
            return json({
              setupRequired,
              defaultWorkspaceDir: "/tmp/demo-workspace",
              workspaceDir: "/tmp/demo-workspace",
            });
          }
          if (url.pathname === "/api/settings") {
            return json(mockSettings);
          }
          if (url.pathname === "/api/settings/group-preferences") {
            return json({
              group: "group-demo",
              preferences: {
                enabled: false,
                customInstructions: "",
              },
            });
          }
          if (url.pathname === "/api/ops/health") {
            return json({
              status: "ok",
              group: "group-demo",
              counts: { sources: 1, chunks: 4, messages: 2 },
            });
          }
          if (url.pathname === "/api/ops/qq-status") {
            return json({ online: true, status: "connected" });
          }
          if (url.pathname === "/api/kb/sources") {
            return json({ group: "group-demo", total: 0, offset: 0, limit: 20, hasMore: false, items: [] });
          }
          if (url.pathname === "/api/dream/queue") {
            return json({
              group: "group-demo",
              status: "pending",
              count: 1,
              openGaps: 1,
              items: [
                {
                  id: "dq-trunc-101",
                  group: "group-demo",
                  kind: "gap-fill-kb",
                  status: "pending",
                  title: "差旅报销审批流程补充",
                  preview: "员工出差返回后需在 7 个工作日内提交电子发票与行程单，经直属主管审批后进入财务打款队列",
                  previewTruncated: true,
                  createdAt: Date.now() - 120000,
                },
              ],
            });
          }
          if (url.pathname === "/api/dream/items/dq-trunc-101") {
            return json({
              group: "group-demo",
              item: {
                id: "dq-trunc-101",
                group: "group-demo",
                kind: "gap-fill-kb",
                status: "pending",
                title: "差旅报销审批流程补充",
                payload: {
                  suggestedTitle: "差旅报销审批流程补充",
                  draftMarkdown:
                    "## 差旅报销审批流程\n\n1. 员工出差返回后需在 7 个工作日内提交电子发票与行程单。\n2. 经直属主管审批后进入财务打款队列，预计 3 个工作日到账。",
                },
                createdAt: Date.now() - 120000,
              },
            });
          }
          if (url.pathname === "/api/dream/schedule") {
            return json({
              group: "group-demo",
              scope: "group",
              config: {
                enabled: false,
                frequency: "daily",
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
                model: { source: "env", model: "gpt-4o-mini" },
              },
            });
          }
          if (url.pathname === "/api/dream/reports") {
            return json({ group: "group-demo", count: 0, items: [] });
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

    const cdpPort = 20222 + Math.floor(Math.random() * 1000);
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

  async function measureLabelAndToggle(labelText) {
    const result = await cdp.evaluate(`(() => {
      const label = Array.from(document.querySelectorAll('label')).find(l => l.textContent?.includes(${JSON.stringify(labelText)}));
      if (!label) throw new Error('Label not found: ' + ${JSON.stringify(labelText)});
      label.scrollIntoView({ block: 'center' });
      const rect = label.getBoundingClientRect();
      const input = label.querySelector('input[type="checkbox"]');
      if (!input) throw new Error('Checkbox input not found in label: ' + ${JSON.stringify(labelText)});
      const beforeChecked = input.checked;
      label.click();
      const afterChecked = input.checked;
      return {
        width: rect.width,
        height: rect.height,
        beforeChecked,
        afterChecked,
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    })()`);
    assert.ok(result.height >= 24, `Expected "${labelText}" height >= 24px, got ${result.height}px`);
    assert.ok(result.width >= 24, `Expected "${labelText}" width >= 24px, got ${result.width}px`);
    assert.notEqual(result.afterChecked, result.beforeChecked, `Expected "${labelText}" click to toggle checked state`);
    assert.equal(result.docOverflow, false, `Expected no horizontal overflow near "${labelText}"`);
    return result;
  }

  it("verifies all 6 target sizes >= 24px and no layout overflow across Settings, Knowledge Base, Dream Queue, and Setup Wizard", async () => {
    setupRequired = false;
    await cdp.send("Page.navigate", { url: baseUrl });
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('系统设置'))`, 15000);

    // 1. SettingsView -> Models -> Advanced -> vision checkbox
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('系统设置'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('高级参数'))`);
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('高级参数'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('label')).some(l => l.textContent?.includes('启用视觉 / 图片理解能力'))`);
    await measureLabelAndToggle("启用视觉 / 图片理解能力");

    // 2. SettingsView -> OneBot -> longReplyForwardEnabled checkbox
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('OneBot'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('label')).some(l => l.textContent?.includes('超长回复自动合并转发'))`);
    await measureLabelAndToggle("超长回复自动合并转发");
    if (captureScreenshots) {
      await cdp.screenshot("/tmp/target-size-settings-onebot.png");
    }

    // 3 & 4. KnowledgeBaseView -> 导入知识 -> File & Markdown AI-tagging checkboxes
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('知识库'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('[role="tab"]')).some(b => b.textContent?.includes('导入资料'))`);
    await activateRadixTab("导入资料");
    await cdp.waitFor(`Array.from(document.querySelectorAll('label')).some(l => l.textContent?.includes('AI 生成检索别名'))`);
    await measureLabelAndToggle("AI 生成检索别名");
    if (captureScreenshots) {
      await cdp.screenshot("/tmp/target-size-kb-import.png");
    }

    await activateRadixTab("Markdown");
    await cdp.waitFor(`!!document.querySelector('textarea[placeholder*="Markdown"]')`);
    await measureLabelAndToggle("AI 生成检索别名");

    // 5. DreamQueueView -> QuestCard truncated expand button
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Dream 整理'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('展开全文'))`);
    const expandMetrics = await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('展开全文'));
      btn.scrollIntoView({ block: 'center' });
      btn.focus();
      const rect = btn.getBoundingClientRect();
      return {
        width: rect.width,
        height: rect.height,
        hasFocusRingClass: btn.className.includes('focus-ring'),
        docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    })()`);
    assert.ok(expandMetrics.height >= 24, `Expected 展开全文 height >= 24px, got ${expandMetrics.height}px`);
    assert.ok(expandMetrics.width >= 24, `Expected 展开全文 width >= 24px, got ${expandMetrics.width}px`);
    assert.equal(expandMetrics.hasFocusRingClass, true, "Expected 展开全文 button to include focus-ring");
    assert.equal(expandMetrics.docOverflow, false, "Expected no horizontal overflow on QuestCard");
    if (captureScreenshots) {
      await cdp.screenshot("/tmp/target-size-quest-card.png");
    }

    // Click expand and verify full markdown loads
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('展开全文'));
      btn.click();
    })()`);
    await cdp.waitFor(`document.body.textContent?.includes('预计 3 个工作日到账')`);

    // 6. SetupWizardView -> Step 2 -> Advanced -> vision checkbox
    setupRequired = true;
    await cdp.send("Page.navigate", { url: `${baseUrl}/?setup=1` });
    await cdp.waitFor(
      `Array.from(document.querySelectorAll('input')).some(i => i.value?.includes('/tmp/demo-workspace'))`,
      15000
    );
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('下一步'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('button')).some(b => b.textContent?.includes('进阶模型参数'))`);
    await cdp.evaluate(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('进阶模型参数'));
      btn.click();
    })()`);
    await cdp.waitFor(`Array.from(document.querySelectorAll('label')).some(l => l.textContent?.includes('启用图片/多模态识别 (vision)'))`);
    await measureLabelAndToggle("启用图片/多模态识别 (vision)");
    if (captureScreenshots) {
      await cdp.screenshot("/tmp/target-size-setup-wizard.png");
    }
  });
});
