# 本地运维

本文覆盖 SQLite 维护命令、前台启动器和 Windows 手动运维入口。它不提供 Windows 服务、计划任务、自动重启、开机自启、日志轮转或备份保留策略。

配置文件、日志、数据库和备份都应放在仓库之外，并且不要提交到 git。运行环境为 Node.js 24，先在应用目录执行 `npm ci`。

## 数据库维护

命令都从应用目录执行。示例路径是占位符。

```powershell
node src/ops/maintenance.ts inspect --db C:\qqbot-ops\data\knowledge.sqlite
node src/ops/maintenance.ts backup --db C:\qqbot-ops\data\knowledge.sqlite --out C:\qqbot-ops\backups\knowledge-20261023.sqlite
node src/ops/maintenance.ts verify --db C:\qqbot-ops\backups\knowledge-20261023.sqlite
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

- `-ConfigPath` 必须是已存在的外部 `.ps1` 文件。它以点源方式在当前启动器进程中执行，通常用于设置 `ONEBOT_WS_URL`、`ONEBOT_TOKEN`、`COMMANDCODE_API_KEY` 等环境变量（支持可选 `QQBOT_PUBLIC_WEB` 与按群覆写 JSON `QQBOT_GROUP_POLICIES`）。凭据不能放在命令行参数、仓库文件或日志文件名中。
- `-Database`、`-Group`（或逗号分隔多群 `-Groups`）、`-Self` 原样传给 `with-pi.ps1 run --db ... --group|--groups ... --self ...`。
- `-LogDirectory` 必须是已存在的外部目录。每次启动创建唯一的 `qqbot-yyyyMMdd-HHmmssZ-<随机后缀>.log`，UTF-8 编码。
- 子进程的标准输出和标准错误在启动器一侧有意合并为同一条人类可读流转发到启动器的标准输出，两路内容都逐行写入同一个日志文件，不做来源区分。合并不会改变子进程的退出码，启动器仍返回子进程的失败退出码。每行日志带 UTC 时间戳。
- 日志中的 `{"type":"runtime","status":"ready"}` 来自应用自身，表示 OneBot 已连接且恢复流程完成。日志文件存在、启动器已启动或出现 `Log:` 行都不代表服务已就绪。
- 启动器不声明持续 Notion 同步、自动重启、自动开机启动或后台守护能力。

## Windows 前台限制

使用 Ctrl+C 停止。Windows 控制台会向进程发送控制事件，行为与 POSIX 信号不完全相同，最后几行日志或退出记录可能缺失。关闭控制台窗口也可能直接结束子进程。启动器不按进程名结束任何进程。

启动器有意把子进程的标准错误合并进同一条标准输出流，不做独立机器告警流。PowerShell 5.1 的管道会合并标准错误，某些原生错误行可能带上命令名前缀。时间戳是启动器收到该行的时刻，不是运行时事件的原始时刻。需要事件顺序时以原有 JSON 消息的顺序为准，日志路径的日期只表示启动日期。

## 手动管理 Windows 实例

使用 `scripts/ops.ps1` 手动执行 `status`、`start`、`stop`、`restart` 和 `check-model`。它复用前台启动器和应用诊断，不注册后台服务。先在仓库外创建配置文件、日志目录和状态目录，再保存严格 JSON 部署清单。清单不接受凭据、命令或未声明字段。

```json
{
  "schemaVersion": 1,
  "deploymentId": "local-main",
  "applicationRoot": "C:\\apps\\qqbot",
  "configPath": "C:\\qqbot-ops\\config.ps1",
  "database": "C:\\qqbot-ops\\data\\knowledge.sqlite",
  "group": "101",
  "selfId": "42",
  "logDirectory": "C:\\qqbot-ops\\logs",
  "stateDirectory": "C:\\qqbot-ops\\state",
  "acceptanceCasePath": "C:\\qqbot-ops\\case.json"
}
```

`applicationRoot` 必须是当前脚本所在应用目录，其余路径必须是仓库外的绝对本地路径。多群单进程部署可在清单中使用 `"groups": ["101", "102"]`（可同时保留 `"group"` 作为主群与状态/`check-model` 默认目标，且须包含在 `groups` 内；不传 `groups` 时沿用单群 `"group"`）。`acceptanceCasePath` 可省略，执行 `check-model` 时才需要。每个部署使用固定且唯一的 `deploymentId` 和 `stateDirectory`。不要手工编辑运行中的 ownership receipt。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ops.ps1 --help
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ops.ps1 status -ManifestPath C:\qqbot-ops\deployment.json
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ops.ps1 start -ManifestPath C:\qqbot-ops\deployment.json
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ops.ps1 restart -ManifestPath C:\qqbot-ops\deployment.json
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\ops.ps1 stop -ManifestPath C:\qqbot-ops\deployment.json
```

