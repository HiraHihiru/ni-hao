# 查看私有轨迹并离线回放

## 本地只读查看

已有 capture 时，无需启动 Phoenix 即可查看安全摘要。

```powershell
node src/cli.ts trace-inspect --capture C:\private\traces\run.json
node src/cli.ts trace-inspect --capture C:\private\traces\run.json --content --entry-offset 0 --entry-limit 8 --max-output-bytes 65536
```

默认摘要仅输出允许的状态、计数、阶段耗时、安全错误码和发送诊断，不输出问题、提示词、历史、资料、URL、答案或任意旧 observation。发送诊断包含固定原因、有效数值 retcode 和经验证的本地 action echo。echo 可与 OneBot/NapCat 日志关联，但不能据此断言 QQ 侧故障原因。语义结果、送达确定性和账本状态分开显示。

`--content` 显式显示私有内容。entries 与 observations 共用 offset 分页，默认每页 8 项，最多 32 项；问题、前后会话和 outcome 附于各页。`nextEntryOffset` 同时适用于两类记录，以较长者为准。字符串最多保留 4096 个 UTF-16 单元，集合最多 64 项，嵌套最多 10 层，输出有截断计数和条目索引。默认总输出 64 KiB，硬上限 256 KiB，最小预算 2048 字节，包含末尾换行。超出预算时移除内容页并标记 `outputTruncated`，保留当前 offset，操作者应减少 entry-limit 或提高预算。分页和截断后的输出不代表完整 capture 已展示。

两个读取入口都验证既有 2 MiB 上限、schema 和 checksum。`trace-inspect` 允许旧源码摘要，但标记 sourceCompatibility=mismatched 和 replayEligible=false。匹配源码仍只表示可以尝试严格回放，不证明回放成功；`replayValidation=not-executed` 明确区分这一点。`trace-replay` 保持源码严格匹配、完整性、依赖记录和会话/账本检查。旧发送结果没有 diagnostic 时仍可查看和回放，不推测历史原因。

查看命令只接收绝对本地 capture 文件与查看选项，拒绝数据库、远程 URL 和采集参数。它忽略环境中的 `QQBOT_TRACE_*`，不配置 exporter，不读取生产数据库，不调用模型、搜索、QQ 或 Phoenix。

轨迹默认关闭。启用后，Phoenix 查看原始执行，`trace-replay` 在独立临时数据库中重放应用控制流并比较结果。它不重新调用模型、搜索或 QQ，也不向 Phoenix 上传回放结果。

新轨迹使用 schema 11，Agent 调用输入包含本轮公开联网权限 `toolPolicy.publicWeb`，捕获当前回复解释引用和补充服务固定失败详情，另存回合开始时间、发送确认时间与本范围的有界记忆前后状态。回放恢复临时偏好、收到的问题、确认回复、时间线游标、浏览状态、操作回执与请求顺序，执行实际变更后比较最终状态。记忆快照最多保存 200 条时间线记录、200 个游标、2000 条请求身份、2000 条操作回执和 1000000 个序列化字符，超限时只允许查看。完整文件仍受原有 2 MiB 上限约束。schema 1、2、3、4、5、6、7、8、9、10 只读查看，严格回放仅接受源码摘要匹配的 schema 11。快照可能包含后来已遗忘的偏好，独立轨迹不随活动数据库删除而改写，保留策略见[记忆文档](memory.md)。

## 启动本机 Phoenix

下面的 Bash 命令适用于已有 Python 和 venv 的 WSL。工作目录放在仓库外。

```bash
python3 -m venv "$HOME/.local/share/qqbot-trace/venv"
"$HOME/.local/share/qqbot-trace/venv/bin/pip" install arize-phoenix==21.0.0
mkdir -p "$HOME/.local/share/qqbot-trace/data"
PHOENIX_HOST=127.0.0.1 \
PHOENIX_PORT=16006 \
PHOENIX_GRPC_PORT=14317 \
PHOENIX_WORKING_DIR="$HOME/.local/share/qqbot-trace/data" \
PHOENIX_TELEMETRY_ENABLED=false \
PHOENIX_DISABLE_AGENT_ASSISTANT=true \
PHOENIX_ENABLE_MCP_SERVER=false \
"$HOME/.local/share/qqbot-trace/venv/bin/phoenix" serve
```

