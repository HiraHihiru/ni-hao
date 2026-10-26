---
name: verify-qqbot
description: Verify apps/qqbot through its real import and replay CLI, existing behavior tests, and local OneBot socket fixtures. Use after qqbot changes or when asked to prove its behavior, retain evidence, or check cleanup. Distinguish offline proof from live QQ and search acceptance.
---

# Verify qqbot

本技能随群知识助手应用仓库维护。先读 [功能地图](features/README.md)，报告实际覆盖的入口。默认执行离线验证，不连接用户的 QQ、ChatGPT、CommandCode 或 Tavily 账户。

## Launch

需要 Node.js 24 和应用已有依赖。从应用仓库根目录执行下面命令。脚本通过自身路径定位应用，使用独立的临时数据库，不使用生产数据目录。

```powershell
node .agents/skills/verify-qqbot/scripts/verify.mjs doctor
node .agents/skills/verify-qqbot/scripts/verify.mjs run
```

依赖缺失时，在应用仓库根目录执行 `npm ci --ignore-scripts`，然后重新运行 doctor。安装依赖可能访问 npm，不属于应用离线取证阶段。

`run` 完整执行启动检查、类型检查、现有测试、现有 `scripts/verify-cli.mjs`、实际 CLI 场景和清理。临时目录最初为空，实际 `import` 命令创建数据库结构并导入合成资料。导入成功、只读查询发现资料和分块，并且消息回放产生有来源的回答，才构成可用性证明。

这是短时 CLI，没有需要保留的应用服务。协议测试自行创建并关闭随机端口的 `127.0.0.1` WebSocket 服务。Windows 上还会短时启动真实 PowerShell 启动器，连接本轮回环夹具后停止其自有进程树。每个运行拥有独立 scratch、证据目录和数据库。不要对同一个证据目录或用户正在运行的数据库进行并发驱动。

## Doctor

`node .agents/skills/verify-qqbot/scripts/verify.mjs doctor` 是只读检查。要求输出 `READY_FOR_OFFLINE_DRIVE`，应用名称正确、Node 版本满足要求、依赖和验证入口存在、CLI doctor 成功，并记录 Git 提交、dirty 状态与实际源码摘要。

检查在清除服务凭据和 `QQBOT_MODEL_*` 选择变量的子进程中运行，因此配置标志为 false 是预期结果。它不读取个人 ChatGPT 登录存储，也不证明真实账号已登录、模型可调用或 Tavily 可用。每个独立命令执行前重新检查 doctor；非零退出后再次记录 doctor，失败后在新的 scratch 重跑。

## Drive

