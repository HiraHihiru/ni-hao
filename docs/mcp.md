# QQBot 本地 MCP Server

`apps/qqbot` 内置了一个本地 `stdio` MCP Server（`src/mcp/cli.ts`），把群知识库的检索与导入、离线 Dreaming 审核闭环、以及只读运维排障能力暴露给 Antigravity、Codex CLI、Claude Code 和 Cursor 等本地 MCP 客户端。

## 启动与作用域锁定

MCP Server **不读取或执行** `deployment.json` 中的 `config.ps1`，启动时通过 CLI 参数或环境变量硬绑定**单个数据库与配置白名单内的群作用域**（单群或逗号分隔/清单 `groups` 多群白名单）；工具支持可选的 `group` 参数切换白名单内目标群，未配置在白名单内的任意本地路径或跨群 ID 仍一律拒绝，且每次调用只操作单一指定群、不做跨群混合检索。

```powershell
# 方式 A：绑定已有 deployment.json 清单（提取 database 与 group / groups，不执行 configPath）
node src/mcp/cli.ts --manifest C:\qqbot-ops\deployment.json

# 方式 B：显式指定数据库与单群 / 多群白名单
node src/mcp/cli.ts --db C:\qqbot-ops\data\knowledge.sqlite --group 101
node src/mcp/cli.ts --db C:\qqbot-ops\data\knowledge.sqlite --groups 101,102
```

可用参数与对应环境变量（CLI 参数优先）：

| 参数 | 环境变量 | 说明 |
| --- | --- | --- |
| `--manifest <file>` | `QQBOT_MCP_MANIFEST` | 绑定部署清单（不可与 `--db`/`--group`/`--groups` 同时使用） |
| `--db <file>` | `QQBOT_MCP_DB` | 本地 SQLite 数据库路径（非 UNC 绝对路径） |
| `--group <id>` | `QQBOT_MCP_GROUP` | 默认/主群号（与 `--groups` 联用时须包含在白名单内） |
| `--groups <id1,id2,...>` | `QQBOT_MCP_GROUPS` | 逗号/空格分隔的群号白名单（1–32 个）；未传 `--group` 时以首项为主群 |
| `--readonly` | `QQBOT_MCP_READONLY` | 降级为纯只读实例（隐藏所有写入工具） |
| `--inventory <file>` | `QQBOT_MCP_INVENTORY` | 供 `ops_health` 执行静态 `services-preflight` 的清单 |
| `--capture-dir <dir>` | `QQBOT_MCP_CAPTURE_DIR` | 供 `ops_trace_summary` 列出与读取摘要的目录 |
| `--eval-drafts-dir <dir>` | `QQBOT_MCP_EVAL_DRAFTS_DIR` | 审批 `gap-promote-eval` 时可选额外落盘的目录 |

> 注意：`dream_run` 在非 `demo` 模式下仅读取 MCP 进程自身环境变量中的 `QQBOT_DREAM_API_KEY`（或 `OPENAI_API_KEY`）、`QQBOT_DREAM_MODEL` 与 `QQBOT_DREAM_BASE_URL`。

## 工具清单（11 个 Tools）

### 1. 知识工作台（Knowledge Workbench）

| 工具名 | 权限 | 说明 |
| --- | --- | --- |
| `kb_search` | 只读 | 检索已通过（`verified`）知识片段；默认 `clearance="private"`，可传 `"public"` 过滤 |
| `kb_list_sources` | 只读 | 分页列出知识源（支持按 `status` / `visibility` / `sourceType` 筛选） |
| `kb_get_source` | 只读 | 按 `sourceId` 分段读取知识源全文与元数据 |
| `kb_import` | 写入 | 直传导入 `markdown`、`qa`、`urls` 或 `notion_pages`（默认 `private`，`public` 强制过 DLP；`.pdf` 仍使用 `import-pdf` CLI） |
| `kb_set_source_status` | 写入 | 调整 `sourceId` 的审核状态（`draft`/`verified`/`rejected`）或密级（升 `public` 过 DLP） |

### 2. Dreaming 审核工作台（Curator Workbench）

| 工具名 | 权限 | 说明 |
| --- | --- | --- |
| `dream_list_queue` | 只读 | 查看 `dream_items` 审核队列及近期 `knowledge_gaps` 四类盲区汇总 |
| `dream_run` | 写入 | 触发一次离线 Dreaming 分析（默认 `dryRun: true` 预览；`includeReport: true` 内联返回脱敏日报 Markdown，不写磁盘） |
| `dream_review` | 写入 | 对待审项执行 `approve` / `reject`；知识类草稿支持修订 `title`/`markdown`（二次脱敏 + DLP）；`gap-promote-eval` 内联返回脱敏 `caseRecordInput` 与 `evalTask` JSON |

### 3. 只读排障台（Ops & Diagnostics）

| 工具名 | 权限 | 说明 |
| --- | --- | --- |
| `ops_health` | 只读 | 汇总 SQLite 完整性、运行快照与心跳新鲜度、以及可选静态服务预检 |
| `ops_diagnose_message` | 只读 | 按 `messageId` 返回账本状态、阶段事件、`modelProgress`、`sendDiagnostic` 与安全故障分类 |
| `ops_trace_summary` | 只读 | 列出 `--capture-dir` 内 `.json` 文件，或返回单个文件的无正文摘要（强制 `content: false`） |

以上 `kb_*`、`dream_*` 及 `ops_diagnose_message` 均接受可选的 `group` 参数（须位于已配置白名单内，缺省为主群）；`ops_health` 同步返回 `group` 与 `groups` 白名单。

## 只读 Resources（3 个）

- `qqbot://catalog`：当前群知识源目录摘要（最多 50 条）
- `qqbot://dream/pending`：待审 Dreaming 队列与未处理盲区统计
- `qqbot://ops/health`：当前实例健康摘要

## 安全红线（刻意不提供）

- 不提供发送 QQ 群消息工具，也不连接 OneBot。
- 不提供 `ops.ps1` 启停、重启或强杀进程能力，不执行 `config.ps1`。
- 不提供物理删除数据库记录或在线备份工具（备份请使用 `src/ops/maintenance.ts`）。
- 不直接暴露原始 `group_messages` 聊天记录与未脱敏 `trace-inspect --content` 正文。

## 客户端配置模板

请先在 `apps/qqbot` 目录安装依赖（`npm ci`），再按自己的本机路径替换占位符：

### Antigravity（`~/.gemini/config/mcp_config.json`）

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

### Codex CLI（`~/.codex/config.toml`）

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