`status` 不加载或执行配置，不创建数据库、日志、状态目录或锁文件。它只读取清单、现有运行诊断和 receipt，返回 `owned` 和 `diagnosis`。缺失数据库返回 `not-recorded`。观察到新鲜进程和 `ready` 也不能证明 QQ 在线或模型额度可用。

有效 SQLite 数据库尚无 `messages` 表时，诊断返回 `runtimeStatus=schema-incomplete`，运行实例为 `null`，连接和生命周期为 `unknown`。首次启动创建数据库后、建表前可能短暂出现此状态。本次 `start` 继续等待，直到匹配的自有实例就绪或达到原有超时；等待期间不保存 receipt。启动前已有此类数据库时，`start` 仍拒绝启动，不执行配置或迁移数据库。已存在但结构错误的 `messages` 表、损坏数据库及读取权限错误仍作为诊断错误返回。

`start` 只加载清单中显式指定的配置。它先获得部署操作锁，再启动本次专属 Windows Job 中的前台启动器。启动器在挂起状态下加入 Job 后才运行。应用仍通过 `RuntimeLease` 排除同库运行。每次启动生成非秘密的 UUID，通过 `QQBOT_MANAGED_STARTUP_ID` 传给运行快照。只有新鲜 `ready` 快照的 UUID、进程创建时间和 Job 归属全部匹配本次启动，才原子保存 receipt，然后释放启动 Job 的退出清理限制。成功后退出运维命令，机器人继续运行。

现有进程、不同工具启动的实例、缺失 receipt 或不匹配的启动 UUID 都不会被收养。重复 `start` 返回固定错误码。失败或超时会终止本次持有 Job 的成员并等待成员退出，不碰已有运行实例。配置脚本仍是操作者信任的可执行 PowerShell，不能在其中覆盖内部 `QQBOT_MANAGED_STARTUP_ID`。

`stop` 要求 receipt 与当前数据库路径标识、运行实例、启动 UUID 和进程创建时间一致。它持有 Win32 进程 HANDLE，用同一 HANDLE 检查创建时间并强制终止，避免读取 PID 后误杀复用该 PID 的其他进程。它不按进程名结束进程，也不终止未知进程树。缺失或错误的 ownership 一律拒绝。`restart` 等待该 Node 进程退出并能重新取得现有 SQLite lease 后，才启动新实例。前台启动器随 Node 退出。

确认原进程退出后，stop 在持有数据库运行租约时核对同一实例、启动标识和进程创建身份，再把原快照标为 stopping，随后删除 receipt。该写入只更新匹配实例，不迁移数据库。租约不可取得或快照已被另一实例替换时，停止操作报告失败并保留 receipt，不覆盖新实例。已停止快照因此不会随旧 PID 被复用而重新显示为活动实例。

Windows 的 `stop` 是 `TerminateProcess` 强制停止，不是优雅信号关闭。停止时最后几条日志可能缺失。未确认发送继续使用既有恢复和 `uncertain` 规则，不自动重发。没有 receipt 的历史实例请使用原有控制台管理，运维脚本不提供接管功能。

`check-model` 显式加载清单配置并调用一次真实 `model-check`，使用 `acceptanceCasePath`，消耗模型额度。它不连接 OneBot、不发送 QQ 消息、不自动重试。输出保留安全的 `report` 验收报告，失败时也保留 `failure.kind`、`code` 和有效 `httpStatus`。它不转发配置输出、原始模型错误或环境值。HTTP429 只说明请求受限，不推断订阅额度。需要直接运行应用命令时，按[模型验收说明](model-acceptance.md)操作。

操作输出为单个 JSON，成功包含 `ok=true`，失败包含 `ok=false` 和 `code`，退出码非零。常见拒绝包括 `INVALID_MANIFEST`、`OPERATION_BUSY`、`RUNTIME_ALREADY_PRESENT`、`OWNERSHIP_REQUIRED`、`START_TIMEOUT` 和 `MODEL_CHECK_FAILED`。生命周期操作可用 `-TimeoutSeconds 2..30` 指定等待上限，默认 20 秒。`check-model` 默认 60 秒，允许 `2..90`，给应用默认 45 秒的模型请求保留结束时间。诊断 helper 和启动失败清理各有独立的短时上限，所以整个命令耗时可能略长。

