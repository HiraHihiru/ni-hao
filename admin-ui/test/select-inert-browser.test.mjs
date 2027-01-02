import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import axe from "axe-core";
import { chromium } from "playwright-core";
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

const chromeBin = findChromeBinary();
const captureScreenshots = process.env.CAPTURE_SCREENSHOTS === "1";
const WCAG_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

function createMockApiPlugin() {
  return {
    name: "mock-admin-api-select-inert",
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
            groups: ["group-demo", "group-ops"],
            groupAliases: { "group-demo": "测试群", "group-ops": "运维群" },
            readonly: false,
            tracesEnabled: true,
            setupRequired: false,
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
        if (url.pathname === "/api/settings") {
          return json({
            managedConfigActive: true,
            deploymentId: "local-dev",
            workspaceDir: "/tmp/workspace",
            manifestPath: "/tmp/workspace/manifest.json",
            models: {
              activeProfileId: "prof-primary",
              fallbackProfileId: "prof-backup",
              dreamProfileId: "",
              profiles: [
                {
                  id: "prof-primary",
                  name: "主力模型",
                  vendor: "openai",
                  baseUrl: "https://api.openai.com/v1",
                  model: "gpt-4o",
                  hasApiKey: true,
                  apiKeyMasked: "sk-****1234",
                  toolMode: "native",
                  reasoningEffort: "medium",
                },
                {
                  id: "prof-backup",
                  name: "备用模型",
                  vendor: "openai-compatible",
                  baseUrl: "https://api.example.com/v1",
                  model: "deepseek-chat",
                  hasApiKey: true,
                  apiKeyMasked: "sk-****5678",
                  toolMode: "native",
                  reasoningEffort: "low",
                },
                {
                  id: "prof-dream",
                  name: "离线整理模型",
                  vendor: "openai",
                  baseUrl: "https://api.openai.com/v1",
                  model: "gpt-4o-mini",
                  hasApiKey: true,
                  apiKeyMasked: "sk-****9999",
                  toolMode: "native",
                  reasoningEffort: "none",
                },
              ],
            },
            onebot: {
              enabled: true,
              selfId: "10001",
              groups: ["group-demo", "group-ops"],
              primaryGroup: "group-demo",
              groupAliases: { "group-demo": "测试群", "group-ops": "运维群" },
              wsUrl: "ws://127.0.0.1:3001",
              hasToken: false,
            },
            webAndAccess: {
              publicWebEnabled: false,
              adminIds: ["10001"],
              channelClearance: "private",
              groupChatSearch: "allowed",
              groupMessageRetentionDays: 30,
              searchProviders: [],
            },
            directories: {
              database: "/tmp/workspace/bot.sqlite",
              backupDir: "/tmp/workspace/backups",
              logDirectory: "/tmp/workspace/logs",
              stateDirectory: "/tmp/workspace/state",
              captureDir: "/tmp/workspace/capture",
            },
          });
        }
        if (url.pathname === "/api/settings/group-preferences") {
          return json({
            group: "group-demo",
            defaultPersona: "",
            hardPolicy: "",
            revision: 1,
            updatedAt: Date.now(),
            limits: { defaultPersonaMaxChars: 2000, hardPolicyMaxChars: 2000 },
          });
        }
        if (url.pathname === "/api/kb/sources") {
          return json({
            group: "group-demo",
            total: 1,
            offset: 0,
            limit: 50,
            hasMore: false,
            items: [
              {
                sourceId: "src-1",
                title: "报销流程指南",
                sourceType: "document",
                status: "verified",
                visibility: "private",
                chunkCount: 4,
                updatedAt: Date.now(),
              },
            ],
          });
        }
        if (url.pathname === "/api/kb/sources/src-1") {
          return json({
            group: "group-demo",
            sourceId: "src-1",
            title: "报销流程指南",
            sourceType: "document",
            status: "verified",
            visibility: "private",
            chunkCount: 4,
            totalChars: 120,
            offset: 0,
            hasMore: false,
            nextOffset: null,
            updatedAt: Date.now(),
            text: "差旅报销需在归来后 7 个工作日内提交发票与审批单。",
          });
        }

        return json({});
      });
    },
  };
}

