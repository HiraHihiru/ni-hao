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

function parseRgb(str) {
  const match = String(str).match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
  if (!match) {
    throw new Error(`Unable to parse RGB color: ${str}`);
  }
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] !== undefined ? Number(match[4]) : 1,
  };
}

function compositeOver(fg, bg) {
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function relativeLuminance({ r, g, b }) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fgStr, bgStr) {
  const bg = parseRgb(bgStr);
  const fg = compositeOver(parseRgb(fgStr), bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

const chromeBin = findChromeBinary();
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === "1";

describe("admin-ui WCAG 2.2 SC 1.4.11 border contrast & SC 1.4.13 tooltip removal", { skip: !chromeBin }, () => {
  let vite;
  let chromeProc;
  let cdp;
  let userDataDir;
  let baseUrl;

  before(async () => {
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-ui-contrast-"));

    const mockApiPlugin = {
      name: "mock-admin-api-contrast",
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
              counts: { sources: 2, chunks: 10, messages: 3 },
              services: {
                configured: true,
                ready: true,
                checks: [
                  { name: "onebot", ok: true, detail: "TCP 127.0.0.1:3001 ok" },
                ],
              },
            });
          }
          if (url.pathname === "/api/ops/qq-status") {
            return json({ online: true, status: "connected" });
          }
          if (url.pathname === "/api/dream/queue") {
            return json({
              group: "group-demo",
              status: "pending",
              count: 0,
              openGaps: 0,
              items: [],
            });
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
                runId: "dream-run-2",
                group: "group-demo",
                date: "2027-01-01",
                startedAt: Date.now() - 5000,
                finishedAt: Date.now(),
                mode: "scheduled",
                messagesProcessed: 18,
                gapsProcessed: 2,
                llmCalls: 1,
                hasReport: true,
                reportMarkdown: "# 群聊日报\n\n## 今日要点\n- 完成控件边框对比度优化",
              },
            });
          }
          if (url.pathname === "/api/dream/reports") {
            return json({
              group: "group-demo",
              count: 2,
              items: [
                {
                  runId: "dream-run-2",
                  group: "group-demo",
                  date: "2027-01-01",
                  startedAt: Date.now() - 5000,
                  finishedAt: Date.now(),
                  mode: "scheduled",
                  messagesProcessed: 18,
                  gapsProcessed: 2,
                  llmCalls: 1,
                  hasReport: true,
                  reportMarkdown: "# 群聊日报\n\n## 今日要点\n- 完成控件边框对比度优化",
                },
                {
                  runId: "dream-run-1",
                  group: "group-demo",
                  date: "2026-12-31",
                  startedAt: Date.now() - 86400000,
                  finishedAt: Date.now() - 86395000,
                  mode: "manual",
                  messagesProcessed: 12,
                  gapsProcessed: 1,
                  llmCalls: 1,
                  hasReport: true,
                  reportMarkdown: "# 群聊日报\n\n## 昨日要点\n- 常规知识库维护",
                },
              ],
            });
          }
          if (url.pathname === "/api/ops/messages") {
            return json({
              group: "group-demo",
              total: 1,
              hasMore: false,
              items: [
                {
                  messageId: "msg-1001",
                  state: "sent",
                  questionPreview: "差旅报销怎么提交？",
                  stageCount: 2,
                  totalDurationMs: 420,
                  lastRecordedAt: Date.now(),
                },
              ],
            });
          }
          if (url.pathname === "/api/ops/diagnose") {
            return json({
              status: "sent",
              ledgerState: "sent",
              runtimeStatus: "idle",
              heartbeatAgeMs: 120,
              attempts: 1,
              connection: "connected",
              stages: [
                {
                  stage: "kb_search",
                  result: "ok",
                  durationMs: 180,
                  evidenceIds: ["ev-1", "ev-2"],
                },
                {
                  stage: "reply",
                  result: "ok",
                  durationMs: 240,
                },
              ],
            });
          }
          if (url.pathname === "/api/ops/traces") {
            return json({ total: 0, files: [] });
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

  async function setTheme(theme) {
    await cdp.evaluate(`(() => {
      document.documentElement.classList.toggle("dark", ${JSON.stringify(theme === "dark")});
      return document.documentElement.classList.contains("dark");
    })()`);
    await new Promise((r) => setTimeout(r, 120));
  }

  async function clickNav(label) {
    const clicked = await cdp.evaluate(`(() => {
      const btns = Array.from(document.querySelectorAll("nav button"));
      const target = btns.find((b) => b.textContent && b.textContent.includes(${JSON.stringify(label)}));
      if (!target) return false;
      target.click();
      return true;
    })()`);
    assert.equal(clicked, true, `Expected nav button containing "${label}"`);
  }

  async function activateRadixTab(labelText) {
    await cdp.evaluate(`(() => {
      const tab = Array.from(document.querySelectorAll('[role="tab"]')).find(
        (b) => b.textContent?.includes(${JSON.stringify(labelText)})
      );
      if (!tab) throw new Error("Tab not found: " + ${JSON.stringify(labelText)});
      tab.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerType: "mouse" }));
      tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      tab.click();
    })()`);
  }

  async function getSurfaceBg() {
    return cdp.evaluate(`(() => {
      const probe = document.createElement("div");
      probe.style.backgroundColor = "var(--bg-surface)";
      probe.style.display = "none";
      document.body.appendChild(probe);
      const color = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return color;
    })()`);
  }

  it("verifies >= 3:1 resting & hover border contrast in light/dark themes and native tooltip removal", async () => {
    await cdp.send("Page.navigate", { url: baseUrl });
    await cdp.waitFor(`Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes("配置快捷地址") || b.textContent?.includes("修改地址"))`);

    for (const theme of ["light", "dark"]) {
      await setTheme(theme);
      const surfaceBg = await getSurfaceBg();

      // 1. OpsHudView: OneBot shortcut button has no native title and Settings2 icon is aria-hidden
      await clickNav("运行总览");
      await cdp.waitFor(`Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes("配置快捷地址") || b.textContent?.includes("修改地址"))`);

      const shortcutInfo = await cdp.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.includes("配置快捷地址") || b.textContent?.includes("修改地址")
        );
        if (!btn) return null;
        btn.scrollIntoView({ block: "center" });
        const svg = btn.querySelector("svg");
        return {
          titleAttr: btn.getAttribute("title"),
          ariaLabel: btn.getAttribute("aria-label"),
          text: btn.textContent?.trim() ?? "",
          svgAriaHidden: svg ? svg.getAttribute("aria-hidden") : null,
        };
      })()`);
      assert.ok(shortcutInfo, `Expected OneBot shortcut button in ${theme} theme`);
      assert.equal(shortcutInfo.titleAttr, null, `OneBot shortcut button must not set native title (${theme})`);
      assert.equal(shortcutInfo.svgAriaHidden, "true", `Settings2 icon must have aria-hidden="true" (${theme})`);
      assert.ok(
        shortcutInfo.text === "配置快捷地址" || shortcutInfo.text === "修改地址",
        `Unexpected visible label: ${shortcutInfo.text}`
      );
      if (shortcutInfo.ariaLabel) {
        assert.ok(
          shortcutInfo.ariaLabel.startsWith(shortcutInfo.text),
          `aria-label must start with visible label for SC 2.5.3 (${theme})`
        );
      }

      if (captureScreenshots) {
        await new Promise((r) => setTimeout(r, 150));
        await cdp.screenshot(`/tmp/ops-hud-${theme}.png`);
      }

      // 2. DailyReportCard: unselected history button resting & hover border contrast >= 3:1
      await clickNav("Dream 整理");
      await cdp.waitFor(`Array.from(document.querySelectorAll('[role="tab"]')).some((b) => b.textContent?.includes("群聊日报"))`);
      await activateRadixTab("群聊日报");
      await cdp.waitFor(`Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes("2026-12-31"))`);

      const historyBtnMetrics = await cdp.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.includes("2026-12-31") && !b.getAttribute("aria-current")
        );
        if (!btn) return null;
        btn.scrollIntoView({ block: "center" });
        const rect = btn.getBoundingClientRect();
        const style = getComputedStyle(btn);
        return {
          restingBorder: style.borderTopColor,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      })()`);
      assert.ok(historyBtnMetrics, `Expected unselected history button in ${theme} theme`);

      const historyRestingRatio = contrastRatio(historyBtnMetrics.restingBorder, surfaceBg);
      assert.ok(
        historyRestingRatio >= 3.0,
        `Unselected history button resting contrast in ${theme} (${historyRestingRatio.toFixed(2)}:1, border=${historyBtnMetrics.restingBorder}, bg=${surfaceBg}) must be >= 3:1`
      );

      // Hover unselected history button
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: historyBtnMetrics.x,
        y: historyBtnMetrics.y,
      });
      await new Promise((r) => setTimeout(r, 250));

      const historyHoverBorder = await cdp.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.includes("2026-12-31") && !b.getAttribute("aria-current")
        );
        return btn ? getComputedStyle(btn).borderTopColor : null;
      })()`);
      const historyHoverRatio = contrastRatio(historyHoverBorder, surfaceBg);
      assert.ok(
        historyHoverRatio >= 3.0,
        `Unselected history button hover contrast in ${theme} (${historyHoverRatio.toFixed(2)}:1, border=${historyHoverBorder}, bg=${surfaceBg}) must be >= 3:1`
      );

      if (captureScreenshots) {
        await cdp.screenshot(`/tmp/daily-report-${theme}.png`);
      }

      // Move mouse away before next check
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });

      // 3. DiagnosticTimeline: evidence button resting & hover border contrast >= 3:1
      await clickNav("消息诊断");
      await cdp.waitFor(`Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes("差旅报销怎么提交"))`);

      await cdp.evaluate(`(() => {
        const msgBtn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.includes("差旅报销怎么提交")
        );
        if (msgBtn) msgBtn.click();
      })()`);

      await cdp.waitFor(`Array.from(document.querySelectorAll("button")).some((b) => b.textContent?.includes("命中 2 条证据"))`);

      const evidenceBtnMetrics = await cdp.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.includes("命中 2 条证据")
        );
        if (!btn) return null;
        btn.scrollIntoView({ block: "center" });
        const rect = btn.getBoundingClientRect();
        const style = getComputedStyle(btn);
        return {
          restingBorder: style.borderTopColor,
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
        };
      })()`);
      assert.ok(evidenceBtnMetrics, `Expected evidence disclosure button in ${theme} theme`);

      const evidenceRestingRatio = contrastRatio(evidenceBtnMetrics.restingBorder, surfaceBg);
      assert.ok(
        evidenceRestingRatio >= 3.0,
        `Evidence button resting contrast in ${theme} (${evidenceRestingRatio.toFixed(2)}:1, border=${evidenceBtnMetrics.restingBorder}, bg=${surfaceBg}) must be >= 3:1`
      );

      // Hover evidence button
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: evidenceBtnMetrics.x,
        y: evidenceBtnMetrics.y,
      });
      await new Promise((r) => setTimeout(r, 250));

      const evidenceHoverBorder = await cdp.evaluate(`(() => {
        const btn = Array.from(document.querySelectorAll("button")).find(
          (b) => b.textContent?.includes("命中 2 条证据")
        );
        return btn ? getComputedStyle(btn).borderTopColor : null;
      })()`);
      const evidenceHoverRatio = contrastRatio(evidenceHoverBorder, surfaceBg);
      assert.ok(
        evidenceHoverRatio >= 3.0,
        `Evidence button hover contrast in ${theme} (${evidenceHoverRatio.toFixed(2)}:1, border=${evidenceHoverBorder}, bg=${surfaceBg}) must be >= 3:1`
      );

      if (captureScreenshots) {
        await cdp.screenshot(`/tmp/diagnostic-timeline-${theme}.png`);
      }

      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 });
    }
  });
});