`test/ops.test.ts` 使用真实 PowerShell 入口、独立临时目录与回环 OneBot 替身验证上述生命周期和拒杀边界。模型检查使用合成 fetch 响应验证一次调用与安全失败，不代表真实模型或 NapCat 验收。

`test/ops-startup.test.ts` 在原生可写数据库首次建表前确定性暂停，检查等待期间的只读诊断与 receipt 缺失、释放后就绪和归属、停止后运行锁可重新获取，以及持续暂停超时后的自有进程清理。该测试也验证预先存在的空库、无关表、错误账本结构及损坏文件均在执行配置前被拒绝，数据库内容保持不变。

## 排查没有回复

按 QQ 登录、OneBot 连接和模型调用三层排查。`doctor` 只报告配置项是否存在；它不验证 QQ 账号在线、OneBot 可达或模型 API 可用。运行日志中的 `ready` 表示 OneBot 连接已建立且恢复流程已完成，也不代表 QQ 在线或模型调用成功。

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

`processObservation` 保留本次身份探测的 `kind` 和有界 `evidence`。未尝试探测时为 null。`observed` 带原有格式的 identity；其余结果为 missing、invalid-pid、unsupported、timeout 或 failed。failed 的 reason 区分 spawn、access、exit、output、io 和 exception。evidence 只包含平台、单调时钟耗时、退出码、白名单信号和错误码，不包含命令、路径、原始输出或异常文本。Windows 探测保持 5 秒超时和单次执行，输出上限为 4 KiB。进程存在但身份不可用时，runtimeStatus 仍为 unavailable。

启动只探测一次自身身份。失败时 stderr 输出 `type=process-identity` 的同一安全 observation，心跳继续保留初始身份结果。该信息不写入新数据库列，也不改变就绪或归属判定。旧日志缺少 observation 时无法判断历史身份缺失的具体原因。

`ledgerState` 是消息账本中的处理或发送状态。`stages` 保留最近 34 条阶段事件（覆盖 8 步 Agent 循环），包含检索证据 ID、模型结果、耗时、时间和固定失败类别。诊断 JSON 使用 `errorCategory` 字段。`started` 表示阶段尚未记录完成。`confirmed` 对应发送回执；发送不明仍由账本记录为 uncertain，不自动重发。

`modelProgress` 独立记录每次模型请求的供应商、开始时间 `startedAt`、总耗时 `durationMs` 和结束原因 `endReason`。可选毫秒字段 `headersMs`、`firstEventMs`、`firstProgressMs`、`lastProgressMs`、`terminalMs`、`closedMs` 表示相对请求开始的里程碑，缺失表示未观察到。`httpStatus` 仅记录有效数值状态。结束原因区分 success、failure、cancelled、absolute-timeout、first-event-timeout 和 progress-timeout。记录不包含事件内容、推理文本、问题或凭据，关闭完整 capture 时也可由 `diagnose` 读取。`trace-inspect` 安全摘要提供相同数值。期限配置见[运行配置](configuration.md)。

按阶段判断故障位置：

| 诊断结果 | 含义 | 下一步 |
| --- | --- | --- |
| `stage` 为 `model`，`result` 为 `invalid` | 没有得到符合协议的模型动作 | 查看 `failure.code`；程序在剩余动作预算内重新生成，预算耗尽才发送格式失败提示。 |
| `stage` 为 `model`，`result` 为 `failed` | 模型阶段抛出异常 | 查看安全 `failure` 分类；只有旧的 `errorCategory=model` 时，无法据此断定是网络或额度问题。 |
| `failure.kind` 为 `request`、`code` 为 `http`、`httpStatus` 为 `429` | 模型请求受到上游限制 | 检查服务用量和请求限制；HTTP 状态本身不能区分限流与套餐额度。 |
| `stage` 为 `supplement`，`result` 为 `failed` | 联网补充检索失败 | 检查搜索服务配置、网络和服务额度。 |
| 消息为 `not-recorded` | 该数据库没有这条消息的处理记录 | 核对是否选了运行实例使用的数据库，并检查 NapCat 是否上报了带机器人目标的结构化 `at` 段。不能据此断定模型失败。 |

新记录可附带 `failure`，形如 `{"kind":"format","code":"no-output"}` 或 `{"kind":"request","code":"http","httpStatus":429}`。`kind` 区分格式、请求、内部处理与取消，`code` 是固定应用错误码。诊断只重建允许字段，不保存异常文字、原始响应、问题、令牌或任意供应商字段。通过本条消息 ID 和阶段顺序关联故障，不把原始异常当作日志写入。

