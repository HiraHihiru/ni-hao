# QQBot 本地管理运维台 (`admin-ui`)

独立的深色极客 / 战术 HUD 风格 Web 运维后台，运行在独立 Node.js HTTP 进程中，与 QQBot 主运行时解耦：即使 Bot 正在停止、重启或异常退出，运维台依然在线，支持零命令行首次引导向导、DPAPI 加密设置中心、标准 OneBot v11 WebSocket 探活、知识库管理、Dream 审核与排障诊断。

## 1. 零命令行开箱使用（新用户推荐）

在 `apps/qqbot/` 目录下直接双击 **`启动QQBot控制台.bat`**（内部调用 `scripts/launch-admin.ps1`）：

1. 自动检测 Node.js >= 24；
2. 若前端尚未构建，自动安装前端依赖并执行 `admin:build`；
3. 自动寻找 `4310–4330` 空闲端口（若已有本机控制台在运行则直接复用），拉起管理服务并自动打开默认浏览器；
4. 首次打开未检测到配置时，自动进入 **4 步网页引导向导**：
   - **工作区目录**：默认自动初始化 `%LOCALAPPDATA%\QQBot\`（自动创建 `data/`、`backups/`、`logs/`、`state/`、`secrets/` 与 `deployment.json`），也支持一键导入已有 `deployment.json`（非破坏性接管，不覆盖原有 `.ps1`）；
   - **模型配置**：内置 OpenAI / DeepSeek / 自定义 OpenAI 兼容预设，表单内直接点击**测试连通性**，无需手工编写 `case.json`；
   - **标准 OneBot v11 WebSocket 与群聊**：可配置 Bot QQ 号、群号与别名、WS 地址、Token 及可选协议端 WebUI 链接；也可选择**“暂不接入 QQ，先用本地知识库”**跳过，后续随时在「设置」中开启。

## 2. 构建前端资源

首次手动构建或更新 `admin-ui/` 后可执行：

```powershell
npm --prefix apps/qqbot/admin-ui ci
npm --prefix apps/qqbot run admin:build
```

打包产物位于 `apps/qqbot/admin-ui/dist/`，由 `src/admin/cli.ts` 单端口直接托管。

## 3. 命令行与高级启动方式（可选）

### 方式 A：直接运行 npm script

```powershell
cd apps/qqbot
# 零参数模式（读取或初始化 %LOCALAPPDATA%\QQBot\admin-state.json）
npm run admin

# 或显式指定已有部署清单
npm run admin -- --manifest C:\qqbot-ops\deployment.json --backup-dir C:\qqbot-ops\backups
```

常用参数：

- `--state-file <path>`：覆盖默认 `admin-state.json` 路径
- `--inventory C:\qqbot-ops\services.json`：显示本地外部服务静态路径与 TCP 预检状态
- `--onebot-webui-url http://127.0.0.1:6099/webui`：在 Ops HUD 与掉线告警条提供一键打开协议端 WebUI 快捷入口
- `--onebot-ws-url ws://127.0.0.1:3001`（配合环境变量 `QQBOT_ADMIN_ONEBOT_TOKEN` / `ONEBOT_TOKEN`）：开启 QQ 账号实时在线状态检测（OneBot v11 `get_status`）
- `--capture-dir C:\qqbot-ops\captures`：在排障页查看脱敏后的 Trace 摘要
- `--eval-drafts-dir C:\qqbot-ops\eval-drafts`：批准 `gap-promote-eval` 时同步落盘评测草稿
- `--readonly`：以只读模式启动，禁用设置写入、启停、备份、知识导入与 Dream 写入
- `--host <ip>` / `--port <n>`：默认 `127.0.0.1:4310`

### 方式 B：使用 PowerShell 启动器

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-admin.ps1 `
  -ManifestPath C:\qqbot-ops\deployment.json `
  -BackupDir C:\qqbot-ops\backups `
  -InventoryPath C:\qqbot-ops\services.json `
  -CaptureDir C:\qqbot-ops\captures `
  -OneBotWebUiUrl http://127.0.0.1:6099/webui `
  -OneBotSettingsPath C:\qqbot-ops\settings.ps1 `
  -TokenFile C:\qqbot-ops\admin-token.txt
```

