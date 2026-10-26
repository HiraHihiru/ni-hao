# 本地运维

本文只覆盖第一阶段的两项能力：SQLite 维护命令与前台启动器。它不提供 Windows 服务、计划任务、自动重启、开机自启、日志轮转、备份保留策略或生产恢复流程。

配置文件、日志、数据库和备份都应放在仓库之外，并且不要提交到 git。运行环境为 Node.js 24，先在应用目录执行 `npm ci`。

## 数据库维护

命令都从应用目录执行。示例路径是占位符。

```powershell
node src/maintenance.ts inspect --db C:\qqbot-ops\data\knowledge.sqlite
node src/maintenance.ts backup --db C:\qqbot-ops\data\knowledge.sqlite --out C:\qqbot-ops\backups\knowledge-20261023.sqlite
node src/maintenance.ts verify --db C:\qqbot-ops\backups\knowledge-20261023.sqlite
```

`inspect` 和 `verify` 只以只读方式打开数据库，输出完整性结论、表行数和消息状态计数。`verify` 不执行恢复，也不修改生产数据库。

```json
{"integrity":"ok","sources":2,"chunks":3,"messages":5,"states":{"processing":1,"sending":1,"sent":1,"uncertain":1,"failed":1}}
```

`backup` 使用 SQLite 在线备份接口，在目标目录创建一个隐藏临时文件，不复制正在使用的 WAL 主文件。备份完成后会在临时快照上检查 `sources`、`chunks`、`messages` 表结构、`quick_check` 和 `foreign_key_check`，通过后才发布到 `--out`。

```json
{"kind":"created","integrity":"ok","sources":2,"chunks":3,"messages":5}
```

- `--out` 必须是尚不存在的文件，目标目录必须已存在。已存在的目标不会被覆盖，并发创建同一目标时只有一个进程能成功。
- 发布使用同目录硬链接，再删除临时文件。目标目录必须支持硬链接；不支持时命令安全失败，不发布目标。
- 发布成功后如果临时文件删除失败，命令以非零退出码结束，错误中同时给出已发布的目标文件和残留的临时文件路径。已发布的备份文件保留且仍然有效，不会回滚。
- 失败时只清理本次创建的精确临时文件。只有 `ENOENT` 视为已经清理，权限、共享冲突或 I/O 删除错误会照常报出，不会被当作清理成功。
- 源路径和目标路径相同时命令直接拒绝。
- 源数据库不存在、损坏或不是应用数据库时命令返回非零退出码，并且不会创建新数据库或目标文件。
- 标准输出不包含资料正文、问题正文或查询文本。
- 需要保留多份备份时，为每次备份使用不同的带日期文件名。保留和清理由操作者负责。

## 前台启动器

`scripts/start.ps1` 在当前启动器进程中加载外部配置文件，然后在子 PowerShell 进程中运行现有的 `scripts/with-pi.ps1 run`。它保持前台运行，不注册服务或计划任务。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\start.ps1 `
  -ConfigPath C:\qqbot-ops\config.ps1 `
  -Database C:\qqbot-ops\data\knowledge.sqlite `
  -Group 101 `
  -Self 123456789 `
  -LogDirectory C:\qqbot-ops\logs
```

- `-ConfigPath` 必须是已存在的外部 `.ps1` 文件。它以点源方式在当前启动器进程中执行，通常用于设置 `ONEBOT_WS_URL`、`ONEBOT_TOKEN`、`COMMANDCODE_API_KEY` 等环境变量。凭据不能放在命令行参数、仓库文件或日志文件名中。
- `-Database`、`-Group`、`-Self` 原样传给 `with-pi.ps1 run --db ... --group ... --self ...`。
- `-LogDirectory` 必须是已存在的外部目录。每次启动创建唯一的 `qqbot-yyyyMMdd-HHmmssZ-<随机后缀>.log`，UTF-8 编码。
- 子进程的标准输出和标准错误在启动器一侧有意合并为同一条人类可读流转发到启动器的标准输出，两路内容都逐行写入同一个日志文件，不做来源区分。合并不会改变子进程的退出码，启动器仍返回子进程的失败退出码。每行日志带 UTC 时间戳。
- 日志中的 `{"type":"runtime","status":"ready"}` 来自应用自身，表示 OneBot 已连接且恢复流程完成。日志文件存在、启动器已启动或出现 `Log:` 行都不代表服务已就绪。
- 启动器不声明持续 Notion 同步、自动重启、自动开机启动或后台守护能力。

## Windows 前台限制

使用 Ctrl+C 停止。Windows 控制台会向进程发送控制事件，行为与 POSIX 信号不完全相同，最后几行日志或退出记录可能缺失。关闭控制台窗口也可能直接结束子进程。启动器不按进程名结束任何进程。

启动器有意把子进程的标准错误合并进同一条标准输出流，不做独立机器告警流。PowerShell 5.1 的管道会合并标准错误，某些原生错误行可能带上命令名前缀。时间戳是启动器收到该行的时刻，不是运行时事件的原始时刻。需要事件顺序时以原有 JSON 消息的顺序为准，日志路径的日期只表示启动日期。

## 验证范围

`test/maintenance.test.ts` 通过实际 CLI 子进程覆盖只读检查、在线备份、覆盖拒绝、并发发布、无效输入、临时文件清理失败，以及原生备份进行中被确定暂停时的成功写入和事后快照校验。清理失败用测试专用预加载替换 `fs.unlinkSync`，备份进度用测试专用预加载包装 `node:sqlite` 的 `backup` 进度回调，仍然调用真实原生备份。Windows 前台启动器需要用本地 OneBot 测试夹具或受控的真实运行环境单独验收，不能以本机维护测试代替。