实际 HTTP 响应或已知 OpenAI API 错误实例只保存有效状态。取消、超时和流中断转换为固定应用分类。未知请求错误保留 `request-failed`，不能仅凭任意异常对象自称的错误码或状态推断原因。HTTP429 仍只说明请求受限。

格式错误与请求错误采用不同的固定回复。模型没有生成动作或返回冲突 JSON 时，程序继续使用原有的最多八步预算，拒绝执行未通过校验的动作。模型请求失败、本地资料检索失败和公开检索失败分别报告所属阶段。正常回答的事实引用仍须通过验证。

公开补充失败可记录 `failure.kind=supplement`、`phase=search` 或 `phase=page`，以及固定 `code`。阶段来自实际执行位置，分别表示搜索接口和返回网页的读取。代码只允许 `denied`、`dependency-unavailable`、`challenge`、`http-status`、`invalid-response`、`network`、`timeout`、`too-large`、`unsupported-content-type`，不保存原始异常、查询、响应或凭据。搜索与页面超时不会被标成模型请求超时；旧记录没有这些字段时不能补推原因。

一次搜索为空只表示本次未取得可用资料，不能证明某网站没有相应词条。相同规范化查询每轮只执行一次，失败反馈保留阶段与错误码，模型仍可换合法查询或使用已有依据。查询在外发前被拒绝时，程序先返回可修正反馈，持续拒绝后保存通知。

`ledgerState=sent` 也可能表示故障通知已确认送达，不表示模型成功。故障通知不追加短会话历史，不覆盖待澄清候选，也不延长原会话期限。

数据库增加可空的 `failure_json` 列，仅在可写打开时迁移。`diagnose` 读取缺少该列的旧库时仍返回原阶段记录，不修改结构。旧记录没有详情时不补写推测原因；损坏或越界的详情只被丢弃，不隐藏原阶段记录。

诊断结果中的 `not-recorded` 也可能表示问题没有进入处理流程。检查收到的原始事件结构时，确认 `message` 数组含有指向机器人的 `at` 段；只看消息文本里的 `@` 不够。

`model-check` 会调用当前配置的模型并消耗一次模型额度。仅在需要验证真实推理时，按[模型切换验收说明](model-acceptance.md)显式运行。它不自动重试，也不切换供应商。

旧版本可能已有账本，但没有运行或阶段记录，此时保留账本状态并返回空 `stages`。不要据此断定模型没有答案。

运行快照记录实例 ID、PID、模型、Git 提交和 dirty 状态。启动日志的 ready 行也输出版本和模型。快照由 CLI 持有运行锁后写入，诊断使用普通 SQLite 只读连接，能读取活动 WAL，不创建数据库或迁移表。SQLite 可能管理自身的 WAL/SHM 协调文件，这不属于业务数据写入。复制到不同路径的数据库不会沿用原进程的健康判断。

## 私有轨迹

需要查看排队、模型提示词、证据、回复、真实 SDK 用量或离线重放一个回合时，按[查看私有轨迹并离线回放](tracing.md)启用。默认关闭，采集和 Phoenix 数据放在仓库外。`QQBOT_TRACE_CAPTURE_DIR` 与 `QQBOT_TRACE_ENDPOINT` 可由仓库外配置传给既有启动器；诊断和导入命令忽略这两个变量。完整内容会保留真实群文本，启用属于独立的运维选择，不自动重启实例。

## 发送诊断与启动阶段

`diagnose` 的 send 阶段可附带 `sendDiagnostic`，包括固定 reason、有效有界 retcode 和本地生成的 `onebot-<base36>-<base36>` echo。原因包括 acknowledged、unavailable、timeout、disconnected、closed、write-error、rejected、invalid-ack。该信息不包含原始异常、响应体、用户/群/消息标识或鉴权配置。echo 仅用于人工关联日志，不证明 QQ 侧原因。`kind` 仍是送达和账本转换的唯一依据；超时、断线、关闭和写入异常保持 uncertain，不自动重发。无法关联的非法 JSON 不会凭空生成 echo。

这些安全字段通过既有阶段记录持久化，即使未启用 capture 也可诊断。可写打开增加可空 `send_diagnostic_json` 列；只读旧库不迁移。无效 metadata 单独丢弃，原阶段继续返回。确认送达的故障通知仍可能语义失败；不能把 sent 当成模型回答成功。

