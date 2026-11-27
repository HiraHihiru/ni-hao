# 协作约定

PR 标题和正文使用中文。技术名称、命令、标识符及 GitHub 自动关闭 Issue 所需的 `Closes` 等关键字保留原文。

验证使用本仓库的 [.agents/skills/verify-qqbot/SKILL.md](.agents/skills/verify-qqbot/SKILL.md) 和 `npm run verify`。配置、启动与故障排查先读 [docs/operations.md](docs/operations.md)。模型配置见 [docs/configuration.md](docs/configuration.md)。

开始验证前，使用验证技能的 `doctor` 确认输出的应用路径是目标工作树。快速故障回归入口为 `npm run verify:fast`，完整验证仍使用 `npm run verify`。

切换模型或验证知识回答时，读 [docs/model-acceptance.md](docs/model-acceptance.md)，以实际检索、答案词和来源通过为准。

## 代码、模型与评测边界

遵循「**代码管硬底线，模型管语义理解，评测管纠偏**」：
- **代码只管硬底线**：鉴权与租户/用户隔离、SSRF/URL/路径防泄漏、DLP 凭证脱敏、引用 ID 与原文核验、以及以 `/` 开头的显式命令解析。
- **禁止新增自然语言语义规则**：不得在 `src/` 中新增中英文自然语言正则、动态 `RegExp` 或关键词列表来猜测用户意图、放行工具或改写回复；语义误判一律通过修改模型提示词/工具描述与补齐 `eval/` 回归用例纠偏。

| 规则 | 强制机制 |
| --- | --- |
| 禁止在 `src/` 新增 NL/CJK 语义正则或关键词分类器 | `npm run lint:boundary`（TypeScript AST 检查 + [boundary-baseline.json](scripts/boundary-baseline.json) 只减不增棘轮，已接入 `verify:fast`、`verify` 与 CI PR base 检查） |
| 显式命令仅匹配 `/` 前缀，不吞并自然语言 | `boundary-guard` 校验 `explicit-command` 豁免必须锚定 `^\/` |
| 禁止用 `format-syntax` 在 Agent 路由层夹带语义白名单 | `boundary-guard` 禁止 `src/agent/assistant.ts` 与 `src/agent/task-context.ts` 使用 `format-syntax` |
| 评测门禁只严不松，用评测纠偏语义回归 | `npm run eval:check` + CI `eval/rule-guard.ts --base` |
