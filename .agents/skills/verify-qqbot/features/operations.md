# 启动与数据库维护

管理员通过前台启动器加载仓库外配置，并用维护 CLI 检查或备份知识库。

## Sub-features

- inspect 和 verify 只读检查应用表结构、完整性与计数。
- backup 使用 SQLite 原生接口生成一致快照，拒绝覆盖已有目标。
- 并发发布仅一个成功，临时文件清理失败必须明确报告。
- Windows 前台启动器保留真实 ready 输出、退出码和带时间戳的单次日志。
- diagnose 只读区分 PID、连接、心跳和单条消息账本及阶段；旧版本没有阶段记录时不编造诊断。
- 有效 SQLite 尚无 `messages` 表时，diagnose 返回 `runtimeStatus=schema-incomplete`，不推断运行实例或创建表。错误的现有账本结构、损坏数据库和读取权限错误仍报告失败。
- `ops.ps1` 通过仓库外无密钥部署清单提供 status、start、stop、restart 和 check-model。只管理本工具启动、receipt 与运行快照均匹配的实例。
- `services-preflight --inventory` 只读检查独立静态清单的路径存在性和回环 TCP，不执行 launcher、不读取配置或二维码内容。`test/retro-diagnostics.test.ts` 驱动真实 CLI，覆盖 scratch 路径、无协议数据的回环连接、清单字节不变、隐私、严格字段拒绝和 required 缺项。它不证明 QQ 登录、模型或送达。
- `diagnose` 即使 capture 关闭也可返回 safe sendDiagnostic。损坏的 metadata 只丢弃详情；旧库只读不迁移。实际 CLI 测试确认 uncertain 和 duplicate 不触发重发。
- `modelProgress` 只返回请求数值里程碑、供应商和固定结束原因。`test/model-progress.test.ts` 覆盖首事件、有效 delta、终止与关闭、绝对期限、无进展期限和取消；`test/model-usage.test.ts` 检查默认关闭 capture 时的独立持久化与只读诊断。`test/history-read.test.ts` 检查三个环境期限均只接受 1 至 120000 的整数，`OPENAI_STRUCTURED_OUTPUT` 仅接受 schema 或 prompt。`QQBOT_MODEL_TOOL_MODE` 仅接受 native 或 json，CLI 默认为 native。测试使用合成响应，不证明真实供应商延迟。
- `diagnose` 在关闭完整采集时仍可读取 `modelUsage`。供应商未返回的缓存字段保持缺失，见[提示词缓存复用](prompt-caching.md)。

## How to get to it (user POV)

管理员运行 `node src/ops/maintenance.ts --help` 查看维护入口。启动命令和参数见应用 `docs/operations.md`。配置、数据、日志与备份均位于仓库外。

## Driving it with verify-qqbot

运行根目录 helper 的 `run`，检查 tests 日志中的 `test/maintenance.test.ts` 维护场景。测试使用真实 CLI 和 SQLite，覆盖活动 WAL、已有目标、并发发布、无效输入及清理错误；进度夹具仍调用原生备份，并确定性证明备份进行中有成功写入。

Windows 上默认 helper 自动驱动真实 PowerShell 启动器，使用独立空数据库、合成群范围和随机回环端口的 OneBot 夹具。`launcher.json` 应为 VERIFIED_LOCAL_LAUNCHER，显示一次鉴权连接、connected、ready、自有树退出及运行锁已释放；`windows-launcher.log` 在 scratch 清理后保留。配置显式使用 commandcode 模式和非空合成 key，使 with-pi 跳过 WSL 读取；不发送群消息、不调用模型、不读取个人 API 凭据。其他系统返回 VERIFIED_UNREACHABLE，前提为 Windows PowerShell 与进程树终止能力。

上述夹具不是 NapCat。真实启动验收另需操作者授权的本机配置、可用 NapCat/OneBot、所选模型的有效配置和独占数据库。不得为了补验收打断正在使用的群助手。

helper 的 diagnose-readonly 检查没有记录的消息返回 not-recorded，账本不变。test/diagnostics.test.ts 另行检查真实持久化 WAL、快照和消息阶段、只读数据库字节、路径别名、备份副本、旧数据库和恢复期间的 starting 顺序。WAL 使用合成存储身份，不以真实 OS 身份成功作为前提；diagnose 仍可能观察 OS，但该结果不决定这些持久化断言。纯 classifyRuntime 表覆盖过期和未来心跳、停止、身份缺失或探测失败、PID 替换和复制库优先级。

