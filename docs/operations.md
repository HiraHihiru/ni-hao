# 本地运维

本文只覆盖第一阶段的两项能力：SQLite 维护命令与前台启动器。它不提供 Windows 服务、计划任务、自动重启、开机自启、日志轮转、备份保留策略或生产恢复流程。

配置文件、日志、数据库和备份都应放在仓库之外，并且不要提交到 git。运行环境为 Node.js 24，先在应用目录执行 `npm ci`。

## 数据库维护

命令都从应用目录执行。示例路径是占位符。

```powershell
node src/maintenance.ts inspect --db C:\qqbot-ops\data\knowledge.sqlite
node src/maintenance.ts backup --db C:\qqbot-ops\data\knowledge.sqlite --out C:\qqbot-ops\backups\knowledge-20261023.sqlite
node src/maintenance.ts verify --db C:\qqbot-ops\backups\knowledge-20261023.sqlite
```

`inspect` 和 `verify` 只以只读方式打开数据库，输出完整性结论、表行数和消息状态计数。`verify` 不执行恢复，也不修改生产数据库。

```json
{"integrity":"ok","sources":2,"chunks":3,"messages":5,"states":{"processing":1,"sending":1,"sent":1,"uncertain":1,"failed":1}}
```

`backup` 使用 SQLite 在线备份接口，在目标目录创建一个隐藏临时文件，不复制正在使用的 WAL 主文件。备份完成后会在临时快照上检查 `sources`、`chunks`、`messages` 表结构、`quick_check` 和 `foreign_key_check`，通过后才发布到 `--out`。

```json
{"kind":"created","integrity":"ok","sources":2,"chunks":3,"messages":5}
```

- `--out` 必须是尚不存在的文件，目标目录必须已存在。已存在的目标不会被覆盖，并发创建同一目标时只有一个进程能成功。
- 发布使用同目录硬链接，再删除临时文件。目标目录必须支持硬链接；不支持时命令安全失败，不发布目标。
- 发布成功后如果临时文件删除失败，命令以非零退出码结束，错误中同时给出已发布的目标文件和残留的临时文件路径。已发布的备份文件保留且仍然有效，不会回滚。
- 失败时只清理本次创建的精确临时文件。只有 `ENOENT` 视为已经清理，权限、共享冲突或 I/O 删除错误会照常报出，不会被当作清理成功。
- 源路径和目标路径相同时命令直接拒绝。
- 源数据库不存在、损坏或不是应用数据库时命令返回非零退出码，并且不会创建新数据库或目标文件。
- 标准输出不包含资料正文、问题正文或查询文本。
- 需要保留多份备份时，为每次备份使用不同的带日期文件名。保留和清理由操作者负责。

## 前台启动器

`scripts/start.ps1` 在当前启动器进程中加载外部配置文件，然后在子 PowerShell 进程中运行现有的 `scripts/with-pi.ps1 run`。它保持前台运行，不注册服务或计划任务。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1 `
  -ConfigPath C:\qqbot-ops\config.ps1 `
  -Database C:\qqbot-ops\data\knowledge.sqlite `
  -Group 101 `
  -Self 123456789 `
  -LogDirectory C:\qqbot-ops\logs
```

- `-ConfigPath` 必须是已存在的外部 `.ps1` 文件。它以点源方式在当前启动器进程中执行，通常用于设置 `ONEBOT_WS_URL`、`ONEBOT_TOKEN`、`COMMANDCODE_API_KEY` 等环境变量。凭据不能放在命令行参数、仓库文件或日志文件名中。
- `-Database`、`-Group`、`-Self` 原样传给 `with-pi.ps1 run --db ... --group ... --self ...`。
- `-LogDirectory` 必须是已存在的外部目录。每次启动创建唯一的 `qqbot-yyyyMMdd-HHmmssZ-<随机后缀>.log`，UTF-8 编码。
- 子进程的标准输出和标准错误在启动器一侧有意合并为同一条人类可读流转发到启动器的标准输出，两路内容都逐行写入同一个日志文件，不做来源区分。合并不会改变子进程的退出码，启动器仍返回子进程的失败退出码。每行日志带 UTC 时间戳。
- 日志中的 `{"type":"runtime","status":"ready"}` 来自应用自身，表示 OneBot 已连接且恢复流程完成。日志文件存在、启动器已启动或出现 `Log:` 行都不代表服务已就绪。
- 启动器不声明持续 Notion 同步、自动重启、自动开机启动或后台守护能力。

