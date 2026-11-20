# 群知识助手

面向 QQ 群的 AI Agent 开发与使用知识助手。管理员导入资料，群友通过 @ 提问，助手优先检索群内知识，必要时联网补充，并附实际使用的来源。

Agent 在发送有效事实草稿前另发一次关键选择确认请求，需要用户选择时先澄清。确认与工具动作共享原八步和 120 秒期限，不重试。合成演示显式返回 ready，真实选择质量需独立验收。接口与证明范围见 [Agent 验证说明](docs/agent-verification.md)。

协议为 NapCat 与 OneBot 11，应用语言为 TypeScript，首版运行于 Windows 的 Node.js 24。

## 验证本地问答

安装依赖并运行合成资料演示。

```powershell
npm ci
npm run verify
npm run demo
```

演示导入一份临时 Markdown，回放合成群消息，并输出带章节定位的回答。临时资料随后清理。演示没有连接真实 QQ 或模型服务。

## 导入与回放

```powershell
node src/cli.ts import --db "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite" --group 101 C:/knowledge/guide.md
node src/cli.ts replay --db "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite" --group 101 --self 42 --event C:/knowledge/synthetic-event.json --demo
node src/cli.ts doctor
```

示例群号和机器人标识都是合成数据。`import` 支持 Markdown 和纯文本。重复导入返回 `unchanged`，修改内容后返回 `updated`。回放同一事件返回 `duplicate`。

移除 `--demo` 后，回放使用已配置的真实模型和合成 QQ 传输。默认使用 OpenAI Responses API，提供 `OPENAI_API_KEY` 后调用 `gpt-6-luna` 低推理档，不需要账号登录。自定义接口地址和模型见[本地配置说明](docs/configuration.md)。回放仍不会向 QQ 发消息。

完整离线验证由本仓库的 [.agents/skills/verify-qqbot](.agents/skills/verify-qqbot/SKILL.md) 维护，CI 使用相同的 `npm run verify`。证据位于 outputs/qqbot-verification，个人凭据和实际群助手不参与该命令。

切换模型前使用[代表问题验收](docs/model-acceptance.md)。没有回复时，使用[只读运行诊断](docs/operations.md#排查没有回复)核对进程、连接和消息阶段。

真实模型的核心场景质量评测见 [eval 使用说明](eval/README.md)。固定合成用例通过完整 Assistant 执行，语义标准由人工判分。离线演练与工程验证不代表回答质量通过。

产品规格见 [首版规格](docs/spec.md)。实施任务见 [GitHub 父规格](https://github.com/HiraHihiru/ni-hao/issues/1) 的子任务。

资料格式、搜索边界与运行变量见 [本地配置说明](docs/configuration.md)。

Notion 资料通过已授权连接导出为本地快照，再使用 `import-notion` 导入。页面 ID 用于更新同一来源，回答保留 Notion 原页链接。格式和步骤见 [Notion 快照导入](docs/notion.md)。

前台启动、带日期日志、只读数据库检查与在线备份见 [本地运维](docs/operations.md)。备份不覆盖已有文件，校验和恢复演练使用独立目标。

连接真实测试账号的步骤见 [启动 QQ 测试群问答](docs/napcat.md)。当前提供正向 OneBot WebSocket 客户端，账号登录由你本人在 NapCat 中完成。

真实 QQ、模型和搜索服务需要单独联调。自动测试使用合成资料。密钥和运行数据不进入仓库。