`test/process-observation.test.ts` 在全新 Node 子进程中预加载窄范围身份命令替身，覆盖超时及部分数字输出、ENOENT、非零退出、异常输出、信号、溢出和抛错。每例确认 hook 已命中及安全字段不泄漏 secret marker。`test/process-identity.test.ts` 独立要求真实 Windows 或 Linux 的自身稳定身份、自有活跃子进程和回收后 missing。Windows 精确对比独立持有的 GetProcessTimes 句柄创建时间和 ops 相同的 UTC ticks；Linux 对比 procfs。diagnostics 的单独真实接线测试要求 observed-live。支持的系统探测失败直接失败，不跳过或重试。

`test/verify-failure-evidence.test.ts` 对真实 helper 注入失败 tests 子进程，确认失败消息同时指向已保留的 stdout 与 stderr，后续阶段未执行且 scratch 已清理。

`test/model-failures-cli.test.ts` 通过实际 `replay` 和 `diagnose` CLI 注入冲突 JSON、空模型输出和 HTTP429，检查格式错误的有界恢复、请求失败的安全状态码以及不误报检索故障。`test/model-failures.test.ts` 检查安全详情的持久化、只读旧库兼容与恶意异常字段不会进入诊断。`test/conversation.test.ts` 检查故障通知确认后，原候选、历史和会话期限保持不变，随后序号仍可接续。

旧轨迹没有 `failure` 时，不能推断历史异常的具体原因。合成故障只证明分类、恢复和诊断链路，不证明真实供应商或模型质量已经恢复。

Windows 上 `test/ops.test.ts` 通过真实 PowerShell 启动器和本机 OneBot 夹具验证只读 status 不执行配置、不创建业务数据，start 幂等、restart 更换实例、错误 receipt 不停止真实实例或 decoy，以及失败启动和配置超时的自有进程清理。测试还验证 check-model 的成功和 HTTP429 安全 JSON，单次调用不重试。startup nonce、进程创建身份与持有的原生句柄共同约束停止对象；现有生产实例没有本工具的 receipt 时不能被收养。其他平台明确跳过 Windows 运维测试，不声称已执行。

`test/ops-startup.test.ts` 通过测试专用预加载在原生可写 SQLite 首次建表前暂停。真实 PowerShell `start` 等待期间，status 和 diagnose 返回 schema-incomplete，且没有 receipt。释放暂停后必须就绪并匹配归属，停止后运行锁可重新获取；持续暂停必须触发原有超时并清理自有进程。预先存在的空库、无关表、错误账本结构和损坏文件均在执行配置前被拒绝，数据库字节保持不变。原有 messages-only 旧库只读兼容仍由 diagnostics 测试覆盖。

释放暂停用例同时覆盖长路径和 Windows 原生 8dot3 别名，核对路径写法不同但文件系统身份相同；等待 marker 时若启动提前结束，会在清理前输出有界的合成启动结果与日志尾部，并通过真实合成启动失败验证该诊断。

## Gotchas

- 备份成功不等于生产恢复完成。恢复演练使用独立目标，不覆盖运行库。
- 备份发布后清理失败会返回非零，并保留已发布快照及明确路径；不能将这种情况描述为没有生成备份。
- 启动器有意合并子进程 stdout 和 stderr，保留退出码。它不提供服务、计划任务、自动重启或开机自启。
- ops 的 status、ready 和配置存在不代表 QQ 在线或模型健康。check-model 调用实际配置模型并消耗一次额度，默认离线套件只使用合成模型边界。Windows stop 为受归属约束的强制终止，发送不明仍按现有账本恢复规则处理，不自动重发。

停止状态由真实 PowerShell 的 start/stop/restart 检查和独立 SQLite 回归（`test/ops-runtime.test.ts`）共同验证。核对停止后的 lifecycle、相同实例的身份、PID 复用后的诊断，以及租约被占用、快照被替换时不写入。配置失败与超时场景使用独立数据库，不能依赖旧 PID 尚未复用。

公开补充故障使用独立的 `failure.kind=supplement`，保留实际 `phase=search|page` 与固定错误码，不复用模型超时分类。`test/supplement-failure.test.ts` 检查错误码保留和原始异常不泄漏；`test/followup-runtime.test.ts` 与实际 CLI 回归检查持续查询拒绝记为通知而非可搜索回答。旧记录没有细分字段时不补推搜索接口、DNS、网页读取或反爬原因。
