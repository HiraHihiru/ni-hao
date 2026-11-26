# 提示词缓存复用

OpenAI 与兼容端点 Agent 逐步追加工具结果和执行状态；动态 `control.execution` 在存在有限 `now` 时附带 `currentDate`、`currentTime` 与 `timeZone`，而已设断点的对话块保持无时间戳。QQ 回复确认送达后，应用只保存 base、round 和 confirmed-reply 对话块，供同一会话接续。evidence、recalled、context 与 control 不跨轮保留，本轮事实必须重新检索。容量、期限、发送结果和记忆变更如何影响复用，见[提示词缓存设计](../../../../docs/prompt-caching.md)。

## 离线证明

`npm run verify` 的 `cache-case-offline` 阶段使用实际 Assistant、SQLite 和 OpenAI SDK。两组请求都经过本地检索、引用检查和合成发送确认。两种协议均只检查回合内完整前缀追加。跨回合只保留对话块，旧运行时块和供应商工具消息不持久化，因此不要求跨回合完整前缀相同。`cache-case.json` 保存逐回合结果和合成用量。单独复跑：

```powershell
node scripts/cache-acceptance.mjs --pairs 1
```

行为套件补充以下验证：

- `test/prompt-evidence-lifetime.test.ts` 经实际 Assistant 和 SDK 复现旧证据引用，并检查待澄清和已回答后的追问均重新检索、引用当前来源、执行任务确认并清除候选。JSON 与原生模式都覆盖。
- `test/prompt-cache.test.ts` 检查 SDK 请求、断点、动态 `currentDate`/`currentTime` 时钟与无时间戳断点隔离、旧来源隔离和容量边界。
- `test/deepseek-official.test.ts` 检查官方 DeepSeek 端点（`https://api.deepseek.com`）的 `responsesCompatibility` 写入 `promptIdentity`、`resolve_task` 省略 `prompt_cache` 字段，以及原生多步工具输出避免重复嵌入证据正文。
- `test/prompt-cache-cli.test.ts` 检查真实 CLI 跨进程接续、隔离、删除和严格捕获回放。
- `test/prompt-cache-lifecycle.test.ts` 检查发送失败、未知投递、过期和删除竞态。
- `test/model-usage.test.ts` 检查关闭完整采集后的 `diagnose` 用量，以及缺失与零的区别。

发送不明会清除语义上下文与精确块，但保留已确认浏览状态及其原期限。偏好变更清除缓存，保留时间线与账本正文；删除和保留淘汰同时清除相关浏览游标。生命周期结果需与[历史功能地图](memory.md)共同核对。

## 真实服务覆盖

默认运行不读取 OpenAI 凭据。只有单独运行 `node scripts/cache-acceptance.mjs --live` 才执行真实对照，需要 `OPENAI_API_KEY`（默认 `--pairs 5`、`gpt-6-luna`、`https://api.openai.com/v1`；仅官方 `https://api.openai.com` 的 `gpt-6*` / `gpt-5.6+` 会区分显式与隐式缓存组，其他端点默认隐式）。缺少密钥时退出 2，发出零请求。该对照使用合成资料和捕获式传输，不测真实 QQ 延迟。离线请求前缀相同和合成 token 数均不能证明真实命中率、延迟或费用收益。
