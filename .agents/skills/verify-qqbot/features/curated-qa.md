# 精选问答导入

管理员通过 JSON 文件沉淀精选问答，后续群提问能检索这些答案，并定位到问答文件和问题章节。

## Sub-features

- `curated-qa-import` 实际 import-qa 接收 question、answer 和可选 origin。
- `curated-qa-answer` 回放相关问题，回答包含问答文件出处。
- `curated-qa-update` 现有测试验证文件更新与原始出处替换。

## How to get to it (user POV)

运行 `node src/cli.ts import-qa`，提供数据库、群范围和 UTF-8 JSON 数组文件。随后在群里 @ 提问，或用 replay 复现。

## Driving it with verify-qqbot

Preconditions:

- helper 生成 `qa.json`，包含 MCP permissions 问题、“授予必需权限”的回答和合成出处。
- 该关键词与文档示例不同，避免任意一份无关资料碰巧满足断言。

- 运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`。
- curated-qa-import 命令应退出 0，kind 为 imported。
- curated-qa-answer 的正文应包含“授予必需权限”，来源应出现 `qa.json`。
- `database-after.json` 中应有文档与问答两份知识源，问答通过相同群范围查询。
- 对更新和无效记录，读取本轮 tests 输出中 importer 测试结果，不能把这些边界测试冒充实际 CLI 的所有格式都已验证。

## Gotchas

- 必填 question 和 answer 不能为空。origin 是出处说明，不自动成为公网可点击页面。
- 重新导入相同问答文件会整体替换该文件的正文分块，不应累积旧答案。
