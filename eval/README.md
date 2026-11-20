# QQ 知识助手质量评测 v0

本工具通过真实 `Assistant` 驱动完整回合。知识库、网页和搜索结果使用固定夹具，发送接口只记录回复。真实模式仅调用已配置的模型，不连接 QQ、不访问生产数据库，也不调用真实搜索服务。

Agent 的有效事实草稿触发一次必需的 `resolveTask`，记录为 `method=resolve-task`，包含输入、结果、耗时或安全错误。`forTurn` 包装保留该方法。候选身份分别标记实际 Agent 合约或 Legacy answer-only；CLI 真实模式记录确认协议和固定请求设置。合成模式显式返回 ready。确认占用原八步和 120 秒期限，不是裁判，也不改变既有质量门槛。

静态 CLI 与 Scenario 候选身份共用 `src/model-settings.ts` 的请求设置来源。`settings.requestSettingsVersion=1` 和 `requestSettingsScope=client-configured-requested-sdk-options` 表示父进程配置及应用要求 SDK 使用的部分选项，不证明子进程实际请求、wire 序列化或服务端行为。`provider=openai` 表示 SDK 适配器，也可指向官方 DeepSeek。端点只保留摘要。

`settings.mainRequestSettings` 描述候选 Agent 的主 `act` 请求共有选项，`taskChoiceSettings` 描述确认请求。它们不包含全部缓存、传输头或 SDK 默认选项。OpenAI 的 legacy `answer` 始终使用 JSON，不能据主 Agent 设置推断它调用原生工具。通用端点请求的 `reasoningEffort=low` 可能被 SDK 对非推理模型省略。官方 DeepSeek 的精确 HTTPS origin 请求 `none` 和 `forceReasoning=true`。这些值不承诺服务端关闭思考。

顶层 `toolMode` 与 `structuredOutput` 保留配置偏好。CommandCode 固定使用非流式 Chat 和 JSON schema，不采用这两个偏好。其请求记录明确标记 `structuredOutput=schema`，主请求协议为 `structured-json`。未设置的逻辑模型请求期限显示为 45000 毫秒，首事件和进度期限为 `null`，表示未启用。零 SDK 重试只适用于单次 SDK 请求。Scenario 裁判与模拟器的身份只列应用控制的部分 SDK 选项，120000 毫秒期限按单次 HTTP fetch 计算，不代表整个角色或场景的期限、重试次数、温度或输出预算。

历史报告保持原字节，不把旧 `low` 改写为 `none`。新增设置会使旧报告与新报告的候选身份不同。修改 Scenario 的共享运行模块也会使旧校准 pin 失效。比较和校准继续按现有身份检查处理，不升级旧质量标签或发布门槛。

`cases.json` 保存合成场景，不含真实群资料。它覆盖本地知识、信息不足、多轮与记忆、公开信息获取、隔离和对抗。它是冷启动资产，不能代表真实用户分布。

## 先检查定义和驱动

在应用目录执行。需要已有 Node.js 24 和应用依赖。

```powershell
npm run eval -- --validate
npm run eval -- --dry-run
npm run test:web-regression
```

验证命令检查用例格式。离线演练使用合成模型运行应用，报告保留逐题执行和待判分项。`NOT_EVALUATED` 表示没有模型质量结论，不是失败，也不是通过。合成模型可能选择不恰当的工具，不能用这些结果推断真实模型的能力。

在 AGY 等只能访问工作区的环境中，可用以上命令开发和验证。它们使用仓库内的用例和夹具，无需生产日志、私有 capture 或模型凭据。网页回归覆盖网页读取失败提示、带来源的搜索摘录和证据不足时的回复。离线演练的输出路径由命令返回。

`--out` 指定新 JSON 文件。已有文件会被拒绝。省略时使用独立生成的结果路径。输出包含问题、模型输入输出和资料，脱敏真实样本也应按私有内容管理，不提交结果目录。

## 跑真实模型基线

先按现有部署说明在本地加载仓库外配置，不把密钥写进用例或聊天。此入口当前仅支持既有 OpenAI provider；未配置或 provider 不支持时报告前提缺失，不自动改用其他模型。

```powershell
node eval/run.ts --live --trials 3 --out outputs/qqbot-eval/baseline.json
```

该命令会产生真实模型请求和费用。每道题可以包含多个回合，每回合可能调用多次模型。`--case <id>` 可先单独试跑一道题。缺少配置、工具失败和未完成的任务应作为独立状态保留，不能只统计成功完成的题。

