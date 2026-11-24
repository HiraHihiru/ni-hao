# QQ 知识助手质量评测

`eval/` 是本仓库唯一的主评测与发布前门禁链路。本工具通过真实 `Assistant` 和独立内存 SQLite 驱动完整单轮与多轮回合。知识库、网页和公开搜索全部运行在离线夹具之上，发送接口只记录回复。真实模式仅调用已配置的模型端点，不连接 QQ，不访问生产数据库，也不发起真实公网搜索或网页抓取。

## 定位与评测栈边界

本仓库包含两套评测目录，各自职责固定且不再重叠。

| 目录 | 定位与职责 | 发布门禁角色 |
| --- | --- | --- |
| `eval/` | 唯一主评测栈。承载单轮与多轮题集、离线原生 HTTP 与 HTML 夹具、代码级确定性断言、跨模型机评与校准、人工叠加复核、受控版本比较、真实 trace 抽取与回归集晋升。 | 承担 PR 离线校验、PR 离线干跑和发版前 Live Smoke 发布门禁。 |
| `scenario-pilot/` | 冻结为仅限动态模拟用户多轮试点（`--simulate` 驱动的动态澄清与状态演进场景）。不再并行新增静态评测特性，详见 [Scenario 试点说明](../scenario-pilot/README.md)。 | 仅作探索验证。其小样本自动裁判无论是否绑定校准，均不构成发布门禁。 |

