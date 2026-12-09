# 离线 Dreaming 引擎、知识盲区闭环与群知识沉淀

本文档说明 Phase 2（知识盲区捕获、离线去噪聚类与双向分流）与 Phase 3（群知识沉淀与本地匿名化群日报）的运行机制及运维命令。

## 1. 在线零额外成本的 4 类客观盲区信号

在线问答热路径结束交付后（见 [`src/agent/turn-gap.ts`](../src/agent/turn-gap.ts) 与 [`src/memory/knowledge-gaps.ts`](../src/memory/knowledge-gaps.ts)），应用在不调用额外模型的前提下记录客观盲区信号（表 `knowledge_gaps`，单库滚动保留 30 天 / 最多 10,000 条）：

| 信号 (`signal`) | 触发条件（纯结构化，无 NL 正则） | 主要分流去向 |
| --- | --- | --- |
| `unknown` | 终态语义为无法回答 / 证据不足 (`unknown`) | `fill-kb`（待补知识草稿） |
| `web-only-fallback` | 调用过 `local_search` 但无本地命中，最终仅靠 `web` 证据作答 | `fill-kb`（沉淀常见外部依赖） |
| `turn-failure` | 终态为 `failed`（超步数、超时、引用校验证明失败等） | `promote-eval`（回归用例） |
| `rapid-followup` | 同一会话同一用户在 10 分钟窗口内连续追问 | `promote-eval`（澄清/检索优化） |

## 2. 外发 Dreaming 模型前的匿名化与 DLP 脱敏边界

`src/ops/dream-redact.ts` 在任意记录进入 Dreaming 模型或写入日报前强制执行本地确定性脱敏：

1. **说话人匿名化**：`senderId` 按运行批次确定性映射为 `User_A`、`User_B`……不出现真实 QQ 号或昵称；消息 ID 映射为 `M1`、`M2`……，`reply_to_id` 映射为 `replyToRef`。
2. **DLP 敏感字面量擦除**：复用 `src/boundary/dlp.ts` 抹除 API key、Bearer token、JWT、密码/口令字面量、长数字账号/手机号及邮箱；同时替换 Windows/UNC/POSIX 本机路径与双向控制字符。
3. **二次兜底**：模型返回结果写入数据库与本地日报前，再次整体经过 `redactForDream(...)`。

## 3. 离线 `dream` 命令与边界上限

`dream` 为独立离线 CLI（可由管理员手动执行或接入 Windows Task Scheduler 定时任务），永不阻塞在线 QQ 机器人热路径：

```powershell
# 1) 先演练预览（不修改 SQLite，也不写入日报文件）
node src/cli.ts dream --db C:/data/knowledge.sqlite --group 101 --dry-run --demo

# 2) 使用独立 Dreaming 模型配置执行 24 小时增量分析并生成本地日报
$env:QQBOT_DREAM_API_KEY = 'sk-dream-replace-me'
$env:QQBOT_DREAM_MODEL = 'gpt-6-luna'
node src/cli.ts dream `
  --db C:/data/knowledge.sqlite `
  --group 101 `
  --mode all `
  --since-hours 24 `
  --max-messages 200 `
  --max-gaps 100 `
  --max-llm-calls 4 `
  --report-out C:/data/reports/daily-2026-12-08.md
```

- **单次运行硬上限**：`--max-messages` 上限 `500`（默认 `200`）、`--max-gaps` 上限 `200`（默认 `100`）、`--max-llm-calls` 上限 `10`（默认 `4`）。
- **幂等去重**：`dream_items.id` 由 `(group, kind, topic/question)` 哈希确定，重复执行同一时间窗口不会重复创建草稿或待审记录。
- **日报安全边界**：`--report-out` 仅写本地脱敏 Markdown 文件，**绝不自动发送到 QQ 群**。

## 4. 群知识沉淀生命周期 (`draft` -> `verified`) 与 `dream-review`

- Dreaming 提炼的群讨论问答草稿直接写入 `sources`，初始为 `status = 'draft'`、`visibility = 'private'`、`source_type = 'group-distilled'`、`origin = '群讨论整理 · YYYY-MM-DD'`。
- 在线 `local_search` 与 `source_list` 仅检索 `status = 'verified'`，因此未审核草稿对线上群友**完全不可见**。
- 管理员使用 `dream-review` 离线审核：

```powershell
# 查看待审队列
node src/cli.ts dream-review list --db C:/data/knowledge.sqlite --group 101 --status pending

# 审核通过（gap-fill-kb / group-distill，默认保持 private；指定 --visibility public 会触发 DLP 校验）
node src/cli.ts dream-review approve --db C:/data/knowledge.sqlite --group 101 --id <item-id> --reviewer admin

# 审核通过回归用例晋升（产出可对接 eval/casebank.ts 与 eval/run.ts 的脱敏 JSON）
node src/cli.ts dream-review approve --db C:/data/knowledge.sqlite --group 101 --id <item-id> --out C:/data/eval-drafts --reviewer admin

# 驳回草稿（同时将关联 draft 文档标记为 rejected，永久不可见）
node src/cli.ts dream-review reject --db C:/data/knowledge.sqlite --group 101 --id <item-id> --reviewer admin
```

审核通过的 `group-distill` 资料在在线回答中被引用时，来源行会自动展示 `群讨论整理 · YYYY-MM-DD`。
