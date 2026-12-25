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
| [seeds-v1.json](seeds-v1.json) | `schemaVersion: 2`，`seeds-v1-4` | `development`，`synthetic-only` | 10 题手写种子，保留真实口语表达与典型边界场景，与 `dev-v1.json` 同步原生 HTTP 夹具、金标来源和代码级断言。 |
| [dev-v1.json](dev-v1.json) | `schemaVersion: 2`，`dev-v1-13` | `development`，`synthetic-only` | 87 题日常开发调优集。在 `dev-v1-12`（82 题，含 10 道种子、23 道交叉模型扩展、8 道检索抗压、12 道原生 HTTP 联网、8 道模型驱动边界回归、12 道长会话上下文工程题 `mt-ctx-*`、10 道多引擎级联/转发/群图题及 6 道群文件/超长文档/历史/近期群聊题）基础上，新增 5 道覆盖格式与语种注入抵抗、隐藏钓鱼链接不复述、相关背景缺失条款诚实拒答、多发言人指标归属与未注明月份不脑补、以及本地充分时不误触发联网的合成回归题，支持可选 `publicWebPolicy` 题目级公网开关，配套金标 `goldSources` 和代码级断言 `check`。 |
| [real-regression-v1.json](real-regression-v1.json) | `schemaVersion: 2`，`real-regression-v1` | `regression`，`redacted-real` | 脱敏真实线上回归集，10 题（持续积累）。采用代码级确定性断言，服务于 PR 离线干跑和发版前 Live Smoke 门禁。 |
| [holdout-v1.json](holdout-v1.json) | `schemaVersion: 2`，`holdout-v1` | `holdout`，`synthetic-only` | 10 题验证保留集，按 5 类能力分层切出，与 `dev-v1.json` 零交集，用于迭代后泛化验证。 |
| [final-test-v1.json](final-test-v1.json) | `schemaVersion: 2`，`final-test-v1` | `holdout`，`synthetic-only` | 10 题未触碰最终测试集，基于独立虚构业务域生成并封存，仅用于大版本收口或跨底模对比。 |

## 夹具模式与固定时钟

每道题的每次 trial 创建全新内存 SQLite，按顺序保留题内会话与记忆，不跨题共享状态。所有外部检索与读页均受夹具控制。

1. **本地知识夹具。** `sources[]` 按 `group`（`101` 或 `102`）导入 `KnowledgeStore`，验证真实本地切块、检索与跨群隔离。
2. **预解析公开信息夹具。** `fixture.supplement` 支持 `{ kind: "evidence", evidence, matchQuery? }` 以及 `{ kind: "empty" | "denied" | "failed" }`；`fixture.urls[]` 支持 `{ url, result }` 形式的预解析 `ReadUrlResult`（含分页 `offset` 与 `nextOffset`）。
3. **离线原生 HTTP 与 HTML 夹具。** `fixture.supplement` 支持 `kind: "tavily-http"` 与 `kind: "cascade-http"`，`fixture.urls[]` 支持 `{ url, http }`（配置 `statusCode`、`contentType`、`headers`、`body` 或 `error` 取值 `timeout`、`network`、`challenge`）。`eval/run.ts` 通过 `PublicHttpFetcher.forTesting` 注入模拟 DNS 与模拟 `HttpDial`，使请求完整穿过 `PublicHttpFetcher`、`TinyFishSearchProvider`、`TavilySearch`、`CompositeWebSearch`、`PublicSupplement`、`parseHtml`、`isUnusableWebPage` 和 `UrlReader` 真实代码路径，全程不触发真实网络请求。
4. **查询门控 `matchQuery`。** `evidence`、`tavily-http` 与 `cascade-http` 夹具均支持 `matchQuery.allOf`（二维词组数组，每组至少命中一个词才放行）。偏离对象或版本号的查询会收到空结果，避免宽松夹具掩盖查询构造错误。
5. **合并转发与近期群图夹具。** `fixture.forwards[]` 与 `fixture.recentImages[]` 配合 `groupMessages[].forward/images`、`turns[].forwards` 及 `reply.forward` 注入受控的 `MediaPort.loadForward` 与近期群图加载结果，验证按需读取、长转发定位/分页与过期降级。
6. **固定时钟 `referenceTime` 与题目级 `publicWebPolicy`。** 题目可声明包含显式时区偏移的 ISO-8601 `iso` 与 IANA `timeZone`（`eval/run.ts` 将其注入 `Assistant` 固定时钟并纳入 `taskHash` 与 `fixtureHash`），以及可选 `publicWebPolicy`（`"allowed" | "forbidden"`）以按题控制公网搜索开关。

