# 群提问回放与来源

带合法引用的 Agent 事实草稿先经过一次必需的 `resolveTask`。合成夹具显式返回 ready，真实供应商执行独立请求。确认与动作共享原八步和 120 秒期限，无重试。`test/task-resolution.test.ts` 与 `test/model-task-resolution.test.ts` 验证澄清替换草稿、预算、适配器协议与失败边界；静态 eval 和 Scenario 的贯穿测试验证新端口实际调用与错误记录。answer-only Legacy 路径不变。

事实生成共用来源冲突与部分事实规则，并依据 `execution.currentDate`/`currentTime`/`timeZone` 判断生效日与替代关系。只有明确的适用范围与生效或优先关系才支持取舍；无法判定时说明冲突，不推荐暂按一方执行。已检索到同一主题的部分已核实事实时，必须输出 `answered` 并引用对应证据，如实回答已有部分并说明缺失细则，不得退回裸 `unknown`。用户明确要求的条件推演不证明规则有效。任务选择确认对此返回 ready，不要求用户选择相信哪份文档。文档版本、修订号、月份或发布日期本身不是业务条件，正文明确区分产品版本、地区或套餐的适用取值时才可能需要用户选择。真实模型验收还需检查仅文档标识不同的冲突仍保留原事实回答。真实模型验收需同时检查无依据取舍、明确生效替代、实际版本选择和用户条件推演，离线协议测试不证明这些语义判断正确。

群友 @ 助手后得到来自本群资料的回答和可定位来源，同一条群消息在另一个进程中回放不会再次回复。

## Sub-features

- `mention-answer` 从实际 OneBot 消息 JSON 到知识回答。
- `citation` 只展示实际使用的知识源与章节。
- `duplicate-after-restart` 独立 CLI 进程读取同一消息身份，返回 duplicate。
- `other-group` 非目标群返回 ignored，数据库中不插入该消息。
- `synthetic-agent-replay` 经真实 CLI 执行合成 Agent 的本地检索与有来源回答。

模型的 JSON 与原生工具指令共用主体路由规则。`self-info` 仅回答助手自身的配置或可用功能，`preferences` 仅回答本人的已保存偏好，`source-list` 仅回答当前群导入资料的目录。应用直接渲染可信型号与能力，不把它们注入通用任务上下文或工具反馈，且始终丢弃模型传入的 `self` 文本。产品、项目和版本的功能、容量及并发上限属于领域事实；用户已给可检索名称时先查证，仍缺少影响答案的关键选择时澄清。离线工具协议与执行测试不能证明真实模型已正确选择，语义修正还需检查实际动作、检索、回答与来源。

原生工具目录固定保留 `self_info`（仅按 `publicWeb` 开关联网工具），澄清后选择本助手可直接调用 `self_info` 或 `contextual(self)`，带有末尾错别符号的自问亦不再受脆性正则拦截；带选项 `clarify` 保留模型自己的引导或解释说明文本，同时在 `eval/real-regression-v1.json` 守住外部产品不误用 `self-info`、事实核实不误用 `contextual(conversation)` 以及澄清不泄漏答案数值等语义边界。公开工具边界同时识别“不联网”“不上网”及已有禁止形式，测试核对实际补充器与URL读取均未被调用。

## How to get to it (user POV)

群友在测试群 @ 机器人。离线复现使用 `node src/cli.ts replay`，传入 `--db`、`--group`、`--self`、`--event`；`--demo` 使用传统合成回答模型，`--agent-demo` 使用合成 Agent。两者均使用捕获式 QQ 传输。

## Driving it with verify-qqbot

Preconditions:

- helper 已通过实际 import 导入本轮合成资料。
- `inputs/event.json` 和命令记录使用合成账号，不是真实群聊。