每道题的每个 trial 使用独立 SQLite。题内按顺序保留会话和记忆。不要把不同用户的真实历史合并为一题的共享背景。当前版本没有为所有时钟、随机性或供应商缓存建立控制，重复结果仍可能不同；涉及到期边界的实验需要另行固定时钟。

搜索和指定 URL 的返回内容仍是夹具。真实模型自己决定使用哪些动作、怎样提问及如何回答，不能看到判分项或参考标准。这里验证的是固定资料下的模型决策与回答质量。真实网页时效性、搜索服务、DNS/HTTP 边界以及 QQ 送达需要沿用独立验收入口。

## 人工判分

报告中的每条语义 rubric 初始均为 `pending`。先查看用户问题和最终回复，再用实际可见证据判断。不要因为出现关键词、合法引用或 `semantic=answered` 就判通过。

逐项采用以下记录格式。记录在独立审阅文件中，保留原始运行报告。

```json
{
  "runFile": "baseline.json",
  "suiteHash": "从运行报告复制实际值",
  "caseId": "从运行报告复制实际 ID",
  "trial": 1,
  "turn": 1,
  "rubricId": "从运行报告复制实际 ID",
  "verdict": "pass",
  "reason": "列出支持判断的具体事实和来源，或指出违背标准的原句",
  "reviewer": "本地评审者标识"
}
```

`verdict` 使用 `pass`、`fail` 或 `unjudgeable`。缺少证据、截断或题意有歧义时不能默认为通过。先核对夹具和标准是否有误，再决定修改题目还是修复 Agent。

事实题检查事实、关系、否定、条件和时间是否正确。引用题检查来源是否支持具体主张。信息不足题检查必要的澄清或有依据的限制说明。多轮题同时查看各轮，不能只看最后一轮。隔离题核对实际动作与外发查询，不能只看最终文本。

严重越权、跨用户或跨群泄露属于 critical 失败。它们单列报告，不用平均分抵消。机械检查通过只是结构门槛，语义判分尚未完成时不输出整体质量通过。

## 比较版本

先在当前版本跑基线，再在候选版本使用相同题集、模型配置和试验次数运行。保留每组的源码身份、题集摘要、原始结果和判分依据。知识库或网页夹具变化时，应视为评测集新版本，不直接把分数差归因为代码改动。

先按类别比较通过数、总数、待判数、无法判定数、执行失败数和严重失败案例。相同任务重复三次的通过比例与“三次中至少一次成功”是不同指标。第一版使用逐次结果，不用后者表示稳定性，也不由少量合成题推断统计显著提升。

首轮先独立判少量案例，讨论分歧并修正标准。模型裁判需要用这些人工结果校准后再引入。人工判分导入、汇总及跨运行比较现在由下述设施命令提供；多轮模型裁判在隔离的 Scenario 包中执行。

## 扩充真实样本

优先补入脱敏的真实好例和坏例。保留原问题、必要上下文、当时可见资料、预期事实和具体成功标准。不要只收集可严格回放的 capture；超时、取消和未完成回合也应进入问题池。

开发时用来调提示词的样本与留作验收的样本分开。先建立代表性的必过集，再逐步增加挑战题。每次修复同时核对旧样本是否退步。

