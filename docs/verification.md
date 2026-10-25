# 首版实施与验证

本轮完成 7 张 ticket 的代码路径，真实服务验收分开记录。实施任务来自 [首版规格](https://github.com/HiraHihiru/ni-hao/issues/1)。

## 已验证

| 检查 | 结果 | 可重复入口 |
| --- | --- | --- |
| TypeScript 严格检查 | 通过 | `npm run typecheck` |
| Windows 行为测试 | 45 项通过，1 项平台限定跳过 | `npm test` |
| Linux 行为测试 | 46 项全部通过 | `npm test` |
| 实际 CLI 导入、回答与重复消息 | 通过，使用合成模型和群消息 | `node scripts/verify-cli.mjs .` |
| 本地 OneBot WebSocket | 鉴权、动作回执、重连、超时与停止通过 | `test/onebot-client.test.ts` |
| 完整本地协议链路 | 群消息、检索、来源、回复与去重通过 | `test/runtime.test.ts` |
| CommandCode 实际模型调用 | 合成问题和证据返回正确结构与证据 ID | 仓库外现有凭据下的独立联调 |
| 实际公开网页读取与链接导入 | 通过 | 公开 NapCat 文档导入 |
| PowerShell pi 配置复用启动器 | doctor 与合成回放通过 | `scripts/with-pi.ps1` |

Windows 跳过的是 POSIX 终止信号测试。Linux 已执行该测试。Windows 上的库级关闭、在途事件取消与数据库生命周期测试已执行。

## 真实联调尚未完成

当前没有已登录的 NapCat 实例。尚未测试真实 QQ 群的收发、账号状态与断线行为。用户已明确选择先完成代码，再准备 NapCat。

当前没有应用可用的 Tavily 凭据。搜索协议、隐私投影、读取、故障与问答组合已用替代服务测试，真实 Tavily 调用尚未验证。

因此涉及真实 QQ 和搜索服务的 ticket 保持未验收。未部署生产环境，也未向真实群发送消息。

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
