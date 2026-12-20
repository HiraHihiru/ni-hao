<div align="center">

<img src="docs/assets/logo.svg" alt="QQBot" width="84" />

# QQBot · 群知识助手

面向 QQ 群的本地优先 AI 知识助手：混合检索与来源核验，多模态上下文。<br />
独立 Web 运维台，离线 Dreaming 沉淀，本地 MCP 接入。

[![CI](https://github.com/HiraHihiru/ni-hao/actions/workflows/ci.yml/badge.svg)](https://github.com/HiraHihiru/ni-hao/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)
![OneBot](https://img.shields.io/badge/OneBot-v11%20%C2%B7%20NapCat-1F2937?style=flat-square)
![Web UI](https://img.shields.io/badge/Web%20UI-React%2019%20%C2%B7%20Tailwind%20v4-06B6D4?style=flat-square&logo=react&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-11%20Tools%20%C2%B7%203%20Resources-7C3AED?style=flat-square)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=flat-square)](LICENSE)

[核心能力](#核心能力) · [界面预览](#界面预览) · [快速开始](#快速开始) · [系统架构](#系统架构) · [MCP 接入](#本地-mcp-server-接入) · [校验与评测](#校验护栏与评测) · [文档导航](#文档导航)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/admin-ops-dark.png">
  <img src="docs/assets/admin-ops-light.png" alt="QQBot Web 控制台运行总览" width="100%" />
</picture>

</div>

## 核心能力

| | |
| --- | --- |
| **本地优先的混合知识库，回答可溯源** | 支持导入 Markdown、TXT、PDF（保留页码）、DOCX、公开网页和 Notion 快照。检索基于 SQLite FTS5 分段索引，只检索状态为 `verified` 的资料。回答附带引用 ID，并与原文逐条核验。 |
| **多群隔离与多模态交互** | 单实例可服务多个白名单群，各群数据互相隔离。人设、偏好和联网策略可按群覆写（`QQBOT_GROUP_POLICIES`）。支持识别图片（含被引用的图片）、合并转发双向收发，超长回复自动合并转发，并按需读取群历史与群文件。 |
| **独立 Web 运维台（`admin-ui`）** | 独立进程，与 Bot 运行时解耦，Bot 停止或重启时运维台仍可用。双击 `启动QQBot控制台.bat` 即可启停，首次使用走 4 步网页向导，可选择暂不接入 QQ、先用本地知识库。密钥经 Windows DPAPI 加密保存，支持按群切换、浅色与深色主题，以及通过 Tailscale 私有远程访问。 |
| **离线 Dreaming 与匿名化群日报** | 在线只记录 4 类盲区信号：`unknown`、`web-only-fallback`、`turn-failure`、`rapid-followup`，不增加模型调用。离线阶段先脱敏再聚类，生成知识草稿和回归用例草稿，由人工经 `draft → verified` 审阅入库。可按群定时执行，并生成本地脱敏群日报，日报不会自动发到群里。 |
| **提示词缓存与并行只读工具** | 上下文按不可变分块（`qqbot-context-v9`）组织，使用显式缓存断点。同一轮内的只读工具并行执行，并支持自动会话压缩与 Observation Masking。供应商返回的原始 `usage` 会落库，可随时查询。 |
| **本地 MCP Server 与可观测性** | 内置 `stdio` MCP Server（11 个 Tools、3 个只读 Resources），可接入 Antigravity、Codex CLI、Claude Code 和 Cursor。支持用本地 Phoenix（OpenTelemetry）采集私有轨迹，并离线严格回放。 |
| **硬边界护栏与行为评测** | 原则是：代码管硬底线，模型管语义理解，评测管纠偏。仓库提供 `lint:boundary`、`lint:arch`、`lint:tests`、`verify`，以及用真实模型回答的 `eval` 评测。 |

## 界面预览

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
    <td colspan="2"><img src="docs/assets/admin-settings.png" alt="多模型路由、OneBot 与按群权限策略" width="100%" /></td>
  </tr>
  <tr>
    <td colspan="2" align="center"><b>设置</b><br />多模型路由、OneBot 连接、按群权限策略</td>
  </tr>
</table>

<details>
<summary>查看深色模式运行总览</summary>
<br />

<img src="docs/assets/admin-ops-dark.png" alt="QQBot Web 控制台运行总览（深色）" width="100%" />

</details>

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
node src/cli.ts import        --db $db --group 101 C:/knowledge/guide.md
node src/cli.ts import-pdf    --db $db --group 101 C:/knowledge/manual.pdf
node src/cli.ts import-notion --db $db --group 101 C:/knowledge/notion-snapshot.json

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

完整子命令还包括 `import-qa`、`import-links`、`run`、`model-check`、`diagnose`、`trace-replay` 和 `services-preflight`，运行 `node src/cli.ts --help` 查看。模型、搜索和运行变量见[本地配置说明](docs/configuration.md)，连接真实 QQ 的步骤见[启动 QQ 测试群问答](docs/napcat.md)。

</details>

## 系统架构

```mermaid
flowchart LR
    QQ["QQ 群"] <-->|"OneBot v11 WebSocket"| NC["NapCat"]
    NC <--> RT

    subgraph RT["Agent 运行时"]
        direction TB
        AI["AI SDK 工具循环"]
        PC["提示词缓存 + 并行只读工具"]
        GD["边界检查 / DLP / 引用核验"]
        AI --- PC
        AI --- GD
    end

    RT <--> DB[("本地 SQLite<br/>FTS5 知识库 · 会话 · 记忆<br/>盲区与 Dream 队列")]

    DB <--> ADMIN["Web 运维台<br/>admin-ui"]
    DB <--> MCP["本地 MCP Server<br/>stdio"]
    RT -.->|"OpenTelemetry"| PX["本地 Phoenix<br/>私有轨迹"]

    MCP --- CLIENT["Antigravity · Codex CLI<br/>Claude Code · Cursor"]
    DB <--> DREAM["离线 Dreaming CLI"]
```

Web 运维台和 MCP Server 都是独立进程，不依赖 Bot 运行时在线。MCP Server 不连接 OneBot，也不能向群里发消息。

## 本地 MCP Server 接入

MCP Server 启动时绑定单个数据库和群白名单，每次调用只操作一个指定群，不跨群检索。11 个 Tools 分为三组：

| 能力域 | Tools |
| --- | --- |
| 知识工作台 | `kb_search`、`kb_list_sources`、`kb_get_source`、`kb_import`、`kb_set_source_status` |
| Dreaming 审核 | `dream_list_queue`、`dream_run`、`dream_review` |
| 只读排障 | `ops_health`、`ops_diagnose_message`、`ops_trace_summary` |

3 个只读 Resources：`qqbot://catalog`、`qqbot://dream/pending`、`qqbot://ops/health`。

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
| `npm run eval` | 用真实模型驱动完整 Assistant 跑固定合成题集，语义由人工判分 | 真实模型评测 |

`eval` 的题集、断言和评测流程见 [eval 使用说明](eval/README.md)。固定夹具的通过结果不能替代真实 QQ、真实搜索和公网 HTTP 的联调验收。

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
