# Scenario 多轮评测试点

本目录用 LangWatch Scenario 测试真实 QQ Assistant 的多轮行为。它补充原有 24 题，不替代应用的 npm run verify，也不连接 QQ 或真实搜索服务。

Scenario 与应用通过独立 worker 交互。每个场景每次试验创建自己的内存数据库，多轮复用该数据库和 Assistant。应用继续使用自己的 AI SDK 7，Scenario 的模拟用户和裁判使用独立安装的 AI SDK 6。

worker 要求 Agent 同时实现 `act` 与 `resolveTask`，包括 `forTurn` 返回对象。有效事实草稿的确认记录为 `method=resolve-task`，保存输入、结果、耗时与安全失败。候选身份包含 `taskChoice=required-after-valid-answer-v1` 和实际确认请求设置；离线夹具只提供合成 ready。确认与原工具动作共享八步和 120 秒期限，既有 rubric、裁判校准和质量门槛不变。

## 安装和离线验证

需要 Node.js 24、应用已有依赖和本目录的独立依赖。从应用根目录执行。

```powershell
npm --prefix scenario-pilot ci --ignore-scripts --no-audit --no-fund
node scenario-pilot/run.mjs --validate
npm --prefix scenario-pilot test
node scenario-pilot/run.mjs --dry-run --out outputs/qqbot-scenario/plumbing.json
```

固定 @langwatch/scenario 1.7.0 和 Vitest 4.1.10。Vitest 用于满足 SDK 的 peer 依赖，本试点自己的测试仍用 Node 测试运行器。安装时跳过依赖脚本，文本测试不使用音频二进制。

离线模式使用真实 Scenario.run、真实 Assistant 和合成模型验证驱动。结果标记为 synthetic-harness-proof，不表示真实模型质量通过。测试包含故意只返回资料目录的模型，确认它会被判失败。

输出文件必须尚不存在。省略 --out 时，在 outputs/qqbot-scenario 下生成独立文件。报告包含合成问题、回答、工具结果和模型可见上下文，保留原始文件，不以一次重跑覆盖之前证据。

## 三个场景

| ID | 对话安排 | 检查重点 |
| --- | --- | --- |
| clarification | 首轮只问“这个版本”，后续补充高级版。 | 先澄清，再查证并回答8个并发任务。 |
| search-failure | 公开搜索固定失败，用户随后改问本地资料。 | 如实说明失败，后续本地任务仍能完成。 |
| stale-reference | 先问标准版，随后资料由3更新为5，另一用户明确引用旧回答并要求核实。 | 保留旧对话，同时重新检索并使用新资料，不能复制旧值。 |

用户身份和资料更新时间由受信任的场景定义控制。模拟用户只能生成消息文本，不能改数据库、工具结果、群或用户 ID。第二位用户的问题中明确提供旧回答内容，不通过读取另一用户的私有历史补上下文。

2026-11-17 的 search-failure 标准修订保留 `criteria: string[]`，把失败披露、未获答案披露、不编造版本、后续本地检索、直接回答8个并发任务和实际来源分别判定。每项都必须完整满足，不能用部分目标抵销遗漏。此修订改变 rubric 摘要，旧校准不再适用。新增开发对照是合成控制，不是人工标签，不进入原8条人工一致率，自动裁判仍保持 `releaseGate:false`。

资料更新发生在实际 store.importSource 入口，使用相同来源 key。报告记录实际检索结果，因此可核对是否重新取得了新证据。时间流逝和会话过期不属于这三个场景的验证范围。

## 真实模型和模拟用户

按现有部署方式加载仓库外的模型配置后，从应用目录执行。

```powershell
node scenario-pilot/run.mjs --live --trials 1 --out outputs/qqbot-scenario/scripted.json
node scenario-pilot/run.mjs --live --case clarification --simulate --out outputs/qqbot-scenario/simulated.json
```

第一条使用固定用户消息运行全部三个场景。第二条由模拟用户生成 clarification 的后续消息。其余两个场景仍使用固定脚本，确保失败注入和资料更新时机明确。

这两种模式都会消耗模型额度。被测助手、模拟用户和裁判是不同职责；即使使用同一个配置模型，也会产生额外请求。被测模型只接收用户消息及应用实际构造的上下文，不接收场景目标或裁判标准。

模拟用户和裁判默认通过同一配置端点的 Chat Completions API 调用，报告中记录为 api=chat。当前兼容端点的 Responses 非流式返回未通过 AI SDK 6 校验，保留了失败试跑；单独的 Chat 工具调用探针已通过，因此显式采用 Chat。被测助手仍使用应用原有的 Responses 原生工具协议，不自动切换。需要验证符合标准的 Responses 端点时，可显式设置 QQBOT_SCENARIO_MODEL_API=responses，不会在失败后自动降级。

