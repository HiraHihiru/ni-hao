---
name: verify-qqbot
description: Verify apps/qqbot through its real import and replay CLI, existing behavior tests, and local OneBot socket fixtures. Use after qqbot changes or when asked to prove its behavior, retain evidence, or check cleanup. Distinguish offline proof from live QQ and search acceptance.
---

# Verify qqbot

Agent 事实回答新增必需的任务选择确认请求，占用原八步预算并共享 120 秒回合期限，不重试确认。离线 Demo 和夹具显式返回合成 ready。`test/task-resolution.test.ts`、`test/model-task-resolution.test.ts` 与 capture、静态 eval、Scenario 贯穿测试检查实际确认调用和失败。CommandCode 外部服务没有在本轮实测，保留独立外部验收范围。

本技能随群知识助手应用仓库维护。先读 [功能地图](features/README.md)，报告实际覆盖的入口。默认执行离线验证，不连接用户的 QQ、OpenAI、CommandCode 或 Tavily 账户。

## Launch

需要 Node.js 24 和应用已有依赖。从应用仓库根目录执行下面命令。脚本通过自身路径定位应用，使用独立的临时数据库，不使用生产数据目录。

```powershell
node .agents/skills/verify-qqbot/scripts/preflight.mjs --scope core
node .agents/skills/verify-qqbot/scripts/verify.mjs doctor
node .agents/skills/verify-qqbot/scripts/verify.mjs run
node .agents/skills/verify-qqbot/scripts/web-case.mjs
node .agents/skills/verify-qqbot/scripts/web-case.mjs --live
```

依赖缺失时，在应用仓库根目录执行 `npm ci --ignore-scripts`，然后重新运行 doctor。安装依赖可能访问 npm，不属于应用离线取证阶段。

完整行为套件有 12 分钟（720000 毫秒）的子命令上限，CI `verify` 作业为 18 分钟，`scenario` 作业为 8 分钟，给导入、回放与清理保留时间。这不改变产品请求期限。

`run` 完整执行启动检查、类型检查、现有测试、实际 CLI 场景和清理。`scripts/verify-cli.mjs` 由 `test/cli.test.ts` 执行一次，完整驱动不再额外重复调用。临时目录最初为空，实际 `import` 命令创建数据库结构并导入合成资料。导入成功、只读查询发现资料和分块，并且消息回放产生有来源的回答，才构成可用性证明。

Windows 行为套件同时通过真实 PowerShell 和回环 OneBot 驱动手动 ops 入口，核对实例归属、拒绝错误停止、启停和重启、配置超时清理，以及 check-model 安全报告。详见[运维功能地图](features/operations.md)。该入口不运行用户部署或真实 QQ 服务。

`web-case.mjs` 默认离线用例不读取个人凭据，也不需要真实网络；`--live` 是单独的真实模型与 Tavily 联调入口，不属于 `run`。

这是短时 CLI，没有需要保留的应用服务。协议测试自行创建并关闭随机端口的 `127.0.0.1` WebSocket 服务。Windows 上还会短时启动真实 PowerShell 启动器，连接本轮回环夹具后停止其自有进程树。每个运行拥有独立 scratch、证据目录和数据库。不要对同一个证据目录或用户正在运行的数据库进行并发驱动。

## Doctor

`node .agents/skills/verify-qqbot/scripts/verify.mjs doctor` 是只读检查。要求输出 `READY_FOR_OFFLINE_DRIVE`，应用名称正确、Node 版本满足要求、依赖和验证入口存在、CLI doctor 成功，并记录 Git 提交、dirty 状态与实际源码摘要。

检查在清除服务凭据、`OPENAI_*`、`QQBOT_MODEL_*` 选择变量的子进程中运行，因此配置标志为 false 是预期结果。它不读取外部 API 凭据，也不证明模型可调用或 Tavily 可用。每个独立命令执行前重新检查 doctor；非零退出后再次记录 doctor，失败后在新的 scratch 重跑。

## Drive