## Windows 前台限制

使用 Ctrl+C 停止。Windows 控制台会向进程发送控制事件，行为与 POSIX 信号不完全相同，最后几行日志或退出记录可能缺失。关闭控制台窗口也可能直接结束子进程。启动器不按进程名结束任何进程。

启动器有意把子进程的标准错误合并进同一条标准输出流，不做独立机器告警流。PowerShell 5.1 的管道会合并标准错误，某些原生错误行可能带上命令名前缀。时间戳是启动器收到该行的时刻，不是运行时事件的原始时刻。需要事件顺序时以原有 JSON 消息的顺序为准，日志路径的日期只表示启动日期。

## 排查没有回复

按 QQ 登录、OneBot 连接和模型调用三层排查。`doctor` 只报告配置项和本地会话授权是否存在。它不验证 QQ 账号在线、OneBot 可达或模型额度可用。运行日志中的 `ready` 表示 OneBot 连接已建立且恢复流程已完成，也不代表 QQ 在线或模型调用成功。

### 检查 QQ 登录和 OneBot 连接

1. 在 NapCat 当前界面确认账号已经登录。若提示扫码或确认登录，先完成登录。
2. 查看启动日志中的 OneBot 连接状态。`connected` 和 `ready` 表示应用已连上 OneBot 并完成恢复，不是 QQ 在线状态。
3. 要确认 QQ 当前在线，在正向 WebSocket 服务可用时，通过该服务发送 OneBot `get_status` 动作，并查看响应中的 `data.online` 和 `data.good`。下面示例要求当前进程已设置 `ONEBOT_WS_URL` 和 `ONEBOT_TOKEN`，会限时连接、读取状态响应并关闭 socket。它只输出 `status`、`online` 和 `good`，不输出 token 或账号信息。

```powershell
@'
const WebSocket = (await import('ws')).default;
const socket = new WebSocket(process.env.ONEBOT_WS_URL, { headers: { Authorization: `Bearer ${process.env.ONEBOT_TOKEN}` } });
const timer = setTimeout(() => { console.error('get_status timed out'); socket.close(); process.exitCode = 1; }, 5000);
socket.on('open', () => socket.send(JSON.stringify({ action: 'get_status', echo: 'status-check' })));
socket.on('message', raw => {
	let event;
	try { event = JSON.parse(raw.toString()); } catch { return; }
	if (event.echo !== 'status-check') return;
	clearTimeout(timer);
	console.log(JSON.stringify({ status: event.status, online: event.data?.online, good: event.data?.good }));
	if (event.status !== 'ok' || event.data?.online !== true || event.data?.good !== true) process.exitCode = 1;
	socket.close();
});
socket.on('error', error => { clearTimeout(timer); console.error(error.message); process.exitCode = 1; });
'@ | node --input-type=module
```

若 `data.online` 和 `data.good` 均为 `true`，该响应表明 QQ 在线且 OneBot 工作正常。若连接被拒绝，检查 NapCat 是否运行以及地址和端口。若 WebSocket 无法建立，检查正向 WebSocket 地址和服务配置。若服务返回 `401`，检查独立 token。端口拒绝、WebSocket 不可达或鉴权失败只说明服务、地址或鉴权有问题，不能据此判断 QQ 未登录。

### 检查单条消息的处理阶段

运行只读诊断命令，并传入 OneBot 消息 ID。命令不调用模型，也不发送群消息。

```powershell
node src/cli.ts diagnose --db C:\qqbot-ops\data\knowledge.sqlite --group 101 --message 9001
```

`process` 表示记录中 PID 是否存在。`runtimeStatus` 区分没有记录、不同数据库副本、进程停止、进程已被替换、心跳过期和新鲜进程观察。Windows 使用进程启动时间，Linux 使用系统启动标识与进程启动时钟校验身份，防止 PID 复用。无法取得身份时返回 unavailable。心跳超过 15 秒或时间落在未来时为 stale；每 2 秒更新一次。只有新鲜运行观察才显示当前 `connection`，旧连接记录放在 `lastConnection`。这些字段不证明模型额度可用。

`ledgerState` 是消息账本中的处理或发送状态。`stages` 保留最近 34 条阶段事件（覆盖 8 步 Agent 循环），包含检索证据 ID、模型结果、耗时、时间和固定失败类别。诊断 JSON 使用 `errorCategory` 字段。`started` 表示阶段尚未记录完成。`confirmed` 对应发送回执；发送不明仍由账本记录为 uncertain，不自动重发。

