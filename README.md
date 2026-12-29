<div align="center">

<img src="docs/assets/logo.svg" alt="QQBot" width="84" />

# QQBot · 群知识助手

面向 QQ 群的本地优先 AI 知识助手：混合检索与来源核验，群聊长期回溯，多模态上下文。<br />
独立 Web 运维台，离线 Dreaming 沉淀，本地 MCP 接入。

[![CI](https://github.com/HiraHihiru/ni-hao/actions/workflows/ci.yml/badge.svg)](https://github.com/HiraHihiru/ni-hao/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-16A34A?style=flat-square&labelColor=F1F5F9)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-2563EB?style=flat-square&labelColor=F1F5F9)
![OneBot](https://img.shields.io/badge/OneBot-v11%20%C2%B7%20NapCat-0EA5E9?style=flat-square&labelColor=F1F5F9)
![Web UI](https://img.shields.io/badge/Web%20UI-React%2019%20%C2%B7%20Tailwind%20v4-0891B2?style=flat-square&labelColor=F1F5F9)
![MCP](https://img.shields.io/badge/MCP-11%20Tools%20%C2%B7%203%20Resources-7C3AED?style=flat-square&labelColor=F1F5F9)
[![License: MIT](https://img.shields.io/badge/License-MIT-D97706?style=flat-square&labelColor=F1F5F9)](LICENSE)

[核心能力](#核心能力) · [界面预览](#界面预览) · [快速开始](#快速开始) · [系统架构](#系统架构) · [MCP 接入](#本地-mcp-server-接入) · [校验与评测](#校验护栏与评测) · [文档导航](#文档导航)

<img src="docs/assets/admin-ops-light.png" alt="QQBot Web 运维台运行总览" width="100%" />

</div>

## 核心能力

| | |
| --- | --- |
| **本地优先的混合知识库，回答可溯源** | 支持导入 Markdown、TXT、PDF（保留页码）、DOCX、公开网页和 Notion 快照。检索基于 SQLite FTS5 分段索引，只检索状态为 `verified` 的资料。回答附带引用 ID，并与原文逐条核验。导入时可用 `--tag` 自动打标签、`--check-conflicts` 检查冲突，`link-sources` 维护来源间的关系。 |
| **群聊长期回溯与历史回忆** | `group_chat_search` 按关键词、发言人和时间回查群聊，`history_search` 回忆当前用户已确认的历史回合。两者都支持 ISO `after` / `before` 时间范围，时间类回顾用 `query=""` 按时间排序，不靠关键词猜测。群聊历史保留 1–365 天（默认 30 天），可全局开关，也可按群覆写。 |
| **两阶段公网检索** | `public_search` 只负责发现候选标题、URL 和摘录，`read_url` 再精读选中的页面（单片 8000 字符，带目录与 `find` / `focus` / `offset` 定位）。搜索源支持 Tavily 与 TinyFish 多引擎级联、多 Key 轮换和抓取兜底。 |
| **多群隔离与多模态交互** | 单实例可服务多个白名单群，各群数据互相隔离。人设、偏好、联网与群聊检索策略可按群覆写（`QQBOT_GROUP_POLICIES`）。支持识别图片（含被引用的图片）、合并转发双向收发，超长回复自动合并转发，并按需读取群文件、转发卡片和近期群图。 |
| **提示词缓存与并行只读工具** | 上下文按不可变分块（`qqbot-context-v9`）组织，使用显式缓存断点。同一步内最多并行 4 个只读工具调用，并支持自动会话压缩与 Observation Masking。供应商返回的原始 `usage` 会落库，可在运维台诊断页按调用查看缓存命中。 |
| **独立 Web 运维台（`admin-ui`）** | 独立进程，与 Bot 运行时解耦，Bot 停止或重启时运维台仍可用。5 个视图：运行总览、知识库、Dream 整理、消息诊断、系统设置。浅色优先，支持深色主题切换。双击 `启动QQBot控制台.bat` 即可启停，首次使用走 4 步网页向导，密钥经 Windows DPAPI 加密保存，可通过 Tailscale 私有远程访问。 |
| **离线 Dreaming 与匿名化群日报** | 在线只记录 4 类盲区信号：`unknown`、`web-only-fallback`、`turn-failure`、`rapid-followup`，不增加模型调用。离线阶段先脱敏再聚类，生成知识草稿和回归用例草稿，由人工经 `draft → verified` 审阅入库。可按群定时执行，并生成本地脱敏群日报，日报不会自动发到群里。 |
| **本地 MCP Server 与可观测性** | 内置 `stdio` MCP Server（11 个 Tools、3 个只读 Resources），可接入 Antigravity、Codex CLI、Claude Code 和 Cursor。支持用本地 Phoenix（OpenTelemetry）采集私有轨迹，并离线严格回放。 |
| **硬边界护栏与行为评测** | 原则是：代码管硬底线，模型管语义理解，评测管纠偏。仓库提供 `lint:boundary`、`lint:arch`、`lint:tests`、`verify`，以及 6 套题集、离线 HTTP 夹具和确定性断言组成的 `eval` 评测栈。 |

## 界面预览

<img src="docs/assets/admin-diag-light.png" alt="消息诊断：四项指标、Prompt Cache 遥测条、阶段时间线与 Trace 抽屉" width="100%" />

<p align="center"><b>消息诊断</b>：四项 KPI、Prompt Cache 遥测条、阶段时间线与脱敏 Trace 抽屉</p>

<table>
  <tr>
    <td width="50%"><img src="docs/assets/admin-kb.png" alt="知识库管理与混合检索" /></td>
    <td width="50%"><img src="docs/assets/admin-dream.png" alt="Dream 整理、按群定时策略与群聊日报" /></td>
  </tr>
  <tr>
    <td align="center"><b>知识库</b><br />知识源管理与混合检索</td>
    <td align="center"><b>Dream</b><br />审核队列、按群定时策略、群聊日报</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/admin-settings.png" alt="多模型路由与 OneBot 连接设置" /></td>
    <td width="50%"><img src="docs/assets/admin-settings-access.png" alt="联网搜索引擎、长期群聊检索与按群策略覆盖" /></td>
  </tr>
  <tr>
    <td align="center"><b>设置 · 模型与连接</b><br />多模型路由、OneBot 连接</td>
    <td align="center"><b>设置 · 联网与权限</b><br />搜索引擎、群聊检索、按群策略</td>
  </tr>
</table>

更多说明见 [Web 运维台文档](docs/admin-ui.md)。

## 快速开始

**前置要求**：Windows 与 Node.js >= 24。核心 CLI 和离线验证也可在 Linux 上运行，CI 同时覆盖 Ubuntu 与 Windows。

### 方式 1：Web 控制台（推荐，无需命令行配置）

```powershell
npm ci
```

然后双击 `启动QQBot控制台.bat`，或执行 `npm run admin`。浏览器会自动打开控制台，首次使用按 4 步网页向导完成：

1. 选择或初始化工作区目录（默认 `%LOCALAPPDATA%\QQBot\`，也可接管已有 `deployment.json`）。
2. 配置模型（内置 OpenAI、DeepSeek 和自定义 OpenAI 兼容预设，可直接测试连通性）。
3. 配置 OneBot v11 WebSocket 与群聊，也可以选择暂不接入 QQ。
4. 完成后进入控制台，导入资料并开始使用。

### 方式 2：30 秒离线体验（无需 QQ 和 API Key）

```powershell
npm ci
npm run demo      # 导入临时 Markdown，回放合成群消息，输出带章节定位的回答
npm run verify    # 完整离线验证
```

演示使用合成资料、合成模型和合成 QQ 传输，不连接真实服务。

### 方式 3：常用 CLI 命令

<details>
<summary>展开命令清单</summary>

```powershell
$db = "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite"

# 导入资料（重复导入返回 unchanged，内容变化返回 updated）
# --tag 自动打标签，--check-conflicts 检查与已有资料的冲突（import / import-pdf / import-qa / import-notion 可用）
node src/cli.ts import        --db $db --group 101 --tag --check-conflicts C:/knowledge/guide.md
node src/cli.ts import-pdf    --db $db --group 101 C:/knowledge/manual.pdf
node src/cli.ts import-notion --db $db --group 101 C:/knowledge/notion-snapshot.json

# 为已有资料补打标签（先 --dry-run 预览），并维护来源间的关系
node src/cli.ts tag-sources   --db $db --group 101 --dry-run
node src/cli.ts link-sources list --db $db --group 101

# 回放合成事件（加 --demo 使用合成模型；去掉后使用已配置的真实模型，仍不发 QQ 消息）
node src/cli.ts replay --db $db --group 101 --self 42 --event C:/knowledge/event.json --demo

# 配置自检
node src/cli.ts doctor

# Dreaming：先预览，再正式整理；用 dream-review 审阅待审项
node src/cli.ts dream        --db $db --group 101 --dry-run
node src/cli.ts dream        --db $db --group 101 --since-hours 24 --report-out C:/qqbot-ops/dream-report.md
node src/cli.ts dream-review list --db $db --group 101

# 查看本地 trace 摘要
node src/cli.ts trace-inspect --capture C:/qqbot-ops/captures/example.json
```

完整子命令还包括 `import-qa`、`import-links`、`link-sources add|remove`、`run`、`model-check`、`diagnose`、`trace-replay` 和 `services-preflight`，运行 `node src/cli.ts --help` 查看。模型、搜索和运行变量见[本地配置说明](docs/configuration.md)，连接真实 QQ 的步骤见[启动 QQ 测试群问答](docs/napcat.md)。

</details>

## 系统架构

<img src="docs/assets/architecture-light.svg" alt="QQBot 系统架构：QQ 群经 OneBot v11 / NapCat 接入 Agent 运行时，读写本地 SQLite；Web 运维台、MCP Server、Dreaming CLI 与可观测性评测为独立平面" width="100%" />

Web 运维台和 MCP Server 都是独立进程，不依赖 Bot 运行时在线。MCP Server 不连接 OneBot，也不能向群里发消息。

### Agent 单轮预算

每个回合的工具调用受 `src/knowledge/search-budget.ts` 的固定预算约束，并向模型反馈剩余次数：

| 项目 | 上限 | 项目 | 上限 |
| --- | --- | --- | --- |
| 工具循环步数 | 8 | 公网搜索 `public_search` | 3 |
| 本地检索 | 3 | 网页精读 `read_url` | 6 |
| 本地源文档精读 | 4 | 群聊检索 `group_chat_search` | 5 |
| 历史检索 `history_search` | 3 | 群文件读取 | 6 |
| 历史详情读取 | 4 | 合并转发读取 | 4 |

单次网页精读返回至多 8000 字符。本地资料达到 21 条以上且已命中至少 4 条时，检索结果会额外列出 `moreCandidates` 供模型继续精读。

## 本地 MCP Server 接入

MCP Server 启动时绑定单个数据库和群白名单，每次调用只操作一个指定群，不跨群检索。11 个 Tools 分为三组：

| 能力域 | Tools |
| --- | --- |
| 知识工作台 | `kb_search`、`kb_list_sources`、`kb_get_source`、`kb_import`、`kb_set_source_status` |
| Dreaming 审核 | `dream_list_queue`、`dream_run`、`dream_review` |
| 只读排障 | `ops_health`、`ops_diagnose_message`、`ops_trace_summary` |

3 个只读 Resources：`qqbot://catalog`、`qqbot://dream/pending`、`qqbot://ops/health`。另有两个按群读取的资源模板：`qqbot://groups/{group}/catalog` 与 `qqbot://groups/{group}/dream/pending`。

**安全红线**：不提供发送群消息的工具；不提供启停或强杀进程的能力；不提供物理删除数据库记录的工具；不暴露原始群聊记录和未脱敏的 trace 正文。加 `--readonly` 可隐藏所有写入工具。

<details>
<summary>客户端配置示例（Antigravity / Codex CLI）</summary>

先在 `apps/qqbot` 目录执行 `npm ci`，再把路径换成你本机的实际路径。

**Antigravity**（`~/.gemini/config/mcp_config.json`）：

```json
{
  "mcpServers": {
    "qqbot": {
      "command": "node",
      "args": [
        "C:\\path\\to\\repo\\apps\\qqbot\\src\\mcp\\cli.ts",
        "--manifest",
        "C:\\qqbot-ops\\deployment.json",
        "--inventory",
        "C:\\qqbot-ops\\services.json",
        "--capture-dir",
        "C:\\qqbot-ops\\captures"
      ]
    }
  }
}
```

**Codex CLI**（`~/.codex/config.toml`）：

```toml
[mcp_servers.qqbot]
command = "node"
args = [
  "C:/path/to/repo/apps/qqbot/src/mcp/cli.ts",
  "--manifest",
  "C:/qqbot-ops/deployment.json",
  "--inventory",
  "C:/qqbot-ops/services.json",
  "--capture-dir",
  "C:/qqbot-ops/captures"
]
```

完整参数、环境变量和工具说明见 [MCP 文档](docs/mcp.md)。

</details>

## 校验、护栏与评测

「离线工程验证」检查代码行为是否正确，不调用真实模型，也不代表回答质量。「真实模型评测」才衡量回答质量。

| 命令 | 作用 | 类型 |
| --- | --- | --- |
| `npm run verify:fast` | 引用、追问、搜索故障、原生工具协议等快速回归，以及三项护栏 | 离线工程验证 |
| `npm run verify` | 完整离线验证，CI 使用同一命令 | 离线工程验证 |
| `npm test` | 单元与集成测试 | 离线工程验证 |
| `npm run lint:boundary` | 禁止在 `src/` 写自然语言语义正则和关键词分类器 | 护栏 |
| `npm run lint:arch` | 架构分层约束 | 护栏 |
| `npm run lint:tests` | 测试质量约束，要求断言可观察行为 | 护栏 |
| `npm run admin:typecheck` / `npm run admin:build` | 运维台前端类型检查与构建 | 离线工程验证 |
| `npm run eval:check` | 校验 6 套题集的 schema、脱敏、跨集隔离与 `coverage.json` 映射 | 题集门禁 |
| `npm run eval:guard` | 对照基线提交，拦截删题、放宽边界、删除断言等规则回退 | 题集门禁 |
| `npm run eval` | 用真实模型驱动完整 Assistant 跑固定题集（`--dry-run` 只验证驱动与夹具） | 真实模型评测 |

`eval/` 是主评测栈：6 套题集（日常开发调优集 `dev-v1` 当前为 `dev-v1-13`，共 87 题，另有冻结基线、种子、真实回归、验证保留和最终测试集），搜索与网页全部运行在离线原生 HTTP 夹具之上，不触发真实网络请求；`turns[].rubric[]` 支持代码级确定性断言，语义条目由 `eval/auto-judge.ts` 做跨模型家族的自动裁判，并支持人工叠加复核。迭代结果可用 `npm run eval:ledger` 记入台账，失败项用 `npm run eval:attribute` 自动归因。

题集、断言和完整评测流程见 [eval 使用说明](eval/README.md)。固定夹具的通过结果不能替代真实 QQ、真实搜索和公网 HTTP 的联调验收。

## 文档导航

| 分类 | 文档 |
| --- | --- |
| 使用与运维 | [Web 运维台](docs/admin-ui.md) · [本地配置](docs/configuration.md) · [本地运维](docs/operations.md) · [启动 QQ 测试群问答](docs/napcat.md) |
| 知识与对话 | [Notion 快照导入](docs/notion.md) · [短会话与回答类型](docs/conversations.md) · [历史回忆与明确偏好](docs/memory.md) |
| Dreaming 与性能 | [离线 Dreaming](docs/dreaming.md) · [提示词缓存](docs/prompt-caching.md) |
| 集成与可观测 | [本地 MCP Server](docs/mcp.md) · [私有轨迹与离线回放](docs/tracing.md) |
| 验证与评测 | [验证与运行诊断的归属](docs/reliability.md) · [Agent 验证范围](docs/agent-verification.md) · [首版实施与验证](docs/verification.md) · [模型切换验收](docs/model-acceptance.md) · [eval 使用说明](eval/README.md) · [verify-qqbot 技能](.agents/skills/verify-qqbot/SKILL.md) |
| 规格与规划 | [首版规格](docs/spec.md) · [v2 演进规划](docs/roadmap-v2.md) |

## 安全与隐私

- API Key 与 OneBot Token 经本机 Windows DPAPI 加密，保存在仓库外的工作区。运行数据和密钥不进入仓库。
- 公网搜索和 Dreaming 的外发内容，发送前都会在本地执行脱敏与 DLP 校验。
- Web 运维台默认监听 `127.0.0.1`。远程访问请使用 Tailscale，不要暴露到公网。

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
</Content>