打开 [本机 Phoenix](http://127.0.0.1:16006)，进入 `qqbot-private` 项目。应用向同一服务的 `/v1/traces` 发送 OTLP protobuf。不要把这个服务绑定到 `0.0.0.0`，也不要公开转发端口。

## 先用合成消息生成轨迹

使用已有的独立测试数据库和合成事件文件，从应用根目录运行。

```powershell
$captureDir = Join-Path $env:LOCALAPPDATA 'qqbot-private-traces'
node src/cli.ts replay --db C:\scratch\qqbot-test.sqlite --group 101 --self 42 --event C:\scratch\mention.json --agent-demo --capture-dir $captureDir --trace-endpoint http://127.0.0.1:16006/v1/traces
```

输出仍是原来的处理结果。`$captureDir` 中新增以 `runId` 命名的 JSON 文件。Phoenix 中出现 `qqbot.turn`，包含排队、检索、模型和发送子节点。合成模型没有真实 token 用量。

`run` 和原有 `replay` 都支持这两个参数，必须同时给出。采集目录必须是绝对本地路径，拒绝 UNC 路径。端点只接受带显式端口的 `http://127.0.0.1:<port>/v1/traces` 或 `http://[::1]:<port>/v1/traces`，拒绝用户名、密码、查询参数和重定向。应用不读取 `OTEL_*` 或 `PHOENIX_*` 来选择导出地址或鉴权。

需要让既有运维启动器继承配置时，在仓库外 `config.ps1` 中显式设置这一对变量，再按原有流程启动。

```powershell
$env:QQBOT_TRACE_CAPTURE_DIR = Join-Path $env:LOCALAPPDATA 'qqbot-private-traces'
$env:QQBOT_TRACE_ENDPOINT = 'http://127.0.0.1:16006/v1/traces'
```

显式命令行参数作为一对覆盖环境变量，不混用两种来源。`doctor`、导入、`diagnose`、`model-check` 和 `trace-replay` 不因环境变量开启采集。停用时，从仓库外配置移除这两个变量，并在下次正常启动时生效。采集配置不会修改正在运行的实例。

## 定位问题

缓存读写用量独立保存在消息对应的 `model_usage` 中，关闭完整内容采集时仍可通过 `diagnose` 的 `modelUsage` 查看。缺失字段不代表零，供应商未返回 usage 的请求不能据此推算费用。缓存统计和 schema 11 捕获的规则见[提示词缓存复用](prompt-caching.md)。旧 schema 1、2、3、4、5、6、7、8、9、10 仅可查看。

在 Phoenix 按 `qqbot.run_id` 关联本机 JSON。根节点的 `qqbot.semantic` 表示回答、聊天、澄清、不知道或失败。`qqbot.delivery` 单独表示确认送达、失败、不确定或未尝试。`qqbot.ledger` 是最终账本状态。故障通知确认送达时，可能同时出现 `semantic=failed` 和 `delivery=confirmed`。

`qqbot.reason` 区分正常结束、公开查询边界、引用不通过、步数预算、服务缺失、模型错误、检索错误、补充错误、取消、超时和中断。`qqbot.provenance` 区分新消息与恢复处理。排队节点只覆盖等待前一条同会话消息的时间。

根节点的 OTel status 在语义失败、处理失败或送达不确定时为 `ERROR`，其他已结束结果为 `OK`。正常回答“不知道”也是 `OK`。发送子节点独立标记传输状态，因此已送达的故障通知可以同时具有根节点 `ERROR` 和发送节点 `OK`。这些状态不含异常文字。

模型节点显示实际构造的 system 和 prompt，以及模型返回文本。原生协议的提示词包含当前回合实际 assistant/tool 消息。检索、指定 URL 读取和补充记录显示输入及返回证据。发送节点显示最终渲染文本和传输确认结果。根节点附带实际使用的证据 ID。真实 SDK 模型叶节点保存已知的输入、输出 token，应用控制循环不重复计数。缺失用量保持缺失，不能解释为零。

## 重放一个已完成回合

```powershell
node src/cli.ts trace-replay --capture C:\private\qqbot-traces\<runId>.json
```

这个命令只接受 `--capture`。它不接受数据库路径，始终自行创建临时 SQLite，恢复当时实际可见的短会话，再注入记录的检索、模型动作、URL 读取、公开补充和传输结果。它恢复公开模型信息以重建应用上下文，检查每个调用的输入与顺序、完整消费、最终发送文本、语义与送达结果、账本和会话状态。严格回放证明应用控制流一致，不重放供应商原生协议；工具消息配对由协议测试单独检查。成功输出 `status=matched`、新 `runId`、`replayOf` 和检查项目。临时数据库在成功或失败后清理。

回放要求 schema 版本、文件校验和以及源码与依赖锁文件摘要一致。校验和不是签名，不证明文件来自可信操作者。源码或依赖变化后，不提供跨版本回放。

正常完成、模型失败通知，以及已记录的发送失败、不确定或抛错均可回放。取消、超时、未结束依赖、采集超限、恢复时缺少原始账本状态，或发送确认后的未记录持久化故障，只能查看。文件中的 `replayReason` 给出拒绝原因，不推测取消调度或伪造恢复历史。

## 私有内容与容量

完整内容模式保存真实问题、短会话、提示词、模型文本、证据和回复。这些内容本身可能包含敏感信息。配置密钥、鉴权头、供应商请求对象、provider metadata、原始异常文字和 SDK 异常事件不进入采集或导出。不要把采集目录、Phoenix 数据目录或 `.tmp` 文件提交到 Git。

每回合 JSON 上限为 2 MiB，调用与观察合计最多 128 条，同时最多采集 8 个回合。Phoenix 导出队列最多 128 个 span，单项内容有大小上限。超限会标记采集不完整；并发采集超额会输出固定状态，消息仍按原流程处理。没有自动删除旧轨迹或保留期限清理。磁盘写入失败和导出失败只影响观察，不改变原来的回答或账本。退出时最多等待约 1.4 秒并关闭自有导出连接，未导出的轨迹可能丢失。

文件权限使用本地系统默认机制，未审计映射盘、符号链接目的地、目录 ACL 或磁盘加密。本机回环限制不等于内容加密。由操作者选择受保护的本地目录，并自行管理留存。

离线验证入口见[轨迹验证地图](../.agents/skills/verify-qqbot/features/tracing.md)。真实模型质量、搜索服务和真实 QQ 送达仍分别验收。