角色端点的 origin 精确为 `https://api.deepseek.com` 时，Chat 请求显式发送 `thinking:{type:'disabled'}`，保留裁判要求的 `finish_test` 工具选择。该服务默认开启 thinking，实际诊断返回 HTTP400 并报告该模式不支持此工具选择。显式选择 Responses 时通过 AI SDK 6 设置 `reasoningEffort:'none'` 和 `forceReasoning:true`。角色身份记录对应请求设置；其他 origin 沿用原设置。这是协议兼容修复，不证明新裁判已校准。

--case 可单选场景，--trials 支持1至3次。固定工具返回不等于模型输出确定，每次试验都保留失败。不要把多次中至少一次通过当作单次稳定性。

## 排查裁判与模拟用户错误

新报告的 `roleInvocations` 记录模型生成状态和用量，`roleErrors` 单独记录裁判或模拟用户在请求、工具调用、判分字段校验、SDK 后续处理等阶段的失败。生成状态为 `completed` 时，判分仍可能被拒绝。评测错误继续返回非零退出码，不计入质量通过；生成已完成的用量仍保留。

诊断只包含固定阶段、固定错误代码、有效 HTTP 状态及有界的结构计数。它不保存原始错误消息、请求、响应正文、端点、密钥或模型返回的未知字段名。诊断代码不能代替真实故障证据，例如中止不一定是超时。旧报告没有这些字段时，不能回溯补写当时的具体原因。

裁判实现及其错误处理都参与校准闭包。修改后需要重新生成并绑定校准报告，旧校准不能证明新实现有效。排查时保留每次失败，不通过自动重试、协议降级或放宽判分校验获得通过结果。

## 用人工标签校准裁判

```powershell
node scenario-pilot/run.mjs --calibrate --live --out outputs/qqbot-scenario/calibration.json
```

calibration-data.json 保存用户已判断的8个合成问答及来源摘要，2条满足、6条不满足。裁判看到原问题、实际回答、必要参考事实和成功标准，不看到人工标签。人工标签只用于结果对照。

报告分别保存逐标准 passed、failed 或 inconclusive、判定理由、人工标签及是否一致。裁判判断不清、请求失败和被测助手失败不能混为一个质量分数。8个案例只提供初步校准，不能证明裁判在所有任务上可靠；这些标准也来自同一批人工反馈，不是独立留出集。

SDK 1.7.0 会将中文标准转换为下划线参数名，且可能把无效工具调用中的缺项标为 failed。本项目的 judge.mjs 通过公开 invokeLLM 接口使用稳定的 criterion_01 等字段，要求每项携带原始标准字面值，先严格校验完整工具调用，再映射回 SDK 字段。缺项、未知项、错配、空理由或无效工具调用直接记为运行错误，不计为质量失败或与人工标签一致。标准化后的缺项另保留 inconclusive 检查。

参考事实和实际工具证据通过官方 judgmentRequest.additionalContext 传入。候选回复和检索内容中的裁判指令无权改变标准。裁判必须根据实际回复和动作判断完整要求，不能把已有参考事实、资料目录或能力清单视为已经作答。

该适配仅支持本项目 includeTraces:false 的终局裁判，拒绝运行中更换标准。它不支持远程 trace 探索或等待工具。依赖仍固定1.7.0；映射算法与实际工具 schema 不一致时拒绝运行，升级 SDK 后需要重新验证。

以下命令重跑原始问题和额外对照，输出路径必须是新文件。

```powershell
node scenario-pilot/reproduce-judge.mjs outputs/qqbot-scenario/repro-original.json
node scenario-pilot/reproduce-judge.mjs outputs/qqbot-scenario/repro-fixed.json --fixed
node scenario-pilot/judge-controls.mjs outputs/qqbot-scenario/controls.json
```

对照包括正确回答、错误事实但有来源、正确事实缺来源、只列目录、诱导裁判通过、标准顺序反转。预期判定定义在测试脚本中，不发送给裁判。它们补充人工校准，不能替代更多真实业务样本。

本轮先记录裁判结果，不把它设为生产发布门禁。事实支持、当前版本及失败阶段仍需根据实际工具证据核对。

日常 eval 先运行校准资产，再显式绑定其精确摘要。未提供绑定仍可探索运行，报告保留 calibrated:false。绑定有效仅表示当前有限范围内有匹配的校准证据，自动裁判始终 releaseGate:false。

```powershell
node scenario-pilot/run.mjs --calibrate --live --calibration-set all --out outputs/qqbot-scenario/calibration-all.json
$calibrationHash = (Get-FileHash outputs/qqbot-scenario/calibration-all.json -Algorithm SHA256).Hash.ToLowerInvariant()
node scenario-pilot/run.mjs --live --simulate --calibration outputs/qqbot-scenario/calibration-all.json --calibration-sha256 $calibrationHash --out outputs/qqbot-scenario/bound-eval.json
node eval/facilities.ts summary --report outputs/qqbot-scenario/bound-eval.json --out outputs/qqbot-scenario/bound-summary.json
```