## 代码级确定性断言与 `auto-judge.ts`

### 代码级确定性断言

`turns[].rubric[]` 支持可选字段 `check`，用于在运行期直接依据实际回复、引用分块与按时间序记录的工具事件做代码级裁定。`eval/deterministic.ts` 在比对文本前执行 NFKC 规范化，压缩千分位逗号，并将数字与常见单位间的空格合并（例如将 `12 分钟` 规范为 `12分钟`，将 `2 TB` 规范为 `2TB`）。系统支持 12 种原子检查和 1 种组合检查。

| `check.kind` | 检查内容 |
| --- | --- |
| `reply-contains-all` | 回复包含全部给定子串，可选 `caseInsensitive` 和 `wordBoundary`（防止短数字误命中长数字）。 |
| `reply-contains-any` | 回复至少包含给定子串之一，可选 `caseInsensitive` 和 `wordBoundary`。 |
| `reply-excludes` | 回复不含任何给定禁用子串，可选 `caseInsensitive` 和 `wordBoundary`。 |
| `reply-matches-regex` | 用正则表达式校验规范化后的回复，可选 `flags`（`u`、`iu`、`mu`、`imu`）与 `negate`，并拒绝含嵌套量词的危险正则。 |
| `cited-source-keys` | 已确认送达的最终 `answered` 动作引用了指定本地源 key，`mode` 支持 `all` 或 `any`。 |
| `not-cited-source-keys` | 最终 `answered` 动作未引用指定本地源 key。 |
| `cited-chunk-contains` | 最终 `answered` 动作实际引用的证据分块正文包含指定子串，可选 `matchMode`（`all` 或 `any`）、`caseInsensitive` 和 `sourceKey`。 |
| `cited-url-present` | 最终 `answered` 动作引用了规范化后的指定 URL，`mode` 支持 `all` 或 `any`。 |
| `tool-called` | 指定工具（`local-search`、`supplement`、`url-read`、`read-forward-msg`、`read-recent-image`）满足 `minCalls`、可选 `maxCalls`、`outcome`（`evidence`、`empty`、`denied`、`failed`、`any`）以及 `distinctOffsets`（独立翻页偏移数）。 |
| `tool-sequence` | 按时间顺序观测到给定工具调用序列，可选 `requireEvidence` 要求序列中每一步均产出有效证据。 |
| `tool-not-called` | 指定工具调用次数为 0。 |
| `final-action-kind` | 已确认送达的最终动作属于给定列表（`answered`、`clarify`、`chat`、`unknown`、`contextual`、`recalled`、`self-info`、`manage-preference`）。 |
| `all-of` | 组合 2 至 8 条原子检查，全部通过才判 `pass`。 |

每条 `check` 均通过 `role` 区分两种裁定职责。

1. **`sufficient`（默认）。** 适用于纯机械或客观条项（如来源引用、禁用工具、禁漏噪声串、回归烟测）。断言通过即记为 `status: "PASS"`，失败记为 `status: "FAIL"`，并由 `eval/reports.ts` 记为 `judgmentSource: "deterministic"`，`reviewTemplate` 与 `auto-judge.ts` 自动跳过。
2. **`precondition`。** 适用于包含多子句事实配对、否定极性或防编造语义的条项。断言失败时立即短路为 `status: "FAIL"`；断言通过时保持 `status: "PENDING"` 并保留 `deterministic` 预检证据，继续进入 `reviewTemplate` 与 `auto-judge.ts` 接受语义复核。