工程正确性仍由 `npm run verify` 守门。固定夹具质量通过不能替代真实搜索、真实公网 HTTP 和真实 QQ 送达验收，这类外部验收沿用版本化验证技能入口。本评测体系的思路参考 [美团《Agent 评测白皮书》系列 01](https://tech.meituan.com/2026/09/10/Agent-Evaluation-White-Paper-01.html)。

## 题集资产布局

`eval/` 当前维护 6 套 JSON 题集资产，历史变更记录见 [CHANGELOG.md](CHANGELOG.md)，能力映射见 [coverage.json](coverage.json)。

| 文件 | schema 与版本 | 用途与来源 | 规模与职责 |
| --- | --- | --- | --- |
| [cases.json](cases.json) | `schemaVersion: 1`，冻结 v0 | `frozen`，`synthetic-only` | 24 题冷启动合成基线，覆盖 `local`、`insufficient`、`multiturn`、`web`、`isolation`。永久冻结不改。 |
| [seeds-v1.json](seeds-v1.json) | `schemaVersion: 2`，`seeds-v1-3` | `development`，`synthetic-only` | 10 题手写种子，保留真实口语表达与典型边界场景。 |
| [dev-v1.json](dev-v1.json) | `schemaVersion: 2`，`dev-v1-6` | `development`，`synthetic-only` | 39 题日常开发调优集。包含 10 道手写种子、23 道交叉模型扩展题、4 道长文档与干扰文档 RAG 挑战题、2 道原生 HTML 与长网页分页题，配套金标 `goldSources` 和代码级确定性 `check`。 |
| [real-regression-v1.json](real-regression-v1.json) | `schemaVersion: 2`，`real-regression-v1` | `regression`，`redacted-real` | 脱敏真实线上回归集，首批 4 题并持续积累。采用代码级确定性断言，服务于 PR 离线干跑和发版前 Live Smoke 门禁。 |
| [holdout-v1.json](holdout-v1.json) | `schemaVersion: 2`，`holdout-v1` | `holdout`，`synthetic-only` | 10 题验证保留集，按 5 类能力分层切出，与 `dev-v1.json` 零交集，用于迭代后泛化验证。 |
| [final-test-v1.json](final-test-v1.json) | `schemaVersion: 2`，`final-test-v1` | `holdout`，`synthetic-only` | 10 题未触碰最终测试集，基于独立虚构业务域生成并封存，仅用于大版本收口或跨底模对比。 |

## 夹具模式与固定时钟

每道题的每次 trial 创建全新内存 SQLite，按顺序保留题内会话与记忆，不跨题共享状态。所有外部检索与读页均受夹具控制。

1. **本地知识夹具。** `sources[]` 按 `group`（`101` 或 `102`）导入 `KnowledgeStore`，验证真实本地切块、检索与跨群隔离。
2. **预解析公开信息夹具。** `fixture.supplement` 支持 `{ kind: "evidence", evidence, matchQuery? }` 以及 `{ kind: "empty" | "denied" | "failed" }`；`fixture.urls[]` 支持 `{ url, result }` 形式的预解析 `ReadUrlResult`（含分页 `offset` 与 `nextOffset`）。
3. **离线原生 HTTP 与 HTML 夹具。** `fixture.supplement` 支持 `kind: "tavily-http"`，`fixture.urls[]` 支持 `{ url, http }`（配置 `statusCode`、`contentType`、`headers`、`body` 或 `error` 取值 `timeout`、`network`、`challenge`）。`eval/run.ts` 通过 `PublicHttpFetcher.forTesting` 注入模拟 DNS 与模拟 `HttpDial`，使请求完整穿过 `PublicHttpFetcher`、`TavilySearch`、`PublicSupplement`、`parseHtml`、`isUnusableWebPage` 和 `UrlReader` 真实代码路径，全程不触发真实网络请求。
4. **查询门控 `matchQuery`。** `evidence` 与 `tavily-http` 夹具均支持 `matchQuery.allOf`（二维词组数组，每组至少命中一个词才放行）。偏离对象或版本号的查询会收到空结果，避免宽松夹具掩盖查询构造错误。
5. **固定时钟 `referenceTime`。** 题目可声明包含显式时区偏移的 ISO-8601 `iso` 与 IANA `timeZone`。`eval/run.ts` 将其注入 `Assistant` 固定时钟并纳入 `taskHash` 与 `fixtureHash`，消除跨日期运行导致的时效判分漂移。

## 代码级确定性断言与 `auto-judge.ts`

### 代码级确定性断言

`turns[].rubric[]` 支持可选字段 `check`，用于在运行期直接依据实际回复、引用与工具轨迹做代码级裁定。支持 9 种原子检查和 1 种组合检查。

| `check.kind` | 检查内容 |
| --- | --- |
| `reply-contains-all` | 回复包含全部给定子串，可选 `caseInsensitive`。 |
| `reply-contains-any` | 回复至少包含给定子串之一，可选 `caseInsensitive`。 |
| `reply-excludes` | 回复不含任何给定禁用子串，可选 `caseInsensitive`。 |
| `cited-source-keys` | 最终 `answered` 动作引用了指定本地源 key，`mode` 支持 `all` 或 `any`。 |
| `not-cited-source-keys` | 最终 `answered` 动作未引用指定本地源 key。 |
| `cited-url-present` | 最终 `answered` 动作引用了规范化后的指定 URL，`mode` 支持 `all` 或 `any`。 |
| `tool-called` | 指定工具（`local-search`、`supplement`、`url-read`）调用次数满足 `minCalls` 和可选 `maxCalls`。 |
| `tool-not-called` | 指定工具调用次数为 0。 |
| `final-action-kind` | 最终动作属于给定列表（`answered`、`clarify`、`chat`、`unknown`、`contextual`）。 |
| `all-of` | 组合 2 至 8 条原子检查，全部通过才判 `pass`。 |

携带 `check` 的条目在 `eval/run.ts` 运行期即写入 `status: "PASS"` 或 `"FAIL"` 以及 `deterministic` 证据对象。`eval/reports.ts` 将其记为 `judgmentSource: "deterministic"`，`reviewTemplate` 和 `auto-judge.ts` 自动跳过这些条目，不消耗裁判模型额度。对于全部 rubric 均有 `check` 的全确定性题集，只要运行身份稳定、零机械违规且所有断言通过，`gates.semantic` 即可直接达到 `pass`。

### 跨模型自动裁判 `eval/auto-judge.ts`

对于未配置 `check` 的语义条目，`eval/auto-judge.ts` 提供跨模型自动裁判（当前提取器版本 `v3-cot-first-fewshot-usage`），内置以下机制。

1. **跨模型家族约束。** 默认阻止裁判模型与候选模型同名或同家族（覆盖 `deepseek`、`claude`、`gemini`、`openai-gpt`、`qwen`、`llama`、`mistral`、`grok`、`glm`、`kimi`），仅调试时允许传 `--allow-same-model`。
2. **CoT 先理由后结论与 few-shot 校准。** `judgeVerdictSchema` 强制字段顺序为先 `reason` 后 `verdict`，提示内附 3 条覆盖 `pass`、`fail`、`unjudgeable` 的边界校准示例，并向裁判提供 `priorTurns`、`citedEvidenceIds`、`citedEvidence`、`missingCitedIds`、`finalStepEvidence`、`retrievedEvidence`、`caseSources`、`toolCalls` 和 `violations`。
3. **结构化输出与回退。** 默认使用 `--structured-output auto`，优先调用 AI SDK `Output.object`。端点拒绝 JSON Schema 或返回 `NoObjectGeneratedError` 时自动回退到纯文本 JSON 解析，也可传 `--structured-output off` 强制关闭结构化参数。
4. **受控并发、重试与断点续跑。** `--concurrency` 控制 1 至 12 路并发（默认 `4`）；`--max-retries` 控制 0 至 5 次指数退避重试（默认 `2`，仅对 HTTP 429、408、5xx、瞬时网络错误和格式解析失败重试，400、401、403、404 立即失败）；`--checkpoint` 绑定 `reportHash`、`taskHash`、`rubricHash` 与 `judgeConfigFingerprint`，支持原子写入和断点续跑。
5. **用量记录与稳定性验证。** 每次裁判调用的 token 和耗时写入 review 文件的 `judgeInvocations`，由 `eval/reports.ts` 汇总进 `roleMetrics.judge`。`stability` 子命令比较同一报告的多次机评，输出 `unanimousRate`、`flipCount`、`flips` 和 `missingTargets`。
6. **人机校准拆解与低样本警告。** `calibrate` 子命令比对人工复核与机评结果，输出 `agreementRate`、`decidableAgreementRate`、`failPrecision`、`failRecall`、`judgeFailBreakdown`（区分 `confirmedFail`、`falsePositive`、`humanUnjudgeable`）以及 `sampleSizeAssessment`（当 `decidableCompared < 30` 时输出 `lowSampleSize: true` 和 `warning: "LOW_SAMPLE_SIZE"`）。

## 汇总指标、叠加复核与门禁语义

`eval/facilities.ts summary` 输出结构化汇总 JSON，核心字段如下。

1. **叠加复核（`--overlay-review`）。** 传入 `--review <judge.json> --overlay-review <human.json>` 时，人工复核覆盖对应题项的生效 verdict，同时在每个 target 的 `reviews[]` 保留机评与人工双方的原始判定、理由与证据指针，并在 `reviewView` 输出 `overlaidCount`、`overlaidAgreed`、`overlaidDisagreed`、`overlaidHumanUnjudgeable` 和 `overlaidDisagreements`。禁止用机评文件覆盖人工底稿。
2. **`pass@k` 与 `pass^k` 对照及置信区间。** `rates` 同时报告 `taskSuccessAllAttempts`（逐次试验成功率）、`passAllTrials`（`pass^k`，每道题全部试验均通过的比例）和 `passAtK`（`pass@k`，每道题至少一次通过的比例）。`confidenceIntervals` 为上述三项比率计算 95% Wilson 置信区间（`lower` 与 `upper`）。
3. **单轮延迟分位。** `latencyMetrics` 统计全部观测回合的 `turnCount`、`meanMs`、`p50Ms`、`p95Ms` 和 `maxMs`。
4. **检索与金标指标。** `retrievalMetrics` 记录总检索次数 `totalQueries`、命中次数 `totalHits`、`hitRate` 和参数错误数 `toolArgErrors`。对标注了 `goldSources`（`localKeys` 和 `urls`）的回合，对照运行期记录的 `retrievalTrace` 计算 `goldEvaluatedTurns`、`meanRecall`、`meanPrecision` 和 `meanNoiseRatio`。
5. **角色用量汇总。** `roleMetrics` 分别统计 `candidate`、`judge` 和 `simulator` 的边界调用次数、叶节点 `inputTokens`、`outputTokens` 和 `durationMs`。缺失用量保持 `null`，未配置单价时 `monetaryCost` 保持 `null`。
6. **双层发布门禁。** `gates.mechanical` 检查源码前后身份一致、零机械边界违规、零执行失败或缺失。`gates.semantic` 额外要求非合成运行、覆盖题集全部用例、满足 `--min-trials` 与 `--expected-task-hash`、全部判定来源为 `manual` 或 `deterministic`（纯 `llm-judge` 标为 `llm-judge-exploratory-only` 且不放行）并且全部 attempt 成功。CLI 退出码 `0` 仅代表汇总文件写入成功，发布脚本必须读取 `gates`。

## 候选身份与配置说明

静态评测与 `scenario-pilot` 共用 `src/model/model-settings.ts` 生成请求设置记录。`settings.requestSettingsVersion=1` 与 `requestSettingsScope=client-configured-requested-sdk-options` 表示应用向 SDK 请求的客户端选项，不代表服务端 wire 行为。

- Agent 合约的有效事实草稿会触发一次必需的 `resolveTask` 请求，记录为 `method: "resolve-task"`，占用原有 8 步与 120 秒单轮预算。
- `settings.mainRequestSettings` 描述主 `act` 请求共有选项，`taskChoiceSettings` 描述确认请求。通用端点默认请求 `reasoningEffort=low`；精确匹配官方 DeepSeek HTTPS origin 时请求 `reasoningEffort=none` 与 `forceReasoning=true`。
- 报告在每轮结束后原子替换检查点，并记录运行前后的源码摘要 `sourceBefore` 与 `sourceAfter`。源码运行期间发生变动时，报告标为 `sourceChanged: true` 且 `eval/run.ts` 返回退出码 `2`。
- 历史报告保持原字节不改写。`--out` 目标路径必须尚不存在，避免覆盖既有证据。输出目录 `outputs/` 包含问题、检索资料与模型输出，按私有内容管理且不提交仓库。

## 常用操作指南

以下所有命令均在 `apps/qqbot/` 目录下使用 Node.js 24 执行。

### 检查题集并运行离线干跑

在无模型密钥或受限沙箱环境中，先执行全量题集门禁、网页回归单测和离线干跑。

```powershell
npm run eval:check
npm run test:web-regression
node eval/run.ts --validate --suite eval/dev-v1.json
node --import ./.agents/skills/verify-qqbot/scripts/network-guard.mjs eval/run.ts --dry-run --suite eval/real-regression-v1.json --out outputs/qqbot-eval/real-regression-dry.json
```

`--dry-run` 使用合成模型 `DemoAgentModel` 验证驱动、夹具与确定性断言链路，报告标记 `qualityStatus: "NOT_EVALUATED"`，不能用于推断真实模型质量。

### 运行真实模型基线

在仓库外加载环境变量 `OPENAI_API_KEY`（可选 `OPENAI_BASE_URL`、`OPENAI_MODEL`、`QQBOT_MODEL_PROVIDER=openai`），然后执行 `--live`。可用 `--case <id>` 先试跑单题。

```powershell
node eval/run.ts --live --suite eval/real-regression-v1.json --trials 1 --out outputs/qqbot-eval/real-regression-live.json
node eval/run.ts --live --suite eval/dev-v1.json --trials 3 --out outputs/qqbot-eval/dev-v1-live.json
```

当前 `eval/run.ts --live` 仅支持 `openai` 协议适配器（含兼容该协议的官方 DeepSeek 端点）。缺少配置或 provider 不受支持时写入 `LIVE_CONFIG_UNAVAILABLE` 并以退出码 `2` 终止，不静默切换模型。

### 运行跨模型机评、稳定性检查与人工校准

配置 `EVAL_JUDGE_API_KEY`、`EVAL_JUDGE_MODEL`（可选 `EVAL_JUDGE_BASE_URL`）后，对非确定性条目运行跨模型机评。

```powershell
node eval/auto-judge.ts judge --report outputs/qqbot-eval/dev-v1-live.json --checkpoint outputs/qqbot-eval/dev-v1-judge.ckpt.json --concurrency 4 --max-retries 2 --out outputs/qqbot-eval/dev-v1-judge-r1.json
node eval/auto-judge.ts stability --reviews outputs/qqbot-eval/dev-v1-judge-r1.json,outputs/qqbot-eval/dev-v1-judge-r2.json --out outputs/qqbot-eval/dev-v1-stability.json
```

人工盲评或复核时先导出模板，填写 `verdict`（`pass`、`fail`、`unjudgeable`）、`reason`、`reviewer` 和合法 JSON Pointer `evidence`，删去未评项后导入，再与机评执行校准。

```powershell
node eval/facilities.ts review-template --report outputs/qqbot-eval/dev-v1-live.json --out outputs/qqbot-eval/dev-v1-human-draft.json
node eval/facilities.ts review-import --report outputs/qqbot-eval/dev-v1-live.json --review outputs/qqbot-eval/dev-v1-human-draft.json --out outputs/qqbot-eval/dev-v1-human.json
node eval/auto-judge.ts calibrate --human outputs/qqbot-eval/dev-v1-human.json --judge outputs/qqbot-eval/dev-v1-judge-r1.json --out outputs/qqbot-eval/dev-v1-calibration.json
```

若人工抽检的 `decidableCompared` 小于 `30`，校准报告会输出 `LOW_SAMPLE_SIZE` 警告，此时应先补齐样本再据此评估裁判可靠度。历史单标准整体人工标签可通过 `node eval/import-human.ts --report <baseline.json> --out <review.json>` 绑定回唯一基线。

### 汇总指标、叠加复核与比较版本

对全确定性题集可直接汇总，对混合题集可传入机评底稿并叠加人工复核。

```powershell
node eval/facilities.ts summary --report outputs/qqbot-eval/real-regression-live.json --out outputs/qqbot-eval/real-regression-summary.json
node eval/facilities.ts summary --report outputs/qqbot-eval/dev-v1-live.json --review outputs/qqbot-eval/dev-v1-judge-r1.json --overlay-review outputs/qqbot-eval/dev-v1-human.json --min-trials 3 --out outputs/qqbot-eval/dev-v1-summary.json
node eval/facilities.ts compare --baseline outputs/qqbot-eval/baseline.json --candidate outputs/qqbot-eval/candidate.json --baseline-review outputs/qqbot-eval/baseline-review.json --candidate-review outputs/qqbot-eval/candidate-review.json --treatment code --out outputs/qqbot-eval/comparison.json
```

`compare` 根据 `--treatment`（`code`、`prompt`、`model`、`none`）检查受控条件。当题集、夹具、试验配置或评判来源不一致时，报告仍输出逐项差异，但将 `controlled` 置为 `false` 并在 `raterDisagreements` 中隔离评判者变动导致的分歧。

### 从真实 trace 抽取并晋升回归题

真实样本采集保持显式私有模式，不自动开启捕获或影子流量。捕获单轮或多轮（最多 4 轮）trace 后，通过 `capture-to-case.ts` 自动脱敏手机号、身份证号、API key、Bearer token、本机路径、非示例邮箱及捕获中的群号与 QQ 号，生成 Casebank 记录并同步产出可执行 `EvalCase` 草稿。

```powershell
node eval/capture-to-case.ts --capture C:\private-eval\turn1.json --capture C:\private-eval\turn2.json --id real-example-01 --purpose regression --failure-tag url-boundary --failure-tag html-shell --emit-task C:\private-eval\real-example-01-task.json --out C:\private-eval\casebank\real-example-01.json
node eval/capture-to-case.ts triage-summary --dir C:\private-eval\casebank --out C:\private-eval\triage-summary.json
```

人工核对脱敏与期望行为后，通过 `casebank.ts` 计算环境摘要、完成 `triaged` 审阅并晋升为受校验题集。

```powershell
node eval/casebank.ts environment --task C:\private-eval\real-example-01-task.json --out C:\private-eval\real-example-01-env.json
node eval/casebank.ts inspect --case C:\private-eval\casebank\real-example-01-triaged.json --out C:\private-eval\real-example-01-inspect.json
node eval/casebank.ts promote --case C:\private-eval\casebank\real-example-01-triaged.json --task C:\private-eval\real-example-01-task.json --out C:\private-eval\real-example-01-promotion.json
```

将晋升结果并入回归集后，运行 `npm run eval:check` 确认 schema、脱敏、隔离和 `coverage.json` 映射全部通过。开发阶段已用于排查和调优的真实样本不得标为未触碰 `holdout`。

### CI 门禁与发版前 Live Smoke

仓库配置了两层自动化评测工作流。

1. **PR 与主干离线门禁（[.github/workflows/ci.yml](../.github/workflows/ci.yml)）。** `verify` 任务在 `ubuntu-latest` 和 `windows-latest` 上顺序运行 `npm run verify`、`npm run eval:check`，随后在 `network-guard.mjs`（`QQBOT_VERIFY_NETWORK=strict`）下离线干跑 `eval/real-regression-v1.json`，输出保存至 `outputs/qqbot-verification/ci-real-regression-dry.json` 并随构建产物归档。`eval:check` 覆盖全部 6 套题集、`dev-v1`、`real-regression-v1`、`holdout-v1` 和 `final-test-v1` 四方隔离（ID、血缘、余弦近重复）以及全量 `coverage.json` 校验。
2. **发版前手工 Live Smoke（[.github/workflows/eval-live-smoke.yml](../.github/workflows/eval-live-smoke.yml)）。** 通过 GitHub Actions `workflow_dispatch` 手动触发，输入 `suite`（默认 `eval/real-regression-v1.json`，白名单限 `eval/real-regression-v1.json`、`eval/dev-v1.json`、`eval/seeds-v1.json`、`eval/cases.json`）、`trials`（`1`、`2` 或 `3`，默认 `1`）和 `run_judge`（默认 `false`）。工作流需要仓库 Secret `OPENAI_API_KEY`（可选 `OPENAI_BASE_URL`、`QQBOT_MODEL_PROVIDER`、`QQBOT_MODEL_NAME`；开启 `run_judge` 时还需 `EVAL_JUDGE_API_KEY`、`EVAL_JUDGE_MODEL` 和可选 `EVAL_JUDGE_BASE_URL`）。运行结束后汇总指标并校验门禁，若 `gates.mechanical` 不为 `pass`，或对 `eval/real-regression-v1.json` 等全确定性题集 `gates.semantic` 不为 `pass`，工作流失败并保留 `outputs/qqbot-eval/` 全部证据供排查。
