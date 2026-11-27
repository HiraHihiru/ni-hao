# 公开链接与联网补充

管理员可导入公开链接，资料不足的群提问可搜索并读取公开证据，网络故障要与无可靠信息区分。

## Sub-features

- `public-link-import` import-links 获取公开页面并入库。
- `web-supplement` 未给 URL 且未明确要求联网时先执行本地优先门控（`localFirstPending`）；本公司或群内私有制度在本地空检时禁止公开搜索。明确公开问题本地资料不足时再使用搜索和网页证据回答。公开补充对单页抓取设 12 秒上限；候选页都读不到正文时，可使用 Tavily 同次搜索返回的摘录，引用标明原网页未读取。摘录必须直接支持所述事实。
- `public-page-body` HTML 优先提取顶层 main 或 role=main 正文；没有时保留全部顶层 article，再回退到 body。移除导航等模板内容，嵌套正文不重复。
- `web-excerpt` 联网补充从完整正文选择相关片段，并保留分散覆盖；每页最多 6000 字符，避免只取开头而漏掉后段依据。
- `web-boundary` 查询词投影、地址检查、跳转、响应上限和错误分类。逐候选诊断记录序号、失败码及可用的 HTTP 状态。Cloudflare 挑战响应、浏览器升级占位壳与无效空壳页（`isUnusableWebPage`）不进入正文证据。检索被边界拒绝后在 `unknown` 或步数耗尽时返回 `publicDeniedNotice`，与服务故障通知区分。
- `read-url` 先读取当前问题明确提供的公开 HTTPS URL，也允许模型续读本轮公开搜索成功抓取（非仅搜索摘录）的网页；当 `supplement` 返回网页节选时，工具反馈会提示模型按需调用 `read-url`（可带 `offset`）续读缺失章节。概览请求会读完预算内的短页，并取长页的代表性片段。具体问题优先读取匹配的段落。每轮最多两个 URL、四个不同片段，每段最多 6000 字符，每页保留最多 48000 字符。部分覆盖在回答开头说明，同页引用合并展示；读取失败通过 `describeUrlReadFailure` 输出自然中文说明并保留括号内错误码（`challenge`、`timeout`、`network`、`no-readable-text`、`http-status`）。

## How to get to it (user POV)

- 管理员执行 `node src/cli.ts import-links`，指定数据库、群范围与逐行 URL 文件。
- 群友 @ 助手提出现有资料不能完整回答的问题。
- 操作员可用不带 `--demo` 的 replay 重现相同问答路径。该路径会访问真实服务。

## Driving it with verify-qqbot

Preconditions:

- `test/importer.test.ts` 用替身网页响应验证链接入库、检索和引用。默认离线 helper 不验证真实公开链接抓取或真实搜索服务。
- 链接导入只需本轮独占数据库、已授权的公开 URL、公开网络与单独证据目录。问答补充还需 Tavily 和所选模型的有效配置：默认 OpenAI API key，或显式选择 CommandCode 后的有效 key。真实搜索不需要先安装 NapCat，真实群入口需要。

