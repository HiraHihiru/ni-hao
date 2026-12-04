# 提示词缓存复用

缓存复用覆盖四个环节：稳定请求前缀、追加工具结果、接续已确认的会话，以及记录供应商实际返回的缓存用量。它复用计算，不改变知识来源、记忆权限或发送确认规则。

## 请求按块追加

`PromptTurn` 将请求组织成不可变的 JSON 块。固定规则放在 developer 消息中，其余块都是低信任 user 数据。

同一回合的请求在末尾追加 `evidence`、`recalled`、`context` 与 `control` 块，保留此前块的字节和缓存标记。相同证据在一轮内只追加一次。`context` 保存当前工具反馈和本轮有效的近期回复引用。只有最后一个 `control` 指定的回合和来源清单有效。来源 ID 带有回合前缀，适配器只接受当前清单中的完整 ID。

确认送达后，`promptEpoch` 仅持久化 `base`、`round` 与 `confirmed-reply` 对话块。证据、历史检索结果、反馈、执行状态和回复引用 ID 都在本轮结束时失效。下一轮保留原问题与已确认回复以理解指代，并重新检索当前事实依据。旧来源 ID 即使对应相同正文，也不能授权本轮回答。

原生 tools 模式在当前回合保留真实 assistant/tool 消息。原生与 JSON 模式都能在同一回合保留完整请求前缀。跨回合只保留对话块前缀，不能保留上一回合的完整请求前缀。原生供应商调用 ID 和工具协议消息也不持久化。删除的运行时块不占用下一轮的缓存断点，已保留对话块的标记保持原样。字节相同不能证明缓存命中或费用下降。

固定规则和近期可复用数据块使用显式缓存断点，每次活动请求最多四个（1 个系统断点 + 最多 3 个数据断点）。`PromptTurn.confirmed()` 在持久化时把持久化断点收敛到最新已确认回合的 `round` 块上，确保第 `2..N` 轮仅凭 1 个持久化断点 + 当前 `round` 断点 + 当前 `evidence`/`recalled` 断点即可持续命中递增前缀。动态 `control` 不设断点。仅官方 OpenAI 端点上的 GPT-6 和 GPT-5.6 及之后的已识别型号默认使用 explicit 模式；自定义端点、旧型号及未知别名沿用隐式缓存。程序内的 `ModelConfig.promptCache` 可明确选择策略。模型、规则、工具 schema、原生或 JSON 协议、输出格式或实际缓存策略改变时，旧块失效。当前块格式为 `qqbot-context-v9`。

每个活动请求最多使用三个数据块断点。跨回合移除运行时块后，只按保留对话块计数，并为确认回复使用剩余断点。不能据此宣称整个增长前缀都可命中，实际收益需通过供应商用量确认。

前缀相同只是缓存命中的必要条件。供应商的长度门槛、路由、容量和保留期限仍会影响命中。应用不设置延长保留期，不预热，也不使用 `previous_response_id`；Responses 请求保持 `store: false`。供应商机制见 [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)。

## 会话与失效边界

精确块保存在 `conversations.prompt_epoch` 独立列中，拥有 32000 序列化字符独立预算；`conversations.value` 保存语义状态（24000 字符上限，包含 `history`、`compaction`、`recentEvidence`、`pending`、`browser`）。其中 `recentEvidence` 仅保存最近使用资料的导航书签（最多 10 条 / 2400 字符、含公开网页 canonical `url` / `readOffsets` / `nextOffset` 及强制 `private` 污点标记，不纳入 `historyDigest` 以避免每轮刷新 `prompt_epoch`），并仅在无断点缓存的尾部 `control.recentSources` 块中按需呈现。会话按机器人、群和用户隔离，工作会话保留 4 小时（超过 2 小时闲置或执行 `/新话题` 时自动归档至 `session_summaries` 并开启新干净会话；`base.archiveHint` 仅暴露 `archivedTopicCount` 与未污染的话题预览；`pending` 澄清选项独立 20 分钟过期），单次 Epoch 最多只追加 10 轮；达到 8 轮或 18000 字符软阈值时在送达确认后异步将较早回合折叠为结构化 `SessionCompaction`（保留最近 3 轮原文），超过 12 轮或 24000 字符硬阈值时在入口同步折叠或兜底裁剪。