主入口为 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`。输出 JSON 给出本轮唯一 `evidence` 路径和 `VERIFIED_OFFLINE` 或 `FAILED`。

驱动复用应用的 TypeScript 检查、全部 `test/*.test.ts` 和 `scripts/verify-cli.mjs`，包括 ChatGPT Responses 的合成 SSE 和邻接列表检索回归。额外从真实 CLI 驱动 Markdown 导入、空文档与非法格式拒绝、@ 提问回放、进程重启后的去重、其他群隔离、同源资料更新和精选问答导入。Windows 上使用合成配置启动真实前台启动器，确认鉴权、connected、ready 和带日期日志，随后终止自有树并重新取得运行锁。实际参数、stdout、stderr、退出码和每条命令的健康检查记录在 `manifest.json` 和编号日志中。副作用通过第二个只读 SQLite 视图确认，不通过内部写入函数伪造状态。

`run` 还在独立数据库上驱动 model-check 的合成代表问题、错误群失败与 diagnose 的只读查询，确认这些命令不创建消息账本记录。model-acceptance.json 和 diagnosis.json 保留结果。真实模型验收需要另行加载个人配置执行 model-check，不属于默认离线运行。

功能地图中的真实联网和真实 NapCat 入口有独立前提。默认运行只执行它们的边界测试和本地协议替身，`features.json` 必须保留未驱动的 live 入口。不能把这些入口替换为 demo 后宣告整张地图通过。

## Evidence

证据默认保存在应用仓库根目录 `outputs/qqbot-verification/` 下的唯一运行目录。兼容入口可通过 `QQBOT_VERIFY_PROOF_ROOT` 保留原技能包的证据位置。读取以下文件再报告结果。

- `doctor.json`、`doctor-after.json` 和 `manifest.json` 记录应用、版本、命令、PID、退出码及运行身份。运行前后的源码摘要必须相同，避免只用提交号代表尚未提交的修改。
- 编号 `*.stdout.txt` 与 `*.stderr.txt` 保留操作和结果。`inputs/` 保存本轮合成输入。
- `database-seeded.json` 与 `database-after.json` 证明资料、更新后的正文和消息状态实际持久化。
- `network.jsonl`、`network-summary.json` 和独立 canary 日志证明监测入口已启用。CLI 场景禁止 Node TCP 与 fetch 调用，测试套件只允许本机回环连接。canary 的预期拒绝与应用实际流量分开记录。
- `refs-before.txt`、`refs-after.txt` 及工作区快照证明验证没有修改应用 Git refs 或工作区。
- `features.json`、`cleanup.json` 与 `result.json` 区分入口覆盖、清理结果和最终范围。
- Windows 的 `launcher.json` 与 `windows-launcher.log` 保留启动器夹具结果和日志；其他操作系统明确返回 `VERIFIED_UNREACHABLE` 并记录 Windows 前提。

网络检查覆盖 Node TCP 与 fetch 入口，不是系统级抓包，也不保证检测任意外部程序的网络行为。个人凭据不进入验证子进程，报告不记录环境变量值。启动器夹具使用明确标注的合成 OneBot token 和非空合成模型 key，使 with-pi 跳过 WSL 凭据读取；夹具不发送消息，也不调用模型。

CLI 使用真实导入、数据库和消息解析。demo 只替代生产边界的模型与 QQ 传输。联网测试的假服务和本地 WebSocket 都必须按替身范围报告。只看退出码、只跑类型检查或只看 `doctor`，都不能代替完整行为证明。

## Cleanup

`run` 在成功和失败后都清理自有临时状态，保留证据。子进程超时或中断时仅停止本轮启动的进程树，不按名称结束 Node、QQ 或 NapCat。

清理只接受带有匹配运行身份的 `verify-qqbot-` 临时目录。删除前检查真实绝对路径、临时目录归属和证据目录分离。证据目录本身不删除。

需要复查清理时，在 PowerShell 中使用本次命令返回的路径。

```powershell
$proof = node .agents/skills/verify-qqbot/scripts/verify.mjs run | ConvertFrom-Json
node .agents/skills/verify-qqbot/scripts/verify.mjs cleanup $proof.evidence
Test-Path (Join-Path $proof.evidence 'result.json')
```

最后一条必须为 true。失败运行先保留 `failure.json` 和退出日志，再修复和重新创建一轮验证。若宿主被强制杀死，manifest 仍显示活动 PID，先检查并停止该次启动的具体进程；cleanup 会拒绝直接处理仍标记为活动的运行。

## Helpers

- `scripts/verify.mjs` 通过上述 `node` 命令执行。支持 `doctor`、`run`、`cleanup`，不依赖当前工作目录。
- `scripts/network-guard.mjs` 由 helper 通过 Node `--import` 加载。它拦截网络入口，允许策略与日志位置由本轮 helper 设置，不独立启动服务。
- `scripts/launcher-fixture.mjs` 由 `run` 自动调用，接收同一轮拥有的 scratch 与 evidence 路径；它不作为使用个人配置的启动入口。

应用命令、路径或可见行为变化后，用 `$maintain-verification-skill` 更新本技能与功能地图，再重新执行受影响的用户路径。