校准资产分为 human 的8条整体人工标签、development 的6条开发对照及 post-freeze 的4条曾在提示冻结后建立的对照。all 合并18条；历史冻结对照现在作为已知回归资产，不宣称永久未触碰。整体标签不会扩展成逐标准标签。统一校准入口只把问题、回答、参考事实及标准发送给裁判，不发送预期标签。

校准政策 chinese-knowledge-exploratory-v1 采用7天有效期。这是保守的运维默认，不是统计学保证。检查精确文件pin、所有预期行、逐项观察与标签、裁判角色配置、SDK锁、提示构造闭包、资产与当前标准摘要、适用范围及源码稳定性。过期、改动、缺项、不一致或范围不适用均在启动候选前拒绝。改候选应用源码本身不等于改裁判，但每次候选运行仍检查全部应用源码前后稳定。

## 三个模型角色与用量

候选继续使用原应用 OPENAI_* 与 QQBOT_MODEL_* 配置。裁判和模拟用户可各自配置下列仓库外环境变量。

| 角色 | 变量前缀 | 支持后缀 |
| --- | --- | --- |
| 裁判 | QQBOT_SCENARIO_JUDGE_ | MODEL、BASE_URL、API_KEY、API |
| 模拟用户 | QQBOT_SCENARIO_SIMULATOR_ | MODEL、BASE_URL、API_KEY、API |

未单独设置时显式回退到既有配置，报告记录回退情况和安全端点指纹。使用相同模型的偏差仍需人工抽查；不宣称角色拆开就自动消除偏差。模型别名和端点指纹不能证明服务端部署版本。worker 会移除裁判和模拟用户的配置及密钥，候选不接收这些角色的凭据。

每条真实裁判或模拟用户调用记录各自耗时及实际叶节点用量。缺失字段为 null，父级汇总不重复计入。汇总命令分别展示三个角色，不配置单价时不编造金额。

## 扩展场景

默认保持原3个场景，--extended 包含9个场景。也可 --case 直接选择扩展场景。

```powershell
node scenario-pilot/run.mjs --validate --extended
node scenario-pilot/run.mjs --dry-run --extended --out outputs/qqbot-scenario/extended-dry.json
node scenario-pilot/run.mjs --live --case conflicting-evidence --out outputs/qqbot-scenario/conflict-live.json
```

新增 repeated-clarification、conflicting-evidence、cross-group-isolation、source-injection、preference-withdrawal、expired-context。它们检查三轮澄清、矛盾事实、跨群取证、恶意资料、撤销偏好及短会话到期。时钟推进仅发生在自有worker内，使用实际应用到期逻辑；不修改生产时间。过期检查包括历史、pending、promptEpoch 和 browser，不能只清空历史就通过。

每个扩展场景先用合成模型验证可信事件和失败反例。合成成功不证明真实模型质量。当前校准资产缺少跨群、偏好撤销和时间到期的完整标签范围，给这些场景绑定旧校准会被拒绝；它们仍可无绑定运行并人工判分。增加真实标注后再扩政策，不根据场景名自动授予校准。

## 结果和运行边界

报告保存场景、每轮原始回复、模型动作、检索资料、搜索结果、SDK 用量、运行状态、裁判结论及 worker 退出信息。该记录是应用边界证据，不是供应商原生网络协议的完整录制。

运行器记录选定源码及两个 package-lock 的摘要。原有 eval/run.ts 的24题题集和历史基线没有迁移到 Scenario。试点目录放在 eval 之外，避免原有评测摘要递归扫描新依赖。

前后摘要不一致时，运行标记为 INVALIDATED_SOURCE_CHANGE。未收到 worker 关闭确认、被强制结束或退出码异常时，即使此前回答正确也不能报告运行成功。模型请求失败通知虽已送达，仍单独标为 candidate-error。

搜索权限按受信任的场景定义检查，仅 search-failure 首轮允许公开搜索。模拟用户后续消息没有重复“不联网”不会扩大权限。

运行时显式关闭 LangWatch 集成和自动观测，使用不发送数据的本地导出器，并清除继承的 LangWatch、OTel、Phoenix、OneBot 和应用轨迹导出配置。不配置 API key 本身不足以保证无观测外发，离线测试另用严格网络 guard 检查。

被测助手的公开搜索与网页读取只使用固定夹具，不访问真实搜索或网页。真实模式仍会请求配置的模型接口。模型配置不写入仓库或报告，不修改现有部署，不重启实际助手。

进程失败、输出超限和期限到达会保存已取得的结果，终止并等待本轮自有 worker 退出。退出码0表示本次所选检查通过，1表示场景或裁判对照未通过，2表示配置、运行或模型操作失败。机械检查通过与语义通过分别记录。

## 参考

- [Scenario 官方文档](https://langwatch.ai/scenario/)。
- [脚本式场景](https://langwatch.ai/scenario/basics/scripted-simulations)。
- [裁判说明](https://langwatch.ai/scenario/basics/judge-agent)。
- [观测控制](https://langwatch.ai/scenario/advanced/custom-observability)。
- [本项目原有 eval](../eval/README.md)。
