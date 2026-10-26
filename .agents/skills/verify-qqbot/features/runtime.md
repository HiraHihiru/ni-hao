# NapCat 群会话

用户在 QQ 测试群 @ 助手，完整路径通过 NapCat 和 OneBot 收发，断线后恢复连接并避免重复回复。

## Sub-features

- `runtime-auth` WebSocket 独立 token 鉴权与动作回执。
- `runtime-reconnect` 断线重连，发送结果不明时不自动重发。
- `runtime-shutdown` 在途问答取消后再关闭数据库。
- `live-qq` 实际 NapCat 登录账号与 QQ 测试群收发。

## How to get to it (user POV)

操作员按照应用 `docs/napcat.md` 登录 NapCat、配置正向 WebSocket 与数组消息格式，使用 `node src/cli.ts run` 提供数据库、目标群和机器人标识。群友在目标群 @ 提问。

## Driving it with verify-qqbot

Preconditions:

- 本地协议测试由原有测试脚本创建随机回环端口，使用合成 token、消息和模型。
- live-qq 需要操作者已登录的 NapCat、明确授权的测试群、所选模型可调用，以及与在用助手隔离的运行数据库。默认 helper 不加载这些个人配置，也不向 QQ 发送消息；是否在线须在真实联调时重新检查。

- 运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`。
- 检查 tests 输出里的 onebot-client 和 runtime 场景，包括实际本地 WebSocket 收发、去重与关闭。
- 查看 `network.jsonl`，实际网络只允许回环目标，不能以端口存在代替问答结果。
- 查看 `features.json`，真实 NapCat 场景保持 NOT_DRIVEN_REAL_NAPCAT。
- 真实联调时按 `docs/napcat.md` 执行启动和提问。记录 connected、ready、群中问题与实际回复及来源，并确认停止后只关闭该次启动的助手。未经授权不打断已有会话。

## Gotchas

- 本地 WebSocket 服务不是 NapCat，成功不代表真实 QQ 已验收。
- 触发条件是数组消息中的结构化 `at` 段且目标为机器人；仅在文本中呈现 `@昵称` 不满足此条件。
- Windows 上 POSIX 信号测试按原用例跳过，必须报告跳过。其余关闭和取消测试仍需通过。
- 不按进程名停止 QQ、NapCat 或其他 Node 实例。真实群的消息与身份不能作为提交到仓库的截图或测试夹具。