主入口为 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`。输出 JSON 给出本轮唯一 `evidence` 路径和 `VERIFIED_OFFLINE` 或 `FAILED`。

先执行 `npm run verify:fast` 可单独检查引用、追问、搜索错误和原生协议回归。该入口从自身位置定位应用，可用绝对脚本路径从其他目录运行；它清除服务凭据和继承的测试上下文，禁止外部网络。完整 `run` 在长行为套件前也执行此入口，失败立即停止；它不替代完整套件或真实模型验收。

每个子命令向 stderr 写入 verification-progress JSON 行，phase 为 start、running 或 finish。执行中每五秒的 running 只包含阶段、耗时、两路总字节数和最后输出距今时间，不转发输出正文，也不推断测试通过数量。finish 带阶段耗时 durationMs、退出码和 passed 或 failed；预期拒绝的非零退出码也可为 passed。stdout 仍只有最终结果 JSON。

编号 stdout/stderr 证据文件在子进程退出前即可读取，保留当前有界尾部，最终与捕获结果一致。先按进度找到阶段，再按需读取其日志，避免反复读取整个 manifest。字节数增长只表示有输出，不表示用例通过；安静阶段也不能仅凭输出时间判定卡死。阶段耗时保存在 manifest 的命令记录中。

驱动复用应用的 TypeScript 检查和全部 `test/*.test.ts`，其中包含 CLI 检查脚本、OpenAI Responses 的合成 SSE 和邻接列表检索回归。额外从真实 CLI 驱动 Markdown 导入、空文档与非法格式拒绝、@ 提问回放、进程重启后的去重、其他群隔离、同源资料更新和精选问答导入。Windows 上使用合成配置启动真实前台启动器，确认鉴权、connected、ready 和带日期日志，随后终止自有树并重新取得运行锁。实际参数、stdout、stderr、退出码和每条命令的健康检查记录在 `manifest.json` 和编号日志中。副作用通过第二个只读 SQLite 视图确认，不通过内部写入函数伪造状态。

`run` 还在独立数据库上驱动 model-check 的合成代表问题、错误群失败与 diagnose 的只读查询，确认这些命令不创建消息账本记录。model-acceptance.json 和 diagnosis.json 保留结果。真实模型验收需要另行加载个人配置执行 model-check，不属于默认离线运行。

`run` 同时执行 `scripts/web-case.mjs` 的公开代表用例。默认离线用例在全新 SQLite 与事件上使用空知识库，驱动真实 `Assistant` 的应用控制工具循环和 `PublicSupplement → TavilySearch → PublicHttpFetcher.forTesting` 链路；合成 Agent 依次选择本地检索、提出公开查询并基于抓取证据回答。假 DNS、Tavily JSON 和网页仍经过生产正文提取、6000 字符摘录与引用渲染。记录每个 Agent 动作、实际补充查询和回答模型调用；捕获传输只记录回复并返回确认。最终核对搜索 POST 查询词、实际页面 GET、回答调用已见过的网页证据、必需回答词、HTTPS 来源、预算和 `sent` 账本。该用例验证应用循环与工具执行边界，不验证真实模型选择质量。

默认 `run` 也执行 `cache-case-offline`，在禁止联网的子进程中通过真实 Assistant 驱动两轮有来源的问答并比较请求前缀。`cache-case.json` 保存证据。`features.json` 单列供应商缓存对照未执行。复跑方法、生命周期测试和真实服务前提见[提示词缓存功能地图](features/prompt-caching.md)。

行为套件同时执行 `followup-cli`、`followup-runtime`、`citation-boundary`、`supplement-failure`、`answer-delivery`、`tool-failure-notice`、`deepseek-official` 与 `eval-*` 回归，检查引用格式修正、本地优先与内部制度空检边界、友好错误提示、本人短会话解释、公开查询去重以及评估套件与规则守卫。`run` 另执行只读断网的 `eval-check`（`node eval/check.ts`）校验全部静态评测集结构；独立的 `npm run test:scenario` 与真实模型评测见[静态评估功能地图](features/eval.md)。新的 capture 使用 schema 11，旧 1–10 仅可查看。`features.json` 单列这些功能回归与尚未进行的真实对话质量验收。

## Captured web QA

`run` 的 synthetic-agent-replay 使用 `--agent-demo` 驱动合成 Agent，核对本地回答与账本；各 Agent 分支的测试范围见[回放功能地图](features/replay.md#agent-行为与证明范围)。离线 web-case 使用 `act()` 合成 Agent 经应用循环完成本地空检索、公开搜索和引用回答，同时保留可供传统调用路径使用的 `answer()`，并验证完整假搜索网络链路。

默认命令执行一个代表性公开用例，不访问真实服务：

```powershell
node .agents/skills/verify-qqbot/scripts/web-case.mjs --case .agents/skills/verify-qqbot/cases/web-primary.json
```

用例格式为版本化 JSON：`schemaVersion`、`question`、`requiredAnswerTerms`，以及与真实来源预期分离的 `fixture` 和 `live`。`fixture.sources` 提供 1 到 3 个 HTTPS URL 和相对用例文件的 HTML 文件；`live.minimumCitedSources` 约束显式真实回放。用例最大 32 KiB，夹具合计最大 512 KiB（这是用例格式上限，不是生产网页读取上限）。用例与夹具先按真实路径和大小校验；夹具必须仍位于用例目录内且为普通文件，链接不能绕过边界。无效或超限输入不复制进证据。HTML 只作为假网络响应，不直接构造 Evidence。

`--live` 只接受一个用例，使用全新自有数据库和事件执行一次实际 `src/cli.ts replay`，不加 `--demo`，保留 CLI 的捕获式 QQ 传输。它保留模型与搜索 provider 环境，清除所有 `ONEBOT_*` 与 `QQBOT_TRACE_*`，不构造 OneBot 客户端、不运行 `run` 命令、不额外抓取引用页面、不自动重试。验证用例声明的必需概念词（公开代表用例为 `最小权限`）和至少一个实际引用的公开 HTTPS 来源，不要求固定夹具措辞或 URL。

真实 `--live` 需要仓库外配置的 OpenAI 或显式选择的 CommandCode，以及 Tavily 前提。没有这些前提时报告阻塞，不能用离线夹具结果替代。

功能地图中的真实联网和真实 NapCat 入口有独立前提。默认运行只执行它们的边界测试和本地协议替身，`features.json` 必须保留未驱动的 live 入口。不能把这些入口替换为 demo 后宣告整张地图通过。

离线判定不锁定搜索词措辞或模型调用数量。验收脚本上限为 8 个 Agent 模型调用、8 次搜索和 40 次页面 GET，所有请求仍须属于 Tavily 搜索或当前用例允许的网页。补充器收到 Agent 提议的查询和回合取消信号。最终回答只能引用该调用已见过、且实际抓取的网页证据。替代轨迹、缺证据、越界请求、超预算和重复发送由 `test/verify-web-case.test.ts` 验证。产品已实现最多八步的 Agent 应用循环；合成行为证明动作校验、循环执行与应用边界，不证明真实模型决策质量。迁移范围见 [Agent 验证说明](../../../docs/agent-verification.md)。

## Evidence

证据默认保存在应用仓库根目录 `outputs/qqbot-verification/` 下的唯一运行目录。兼容入口可通过 `QQBOT_VERIFY_PROOF_ROOT` 保留原技能包的证据位置。读取以下文件再报告结果。

- `doctor.json`、`doctor-after.json` 和 `manifest.json` 记录应用、版本、命令、PID、退出码及运行身份。运行前后的源码摘要必须相同，避免只用提交号代表尚未提交的修改。
- 失败消息同时指向编号 stdout 与 stderr；tests 的断言及 processObservation JSON 可能位于 stdout。先读两份日志再判定原因。
- 编号 `*.stdout.txt` 与 `*.stderr.txt` 保留操作和结果。每个流最多保留 256 KiB 尾部，`manifest.json` 记录总字节、保留字节与截断标记；超出上限即终止本轮自有子进程并判失败。`inputs/` 保存本轮合成输入。
- `database-seeded.json` 与 `database-after.json` 证明资料、更新后的正文和消息状态实际持久化。
- `network.jsonl`、`network-summary.json` 和独立 canary 日志证明监测入口已启用。CLI 场景禁止 Node TCP 与 fetch 调用，测试套件只允许本机回环连接。canary 的预期拒绝与应用实际流量分开记录。
- `refs-before.txt`、`refs-after.txt` 及工作区快照证明验证没有修改应用 Git refs 或工作区。
- `features.json`、`cleanup.json` 与 `result.json` 区分入口覆盖、清理结果和最终范围。
- `web-case/` 保存离线或显式 live 用例的 `report.json` 与 `capture.json`；`run` 另存 `web-case.json` 汇总。live 的 `process` 记录退出码、超时、输出溢出、信号、总字节、保留字节与截断标记。控制台与汇总只给状态、检查和证据路径，不打印完整回复或凭据；完整回复、请求与模型调用留在证据目录。
- Windows 的 `launcher.json` 与 `windows-launcher.log` 保留启动器夹具结果和日志；其他操作系统明确返回 `VERIFIED_UNREACHABLE` 并记录 Windows 前提。

网络检查覆盖 Node TCP 与 fetch 入口，不是系统级抓包，也不保证检测任意外部程序的网络行为。个人凭据不进入验证子进程，报告不记录环境变量值。启动器夹具使用明确标注的合成 OneBot token 和非空合成模型 key，使 with-pi 跳过 WSL 凭据读取；夹具不发送消息，也不调用模型。

CLI 使用真实导入、数据库和消息解析。demo 只替代生产边界的模型与 QQ 传输。联网测试的假服务和本地 WebSocket 都必须按替身范围报告。只看退出码、只跑类型检查或只看 `doctor`，都不能代替完整行为证明。

## Cleanup

`run` 在成功和失败后都清理自有临时状态，保留证据。`web-case.mjs` 同样只删除带本轮 `.owner.json` 的 `verify-web-qa-` 临时目录；失败报告与具名日志先保留。显式 live 子进程有 120 秒上限；收到 `SIGINT`/`SIGTERM`、超时或输出超限时只终止本轮启动的 PID 树，等待关闭后保留有界证据并清理 scratch。任何助手都不按名称结束 Node、QQ 或 NapCat。

清理只接受带有匹配运行身份的 `verify-qqbot-` 临时目录。删除前检查真实绝对路径、临时目录归属和证据目录分离。证据目录本身不删除。

需要复查清理时，在 PowerShell 中使用本次命令返回的路径。

```powershell
$proof = node .agents/skills/verify-qqbot/scripts/verify.mjs run | ConvertFrom-Json
node .agents/skills/verify-qqbot/scripts/verify.mjs cleanup $proof.evidence
Test-Path (Join-Path $proof.evidence 'result.json')
```

最后一条必须为 true。失败运行先保留 `failure.json` 和退出日志，再修复和重新创建一轮验证。若宿主被强制杀死，manifest 仍显示活动 PID，先检查并停止该次启动的具体进程；cleanup 会拒绝直接处理仍标记为活动的运行。

## Helpers

- `scripts/preflight.mjs --scope core|full [--routes <json>]` 在源码分工和应用驱动前检查前提。core 只因 Node、依赖或 doctor 失败而阻塞；full 另要求模型、搜索配置和公开网络、Notion、隔离 QQ 会话的路线声明。路线文件仅接受 `publicNetwork`、`notion`、`qqFixture` 三个键，值为 `present`、`missing` 或 `unknown`。这是计划声明，不是实测结果。输出始终保留 execution=NOT_RUN、changeReadiness=NOT_ASSESSED 和 externalCoverage=NOT_VERIFIED。退出码 0 表示声明范围的前提齐全，2 表示前提未齐，1 表示输入无效；不调用模型或发送群消息。
- `scripts/verify.mjs` 通过上述 `node` 命令执行。支持 `doctor`、`run`、`cleanup`，不依赖当前工作目录。
- `scripts/network-guard.mjs` 由 helper 通过 Node `--import` 加载。它拦截网络入口，允许策略与日志位置由本轮 helper 设置，不独立启动服务。
- `scripts/launcher-fixture.mjs` 由 `run` 自动调用，接收同一轮拥有的 scratch 与 evidence 路径；它不作为使用个人配置的启动入口。
- `scripts/web-case.mjs` 通过上述 `node` 命令执行，支持默认离线、显式 `--live`、`--case` 和 `--proof`；它不依赖当前工作目录。
- `scripts/child-capture.mjs` 由 `verify.mjs` 与 `web-case.mjs` 共用，按字节上限保留子进程输出，记录总量与截断，并只终止本轮拥有的进程树。

应用命令、路径或可见行为变化后，用 `$maintain-verification-skill` 更新本技能与功能地图，再重新执行受影响的用户路径。

## 维护本技能

开始维护时先声明 core 修正还是 full 外部验收，运行 preflight 后再分配源码核对。覆盖全部功能文件，但按源码归属和近期变更分组；小范围可由协调器直接阅读，不固定每文件一个代理。

分别报告变更可交付性与外部验收覆盖。变更只能在其所有受影响路径已通过后报告 changed 并开 PR；缺少无关外部前提不阻止已证明的文档、地图或工具修正。外部路径未全部实测时，明确标为 partial，并列出未执行、缺少前提或实际失败的路径。不能把 partial 写成整张地图通过，也不能通过修改文档掩盖产品回归。

受影响路径验证失败、未执行或无法安全取证时，相关修正仍为 blocked，不发布该修正。只有 core 与声明的真实外部路径均有本轮证据，才可报告 full 验收完成。默认 run 只完成离线范围，新增真实入口或改变其契约时必须另行实际驱动。

当前 shell 未加载配置，只能说明该进程未配置。沿配置文档定位已授权的仓库外配置，核对前提；未尝试时记录未驱动，不标为 verified-unreachable。只有实际尝试过入口并发现具体授权、系统或外部状态限制，才记录 verified-unreachable。另开真实服务验收时保留独立证据，默认离线 helper 继续清除凭据。

编辑在独立检出完成。Windows 中文修改优先使用 apply_patch；使用脚本时显式指定 UTF-8 文件编码，避免依赖 PowerShell 到 Python 标准输入的默认编码。编辑命令失败后先检查目标文件和 git diff，确认修改成功，再执行 git diff --check 并驱动验证。把需要的修改收敛后执行一轮完整验证；仅在后续改动、失败或未解决疑点要求时补跑。