按阶段判断故障位置：

| 诊断结果 | 含义 | 下一步 |
| --- | --- | --- |
| `stage` 为 `model`，`result` 为 `invalid` | 没有得到符合协议的模型动作 | 查看 `failure.code`；程序在剩余动作预算内重新生成，预算耗尽才发送格式失败提示。 |
| `stage` 为 `model`，`result` 为 `failed` | 模型阶段抛出异常 | 查看安全 `failure` 分类；只有旧的 `errorCategory=model` 时，无法据此断定是网络或额度问题。 |
| `failure.kind` 为 `request`、`code` 为 `http`、`httpStatus` 为 `429` | 模型请求受到上游限制 | 检查服务用量和请求限制；HTTP 状态本身不能区分限流与套餐额度。 |
| `stage` 为 `supplement`，`result` 为 `failed` | 联网补充检索失败 | 检查搜索服务配置、网络和服务额度。 |
| 消息为 `not-recorded` | 该数据库没有这条消息的处理记录 | 核对是否选了运行实例使用的数据库，并检查 NapCat 是否上报了带机器人目标的结构化 `at` 段。不能据此断定模型失败。 |

新记录可附带 `failure`，形如 `{"kind":"format","code":"no-output"}` 或 `{"kind":"request","code":"http","httpStatus":429}`。`kind` 区分格式、请求、内部处理与取消，`code` 是固定应用错误码。诊断只重建允许字段，不保存异常文字、原始响应、问题、令牌或任意供应商字段。通过本条消息 ID 和阶段顺序关联故障，不把原始异常当作日志写入。

已知 ChatGPT SDK 错误实例可映射为 `authorization`、`usage-limit`、`connection-busy`、`network` 或 `stream`。这些是应用的有限分类，不是供应商原文。未知请求错误保留 `request-failed`，不能仅凭任意异常对象自称的错误码或状态推断原因。`http` 优先保存实际有效状态，HTTP429 仍只说明请求受限。

格式错误与请求错误采用不同的固定回复。模型没有生成动作或返回冲突 JSON 时，程序继续使用原有的最多八步预算，拒绝执行未通过校验的动作。模型请求失败、本地资料检索失败和公开检索失败分别报告所属阶段。正常回答的事实引用仍须通过验证。

`ledgerState=sent` 也可能表示故障通知已确认送达，不表示模型成功。故障通知不追加短会话历史，不覆盖待澄清候选，也不延长原会话期限。

数据库增加可空的 `failure_json` 列，仅在可写打开时迁移。`diagnose` 读取缺少该列的旧库时仍返回原阶段记录，不修改结构。旧记录没有详情时不补写推测原因；损坏或越界的详情只被丢弃，不隐藏原阶段记录。

诊断结果中的 `not-recorded` 也可能表示问题没有进入处理流程。检查收到的原始事件结构时，确认 `message` 数组含有指向机器人的 `at` 段；只看消息文本里的 `@` 不够。

`model-check` 会调用当前配置的模型并消耗一次模型额度。仅在需要验证真实推理时，按[模型切换验收说明](model-acceptance.md)显式运行。它不自动重试，也不切换供应商。

旧版本可能已有账本，但没有运行或阶段记录，此时保留账本状态并返回空 `stages`。不要据此断定模型没有答案。

运行快照记录实例 ID、PID、模型、Git 提交和 dirty 状态。启动日志的 ready 行也输出版本和模型。快照由 CLI 持有运行锁后写入，诊断使用普通 SQLite 只读连接，能读取活动 WAL，不创建数据库或迁移表。SQLite 可能管理自身的 WAL/SHM 协调文件，这不属于业务数据写入。复制到不同路径的数据库不会沿用原进程的健康判断。

## 验证范围

`test/maintenance.test.ts` 通过实际 CLI 子进程覆盖只读检查、在线备份、覆盖拒绝、并发发布、无效输入、临时文件清理失败，以及原生备份进行中被确定暂停时的成功写入和事后快照校验。清理失败用测试专用预加载替换 `fs.unlinkSync`，备份进度用测试专用预加载包装 `node:sqlite` 的 `backup` 进度回调，仍然调用真实原生备份。Windows 前台启动器需要用本地 OneBot 测试夹具或受控的真实运行环境单独验收，不能以本机维护测试代替。
