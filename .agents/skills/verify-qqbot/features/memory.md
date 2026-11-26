# 历史时间线、回忆与明确偏好

产品命令与限制见[记忆说明](../../../../docs/memory.md)。维护范围为 core 离线行为。先运行 `scripts/preflight.mjs --scope core`，再由完整 `verify.mjs run` 执行行为套件。下表列出检查入口，不代表本轮已通过。

| 用户路径 | 检查入口与完成标准 |
| --- | --- |
| 收到问题与确认回复 | `test/history-store.test.ts` 核对真实 SQLite 中唯一时间线记录、处理中、发送中、失败、不确定和两类确认状态。未确认记录不得暴露候选回复。 |
| 日期列表、继续与展开 | `test/history-browser-cli.test.ts` 跨 CLI 进程检查 Shanghai 日期边界、每页 10 条、累计编号、固定成员与用户、群、机器人隔离。浏览入口调用模型即失败。`test/history-store.test.ts` 补充同时间记录、游标重试、10 分钟期限与长正文分段。无模型入口亦支持 `/历史 搜索 <关键词>`（最多 4 条命中与展开，当前尚无独立浏览器 CLI 单测覆盖）。 |
| 有限主题搜索与模型读取 | `test/history-read.test.ts` 核对 history-read 只读取本轮命中，和 history-search 共享两次预算。`test/context-search.test.ts`、`test/memory-assistant.test.ts` 核对查询、条数、字符预算和历史来源与事实来源的区分。搜索命中不代表完整时间线。 |
| 近期回复解释与拒绝通知 | `test/followup-runtime.test.ts` 核对当前本人已确认回复的引用与原文、隔离和失效。持续公开查询拒绝保存为 `confirmed-notice`，不追加普通会话或可搜索回答；跨群与跨用户隐私隔离拒绝按已确认 `unknown` 归档；旧记录不自动清理。 |
| 偏好新增、更改与遗忘 | `test/memory.test.ts`、`test/memory-assistant.test.ts`、`test/memory-cli.test.ts` 与 `test/model-memory.test.ts` 核对明确命令、自然陈述句偏好保存（`以后/之后/后续/从现在起...回答/回复...`）、无模型命令与删偏好帮助（`renderCommandHelp`）、适配器稳定系统提示词、容量、隔离和幂等。`test/history-store.test.ts` 核对历史与账本正文保留、短会话失效和晚到真实确认回复。 |
| 删除、保留与迁移 | `test/history-store.test.ts` 检查单条删除仅清理目标正文、30 天边界、短会话与游标失效，以及恢复与晚到回调不复活正文。迁移只保留幸存旧记录，并标注旧确认时间。`test/memory.test.ts` 补充每范围 200 条与全库 20000 条保留及索引同步。 |
| 轨迹回放 | `test/turn-capture.test.ts` 与 `test/prompt-cache-cli.test.ts` 检查 schema 11 在 scratch SQLite 恢复时间线、游标、浏览状态和前后快照。旧 schema 只读查看。超限或不完整记录只允许查看。 |

完整运行后检查 `features.json` 的 `memory` 项及对应测试日志。真实 SQLite、跨进程 CLI 与合成模型结果分别报告。`liveModelMemoryQuality` 与 `liveQQMemory` 保留未驱动状态，离线结果不证明真实模型回忆质量或 QQ 送达。