- 运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`，查看本轮 tests 中 public-web、importer、assistant 的边界结果，以及 `web-case-offline` 的公开代表用例。
- 单独执行 `node .agents/skills/verify-qqbot/scripts/web-case.mjs` 可复跑同一离线用例。它在空知识库上驱动真实 Assistant、PublicSupplement、TavilySearch 和 `PublicHttpFetcher.forTesting`，用假 DNS、Tavily JSON 与 HTML 走生产摘录和引用链路，捕获传输不连接 QQ，并核对 `sent` 账本。
- 在 tests 输出核对 `test/public-web.test.ts` 的五项正文回归均通过：长文章后段与纯文本尾段进入证据、main 不被前置 teaser article 遮蔽、main 内后续 article 不丢失、无 main 时保留全部顶层 article 且嵌套不重复。长页场景还须保持每条摘录不超过 6000 字符、对外查询只含允许的公共词。
- 核对 `test/search-cli.test.ts` 的三个实际 CLI 场景：长问题向搜索入口传入短查询；四轮搜索后读取五个超过 512 KiB 的合成页面并保留每条不超过 6000 字符的证据；运行中的公开请求随关闭信号取消，且不发送群回复。模型、DNS、搜索和页面响应均为合成边界，取消用例的 OneBot 仅为本机回环夹具，不证明真实联网或 QQ 已通过。
- 查看 `features.json`。`capturedTransportOfflineQa` 表示假网络下的真实问答链路通过；publicLinkImport 必须为 NOT_DRIVEN_REQUIRES_PUBLIC_NETWORK，liveSearch 必须为 NOT_DRIVEN_REQUIRES_TAVILY，liveReplay 必须为 NOT_DRIVEN_REQUIRES_PROVIDER_CREDENTIALS，不能据离线结果改为 VERIFIED。
- 需要真实搜索联调时显式执行 `node .agents/skills/verify-qqbot/scripts/web-case.mjs --live`。它只跑一个用例的一次 replay，不加 `--demo`，保留 provider 环境并清除 `ONEBOT_*` 与 `QQBOT_TRACE_*`；核对用例声明的必需概念词（公开代表用例为 `最小权限`）和至少一个实际引用的公开 HTTPS 来源，不要求夹具措辞或 URL，也不额外抓取引用页面。
- 需要真实联调时先按应用 `docs/configuration.md` 配置仓库外凭据，再使用实际 import-links 与不带 demo 的 replay。捕获命令、入库后的只读状态、实际回答及其可访问来源。
- 搜索服务超时、读取失败与无可靠信息分别取证。没有足够资料或有效服务前提时报告阻塞原因，不改成纯知识库问题让它通过。

## Gotchas

- 待办是为维基媒体请求配置 `User-Agent`，其中包含可识别的 Bot 名称、版本和项目联系渠道，再用获准的公开 URL 单独验证。参见[维基媒体访问策略](https://www.mediawiki.org/wiki/Wikimedia_APIs/Access_policy)。

- 链接导入需要公开网络，但不需要 Tavily 凭据。搜索补充需要 Tavily，二者的缺失前提不同。
- 本地假搜索与假 DNS 是生产网络边界替身，不是已经接入真实搜索服务的证据。默认 `web-case` 通过只证明 Assistant 到抓取器的真实代码链路，不证明 Tavily 账户或真实网页可用。
- `--live` 仍是捕获式 QQ 传输的真实模型/搜索回放，不是 QQ 发送或长时间运行证明；失败时保留证据并由操作员检查前提，不自动重试或改用 demo。收到中断、超时或输出超限时只终止本轮子进程树，不按进程名结束其他进程。
- 正文提取同时用于链接导入与搜索补充；6000 字符摘录限额只用于补充证据，不代表链接导入只保存网页开头。选段是有界启发式，不能保证覆盖任意长页的所有事实；证据仍不足时允许明确不知道。
- 安全策略拒绝的地址和查询应保留拒绝结果，不能关闭边界让场景通过。

## Agent 迁移范围

默认离线 web-case 使用 `act()` 合成 Agent，经 Assistant 的八步工具循环完成空本地检索、公开搜索和基于网页证据的回答；同一用例还驱动真实补充器、Tavily 请求构造、网页抓取、摘录、引用渲染和捕获式账本。模型调用记录保留各动作及产生最终回答的调用。验证还确认 Agent 的 `proposedQuery` 和取消信号透传给补充器、实际请求在预算内并只访问当前用例网页。合成 `answer()` 仍供传统回答路径使用。显式 `--live` 使用真实配置的 Agent，但单次成功仍不证明稳定性。

离线问答验收按证据、来源、回答和预算判定，不要求固定搜索词或模型调用位置。动态查询测试检查明显凭据和模型新增词的外发边界；合成 Agent 回放覆盖执行和停止。`test/url-reader.test.ts` 用假 DNS、连接与页面经过实际受保护抓取器，检查正文、跳转、分段、限额和取消。`test/task-runtime.test.ts` 检查指定 URL 在模型前读取、失败不伪造成功，以及未授权地址拒绝。原生 provider 协议由 `test/native-model.test.ts` 的 SSE 夹具单独覆盖。离线结果不证明真实模型决策质量，见[验证迁移说明](../../../../docs/agent-verification.md)。

公开查询在外发前仍经 `SafePublicQuery` 校验，支持从超过 160 字的提问抽取安全前缀以及使用本轮已取得的公开网页文本（仅 `kind === 'web'`）细化检索词，同时保持原问题锚点与私有/凭证隔离边界；若本轮已有证据时后续查询被拒，先返回非致命工具反馈以允许 `read-url` 或基于现有证据完成作答；相同规范化查询每轮只执行一次，允许不同合法查询。`test/followup-runtime.test.ts` 与 `test/tool-failure-notice.test.ts` 检查这些边界拒绝通知、服务故障优先级及旧私有文本不外发；`test/answer-delivery.test.ts` 检查本地优先门控；`test/assistant.test.ts` 检查内部制度空检引导与 `supplement` 网页节选后的 `read-url` 续读反馈。`test/supplement-failure.test.ts` 检查搜索和页面读取的失败阶段，以及部分页面失败时保留成功读取的资料。`test/public-web.test.ts` 用合成响应验证 HTTP 状态、挑战与无效空壳页检测和摘录来源。`diagnose` 可查看逐候选失败信息。空结果只表示未取得可用资料，无法据此判断目标网站是否有词条。