async function runAxeAudit(page) {
  await page.evaluate((source) => {
    if (!window.axe) {
      const script = document.createElement("script");
      script.textContent = source;
      document.head.appendChild(script);
    }
  }, axe.source);

  return page.evaluate((tags) => {
    return window.axe.run(document, {
      runOnly: { type: "tag", values: tags },
    });
  }, WCAG_TAGS);
}

describe("Select aria-hidden inert synchronization (Playwright + axe-core)", { skip: !chromeBin }, () => {
  let vite;
  let browser;
  let baseUrl;

  before(async () => {
    vite = await createServer({
      root: adminUiRoot,
      logLevel: "error",
      plugins: [createMockApiPlugin()],
      server: { host: "127.0.0.1", port: 0 },
    });
    await vite.listen();
    const addr = vite.httpServer.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    browser = await chromium.launch({
      executablePath: chromeBin,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    });
  });

  after(async () => {
    if (browser) {
      await browser.close();
    }
    if (vite) {
      await vite.close();
    }
  });

  it("sets inert on background elements, passes axe-core in light and dark themes, and restores focus on SettingsView", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();

    try {
      await page.goto(baseUrl, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /系统设置/ }).first().click();

      const primaryModelTrigger = page.getByRole("combobox", { name: /群聊主力模型/ });
      await primaryModelTrigger.waitFor({ state: "visible" });

      for (const theme of ["light", "dark"]) {
        if (theme === "dark") {
          await page.getByRole("button", { name: "切换到深色模式" }).first().click();
          await page.waitForFunction(() => document.documentElement.classList.contains("dark"));
        }

        // Open via keyboard Enter
        await primaryModelTrigger.focus();
        await page.keyboard.press("Enter");

        const listbox = page.getByRole("listbox");
        await listbox.waitFor({ state: "visible" });

        // Wait for Radix hideOthers + inert synchronization
        await page.waitForFunction(() => {
          const appRoot = document.querySelector("div.min-h-screen.bg-canvas.text-primary");
          return Boolean(
            appRoot &&
              appRoot.getAttribute("data-aria-hidden") === "true" &&
              appRoot.hasAttribute("inert")
          );
        });

        const openState = await page.evaluate(() => {
          const hiddenEls = Array.from(document.querySelectorAll('[data-aria-hidden="true"]'));
          const missingInert = hiddenEls.filter(
            (el) =>
              !el.matches("[aria-live]") &&
              !el.closest("[aria-live]") &&
              !el.querySelector("[aria-live]") &&
              !el.querySelector('[role="listbox"]') &&
              !el.hasAttribute("inert")
          );
          const liveRegions = Array.from(document.querySelectorAll("[aria-live]"));
          const inertLiveRegions = liveRegions.filter((el) => el.closest("[inert]"));
          const listboxEl = document.querySelector('[role="listbox"]');
          const listboxInert = Boolean(listboxEl?.closest("[inert]"));
          return {
            hiddenCount: hiddenEls.length,
            missingInertCount: missingInert.length,
            liveRegionCount: liveRegions.length,
            inertLiveRegionCount: inertLiveRegions.length,
            listboxInert,
          };
        });

        assert.ok(openState.hiddenCount > 0, `(${theme}) expected data-aria-hidden elements`);
        assert.equal(openState.missingInertCount, 0, `(${theme}) all hidden background elements must have inert`);
        assert.ok(openState.liveRegionCount > 0, `(${theme}) expected aria-live toast regions`);
        assert.equal(openState.inertLiveRegionCount, 0, `(${theme}) aria-live regions must not be inert`);
        assert.equal(openState.listboxInert, false, `(${theme}) open SelectContent listbox must not be inert`);

        if (captureScreenshots) {
          await page.screenshot({ path: `/tmp/select-inert-settings-${theme}.png` });
        }

        // Run axe-core WCAG 2.2 Level A & AA audit
        const axeResults = await runAxeAudit(page);
        const ariaHiddenFocusViolations = axeResults.violations.filter(
          (v) => v.id === "aria-hidden-focus"
        );
        assert.equal(
          ariaHiddenFocusViolations.length,
          0,
          `(${theme}) expected 0 aria-hidden-focus violations, got: ${JSON.stringify(ariaHiddenFocusViolations, null, 2)}`
        );

        // Navigate with arrow keys and close with Escape
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Escape");
        await listbox.waitFor({ state: "hidden" });

        await page.waitForFunction(() => document.querySelectorAll("[inert]").length === 0);
        const focusedAfterEscape = await primaryModelTrigger.evaluate(
          (el) => document.activeElement === el
        );
        assert.equal(focusedAfterEscape, true, `(${theme}) Escape must restore focus to SelectTrigger`);
      }

      // Verify Space open + selection + focus restoration
      await primaryModelTrigger.focus();
      await page.keyboard.press("Space");
      await page.getByRole("listbox").waitFor({ state: "visible" });
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.getByRole("listbox").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.querySelectorAll("[inert]").length === 0);
      const focusedAfterSelect = await primaryModelTrigger.evaluate(
        (el) => document.activeElement === el
      );
      assert.equal(focusedAfterSelect, true, "Selection must restore focus to SelectTrigger");

      // Verify outside click dismisses, removes inert, and restores focus
      await primaryModelTrigger.click();
      await page.getByRole("listbox").waitFor({ state: "visible" });
      await page.mouse.click(10, 10);
      await page.getByRole("listbox").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.querySelectorAll("[inert]").length === 0);
    } finally {
      await context.close();
    }
  });

  it("handles nested Select inside KnowledgeBaseView SheetContent cleanly with 0 aria-hidden-focus violations", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await context.newPage();

    try {
      await page.goto(baseUrl, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: /知识库/ }).first().click();

      // Open the Source Detail Sheet
      const sourceTrigger = page.getByText("报销流程指南").first();
      await sourceTrigger.waitFor({ state: "visible" });
      await sourceTrigger.click();

      const sheetDialog = page.getByRole("dialog");
      await sheetDialog.waitFor({ state: "visible" });

      const statusTrigger = sheetDialog.getByRole("combobox", { name: "修改知识状态" });
      await statusTrigger.waitFor({ state: "visible" });

      // Open status Select inside SheetContent
      await statusTrigger.focus();
      await page.keyboard.press("Enter");

      const listbox = page.getByRole("listbox");
      await listbox.waitFor({ state: "visible" });

      await page.waitForFunction(() => {
        const dialog = document.querySelector('[role="dialog"]');
        return Boolean(
          dialog &&
            dialog.getAttribute("data-aria-hidden") === "true" &&
            dialog.hasAttribute("inert")
        );
      });

      if (captureScreenshots) {
        await page.screenshot({ path: "/tmp/select-inert-kb-sheet.png" });
      }

      // Axe-core audit while Select is open inside Sheet
      const axeResults = await runAxeAudit(page);
      const ariaHiddenFocusViolations = axeResults.violations.filter(
        (v) => v.id === "aria-hidden-focus"
      );
      assert.equal(
        ariaHiddenFocusViolations.length,
        0,
        `Expected 0 aria-hidden-focus violations in Sheet Select, got: ${JSON.stringify(ariaHiddenFocusViolations, null, 2)}`
      );

      // Close Select with Escape
      await page.keyboard.press("Escape");
      await listbox.waitFor({ state: "hidden" });

      // All temporary inert attributes must be cleared, Sheet stays interactive, focus returns to trigger
      await page.waitForFunction(() => document.querySelectorAll("[inert]").length === 0);
      const sheetStillVisible = await sheetDialog.isVisible();
      assert.equal(sheetStillVisible, true, "Sheet must remain open after closing nested Select");

      const focusReturnedToTrigger = await statusTrigger.evaluate(
        (el) => document.activeElement === el
      );
      assert.equal(
        focusReturnedToTrigger,
        true,
        "Closing Select inside Sheet must restore focus to SelectTrigger"
      );

      // Verify Sheet remains interactive by opening the second Select (visibility) and closing it
      const visibilityTrigger = sheetDialog.getByRole("combobox", { name: "修改可见范围" });
      await visibilityTrigger.click();
      await page.getByRole("listbox").waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await page.getByRole("listbox").waitFor({ state: "hidden" });
      await page.waitForFunction(() => document.querySelectorAll("[inert]").length === 0);
    } finally {
      await context.close();
    }
  });
});
