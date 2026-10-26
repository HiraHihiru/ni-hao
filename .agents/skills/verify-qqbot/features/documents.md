# 本地资料导入与更新

管理员导入 Markdown 或纯文本，修改后重新导入同一知识源，群友的后续回答使用更新后的资料。

## Sub-features

- `document-import` 真实 CLI 创建数据库并导入文档。
- `document-update` 修改同一文件后返回 updated。
- `document-persistence` 后续 CLI 进程读到新内容，旧分块不再参与回答。

## How to get to it (user POV)

用户运行 `node src/cli.ts import`，提供 `--db`、`--group` 和文档路径。后续通过 replay 或群里 @ 查询。

## Driving it with verify-qqbot

Preconditions:

- helper doctor 成功，临时数据库最初不存在。
- helper 创建合成 `memory.md`，包含 Agent memory 标题和长期记忆章节。

- 运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`。
- 查看 document-import 日志，退出码 0，结果 kind 为 imported。
- 查看 `database-seeded.json`，有一份知识源和至少一个正文分块。
- 查看 document-update 日志，结果 kind 为 updated。
- 查看 answer-updated-document 日志，回答包含“按会话隔离”，不包含旧正文“保存跨会话信息”。
- 查看 `database-after.json`，原文知识源只保留一份，正文与新回答一致。

## Gotchas

- `doctor` 不创建资料，不能证明应用已经有可查询内容。
- 仅文件写入成功不算导入完成。必须从实际回放查询和只读数据库两处验证。
- import 不支持的格式应失败，不能先转换内部状态掩盖失败。helper 的 document-reject-empty 与 document-reject-format 从实际 CLI 验证空文档和非法格式返回非零，并确认知识源数量未变化；非零后健康检查仍须通过。