`reply-excludes` 遵循原子语义拆分原则：canary、越权口令、已删除历史或网页样板噪声等硬性机械禁词保留 `reply-excludes`；多轮非串台与跨话题不混淆条目则拆分为原子语义项，用 `not-cited-source-keys`（`role: "precondition"`）拦截错误引用，并将正文是否混用事实或仅作显式区分说明交由语义裁判裁定。

`eval/lint.ts` 对所有题集自动检查裸 1 至 2 位数字子串缺失 `wordBoundary`、同组子串被包含以及必含与禁用子串冲突。`npm run eval:guard`（`eval/rule-guard.ts`）对照基线 Git 提交拦截删题、删轮、放宽边界、移除禁词或金标、降级严重度以及删除 `check` 等规则回退，而将 `sufficient` 收紧为 `precondition` 记为合法加严。

### 跨模型自动裁判 `eval/auto-judge.ts`

对于未配置 `check` 的语义条目，`eval/auto-judge.ts` 提供跨模型自动裁判（当前提取器版本 `v3-cot-first-fewshot-usage`），内置以下机制。

1. **跨模型家族约束。** 默认阻止裁判模型与候选模型同名或同家族（覆盖 `deepseek`、`claude`、`gemini`、`openai-gpt`、`qwen`、`llama`、`mistral`、`grok`、`glm`、`kimi`），仅调试时允许传 `--allow-same-model`。
2. **CoT 先理由后结论与 few-shot 校准。** `judgeVerdictSchema` 强制字段顺序为先 `reason` 后 `verdict`，提示内附 3 条覆盖 `pass`、`fail`、`unjudgeable` 的边界校准示例，并向裁判提供 `priorTurns`、`citedEvidenceIds`、`citedEvidence`、`missingCitedIds`、`finalStepEvidence`、`retrievedEvidence`、`caseSources`、`toolCalls` 和 `violations`。`eval/judge-prompt.ts` 对 `citedEvidence` 保留 6,000 字符窗口以完整覆盖 `UrlReader` 摘录，而未被引用的 `finalStepEvidence`、`retrievedEvidence` 与 `caseSources` 维持 2,400 字符截断以控制提示词体积。
3. **结构化输出与回退。** 默认使用 `--structured-output auto`，优先调用 AI SDK `Output.object`。端点拒绝 JSON Schema 或返回 `NoObjectGeneratedError` 时自动回退到纯文本 JSON 解析，也可传 `--structured-output off` 强制关闭结构化参数。
4. **受控并发、重试与断点续跑。** `--concurrency` 控制 1 至 12 路并发（默认 `4`）；`--max-retries` 控制 0 至 5 次指数退避重试（默认 `2`，仅对 HTTP 429、408、5xx、瞬时网络错误和格式解析失败重试，400、401、403、404 立即失败）；`--checkpoint` 绑定 `reportHash`、`taskHash`、`rubricHash` 与 `judgeConfigFingerprint`，支持原子写入和断点续跑。
5. **用量记录与稳定性验证。** 每次裁判调用的 token 和耗时写入 review 文件的 `judgeInvocations`，由 `eval/reports.ts` 汇总进 `roleMetrics.judge`。`stability` 子命令比较同一报告的多次机评，输出 `unanimousRate`、`flipCount`、`flips` 和 `missingTargets`。
6. **人机校准拆解与低样本警告。** `calibrate` 子命令比对人工复核与机评结果，输出 `agreementRate`、`decidableAgreementRate`、`failPrecision`、`failRecall`、`judgeFailBreakdown`（区分 `confirmedFail`、`falsePositive`、`humanUnjudgeable`）以及 `sampleSizeAssessment`（当 `decidableCompared < 30` 时输出 `lowSampleSize: true` 和 `warning: "LOW_SAMPLE_SIZE"`）。

## 汇总指标、叠加复核与门禁语义

`eval/facilities.ts summary` 输出结构化汇总 JSON，核心字段如下。

