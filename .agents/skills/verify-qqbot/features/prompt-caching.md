# 提示词缓存复用

OpenAI Agent 逐步追加工具结果和执行状态。QQ 回复确认送达后，应用可以保存精确请求块，供同一会话接续。旧轮次证据不能作为本轮事实来源。容量、期限、发送结果和记忆变更如何影响复用，见[提示词缓存设计](../../../../docs/prompt-caching.md)。

## 离线证明

`npm run verify` 的 `cache-case-offline` 阶段使用实际 Assistant、SQLite 和 OpenAI SDK。两组请求都经过本地检索、引用检查和合成发送确认。对照用例按所选协议检查前缀：原生 tools 检查回合内追加，显式 JSON 模式另可检查跨回合完整前缀。原生模式跨回合不持久化供应商工具消息，只复用首次工具调用前的初始前缀。`cache-case.json` 保存逐回合结果和合成用量。单独复跑：

```powershell
node scripts/cache-acceptance.mjs --pairs 1
```

行为套件补充四项验证：

- `test/prompt-cache.test.ts` 检查 SDK 请求、断点、旧来源隔离和容量边界。
- `test/prompt-cache-cli.test.ts` 检查真实 CLI 跨进程接续、隔离、删除和严格捕获回放。
- `test/prompt-cache-lifecycle.test.ts` 检查发送失败、未知投递、过期和删除竞态。
- `test/model-usage.test.ts` 检查关闭完整采集后的 `diagnose` 用量，以及缺失与零的区别。

发送不明会清除语义上下文与精确块，但保留已确认浏览状态及其原期限。偏好变更清除缓存，保留时间线与账本正文；删除和保留淘汰同时清除相关浏览游标。生命周期结果需与[历史功能地图](memory.md)共同核对。

## 真实服务覆盖

默认运行不读取 OpenAI 凭据。只有单独运行 `node scripts/cache-acceptance.mjs --live` 才执行真实对照，需要已授权且可用的 OpenAI 配置。缺少密钥时退出 2，发出零请求。该对照使用合成资料和捕获式传输，不测真实 QQ 延迟。离线请求前缀相同和合成 token 数均不能证明真实命中率、延迟或费用收益。