`-TokenFile` 与 `-OneBotTokenFile` 会把仓库外口令文件读入环境变量，`-OneBotSettingsPath` 可安全加载外部 `ONEBOT_WS_URL` / `ONEBOT_TOKEN`，均不会向控制台或前端泄露明文密钥。

### 前端热更新开发模式

```powershell
# 终端 1：启动后端 API（默认端口 4310）
npm --prefix apps/qqbot run admin -- --db C:\qqbot-ops\data\knowledge.sqlite --group 101

# 终端 2：启动 Vite dev server（自动将 /api 代理到 127.0.0.1:4310）
npm --prefix apps/qqbot run admin:dev
```

## 4. 密钥安全与设置中心机制

- **Windows DPAPI 加密落盘**：网页填写的 Model API Key、OneBot Token 与 Tavily Key 由后端通过 `stdin` 调用当前 Windows 用户凭据 DPAPI（`DataProtectionScope::CurrentUser`）加密保存至 `<workspaceDir>/secrets/*.dpapi`。
- **前端永不回传明文密钥**：`admin-config.json` 与 `GET /api/settings` 仅返回掩码提示（如 `sk-****3f9a`）；修改设置时表单留空即保留原 DPAPI 密钥。
- **非破坏性接管**：导入已有 `deployment.json` 时保留原有外部 `.ps1` 脚本不改写；仅当用户在网页主动保存「模型 / OneBot / 权限」设置时，才生成受管的 `managed-settings.ps1`（运行时从 `.dpapi` 解密环境变量）并切换 `deployment.json` 指向。
- **默认只绑定本机回环地址**：未显式指定 `--host` 时仅监听 `127.0.0.1`。
- **非回环监听强制口令**：当 `--host` 不是 `127.0.0.1`、`::1` 或 `localhost` 时，必须提供至少 16 位长度的 `QQBOT_ADMIN_TOKEN`（或 `--token` / `-TokenFile`），否则服务拒绝启动。
- **跨站请求防护（CSRF）**：所有写接口校验 `Origin` 与 `Host` 一致；登录态使用 `HttpOnly; SameSite=Strict` 会话 Cookie，也支持 `Authorization: Bearer <token>`。

## 5. 通过 Tailscale 私有远程访问（手机 / 其他设备）

不要将个人管理运维台暴露到公网。在跑 Bot 的 Windows 主机与你的手机/笔记本上登录同一个 Tailscale 账号后，可采用以下两种方式之一安全访问（已登录鉴权下同样支持远程在网页修改设置、切换模型与启停 Bot）：

### 方式 1：绑定 Tailscale 内网 IP（推荐）

先查看本机 Tailscale IPv4：

```powershell
tailscale ip -4
```

使用 `-TokenFile`（不少于 16 位强口令）并指定 `-HostAddress` 为该 Tailscale IP：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-admin.ps1 `
  -ManifestPath C:\qqbot-ops\deployment.json `
  -BackupDir C:\qqbot-ops\backups `
  -HostAddress 100.x.y.z `
  -Port 4310 `
  -TokenFile C:\qqbot-ops\admin-token.txt
```

随后在手机浏览器打开 `http://100.x.y.z:4310`，输入口令解锁即可使用响应式移动端界面（可顺手“添加到主屏幕”）。

### 方式 2：保持监听 `127.0.0.1` 并通过 `tailscale serve` 提供内网 HTTPS

如果希望浏览器端获得内网 HTTPS 加密连接，可将管理台仍绑在 `127.0.0.1:4310`（强烈建议仍配置 `QQBOT_ADMIN_TOKEN`），然后执行：

```powershell
tailscale serve --bg 4310
```

仅同一 Tailscale tailnet 内的个人设备可访问 `https://<你的设备名>.<你的tailnet>.ts.net`。