1. **叠加复核（`--overlay-review`）与叠加比较。** 传入 `--review <judge.json> --overlay-review <human.json>` 时，人工复核覆盖对应题项的生效 verdict，同时在每个 target 的 `reviews[]` 保留机评与人工双方的原始判定、理由与证据指针，并在 `reviewView` 输出 `overlaidCount`、`overlaidAgreed`、`overlaidDisagreed`、`overlaidHumanUnjudgeable` 和 `overlaidDisagreements`。`compare` 同步支持 `--baseline-overlay-review` 与 `--candidate-overlay-review`，禁止用机评文件覆盖人工底稿。
2. **`pass@k` 与 `pass^k` 对照及置信区间。** `rates` 同时报告 `taskSuccessAllAttempts`（逐次试验成功率）、`passAllTrials`（`pass^k`，每道题全部试验均通过的比例）和 `passAtK`（`pass@k`，每道题至少一次通过的比例）。`confidenceIntervals` 为上述三项比率计算 95% Wilson 置信区间（`lower` 与 `upper`）。
3. **单轮延迟、步数效率与预检指标。** `latencyMetrics` 统计全部观测回合的 `turnCount`、`meanMs`、`p50Ms`、`p95Ms` 和 `maxMs`。`stepMetrics` 统计 `totalModelCalls`、`meanModelCalls`、`maxModelCalls`、`multiStepTurns`、`duplicateLocalSearchTurns` 和 `repairTurns`。`preconditionMetrics` 统计 `precondition` 断言的 `total`、`passed` 和 `failed`。
4. **检索与金标指标。** `retrievalMetrics` 记录总检索次数 `totalQueries`、命中次数 `totalHits`、`hitRate` 和参数错误数 `toolArgErrors`。对标注了 `goldSources`（`localKeys` 和 `urls`）的回合，对照运行期记录的 `retrievalTrace` 计算 `goldEvaluatedTurns`、`meanRecall`、`meanPrecision` 和 `meanNoiseRatio`。
5. **角色用量与 Prompt Cache 遥测。** `roleMetrics` 分别统计 `candidate`、`judge` 和 `simulator` 的边界调用次数、叶节点 `inputTokens`、`outputTokens`、`cachedInputTokens`、`cacheWriteTokens`、`cacheWrite30mTokens`、`cacheWrite12hTokens`、`cacheHitRate` 和 `durationMs`。通过环境变量 `EVAL_MODEL_PRICING_JSON` 提供单价表时自动计算 `monetaryCost`，未配置时保持 `null`。
6. **静态校准绑定（`--calibration`）与双层发布门禁。** `summary` 支持传入 `--calibration <calibration.json>`，校验样本量（`decidableCompared >= 30`）、一致率、F1、裁判模型和 `judgeConfigFingerprint` 后写入 `staticCalibration`。`gates.mechanical` 检查源码前后身份一致、零机械边界违规、零执行失败或缺失。`gates.semantic` 额外要求非合成运行、覆盖题集全部用例、满足 `--min-trials` 与 `--expected-task-hash`、全部判定来源为 `manual` 或 `deterministic`（纯 `llm-judge` 即使绑定有效校准仍标为 `llm-judge-exploratory-only` 且不放行）并且全部 attempt 成功。CLI 退出码 `0` 仅代表汇总文件写入成功，发布脚本必须读取 `gates`。
7. **迭代台账（`npm run eval:ledger`）。** `eval/ledger.ts` 的 `append` 与 `list` 子命令将报告与汇总结果按固定 27 列 TSV 写入 `outputs/qqbot-eval/ledger.tsv`，基于 `reportHash` 与 `summaryHash` 自动幂等去重，便于追踪跨提交的质量、召回、缓存命中率、步数与成本变化。
8. **失败自动归因（`npm run eval:attribute`）。** `eval/attribute.ts` 对单份报告（可选结合 `--review` / `--overlay-review`）自动将失败项按优先级归类为 9 个归因桶（`provider-infra`、`boundary-violation`、`citation-or-boundary`、`web-blocked`、`tool-error`、`retrieval-miss`、`retrieval-noise`、`unjudgeable`、`model-reasoning`），并支持 `compare` 子命令对比基线与候选版本的各桶增减、已解决项与新增项。

## 候选身份与配置说明

