# 启动 QQ 测试群问答

先完成 `npm ci` 和 `npm run demo`。演示通过后再连接测试账号。已完成环境的真实联调结果见 [实施与验证](verification.md)，新环境仍需独立验证。

## 准备 NapCat

按 [NapCat Windows 安装说明](https://napneko.github.io/guide/boot/Shell) 安装并启动 NapCat。由你本人完成 QQ 登录或扫码，将该账号加入测试群。

在 NapCat 网络配置中创建 WebSocket 服务端，也就是正向 WebSocket。应用连接它，收发在同一连接上完成。详情见 [NapCat 网络配置](https://napneko.github.io/config/basic)。

设置以下选项。

- 监听 `127.0.0.1`，选一个未占用端口，例如 `3001`。
- 将消息上报格式设为 `array`。
- 设置独立鉴权 token，启用并保存该服务。
- WebUI 端口与 OneBot 端口不同。不要将 WebUI 的地址或 token 当作 OneBot 配置。

## 配置助手

在仓库外的本地 PowerShell 配置文件中设置 `ONEBOT_WS_URL`、`ONEBOT_TOKEN` 和 `TAVILY_API_KEY`。通过当前进程环境传入，不把值写到 Issue、PR 或聊天里。

`ONEBOT_WS_URL` 采用 `ws://127.0.0.1:3001` 这种形式。token 通过独立变量传入，不放在 URL 查询参数中。修改端口时两端保持一致。

默认情况下，助手不会读取 OneBot `get_image` / `get_file` 返回的本地文件路径，而是自动回退到 `base64` 或腾讯 HTTPS 白名单下载（适合远程 NapCat 或最小权限部署）。若 NapCat 与助手运行在同一主机并希望启用本地缓存直读，可显式设置 `QQBOT_ONEBOT_CACHE_DIRS` 指向 NapCat 缓存根目录（多个目录在 Windows 下用 `;` 分隔，Linux/macOS 用 `:` 分隔；详见[配置说明](configuration.md#视觉识图与引用回复边界)）。

默认使用 OpenAI：在仓库外的 PowerShell 配置中设置 `OPENAI_API_KEY`，并可按[配置说明](configuration.md)设置模型和 HTTPS 兼容端点。若显式选择 CommandCode，`scripts/with-pi.ps1` 复用现有 WSL pi 配置，并执行其中已有的密钥读取命令。密钥只传给子进程环境，不复制到仓库文件；已设置 `COMMANDCODE_API_KEY` 时优先使用当前环境。

当前部署默认使用 `gpt-6-luna`。若旧配置含 `QQBOT_MODEL_PROVIDER=chatgpt`，请改成 `openai` 并提供 `OPENAI_API_KEY`。模型配置见[配置说明](configuration.md)。

先检查配置，再导入资料并启动。下方的群与机器人标识为合成示例，运行前替换成自己的测试配置。

```powershell
. C:/private/qqbot/settings.ps1
./scripts/with-pi.ps1 doctor
node src/cli.ts import --db "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite" --group 101 C:/knowledge/guide.md
./scripts/with-pi.ps1 run --db "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite" --group 101 --self 42
```

看到 `connected` 和 `ready` 后，在指定测试群 @ 机器人提问（支持引用 `reply` 消息和附带群截图）。正文后应出现实际使用的来源。普通聊天、其他群和机器人自己的消息不触发回答。按 Ctrl+C 停止。

## 验证与故障

QQ 登录、OneBot 连接和模型调用是独立状态。按[分层故障排查](operations.md#检查-qq-登录和-onebot-连接)逐项检查。`ready` 只表示 OneBot 连接和恢复流程完成。

知识库足够时不调用搜索。内容不足时使用配置的搜索服务。没有搜索凭据、上游超时或模型故障会返回服务异常反馈，不会伪装成没有答案。

连接断开后会尝试重连。消息身份持久化用于去重。发送结果不明时不会自动重发，避免重复回复。操作系统释放运行锁后，重启只恢复尚未发送的处理任务，并限制重试次数。

真实联调至少检查本地知识回答、联网补充、无可靠依据、来源定位、重复事件与断线恢复。模拟协议测试通过不代表这一轮真实联调已经完成。
