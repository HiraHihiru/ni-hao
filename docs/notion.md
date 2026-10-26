# Notion 快照导入

Notion 导入只读取本地快照，不连接 Notion，不读取凭据，也不执行页面中的任何文本。抓取真实页面由仓库外的已连接环境完成，qqbot 只接收不含凭据的快照文件。

## 快照格式

```json
{
  "version": 1,
  "fetchedAt": "2024-05-02T08:30:00.000Z",
  "pages": [
    {
      "id": "0123456789abcdef0123456789abcdef",
      "title": "Agent memory 说明",
      "url": "https://app.notion.com/p/0123456789abcdef0123456789abcdef",
      "lastEditedAt": "2024-05-01T10:00:00.000Z",
      "markdown": "## 长期记忆\n\n长期记忆保存跨会话信息。"
    }
  ]
}
```

`id` 接受 32 位十六进制或带连字符的 UUID。应用统一转为小写 32 位十六进制作为规范页 ID。`lastEditedAt` 和 `fetchedAt` 必须是有效的 ISO 时间戳。

## 导入命令

```powershell
node src/cli.ts import-notion --db "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite" --group 101 C:/knowledge/notion-snapshot.json
```

命令不需要模型、搜索或 OneBot 配置。导入完成后输出 JSON 报告，包含每个成功页面的 `pageId`、`kind`、`sourceId` 和 `chunks`，失败列表 `failures`，以及失败页数 `failed`。`failures` 中每项为 `{"pageId":"<规范页ID>","error":"source-write-failed"}`，只给出稳定的通用错误，不包含 SQLite 诊断、页面正文、本地路径或凭据。`failed` 等于 `failures` 的长度。任一页面写入失败时 `failed` 大于零，进程退出码非零。全部记录在写入前完成校验，校验失败不会写入任何页面；写入阶段按页面独立提交，失败页之外的成功结果仍会出现在报告中。运维可按 `pageId` 定位失败页，并使用固定知识源键 `notion:<规范页ID>` 单独重试该页，已成功页面无需重复导入。

## 身份与更新

每个页面使用固定知识源键 `notion:<规范页ID>`，类型为 `local`。同一个 Notion 页面重复导入时保持同一知识源，因此失败页也可以按该页 ID 单独重试而不影响其他页面：

- 内容未变化时为 `unchanged`；
- 内容变化时为 `updated`，整页旧分块被新分块替换；
- 首次导入为 `imported`。

`fetchedAt` 只表示本次抓取时间，不进入知识源内容，因此仅抓取时间不同不会产生新修订。`lastEditedAt` 会进入一个固定格式的元数据段落，页面内容变化或最后编辑时间变化会产生新修订。导入不累积旧分块，也没有删除页面的语义。

## URL 规则

页面 URL 必须是 HTTPS，不能包含用户名、密码、查询参数或片段，并满足以下之一：

- 主机为 `app.notion.com`，路径为 `/p/<页面 ID>`；
- 主机为 `www.notion.so` 或 `notion.so`，路径最后一段包含完整的页面 ID；
- 主机为 `notion.site` 或其子域名，路径最后一段包含完整的页面 ID。

页面 ID 必须与 `id` 一致。相似但不同的主机名会被拒绝。导入时 URL 统一规范化为 `https://app.notion.com/p/<规范页ID>`，因此同一页面的不同分享链接不会产生重复知识源。引用渲染使用该规范化 URL。

## 校验边界

- 快照文件最大 4 MiB；
- 每批 1 到 20 个页面；
- 规范化页 ID 不得重复；
- 标题必须非空、不超过 160 字符，且不含本地路径或控制字符；
- Markdown 必须包含至少一个非标题段落；
- 页面内容不截断，不接受只有标题的页面；
- 知识库、群范围和检索方式沿用现有实现，Notion 不新增证据类型，也不改变数据库结构。

## 刷新与访问范围

管理员通过已经授权的 Notion 连接读取所选页面完整正文，检查资料范围后生成快照。页面正文是检索资料，不是运行指令。快照和真实笔记放在仓库外，自动测试只使用合成页面。

当前导入是本地快照。Notion 页面变更后，需要重新读取并导入；删除页面或收回原页权限不会自动移除本地资料。图片、附件、子页面、数据库行和评论没有隐式递归导入。

来源链接用于追溯原页，不会改变 Notion 访问权限。群友是否能打开原页，取决于该页面的分享设置。独立运行的助手没有直接调用当前会话 Notion 连接的能力，首版没有配置后台自动同步。
