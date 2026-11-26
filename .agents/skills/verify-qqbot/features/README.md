# qqbot verification map

这张地图维护 当前应用仓库的用户入口与证明标准。先读本索引，再读取相关功能文件。默认 helper 覆盖全部离线场景，真实外部服务入口单独报告。

## Baseline preconditions

- 维护前先执行 `scripts/preflight.mjs --scope core`；需要整轮真实外部验收时使用 `--scope full` 并提供当前可用路线声明。前提检查不代替实际驱动，外部缺项与修正能否交付分别报告。
- Node.js 24，应用依赖已安装，helper doctor 返回 `READY_FOR_OFFLINE_DRIVE`。
- 每轮独立临时目录，合成群 101、另一个群 102、合成机器人 42，不使用实际用户账号。
- 本地文档与问答由 helper 生成。所有资料变更通过实际 CLI 完成。
- CLI 回放使用 `--demo` 或 `--agent-demo`，并禁止 Node TCP 与 fetch。前者是传统合成模型，后者是合成 Agent；现有协议测试仅允许回环网络。
- 不启动真实 NapCat，不读取或复用个人服务密钥，不驱动用户已运行的实例。

## Driving conventions

从应用仓库根目录运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`。每轮参数、输入和结果在返回的证据目录中。数据库只读快照用于核对副作用，不用于制造测试前提。

开发时可先用 `npm run verify:fast` 运行五个既有故障与原生协议测试文件。完整验证同样先执行此入口，失败不会进入长套件。完整套件保留所有测试，没有因快速入口而跳过文件。

子命令执行中可读取编号 stdout/stderr 的有界尾部。stderr 每五秒输出无正文的 running 元数据；最终计数和通过结论仍以测试结束结果为准。`test/child-capture-progress.test.ts` 和 `test/verify-failure-evidence.test.ts` 检查退出前日志可见、观察失败清理与元数据不泄漏正文。

`verify.mjs run` 包含 `web-case-offline`：空知识库、假 DNS/Tavily 响应、真实 Assistant 与抓取链路、捕获传输。单独复跑用 `node .agents/skills/verify-qqbot/scripts/web-case.mjs`；显式 `--live` 才读取 provider 配置并执行一次真实 replay。

## Proof and skip reporting

操作、输出、退出码和持久状态需要对应。资料导入成功后必须能查询并出现在回答来源中。重复消息不能通过空输出含糊通过，应明确得到 duplicate 且数据库仅记录一次处理。清理后保留证据。

`VERIFIED_OFFLINE` 不是整张功能地图或生产环境通过。`features.json` 必须列出真实网络、模型和 QQ 入口的未验证状态。本轮复用的测试若因平台跳过，应按原测试报告保留，不能忽略。

维护输出分别说明 correction readiness 和 external coverage。已证明的修正可交付时不因无关外部入口未执行而滞留；其受影响路径未验证时仍不可交付。外部覆盖 partial 时列出缺项，只有声明范围全部实测才可写 complete。

## Features

- [提示词缓存复用](prompt-caching.md) 覆盖实际请求结构、SQLite、跨进程接续、失效、用量和严格回放。供应商缓存收益另行验收。
- [本地资料导入与更新](documents.md) 包含实际 import、同源更新和持久化。
- [群提问回放与来源](replay.md) 包含结构化 @、引用、重启去重、群隔离、列表检索、单一应用循环、原生工具协议、一次修正、公开配置与偏好、资料目录、文本任务边界、带引用的近期回复解释、拒绝通知分类，以及 model-check 模型验收。
- [精选问答导入](curated-qa.md) 包含 import-qa 及回答中的出处。
- [Notion 快照导入](notion.md) 包含稳定页面身份、重复导入、更新替换与 Notion 原页引用。
- [启动与数据库维护](operations.md) 包含维护 CLI（`src/ops/maintenance.ts`）、`services-preflight`、diagnose 只读诊断、本地 OneBot 夹具的 Windows 启动器，以及单独的真实 NapCat 验收。
- [公开链接与联网补充](web.md) 包含本地优先门控、指定 URL 预读取与续读、网页正文提取、长页有界摘录、查询去重、搜索与页面失败分类、捕获式离线问答与安全边界；真实链接导入和搜索入口单独报告。
- [NapCat 群会话](runtime.md) 区分本地 OneBot 协议取证与真实 QQ 验收。
- [私有轨迹与捕获回放](tracing.md) 包含默认关闭的完整内容采集、实际 SDK 叶节点用量、隔离 SQLite 回放、隐私 canary 和导出失败隔离。
- [历史时间线、回忆与明确偏好](memory.md) 覆盖收到的问题与确认回复、日期列表与续页、详情、有限搜索、保留与删除、偏好非破坏性更新和隔离回放。真实 QQ 与模型记忆质量单独报告。
- [静态评估、规则守卫与 Scenario 回归](eval.md) 覆盖 `eval:check`、`eval:guard`、`eval:ledger`、跨模型自动裁判与 `scenario-pilot` 回归边界；真实模型与裁判评测单独报告。
