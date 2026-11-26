# Notion 快照导入

管理员通过已有的授权连接取得所选页面正文，再将仓库外快照导入群知识库。助手引用原始 Notion 页面。

## Sub-features

- 页面 ID 确定来源，文件名和抓取时间变化不会重复创建来源。
- 更新正文替换旧分块，其他群不能检索该页。
- 全批输入先校验，再按页面提交；操作失败必须可定位并使 CLI 返回非零。
- 回答包含实际用到的规范化 Notion 原页链接（`notion.so` 与 `*.notion.site` 统一规范化为 `https://app.notion.com/p/<canonicalId>`）。

## How to get to it (user POV)

管理员运行 `node src/cli.ts import-notion`，提供数据库、群范围与本地快照文件。格式见应用 `docs/notion.md`。之后群友 @ 提问或管理员使用 replay 验证。

## Driving it with verify-qqbot

运行根目录 helper 的 `run`，检查 tests 日志中的 `test/notion-snapshot.test.ts` 对应行为，以及 `run` 直接执行的 `acceptance-import`（`import-notion`）、`representative-model-check` 与 `model-check-wrong-group`（`model-check --demo`）。这些场景通过真实 CLI 导入合成页面、从第二个进程回放问题，并检查规范化链接、更新和隔离。输入与数据库均由测试创建并自行清理。

默认验证不读取用户 Notion，不复用个人笔记。真实接入需要操作者已授权的连接、所选页面完整正文、独立本地快照与可用模型。分别记录页面读取、实际 import-notion 报告和非 demo replay；replay 仍是合成 QQ 传输。只有群历史里的实际回复能证明真实 QQ 引用。

## Gotchas

- 独立 bot 没有当前会话的 Notion MCP 访问能力，本地快照不会自动刷新。
- 原页访问权限保持不变；Notion 页面撤权或删除不会自动删除已导入资料。
- 默认离线验证只证明快照消费与引用，不证明真实 Notion 抓取或权限同步。
