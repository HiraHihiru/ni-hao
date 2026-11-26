# 私有轨迹与捕获回放

schema 11 保留 `resolve-task` 端口，并采用仅持久化对话块的缓存生命周期，按实际顺序保存确认输入、结果或安全失败。摘要统计包含该端口，安全阶段展示包含 `task-resolution`。严格回放消费实际确认记录并比较发送与会话状态；旧 1–10 仅查看。`test/turn-capture.test.ts` 验证确认 ready、clarify、失败及顺序篡改。

维护范围为 core 离线行为。运行前执行 `scripts/preflight.mjs --scope core`。默认完整验证会通过 `test/*.test.ts` 包含下列测试，不读取生产数据库或真实模型凭据。

| 入口 | 证明与边界 |
| --- | --- |
| `run`、`replay` 的采集配置 | `test/turn-capture.test.ts` 驱动真实 `replay --demo`，写入独立采集目录，再通过独立 CLI 子进程回放。默认关闭，必须同时指定绝对本地目录和字面量回环 OTLP 地址。配置、导入、诊断入口不自动开启。 |
| `trace-replay --capture` | 在新 SQLite 中调用真实 Assistant，严格比较调用输入与顺序、完整消费、渲染发送、语义与送达结果、账本和短会话。TCP 和 fetch 均被拒绝的真实 CLI 子进程仍须成功。拒绝 `--db`，不构造真实模型、搜索和 QQ 客户端。 |
| `trace-inspect --capture` | `test/retro-diagnostics.test.ts` 驱动实际 CLI，验证安全摘要不包含私有 canary、显式内容分页、UTF-8 输出预算、旧源码只读查看、checksum 拒绝、旧发送结果和无效 metadata 隔离。环境 trace 配置不会启用采集，不接受数据库或远程 URL。 |
| 发送诊断 | `test/onebot-client.test.ts` 覆盖固定原因、有效 echo、关闭与写失败、重复确认和不重发；`test/turn-capture.test.ts` 覆盖 metadata 完整回放和旧 metadata-less 记录。捕获 root 与 send span 附安全诊断属性，不改变语义/送达/账本区分。 |
| 模型与工具轨迹 | 实际 SDK adapter 的离线 HTTP/SSE 响应夹具确认构造的提示词、模型文本、叶节点真实用量，以及缺失用量不补零。原生协议夹具检查 assistant/tool 消息配对，应用执行循环不计 token。 |
| 状态与会话 | 覆盖正常回答、第二候选澄清、格式错误后恢复、公开补充、模型错误通知，以及确认、失败、不确定和抛错的发送结果。并发发送者必须属于各自根节点，同会话排队单独可见。 |
| 拒绝不可靠回放 | 篡改、源码版本不符、顺序变化、多余调用均失败。取消后晚到回调不能改写已落盘文件。超限、恢复时缺少原状态和未记录的账本确认故障为 view-only。 |
| 失败隔离与隐私 | 本机 HTTP 接收夹具确认配置密钥、环境导出鉴权头和原始异常 canary 不落盘或发送。重定向不能访问目标，持续滴流的响应不能无限阻塞关闭。采集目录写入失败不改变回复或账本。 |

`test/fixtures/synthetic-env.ts` 与主验证 helper 清除继承的 `QQBOT_TRACE_*`。独立 live web-case 同样移除这些变量，避免沿用个人采集配置。

严格回放要求源码摘要匹配的 schema 11。schema 1、2、3、4、5、6、7、8、9、10 仍可查看。回复解释的当前引用和补充服务的固定失败详情随依赖输入、输出一并捕获；回放仍比较应用行为，不重放供应商生成。新版摘要展示安全数值 `modelUsage` 和 `modelProgress`，不包含提示词、推理文本或资料正文。`test/prompt-cache-cli.test.ts` 验证带精确提示词块的跨轮捕获和严格回放；`test/turn-capture.test.ts` 覆盖时间线、游标与浏览状态的隔离恢复和比较。

完整 `run` 成功后，`features.json` 的 `tracing.captureAndReplay` 与 `tracing.sdkUsageAndPrivacy` 记录行为套件的合成依赖覆盖；`tracing.phoenixPlatform` 与 `tracing.liveCollection` 保留未驱动状态。前两项不能作为后两项验收通过的依据。

上述夹具不证明 Phoenix 页面实际展示。新增平台验收需要独立本机 Phoenix 实例，驱动合成模型经真实 SDK 写入，核对实际入库父子树、完整内容、叶节点用量与 UI。不得把本机 HTTP 接收夹具或类型检查写成 Phoenix 验收通过。

真实 QQ、模型调用和联网搜索保持单独的 live 入口。采集完整内容需要操作者明确选择私有模式。不要为了验证默认离线行为重启生产实例。