- 运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`。
- 查看 mention-answer 日志，kind 为 replied，包含长期记忆结论、“来源”、资料标题和章节，不能出现临时绝对路径。
- 查看 duplicate-after-restart 日志，kind 为 duplicate。
- 查看 other-group 日志，kind 为 ignored。
- 查看 ordinal-without-mention 和 new-without-mention 日志，kind 均为 ignored，且消息账本没有增加记录。
- 查看 synthetic-agent-replay 日志，mode 为 synthetic-agent-and-transport、kind 为 replied，回答含导入资料的结论与来源；features.json 的 agentActions 标明合成 Agent。
- 对照 manifest.json 中实际成功的回答场景，核对 database-after.json 的独立消息均为 sent，并包含额外 Agent 回放；不包含其他群事件，重复回放不增加记录。消息总数由 helper 的断言核验，不在地图中另存固定数字。
- `network-summary.json` 的 cliNetworkAttempts 为 0；模型与 QQ 传输按 synthetic 标记。

## Gotchas

- `replay --demo` 和 `--agent-demo` 不连接真实 QQ，也不验证真实模型质量。
- 不带这两个合成标志会使用真实模型，知识不足还可能联网；默认离线 helper 不执行这条路径。
- OneBot 消息需要数组格式。仅构造内部 Question 或直接设置消息状态不能代替用户入口证明。
- 回复候选序号仍须结构化 @ 机器人。未 @ 的 `1`、`/new` 均不进入助手；当前没有群内 `/new` 重置命令，即使加 @ 也只是普通提问。

## OpenAI Responses 模型

`test/openai.test.ts` 离线覆盖 GPT-6 Luna、low 推理、`@ai-sdk/openai` Responses 请求与完成事件、非法回答、失败不回退、取消及输入输出上限。测试使用合成令牌和内存 SSE，不能代替真实 API 推理。helper 清除 `OPENAI_*` 与 `QQBOT_MODEL_*`，不读取外部凭据。真实群回答仍需实际 @ 后核对回复和来源。

真实 API 推理和真实群回复尚未由默认 helper 驱动；`features.json` 的 `openai` 项会保留该未驱动状态。启用真实联调需在仓库外配置 `OPENAI_API_KEY`，并显式执行授权的 live 流程。

## 模型切换验收

管理员用 `node src/cli.ts model-check --db <file> --group <scope> <case.json>` 检查代表问题、答案词与预期来源。格式和实际模型步骤见 `docs/model-acceptance.md`。该入口只读检索，不补充搜索、不写消息账本，也不向 QQ 发送。

helper 在独立合成知识上执行 representative-model-check 和 model-check-wrong-group，分别要求 passed 和非零 failed。model-acceptance.json 必须标为 synthetic-offline-demo；验收前后消息账本必须为空。真实模型 mode=live-model 的结果另行取证，不能由 demo 结果替代。

## 检索列表与上下文

`test/store.test.ts` 从合成文档复现“标题与列表分块后漏掉答案”的问题，检查具体列表能胜过宽泛背景段、邻接内容不跨来源或章节、不跨群、每段不超过 1200 字符，四段本地资料加五段网页仍在 48000 字符预算内。它不导入真实个人笔记，也不替代真实模型回答。features.json 的 retrieval 应明确记录这组回归已执行。

## Agent 行为与证明范围

Assistant 拥有唯一的最多八步执行循环，模型动作与指定 URL 预读取共享预算。OpenAI CLI 默认使用原生 tools，显式 JSON 协议与合成模型复用相同循环。SDK 每次只发起一个模型请求，不执行内层业务循环。`--agent-demo` 证明合成的“本地检索 → 回答”路径能经过 CLI、来源渲染和账本；离线 web-case 另证明“本地空检索 → 公开搜索 → 带网页引用回答”的完整假网络路径。两者都不验证真实模型的工具选择质量，也不覆盖所有 Agent 分支。

`test/native-model.test.ts` 经真实 Assistant 和 SDK 检查每轮 `toolPolicy.publicWeb`。禁止联网时实际工具集移除 `public_search`、`read_url`，保留本地、历史、自我信息、偏好、目录和结束工具；下一轮允许联网时恢复完整工具集，JSON 协议也携带当前权限。权限与搜索服务是否配置无关。该文件还检查原生工具请求、结果与调用 ID 配对、多调用整体拒绝和回合隔离。未附带 URL 且未明确要求联网时，应用先启用本地优先门控（`localFirstPending`），首轮隐藏 `publicWeb` 并将抢先发起的 `search` 重定向为 `local-search`；群内涉及跨群资料或他人私人记录的提问立即触发隔离拒绝，禁用 `publicWeb` 与跨群 `source-list`（均由 `test/answer-delivery.test.ts` 验证）。`test/task-runtime.test.ts` 检查恶意合成模型仍无法绕过联网执行边界，以及无依据结束或非法引用的一次修正、应用生成的当前配置与偏好回复、群资料目录、URL 预读取与本地化中文失败说明（`describeUrlReadFailure` 保留错误码），以及文本任务的来源边界。`test/tool-failure-notice.test.ts` 另验证 `publicDeniedNotice` 边界拒绝兜底及服务失败优先级。`test/followup-runtime.test.ts` 检查当前回复引用与原文核对、跨范围拒绝、过期和未知发送、查询拒绝的一次修正与通知归档，以及同查询去重。`test/followup-cli.test.ts` 用实际原生工具 CLI 检查引用标记泄漏和拒绝归档的修复。`test/citation-boundary.test.ts` 覆盖知识、回忆与传统回答路径共用的引用语法校验。功能回归不包含质量评分或模型竞赛。

完整 `run` 的 `test/assistant.test.ts` 另用合成模型覆盖：不同检索顺序下保留本地和网页证据、联网失败后保留有依据的本地回答并提示、空本地检索后首轮 `unknown` 的中性复议反馈（允许明确公开产品/外部事实联网搜索，禁止公司/团队/群内私有制度联网并输出带核实引导的 `unknownNotice`）、标点与大小写归一化 `local-search` 去重反馈、`supplement` 返回网页节选后的 `read-url` 续读提示、明确只查知识库时不搜索、无效动作在预算内重新生成、最多八步，以及整轮期限取消后不再执行后续动作。`test/openai.test.ts` 覆盖流式动作、完整性与输出边界；CommandCode 测试覆盖重复相同动作接受与冲突动作拒绝。结合 tests 日志判断这些断言，不能只凭 agentActions 的 CLI 标记宣称全部通过。


当前工具不读取引用群消息或邻近聊天。`history-search` 只回忆本机器人、本群、本提问者已确认送达的交互。应用短会话沿用同一隔离范围。回忆不能作为当前事实依据，详见[历史回忆与明确偏好](../../../../docs/memory.md)。真实模型的重复任务评估与 Agent 版群内验收仍须另做，见[Agent 验证说明](../../../../docs/agent-verification.md)。

## 寒暄、澄清与短会话

`test/conversation-cli.test.ts` 使用实际 `import` 和多个独立 `replay` 进程，合成模型在服务边界返回结构化动作。核对寒暄无需来源、澄清列出候选、新进程回复“第二个”后重新检索并带真实资料定位，以及重复事件不回复。

短会话的用户与群隔离、大小及期限、发送失败与未知投递、恢复和并发由 `test/conversation.test.ts` 覆盖。两种模型适配器还需证明有界会话进入实际模型请求。模型对寒暄、歧义、多方案和部分覆盖的真实判断质量不由合成输出证明。

这些测试随 `verify.mjs run` 的行为套件执行。完整结果必须同时保留知识回答的引用与公开搜索外发边界，不能通过放松所有回答的来源校验来让寒暄用例通过。状态规则与 SDK 取舍见[短会话与回答类型](../../../../docs/conversations.md)。

## 失败反馈与会话保持

完整 `run` 的 `test/model-failures-cli.test.ts` 从实际 replay 和 diagnose 入口验证空输出恢复、冲突动作拒绝、HTTP429 安全分类，以及第八步仍可返回有效 unknown。结合阶段记录中的 `failure.kind`、`failure.code` 和合法 `httpStatus` 判断失败位置；`sent` 也可能是故障通知送达，不能据此认定模型成功。

`test/conversation.test.ts` 验证故障通知不追加历史、不覆盖待澄清候选、不延长会话期限，之后的序号仍可接续。`test/model-failures.test.ts` 验证恶意异常字段不进入回复、持久化或诊断。上述合成故障证明分类与状态保持，不证明真实供应商稳定性。详细运维入口见[启动与数据库维护](operations.md)。

`test/clarification-continuation.test.ts` 检查必填 `clarify.task=current|pending` 的共享结构、自然语言接续后的序号、连续版本与部署选择、换题、无有效状态的一次修正，以及容量超限的保守重述。`localTask` 仅参与本地理解，公开查询仍由应用原有 `originalQuestion` 和当前原文决定。每个累积“用户选择”后缀都须明确指向本助手，外部产品或泛称不能借最后一个自我信息选项获得许可。旧状态无 `localTask` 时回退到原问题；期限、范围和发送确认规则沿用 `conversation.test.ts`。

`test/open-clarification.test.ts` 检查 `options=[]` 的开放追问经 JSON、原生 `finish` 和任务选择确认解析，纯追问发送没有空列表或尾随换行，确认状态跨 SQLite 重启保留并支持本人自然语言接续。单个选项无效；空候选不能解析“第二个”，真实的两个候选仍可按序号选择。另一用户不能获得该待澄清状态。这些合成测试不证明真实模型会选择开放追问，也不证明模型不会在拒绝注入时复述攻击；后两项需要真实模型验收。

该测试还采集开放追问及自然接续两轮的 schema 11 capture，并在同一源码版本下精确回放，核对发送文本及空候选待澄清状态。
