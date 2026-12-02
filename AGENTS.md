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
| 禁止在 `src/` 新增 NL/CJK 语义正则、关键词列表或直接中英文短语匹配 | `npm run lint:boundary`（AST 拦截正则、`new RegExp`、`.includes`/`.match(str)` 与 `>=2` 词列表 + [boundary-baseline.json](scripts/boundary-baseline.json) 违规与豁免双棘轮，已接入 `verify:fast`、`verify` 与 CI PR base 检查） |
| 显式命令仅匹配 `/` 前缀，不吞并自然语言 | `SlashCommandText` 品牌类型收口（`parseMemoryCommand`/`routeHistory`/`parseHelpCommand`/`parseWebDirective`）+ `boundary-guard` 校验 `explicit-command` 锚定 `^\/` |
| 禁止在 Agent 路由层夹带语义白名单或往模型正文硬拼语义声明 | `boundary-guard` 禁止 `src/agent/assistant.ts` 与 `src/agent/task-context.ts` 使用 `format-syntax`、禁止 `assistant.ts` 对模型正文拼接中文文本（结构化页脚收敛在 `src/agent/reply-assembly.ts`）；`security-dlp` 仅允许 `src/boundary/` 静态正则且受豁免棘轮约束 |
| 评测门禁只严不松，用评测纠偏语义回归 | `npm run eval:check` + CI `eval/rule-guard.ts --base` |
| 测试测行为而不是实现（只断言外部可观察契约） | `src/` 内部实现不对外导出（由 `npm run typecheck` 拦截）+ `npm run lint:tests`（AST 检查 `test/` 与 `scenario-pilot/test/` 15 类实现耦合反模式 + [test-baseline.json](scripts/test-baseline.json) 棘轮，接入 `verify:fast`、`verify` 与 CI PR base 检查）；PR 评审对新增/改动测试做双改检验（改坏行为必挂、重构内部仍过） |
| 架构防腐化（无循环依赖、单向分层、体积与死代码门禁） | `tsconfig.json`（`noUnusedLocals` + `noUnusedParameters`）+ `npm run lint:arch`（检查循环依赖、分层方向、`src/` 400 行文件 / 120 行函数只减不增棘轮、零死导出、零 `any`/`@ts-ignore`、零跳过测试 + [arch-baseline.json](scripts/arch-baseline.json)，接入 `verify:fast`、`verify` 与 CI PR base 检查） |
