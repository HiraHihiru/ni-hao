# 首版实施与验证

当前完整离线入口是应用仓库内的 `npm run verify`，快速离线回归入口为 `npm run verify:fast`，功能地图见 [.agents/skills/verify-qqbot](../.agents/skills/verify-qqbot/SKILL.md)。每次运行的命令、测试数量和清理结果保存在 outputs/qqbot-verification，不以历史记录代替当前验证。CI 在 Windows 和 Linux 调用同一入口。

## 静态门禁与架构防线

除行为测试与 CLI/离线回放外，`verify:fast`、`verify` 与 CI PR 检查会一并运行以下机械门禁（共享 `scripts/guard-core.ts` 与只减不增 `--base` 棘轮）：

- `npm run typecheck`：启用 `strict`、`noUncheckedIndexedAccess`、`noUnusedLocals`、`noUnusedParameters`，并用导出面与品牌类型（`SlashCommandText`、`ModelAuthoredBody`）拦截内部实现导入或绕过边界检查。
- `npm run lint:boundary`（[boundary-guard.ts](../scripts/boundary-guard.ts) + [boundary-baseline.json](../scripts/boundary-baseline.json)）：拦截 `src/` 中 NL/CJK 正则、非正则中英文短语匹配、`assistant.ts`/`turn-tools.ts`/`turn-terminals.ts` 拼接模型正文、`security-dlp` 越界及新增豁免。
- `npm run lint:tests`（[test-guard.ts](../scripts/test-guard.ts) + [test-baseline.json](../scripts/test-baseline.json)）：拦截 15 类测试耦合实现的反模式（内部协作模块导入、SQLite 查表、内部状态窥探、手拼会话 key、全局时钟改写、盲等 `setTimeout`、`JSON.stringify(error)` 空洞校验等）。
- `npm run lint:arch`（[arch-guard.ts](../scripts/arch-guard.ts) + [arch-baseline.json](../scripts/arch-baseline.json)）：拦截模块循环依赖、反向跨层引用、`src/` 超 400 行文件 / 120 行函数膨胀、零调用死导出、`any`/`@ts-ignore` 与跳过测试。
- `npm run eval:check` & `node eval/rule-guard.ts --base ...`：保证评测套件完整且规则只严不松。

下文保留首版实施时的验证记录与平台计数。

2026-10-27，Issue #8 的最终验收已完成并关闭。验收过程、受控异常与恢复记录见 [Issue #8](https://github.com/HiraHihiru/ni-hao/issues/8)。记录包括文档与精选问答更新、RFC 新增、部分覆盖合并、`unknown` 结果处理，以及受控 `503` 后的恢复。受控 `503` 用于验证错误处理，不代表供应商实际宕机。