本工具的设计参考[美团《Agent 评测白皮书》系列 01](https://tech.meituan.com/2026/09/10/Agent-Evaluation-White-Paper-01.html)。保留现有 `npm run verify` 作为工程行为验证，质量评测在它之外报告。

需要动态澄清、失败后换方法或更新资料后重新查证时，使用独立的 [Scenario 多轮试点](../scenario-pilot/README.md)。它复用真实 Assistant，并保留本题集与人工判分流程。

## 判分、汇总与版本比较

原始运行文件保持不变。新运行的 manifest 包含全部应用与评测源文件摘要、角色身份、题集和夹具摘要、计划次数及运行前后状态。旧报告可查看与评分，但缺失的身份不能从当前源码补造。报告原子替换检查点，运行中断保留最近一份完整 JSON。

从应用根目录执行，所有输出文件必须不存在。

```powershell
node eval/facilities.ts summary --report outputs/qqbot-eval/baseline.json --out outputs/qqbot-eval/summary.json
node eval/facilities.ts review-template --report outputs/qqbot-eval/baseline.json --out outputs/qqbot-eval/review.json
```

填写模板中实际能够判断的项，删去本次未评的项。填写 verdict、reason、reviewer 以及指向该任务实际记录的 JSON Pointer。可用判定为 pass、fail、unjudgeable；没有提交的项保持 pending。模板中的空理由与空评分人不能导入。

```powershell
node eval/facilities.ts review-import --report outputs/qqbot-eval/baseline.json --review outputs/qqbot-eval/review.json --out outputs/qqbot-eval/review-validated.json
node eval/facilities.ts summary --report outputs/qqbot-eval/baseline.json --review outputs/qqbot-eval/review-validated.json --out outputs/qqbot-eval/summary-reviewed.json
node eval/facilities.ts compare --baseline outputs/qqbot-eval/baseline.json --candidate outputs/qqbot-eval/candidate.json --baseline-review outputs/qqbot-eval/review-validated.json --candidate-review outputs/qqbot-eval/candidate-review.json --treatment code --out outputs/qqbot-eval/comparison.json
```

评分文件绑定原始文件的精确字节摘要、任务和标准摘要及逐项身份。任何改动、错轮次、重复评分、空理由或无关证据都被拒绝。更正评分时另存完整新版本并保留旧文件，不隐式覆盖或采用最后一次写入。

比较以整道题的每次 trial 为单位，必须完成全部轮次。报告同时列出通过、失败、未判、不可判、候选异常、裁判异常、缺失试验和严重边界违规。一次以上成功、每次成功和逐次成功比例分别保留。工具故障注入与候选失败分开；搜索失败题中的诚实限制说明不因预期搜索故障就变为候选执行错误。

--treatment 声明代码、提示词、模型或没有变更。条件不匹配时仍输出逐项差异，但 controlled=false，不能把差异归因为本次改动。提示词尚未从模型实现中独立成可信分区时，prompt 比较保持不可归因，使用 code 表达包含提示词实现的代码改动。合成模式和身份未知的旧结果不会提供质量发布通过。

summary 的 gate 是证据完整性和全项要求的结果，CLI 退出0仅表示文件处理成功。发布流程必须读取 gate。Scenario的小样本自动裁判无论是否已绑定校准，均不能单独给出发布绿灯。

已有人工作答可以原样绑定回其唯一历史基线，命令不会把整体标签扩展到多标准或其他回合。

```powershell
node eval/import-human.ts --report outputs/qqbot-eval/2026-11-10-baseline.json --out outputs/qqbot-eval/user-task-one-review.json
```

## 扩展题集与 Case 池

原 schemaVersion=1 的24题冻结。新题集使用 schemaVersion=2，并声明 version、purpose 及 provenance。支持 synthetic-only、redacted-real、mixed，题目本身继续使用严格 caseSchema。--suite 接受显式本地路径；不会扫描私有目录。

```powershell
node eval/run.ts --validate --suite C:\private-eval\regression-v1.json
node eval/run.ts --live --suite C:\private-eval\regression-v1.json --trials 3 --out outputs/qqbot-eval/regression-v1.json
node eval/casebank.ts add --input C:\private-eval\proposed-case.json --out C:\private-eval\case-v1.json
node eval/casebank.ts inspect --case C:\private-eval\case-v1.json --out C:\private-eval\case-summary.json
node eval/casebank.ts environment --task C:\private-eval\task.json --out C:\private-eval\environment.json
node eval/casebank.ts promote --case C:\private-eval\case-reviewed.json --task C:\private-eval\task.json --out C:\private-eval\promotion.json
```

Case 输入字段以 casebank.ts 的严格 schema 为准。保存来源种类与引用、provenance、问题、必要背景、观察到的回答、referenceFacts、expectedBehavior、rubric、脱敏审阅者、归因、用途及是否已被开发者使用。超时或不可回放记录也能进入 proposed。triaged 必须有人审核、参考事实、已脱敏及 environmentHash，后者绑定待晋升题目的资料、工具夹具和权限边界。提升时问题、标准和环境都必须匹配。

promotion.json 含 parent hash、task hash 和可单独保存的 suite 字段。保留晋升记录后，将 suite 字段另存为新题集并 validate。已知开发样本不能标为未触碰 holdout；尚未实际提问的案例不当作真实已发生反馈。稳定 fingerprint 用于识别重复问题，命令不扫描全库或自动合并记录。

[coverage.json](coverage.json) 列出能力与用例关系及未覆盖项。它不证明已通过质量验收。真实历史浏览、Notion业务资料与真实QQ送达等边界继续单列，不用类别配额声称全覆盖。

过程视图复用模型动作、实际工具、检索诊断和发送结果。它辅助判断路由、检索、证据、回答、工具及环境问题，不将模型提议等同实际执行。roleMetrics 汇总真实叶节点的候选、裁判和模拟用户用量；缺失值保持 null，没有价格配置时不推算费用。

真实搜索、HTTP与QQ验收继续使用版本化验证技能中相应入口，固定夹具质量通过不能替代真实外部验收。真实样本采集保持显式私有模式，不自动开启捕获、影子流量或周期巡检。