`ops.ps1` 的 start/restart 失败 JSON 可附带固定白名单 `diagnostic.phase` 和 `diagnostic.reason`。阶段区分 validation、preflight、launch、wait-ready、ownership、receipt-publication、release。原因区分 helper-timeout、helper-failed、launcher-exited、ownership-mismatch、timeout、publication-failed、operation-failed。报告不带配置输出、异常或日志尾部。阶段提示不能授予实例归属，也不能授权停止不匹配的进程。

## 外部服务静态清单

可在仓库外维护独立 inventory，原 `deployment.json` 严格格式保持不变。

```json
{"schemaVersion":1,"services":[{"id":"napcat","required":true,"installRoot":"C:\\private\\napcat","launcherPath":"C:\\private\\napcat\\launcher.bat","workingDirectory":"C:\\private\\napcat","logDirectory":"C:\\private\\napcat\\logs","qrImagePath":"C:\\private\\napcat\\qrcode.png","probe":{"kind":"tcp","host":"127.0.0.1","port":3001}},{"id":"phoenix","required":false,"launcherPath":"C:\\private\\trace\\start-phoenix.py","probe":{"kind":"tcp","host":"127.0.0.1","port":16006}}]}
```

```powershell
node src/cli.ts services-preflight --inventory C:\private\services.json
```

允许 1 到 4 个不重复的 qq、napcat、phoenix、onebot。各项必填 id 和 required，可选 installRoot、executablePath、launcherPath、workingDirectory、logDirectory、qrImagePath、storageDirectory 和 probe。路径必须是当前平台的绝对本地路径，拒绝 UNC；probe 仅接受 kind=tcp、字面量 127.0.0.1 或 ::1 和 1–65535 端口。未知字段、token、参数、命令、PID 和远程主机全部拒绝。清单最多 32 KiB，不保存运行状态或凭据。WSL 内目录不可由 Windows 原生路径检查时，省略该目录，只记录真实的 Windows launcherPath 与回环端口，不能编造映射路径。

预检只 stat 声明的路径并对每个端口最多做一次 TCP 连接，每次 1 秒，最多四个连接。它不读取路径所指文件内容，不加载配置，不执行 launcher/executable，不采集日志，不查看二维码内容，不发送 HTTP、WebSocket 或 OneBot 请求。摘要只报告存在性和 TCP 可达性，不打印路径或端口。required 服务声明的非信息性检查均通过才返回 ready=true 和退出码 0；缺项为退出码 2，输入错误为 1。qrImagePath 与 logDirectory 是信息性检查，二维码不存在不阻止就绪判断。Phoenix 默认建议 optional。

TCP reachable 仅表示端口能连接，不表示 QQ 已登录、OneBot 鉴权成功或服务 ready。报告始终保留 qqLogin、messageDelivery、modelAndSearch=not-checked。清单和检查结果不能替代 ops 的运行快照、归属 receipt 或真实验收；检查不写回清单、不启动或停止服务。

## 新鲜二维码与登录阶段

先通过静态清单找到自己安装的 QQ/NapCat 启动入口、日志目录和二维码路径。人工确认进程属于目标安装，再在该安装的 QQ/NapCat 界面查看当前登录阶段。需要登录时，在界面显式请求刷新二维码，确认显示的是本轮新生成且尚未过期的二维码，再由账户持有人扫码。不要把历史图片、路径存在或端口可达当作登录成功，不在诊断摘要、共享截图或报告中传播二维码内容。

完成登录后，在 NapCat 自身界面确认当前账号和 OneBot 配置。需要人工查日志时，仅在本地打开对应时间段，以诊断中的 echo 关联请求，留意日志可能包含群内容和凭据。若端口不通，先核对本地界面中的监听端口与清单，显式决定是否手动启动服务；预检不会代为执行。若端口已通，仍需分别确认登录、鉴权、助手 ready 和已授权的消息送达。真实模型、搜索与群消息探测是独立操作，需要明确选择相应验收入口，不由静态预检触发。

## 验证范围

`test/maintenance.test.ts` 通过实际 CLI 子进程覆盖只读检查、在线备份、覆盖拒绝、并发发布、无效输入、临时文件清理失败，以及原生备份进行中被确定暂停时的成功写入和事后快照校验。清理失败用测试专用预加载替换 `fs.unlinkSync`，备份进度用测试专用预加载包装 `node:sqlite` 的 `backup` 进度回调，仍然调用真实原生备份。Windows 前台启动器需要用本地 OneBot 测试夹具或受控的真实运行环境单独验收，不能以本机维护测试代替。