本轮完成 7 张 ticket 的代码路径，真实服务验收分开记录。实施任务来自 [首版规格](https://github.com/HiraHihiru/ni-hao/issues/1)。

## 已验证

| 检查 | 结果 | 可重复入口 |
| --- | --- | --- |
| TypeScript 严格检查 | 通过 | `npm run typecheck` |
| Windows 行为测试 | 61 项通过，1 项平台限定跳过 | `npm test` |
| Linux 行为测试 | 62 项全部通过 | `npm test` |
| 实际 CLI 导入、回答与重复消息 | 通过，使用合成模型和群消息 | `node scripts/verify-cli.mjs .` |
| 本地 OneBot WebSocket | 鉴权、动作回执、重连、超时与停止通过 | `test/onebot-client.test.ts` |
| 完整本地协议链路 | 群消息、检索、来源、回复与去重通过 | `test/runtime.test.ts` |
| CommandCode 实际模型调用 | 合成问题和证据返回正确结构与证据 ID | 仓库外现有凭据下的独立联调 |
| 实际公开网页读取与链接导入 | 通过 | 公开 NapCat 文档导入 |
| PowerShell pi 配置复用启动器 | doctor 与合成回放通过 | `scripts/with-pi.ps1` |
| Notion 页面快照 | 10 项 CLI 行为测试通过，实际笔记导入与重复导入、真实模型原页引用通过 | `test/notion-snapshot.test.ts` |
| SQLite 维护 | 6 项行为测试通过，实际在线备份及独立恢复演练通过 | `test/maintenance.test.ts` |
| Windows 前台启动器 | 实际启动到 connected、ready；重复运行返回非零；自有探测进程已停止 | `scripts/start.ps1` |

Windows 跳过的是 POSIX 终止信号测试。Linux 已执行该测试。Windows 上的库级关闭、在途事件取消与数据库生命周期测试已执行。

## 2026-10-25 真实服务联调

操作者已安装并登录 NapCat，提供仓库外的 Windows 当前用户加密凭据。OneBot 使用带鉴权的本机正向 WebSocket，上报格式为 array。以下结果通过实际服务、只读数据库和 QQ 群历史分别核对，没有将账号、群身份、凭据或原始聊天记录提交到仓库。

| 场景 | 实际结果 |
| --- | --- |
| OneBot 登录与目标群检查 | get_status 返回在线，目标测试群存在 |
| 真实 Tavily 与公开网页读取 | 检索并抓取 MCP TypeScript SDK 官方文档 |
| 群内本地知识问答 | @ 后回复合成口令，附资料章节与行号 |
| 群内联网补充 | 本地知识不足时回答 MCP SDK 用途，附官方文档链接 |
| 连接中断与恢复 | 日志显示断开、多次重试和重新连接，后续提问收到一次正确回复 |
| 助手进程重启 | 保留同一数据库重启，已完成任务没有重发；后续口令提问正常回复 |
| 没有可靠依据 | 对缺少资料的私人安排明确说不知道；公共查询规划拒绝该问题，未向 Tavily 发送 |
| 普通聊天 | 不带结构化 at 的消息没有进入问答处理 |

一次外观带 @ 的消息只有 text 段，没有协议 at 段，因此未触发。精确对比后，重新用结构化 at 发送的同一问题正常收到回复。不要把只筛选结构化 at 的历史统计写成所有外观 @ 都已处理。

旧版本使用公共技术词表限制搜索范围。当前 Agent 允许一般主题，但外发检查可能拒绝含明显凭据、身份标识或无法安全关联到原问题的查询；用户原问题可能作为安全回退发送。拒绝外发不是搜索后没有结果。

本段记录的是 2026-10-25 首版验收当时尚未覆盖的场景。2026-10-27 的后续验收结果和范围见 [Issue #8](https://github.com/HiraHihiru/ni-hao/issues/8)。其中受控 `503` 只验证应用的异常处理与恢复，不代表供应商发生过实际宕机。诊断命令无法区分所有上游故障时，按[分层故障排查](operations.md#检查-qq-登录和-onebot-连接)检查 QQ、OneBot 和模型阶段。

## 审阅与修复

独立审阅使用配置的 `gpt-5.6-sol` 判断席位。审阅为静态检查，执行结果由协调者直接验证。

- CLI 重启时没有接通恢复流程。已接通独占运行锁与恢复，并增加实际子进程回归测试。
- 文档标题或章节可能泄露绝对路径，网页标题可能伪造引用链接。已在渲染边界处理，并增加行为测试。
- IPv6 特殊用途地址过滤不足。已使用保守地址策略和负例覆盖。
- 关闭时在途回调可能晚于数据库关闭。现在由连接生命周期发出取消信号，等待事件队列结束后释放数据库。

真实 HTTPS 实测另发现 Node 地址族自动选择与固定 DNS 回调不兼容。已修复，并验证实际页面读取。测试没有通过增加超时时限来规避问题。

最初的宽范围实现 worker 输出截断，之后的小存储 worker 超时。两次均未作为成功结果采纳。协调者实现核心；网络与 OneBot 组件由成功的独立 worker 提供，再经检查、修正和验证整合。

## 原则对应的选择

| 原则 | 本轮具体选择 |
| --- | --- |
| Foundational Thinking | 先定义问答、证据与处理状态，建立类型检查与 CLI 验证入口 |
| Model the Domain | 用显式消息状态和结果联合类型表示发送结果不明与证据不足 |
| Type System Discipline | 群范围采用独立类型，外部 JSON 在入口解析 |
| Boundary Discipline | 将网络地址、协议、模型响应和引用验证集中在入口 |
| Make Operations Idempotent | 资料按内容更新，消息用稳定身份去重，结果不明不自动重发 |
| Sequence Work into Verifiable Units | 本地问答、联网资料和 QQ 运行时依次通过检查再提交 |
| Test Behavior, Not Implementation | 测试从输入消息、外部请求和实际 CLI 输出判断结果 |
| Prove It Works | 实际调用 CLI、公开 HTTPS、CommandCode 和本地 WebSocket |
| Build the Lever | 提供可重复运行的 CLI 检查脚本和自动测试 |
| Separate Before Serializing Shared State | 独立 worker 使用不同工作区，运行恢复由数据库锁保护 |
| Exhaust the Design Space | 比较直线流程、持久状态与 actor 日志方案，保留适合单机恢复的状态结构 |
| Laziness Protocol | 使用 Node 内置 SQLite，未引入队列服务、向量服务或通用插件框架 |
| Never Block on the Human | 缺少 NapCat 时继续完成代码和协议验证，保留真实联调门槛 |