只有语义回复确认送达后才提交精确块。持续公开查询拒绝是通知，不追加精确块或普通会话，也不刷新原期限。明确发送失败保留此前已确认状态且不刷新期限。发送结果不明清除语义历史、压缩摘要、待澄清项与精确块，但保留已确认的历史浏览状态及原期限。`/历史` 浏览保留当前工作上下文与精确块；修改偏好只清空 `prompt_epoch` 以重建 `base` 块，保留对话、待澄清与压缩摘要；过期/超限历史自动淘汰仅递增 `history_revision`，不清除活跃会话；显式 `/历史 删除` 清除对应会话。

达到会话容量、触发压缩提交、模型配置改变或偏好/删除版本变化时，应用丢弃旧精确块序列并使用有效语义状态重新开始。单次活动请求上限为 96000 个序列化字符、256 KiB 和 128 块，超出时 `PromptTurn.request` 会优先把较旧的 `evidence`/`recalled` 块折叠为保留 ID/标题/URL 的可恢复占位摘要（Observation Masking），保留对话前缀与最新证据。原生 tools 回合内累积超过 192 KiB 时同样执行三段式 Observation Masking（折叠旧证据块 -> 折叠旧工具输出但保持 `toolCallId` 配对 -> 极端兜底保留对话前缀、最近 2 组工具交互与最新 `control`），且不清空已去重的块索引集合。原有证据预算继续生效。

## 缓存用量以原始响应为准

每次完成的模型响应将数值用量写入独立的 `model_usage` 表，默认关闭完整内容采集时也记录。`diagnose` 输出 `modelUsage`，私有轨迹摘要也提供这些数值。

记录包括供应商实际提供的输入、输出、缓存读取、缓存写入及按期限区分的写入 token，还有模型调用耗时。供应商未提供的字段保持缺失，不能当作零。应用读取 SDK 的原始 usage，避免将 SDK 补出的零误报为实测结果。记录不包含问题、资料正文、密钥或原始 provider metadata。未返回 usage 的失败请求没有可靠计费记录。

新捕获文件使用 schema 12（兼容回放 schema 11 与 12），保存构造精确块所需的模型身份、公开模型信息、URL 读取记录、当前回复解释引用、补充服务固定失败详情，以及 `archiveHint`、`conversationSeq`、`compact` 端口与时间线浏览状态。公开模型信息仅在模型调用 `self_info` 工具时按需返回给模型自然组织答复（而非固定模板硬渲染），也不注入通用任务提示词。`qqbot-context-v9` 不复用 v8 及更早身份块。schema 12 对应独立存储 `prompt_epoch` 与 `SessionCompaction` 的新生命周期，旧 schema 10 及更早捕获仍可查看但不能严格回放。

## 验证范围

`test/openai.test.ts` 与 `test/native-model.test.ts` 通过实际 Assistant 和 SDK 检查 JSON 与原生模式下，已回答和待澄清任务的下一轮均先重新检索再用当前来源回答并执行任务确认，同时检查实际 Responses 请求、断点、来源隔离、预算、真实响应数值（缺失字段与零的区别）以及默认关闭内容采集时的持久化。`test/assistant.test.ts` 与 `test/runtime.test.ts` 检查前缀接续、删除、用户隔离与生命周期边界。`test/diagnostics.test.ts` 检查只读诊断与捕获回放。

`scripts/cache-acceptance.mjs` 提供离线请求夹具和显式 `--live` 对照入口。离线验证不访问模型服务，不能证明命中率、费用或速度。真实对照需要仓库外已有的 OpenAI 配置，不调用 CommandCode。缺少前提时退出码为 2，实际收益保持 INCONCLUSIVE。生产 QQ 延迟和真实回答质量仍需独立验收。
