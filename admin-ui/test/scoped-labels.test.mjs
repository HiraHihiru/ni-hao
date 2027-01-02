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

describe("admin-ui item-scoped accessible labels and ScrollableRegion", () => {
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

  it("formatScopedLabel puts visible label first, truncates long titles, and disambiguates with itemId", async () => {
    const { formatScopedLabel } = await loadModule("/src/lib/a11y.ts");

    assert.equal(formatScopedLabel("启用", "Tavily Search"), "启用：Tavily Search");
    assert.equal(
      formatScopedLabel("拒绝", "差旅报销规范", { itemId: "dream-1" }),
      "拒绝：差旅报销规范 (#dream-1)"
    );

    // Duplicate titles stay unique when itemId differs
    const labelA = formatScopedLabel("通过", "重复标题提案", { itemId: "dream-1" });
    const labelB = formatScopedLabel("通过", "重复标题提案", { itemId: "dream-2" });
    assert.notEqual(labelA, labelB);
    assert.ok(labelA.startsWith("通过"));
    assert.ok(labelB.startsWith("通过"));

    // Long titles are truncated to bounded length while preserving ID tiebreaker
    const longTitle = "这是一个非常非常非常非常非常非常非常非常非常非常非常非常非常长的知识提案标题用于测试截断行为";
    const truncated = formatScopedLabel("提案草稿正文", longTitle, {
      itemId: "dream-99",
      maxContextLength: 20,
    });
    assert.ok(truncated.startsWith("提案草稿正文："));
    assert.ok(truncated.includes("… (#dream-99)"));
    assert.ok(truncated.length < longTitle.length);

    // Avoid duplicating ID when context already equals itemId
    assert.equal(formatScopedLabel("删除", "src-42", { itemId: "src-42" }), "删除：src-42");

    // Fallback when context is empty
    assert.equal(formatScopedLabel("删除", "", { itemId: "src-42" }), "删除：#src-42");
    assert.equal(formatScopedLabel("取消", ""), "取消");
  });

  it("ScrollableRegion supports contextLabel/itemId scoping and aria-labelledby while keeping role=region and tabIndex=0", async () => {
    const { ScrollableRegion } = await loadModule("/src/components/ui/scrollable-region.tsx");

    const scopedDivHtml = renderToStaticMarkup(
      React.createElement(
        ScrollableRegion,
        {
          "aria-label": "提案草稿正文",
          contextLabel: "差旅报销规范",
          itemId: "dream-1",
        },
        "正文内容"
      )
    );
    assert.match(scopedDivHtml, /role="region"/);
    assert.match(scopedDivHtml, /tabindex="0"/i);
    assert.match(scopedDivHtml, /aria-label="提案草稿正文：差旅报销规范 \(#dream-1\)"/);
    assert.doesNotMatch(scopedDivHtml, /contextLabel=/);
    assert.doesNotMatch(scopedDivHtml, /itemId=/);

    const scopedPreHtml = renderToStaticMarkup(
      React.createElement(
        ScrollableRegion,
        {
          as: "pre",
          "aria-label": "原始日志",
          contextLabel: "任务输出",
          itemId: 7,
        },
        "log line"
      )
    );
    assert.match(scopedPreHtml, /^<pre /);
    assert.match(scopedPreHtml, /role="region"/);
    assert.match(scopedPreHtml, /tabindex="0"/i);
    assert.match(scopedPreHtml, /aria-label="原始日志：任务输出 \(#7\)"/);

    const labelledByHtml = renderToStaticMarkup(
      React.createElement(
        ScrollableRegion,
        {
          "aria-labelledby": "section-heading-1",
        },
        "内容"
      )
    );
    assert.match(labelledByHtml, /role="region"/);
    assert.match(labelledByHtml, /tabindex="0"/i);
    assert.match(labelledByHtml, /aria-labelledby="section-heading-1"/);
    assert.doesNotMatch(labelledByHtml, /aria-label=/);
  });

  it("QuestCard assigns unique heading IDs and item-scoped accessible names even for duplicate titles", async () => {
    const { QuestCard } = await loadModule("/src/components/sasuga/quest-card.tsx");

    const item1 = {
      id: "dream-101",
      kind: "gap-fill-kb",
      status: "pending",
      title: "报销流程补充",
      preview: "第一条预览内容",
      previewTruncated: true,
    };
    const item2 = {
      id: "dream-102",
      kind: "gap-fill-kb",
      status: "pending",
      title: "报销流程补充",
      preview: "第二条预览内容",
      previewTruncated: true,
    };

    const html = renderToStaticMarkup(
      React.createElement(
        "div",
        null,
        React.createElement(QuestCard, {
          item: item1,
          onReview: async () => {},
          onLoadDetail: async () => item1,
        }),
        React.createElement(QuestCard, {
          item: item2,
          onReview: async () => {},
          onLoadDetail: async () => item2,
        })
      )
    );

    const headingIds = Array.from(html.matchAll(/<h3 id="([^"]+)"/g)).map((m) => m[1]);
    assert.equal(headingIds.length, 2);
    assert.notEqual(headingIds[0], headingIds[1]);

    const regionLabels = Array.from(
      html.matchAll(/role="region"[^>]*aria-label="([^"]+)"/g)
    ).map((m) => m[1]);
    assert.equal(regionLabels.length, 2);
    assert.notEqual(regionLabels[0], regionLabels[1]);
    assert.ok(regionLabels[0].startsWith("提案草稿正文：报销流程补充 (#dream-101)"));
    assert.ok(regionLabels[1].startsWith("提案草稿正文：报销流程补充 (#dream-102)"));

    for (const prefix of ["展开全文", "提案可见性", "编辑草稿", "拒绝", "通过"]) {
      assert.ok(
        html.includes(`aria-label="${prefix}：报销流程补充 (#dream-101)"`),
        `Expected scoped aria-label for ${prefix} on dream-101`
      );
      assert.ok(
        html.includes(`aria-label="${prefix}：报销流程补充 (#dream-102)"`),
        `Expected scoped aria-label for ${prefix} on dream-102`
      );
    }
  });
});