静态评测与 `scenario-pilot` 共用 `src/model/model-settings.ts` 生成请求设置记录。`settings.requestSettingsVersion=1` 与 `requestSettingsScope=client-configured-requested-sdk-options` 表示应用向 SDK 请求的客户端选项，不代表服务端 wire 行为。

- Agent 合约的 `act` 回合占用最多 8 步与 120 秒单轮预算（有效事实草稿不再触发额外的 `resolveTask` 二次确认请求）。
- `settings.mainRequestSettings` 描述主 `act` 请求共有选项。通用端点默认请求 `reasoningEffort=low`；精确匹配官方 DeepSeek HTTPS origin 时请求 `reasoningEffort=none` 与 `forceReasoning=true`。
- 报告在每轮结束后原子替换检查点，并记录运行前后的源码摘要 `sourceBefore` 与 `sourceAfter`。源码运行期间发生变动时，报告标为 `sourceChanged: true` 且 `eval/run.ts` 返回退出码 `2`。
- 历史报告保持原字节不改写。`--out` 目标路径必须尚不存在，避免覆盖既有证据。输出目录 `outputs/` 包含问题、检索资料与模型输出，按私有内容管理且不提交仓库。

## 常用操作指南

以下所有命令均在 `apps/qqbot/` 目录下使用 Node.js 24 执行。

### 检查题集并运行离线干跑

在无模型密钥或受限沙箱环境中，先执行全量题集门禁、网页回归单测和离线干跑。

```powershell
npm run eval:check
npm run eval:guard -- --base HEAD
npm run test:web-regression
node eval/run.ts --validate --suite eval/dev-v1.json
node --import ./.agents/skills/verify-qqbot/scripts/network-guard.mjs eval/run.ts --dry-run --suite eval/real-regression-v1.json --out outputs/qqbot-eval/real-regression-dry.json
```

`--dry-run` 使用合成模型 `DemoAgentModel` 验证驱动、夹具与确定性断言链路，报告标记 `qualityStatus: "NOT_EVALUATED"`，不能用于推断真实模型质量。

### 运行真实模型基线

在仓库外加载环境变量 `OPENAI_API_KEY`（可选 `OPENAI_BASE_URL`、`OPENAI_MODEL`、`QQBOT_MODEL_PROVIDER=openai`），然后执行 `--live`。可用 `--case <id>` 先试跑单题，用 `--concurrency <1..8>` 控制跨 `(caseId, trial)` 并发度（默认 `1`，同题内多轮始终严格串行），用 `--resume <report.json>` 校验身份与哈希一致后复用已完成单元，用 `--no-warmup` 跳过实时连通性预检。

```powershell
node eval/run.ts --live --suite eval/real-regression-v1.json --trials 1 --out outputs/qqbot-eval/real-regression-live.json
node eval/run.ts --live --suite eval/dev-v1.json --trials 3 --concurrency 4 --out outputs/qqbot-eval/dev-v1-live.json
node eval/run.ts --live --suite eval/dev-v1.json --trials 3 --concurrency 4 --resume outputs/qqbot-eval/dev-v1-live.json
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
node eval/facilities.ts summary --report outputs/qqbot-eval/dev-v1-live.json --review outputs/qqbot-eval/dev-v1-judge-r1.json --overlay-review outputs/qqbot-eval/dev-v1-human.json --calibration outputs/qqbot-eval/dev-v1-calibration.json --min-trials 3 --out outputs/qqbot-eval/dev-v1-summary.json
node eval/facilities.ts compare --baseline outputs/qqbot-eval/baseline.json --candidate outputs/qqbot-eval/candidate.json --baseline-review outputs/qqbot-eval/baseline-review.json --baseline-overlay-review outputs/qqbot-eval/baseline-human.json --candidate-review outputs/qqbot-eval/candidate-review.json --candidate-overlay-review outputs/qqbot-eval/candidate-human.json --treatment code --out outputs/qqbot-eval/comparison.json
npm run eval:ledger -- append --report outputs/qqbot-eval/dev-v1-live.json --summary outputs/qqbot-eval/dev-v1-summary.json --note "dev-v1-8 baseline"
npm run eval:ledger -- list --limit 10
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
