# 配置本地运行环境

应用使用 Node.js 24。先在应用目录执行 `npm ci`。将凭据保存在仓库外，通过当前进程的环境变量传入。

## 模型与搜索

默认模型供应商为 OpenAI。设置 `OPENAI_API_KEY`，可选设置 `OPENAI_MODEL`（默认 `gpt-6-luna`）和 `OPENAI_BASE_URL`（用于自定义 HTTPS 兼容端点）。默认向 SDK 请求 `low` 推理，DeepSeek 官方端点使用下述兼容策略；如需调整非 DeepSeek 端点的思考强度与主请求输出长度上限，可设置 `QQBOT_MODEL_REASONING_EFFORT`（可选 `none`、`minimal`、`low`、`medium`、`high`、`xhigh`，默认 `low`，后台会话压缩仍保持默认）和 `QQBOT_MODEL_MAX_OUTPUT_TOKENS`（`256` 至 `32768` 的整数，默认 `1800`）。示例值仅作格式说明：

```powershell
$env:OPENAI_API_KEY = 'sk-example-replace-me'
$env:OPENAI_MODEL = 'gpt-6-luna'
$env:OPENAI_BASE_URL = 'https://api.example.com/v1'
```

`OPENAI_BASE_URL` 未设置时使用官方 API 地址；自定义地址必须是 HTTPS。该集成使用 `@ai-sdk/openai` 的 Responses API。若旧配置设置了 `QQBOT_MODEL_PROVIDER=chatgpt`，请改为 `QQBOT_MODEL_PROVIDER=openai`；旧 OAuth 登录和本地 ChatGPT 会话不再使用。

DeepSeek 官方 Responses 接口沿用 `QQBOT_MODEL_PROVIDER=openai` 的 SDK 适配器，设置 `OPENAI_BASE_URL=https://api.deepseek.com`、`OPENAI_MODEL=deepseek-flash`，并通过仓库外配置传入官方 API key。仅当 URL origin 为 `https://api.deepseek.com` 时，应用通过 SDK 的 `reasoningEffort=none` 与 `forceReasoning=true` 显式关闭思考，避免思考模式拒绝必选工具。策略同时用于原生工具、JSON 动作、传统回答与独立任务确认。参见 [DeepSeek Responses 参数](https://api-docs.deepseek.com/api/create-response/)。子域名、相似域名和非默认端口不启用该策略。

官方端点的公开模型信息显示供应商 `deepseek`。用量与请求进展中的 `provider=openai` 表示 SDK 协议适配器，实际端点由 `OPENAI_BASE_URL` 决定。推理兼容策略纳入提示身份，策略变化会使旧提示会话失效。其他兼容端点保持默认 SDK 推理配置。

CLI 默认使用 `QQBOT_MODEL_TOOL_MODE=native`，通过 Responses 原生 tools 传递工具 schema。应用每次只接受一个工具调用，并将结果关联到实际调用 ID。兼容端点必须支持流式工具调用及带工具结果的后续请求。端点不支持时可明确设置 `QQBOT_MODEL_TOOL_MODE=json`，改用结构化动作 JSON；程序不自动切换协议或供应商。

原生工具目录仅按公开网络权限生成：`publicWeb` 允许时包含 `public_search` 与 `read_url`，其余核心工具（含 `self_info`）保持稳定暴露以利于路由与提示缓存复用。代码边界保证模型自编的 `self-info` 文本绝不直接输出，始终由应用渲染可信配置、能力清单或当前用户偏好；语义路由由提示词引导并由离线与线上评测守门。本人保存的表达偏好也可通过 `finish` 的 `contextual basis preferences` 回答，由应用渲染当前保存值。

自定义兼容端点默认不发送显式缓存断点。在 `json` 模式下，若端点拒绝 JSON Schema 输出参数，可明确设置 `OPENAI_STRUCTURED_OUTPUT=prompt`，由提示词要求 JSON，SDK 仍在本地严格校验结果 schema。默认值 `schema` 同时要求服务端约束输出。`OPENAI_STRUCTURED_OUTPUT` 不控制原生 tools 模式。两种协议均保持引用检查、请求预算和失败不自动重试。

CommandCode 仍可显式选择：设置 `QQBOT_MODEL_PROVIDER=commandcode` 并提供 `COMMANDCODE_API_KEY`。可用 `COMMANDCODE_MODEL` 与 `COMMANDCODE_BASE_URL` 配置模型及兼容接口。两种供应商均不会在失败时自动回退到另一方。

检索预算集中在 `src/knowledge/search-budget.ts`。当前默认值如下。

| 边界 | 当前默认 |
| --- | --- |
| Agent 步数 | 8 |
| 单轮处理期限 | 120 秒 |
| 单次模型请求期限 | 45 秒 |
| 单次联网补充期限 | 45 秒 |
| 独立网页读取期限，如链接导入 | 30 秒 |
| 每次搜索结果页数 | 5 |
| 单页响应大小 | 2 MiB |
| 每页摘录字符 | 6000 |
| 证据条数 | 12 |
| 证据总字符 | 48000 |
| 问题字符 | 4000 |
| 搜索查询字符 | 160 |
| 回答正文字符 | 6000 |
| 诊断阶段留存 | 34 |

联网补充的搜索和并行网页读取共享 45 秒，不为每页另设 30 秒期限；整轮取消信号也会中止这些请求。证据先按 ID 去重，再按单条、条数和总字符预算装入模型，保留较早取得的资料。

这些数值是本次选定的有界运行起点，尚未经过回答质量优化。


模型请求默认首包等待期限为 60000 毫秒。`QQBOT_MODEL_TIMEOUT_MS` 可覆盖该基准等待期限；`QQBOT_MODEL_FIRST_EVENT_TIMEOUT_MS` 限制从请求开始到首个完整事件的等待；`QQBOT_MODEL_PROGRESS_TIMEOUT_MS` 限制首事件后无有效进展的间隔。三者均接受 1 至 180000 的十进制整数。对于流式 OpenAI 请求，若未显式设置后两项环境变量，系统会自动按基准等待启用首事件期限，并在首包到达后提供 30000 毫秒（不超过基准值）的进展停滞检测与最多额外 45000 毫秒的流式总时长宽限（总上限 180000 毫秒）。配置解析集中在 `src/model/model-settings.ts`，同时用于运行、回放和模型检查。整轮对话仍受 `SEARCH_BUDGET.turnMs`（180 秒）上限约束。

SSE 心跳注释不算事件，元数据事件不重置进展期限。非空文本、推理文本和工具参数 delta 才算有效进展。非流式兼容响应记录首个正文块与正文完成时间。数值里程碑见[模型阶段诊断](operations.md)。

Responses 响应流上限为 1 MiB，生成上限为 1800 tokens。AI SDK 负责单次流式模型请求，Assistant 拥有唯一的工具执行循环。模型动作与指定链接的预读取共享最多八步；一次引用或信息获取修正也占用该预算。只有正常完成的响应才可使用，截断响应即使含合法 JSON 也拒绝。查询边界、证据检查和引用渲染仍由应用负责，模型没有直接群消息发送权限。

Agent 的 `act` 请求受上述主请求配置约束；主提示使用 XML 分节指令，不再发送独立的二次 `resolveTask` 确认请求。非事实动作和 answer-only Legacy 模型保持对应路径。

联网补充使用 Tavily Search API。配置 `TAVILY_API_KEY` 后，应用可以调用搜索并读取结果网页。未配置时，知识足够的提问仍可回答，知识不足的提问会明确报告外部服务不可用。真实搜索尚需使用可用凭据单独验证。

Agent 可以提出一般主题的公开查询。外发前检查明显凭据、邮箱、长数字标识符、URL 和路径。查询只能使用当前问题中的内容和从问题命中的已知公共术语；若提议包含其他词，会在允许的条件下回退到用户原问题。搜索服务不接收本地知识片段。检测无法保证识别所有自然语言秘密，主动提问的原文可能发送给搜索服务；请勿在提问中包含凭据。

网页读取仅接受公开 HTTPS 目的地址。每次跳转重新检查 DNS，实际连接固定到检查过的地址。地址策略依据 [IANA IPv6 特殊用途登记](https://www.iana.org/assignments/iana-ipv6-special-registry/)，保守拒绝 IETF 特殊用途段、文档段和转换地址，包含其中少数可全局路由的例外。

用户在当前问题中明确给出的链接会先读取，再交给模型处理。概览请求会读完预算内的短页，长页会取开头和后续代表性片段。针对具体内容的问题会优先读取匹配的段落。`read-url` 也可读取本轮公开搜索已返回的链接，直接读页无需 Tavily 凭据。

每轮最多读两个不同 URL、四个不同片段，每段最多 6000 字符。每页保留最多 48000 字符以供续读。正文覆盖不完整时，回答开头会说明读到的范围。来源按网页合并，并标注用到的章节或片段。同一行的链接与指令粘连且含义不明时，应用会要求分开提供。

## 资料格式

寒暄、澄清、事实引用与按用户隔离的短会话规则见[短会话与回答类型](conversations.md)。会话使用现有 SQLite，无需新增 SDK、模型供应商或服务凭据。

文档导入支持 UTF-8 Markdown、纯文本（最大 4 MiB）以及文字型 `.pdf`（通过 `import-pdf` 或 `import` 自动识别，单文件最大 16 MiB、最多 200 页，保留 `第 N 页` 定位）。纯扫描件或可抽取文本不足的 `.pdf` 会明确报错拒收，建议先用 Docling 或 MinerU 等工具转为 Markdown 后导入。链接清单每行一个公开 HTTPS URL，每批最多 20 个，网页只读取 HTML 或纯文本。其他格式会明确失败。

## 视觉识图与引用回复边界

- `QQBOT_MODEL_VISION`：可选 `on` / `off`。OpenAI 兼容端点默认开启视觉识图（DeepSeek 端点及 `commandcode` 默认关闭）。当用户发送或引用图片但当前模型不支持视觉时，直接提示改用文字描述或切换模型。
- `QQBOT_ONEBOT_CACHE_DIRS`：可选的 OneBot 本地缓存根目录白名单（按操作系统路径分隔符分隔，Windows 使用 `;`，Linux/macOS 使用 `:`；仅接受绝对本地目录路径，拒绝相对路径与 UNC 路径）。**默认关闭（不读取任何本地路径）**：未配置时，`get_image` 与 `get_file` 返回的本地路径会被直接跳过，并安全回退到 `base64` 或腾讯图床/文件 HTTPS 白名单下载。仅当 NapCat 与助手部署在同一主机且需要直接读取本地缓存时，显式将其设为 NapCat 缓存目录；读取前会做 `lstat` 常规文件校验与 `realpath` 目录边界收口（拒绝目录外路径、父目录符号链接逃逸与叶节点符号链接），切勿填入 `/tmp`、用户主目录或工作目录等宽泛路径。
- 单轮最多读取 2 张图片（当前消息及 1 层 `reply` 引用消息，不递归展开合并转发），仅支持 4 MiB 以内的 PNG/JPEG/WEBP/GIF；仅当配置 `QQBOT_ONEBOT_CACHE_DIRS` 且目标文件位于白名单缓存目录内时才读取 OneBot `get_image` 返回的本地缓存文件，回退时仅允许 `base64` 或腾讯图床 HTTPS 白名单下载。图片二进制不落盘、不写入长期历史或私有轨迹。
- 允许从 `reply` 引用与截图中提炼脱敏后的通用技术关键词走 `SafePublicQuery` 联网，但仍拦截任何凭据、邮箱、敏感长数字及本地私有资料词；敏感场景可通过 `/本地` 显式禁止联网。

## 权限与资料密级配置

- `QQBOT_ADMIN_IDS` 与 `QQBOT_TRUSTED_IDS`：仓库外配置的逗号/空格分隔 QQ 号白名单，用于授权 `admin` 与可选 `trusted` 角色，不自动信任 QQ 群上报的 `sender.role`。
- `QQBOT_CHANNEL_CLEARANCE`：当前群的信道密级上限（`private` 默认，或 `public`）。设为 `public` 时，`local_search` 与 `source_list` 仅返回 `status='verified'` 且 `visibility='public'` 的资料。
- `QQBOT_RECENT_GROUP_MAX_MINUTES`：在线 `recent_group_context` 回看时间上限（整数 1–1440 分钟，默认 `120`，即 2 小时）；单页最多 20 条，支持通过 `nextCursor` 最多向前翻 1 页（每轮最多 2 次、合计至多 40 条不重复上下文）。在线返回展示经 DLP 脱敏截断的群显示名（优先 `card`，其次 `nickname`，缺省时退回 `当前提问者` / `群友A`）、消息关联编号 `ref`/`replyTo`、解析后的 `@提及` 与助手历史回复（`助手`）；调用过该工具的回复仅留短会话、不写入 30 天个人长期历史。离线 Dreaming、知识库沉淀与本地日报继续严格匿名化为 `User_A` / `User_B`。
- `QQBOT_RECENT_GROUP_TAINT`：近期群聊上下文进入联网工具的防泄露策略，默认 `balanced`（拦截其中的凭据、邮箱、敏感长数字，允许提炼脱敏通用技术词走 `public_search` 或用 `read_url` 读取上下文中出现的公开 HTTPS 链接；私密知识库仍严格全文拦截）；设为 `strict` 时对整段近期群聊做全文黑名单拦截并禁止从中读取网页。
- `--visibility private|public`：`import`、`import-qa`、`import-notion` 默认按 `private` 入库；显式指定 `--visibility public` 时会在入库前执行 DLP 敏感检查（拦截密钥、邮箱、敏感长数字与本地路径）。`import-links` 默认 `public`。

## 离线 Dreaming 配置

离线 `dream` 任务与在线主服务隔离模型配置，详细使用与 `dream-review` 审核流程见[离线 Dreaming 与沉淀](dreaming.md)：

- `QQBOT_DREAM_API_KEY`：离线 Dreaming 专用 API key；未设置时回退到 `OPENAI_API_KEY`。
- `QQBOT_DREAM_MODEL`：离线 Dreaming 专用模型名；未设置时回退到 `OPENAI_MODEL`（默认 `gpt-6-luna`）。
- `QQBOT_DREAM_BASE_URL`：离线 Dreaming 自定义 HTTPS 接口；未设置时回退到 `OPENAI_BASE_URL`。
- 离线演示与单测支持 `dream --demo`（使用 `DemoDreamModel`，不发起外部网络请求）。

精选问答使用 JSON 数组。`origin` 为可选的原始出处说明。

```json
[
	{
		"question": "Agent memory 如何使用？",
		"answer": "长期记忆保存跨会话信息。",
		"origin": "公开资料标题与章节"
	}
]
```

在相同路径重新导入问答文件，会整体更新该文件的知识内容。文档和网页更新使用相同知识源身份，不无限累积旧分块。

```powershell
node src/cli.ts import-qa --db "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite" --group 101 C:/knowledge/qa.json
node src/cli.ts import-links --db "$env:LOCALAPPDATA/GroupKnowledgeAssistant/knowledge.sqlite" --group 101 C:/knowledge/links.txt
```

命令中的标识为合成示例。替换为你的测试群配置。链接批次有一项失败时，命令返回非零退出码，并报告逐项结果，已成功的链接仍保留。

## 数据与验证

切换模型时，按[验证模型切换](model-acceptance.md)准备代表问题，使用 `model-check` 检查实际检索、回答和来源。排查运行中的单条消息使用 `diagnose`，见[本地运维](operations.md)。

SQLite 数据库保存资料、群可见范围和消息处理状态。应用另建一个运行锁数据库，避免多个进程同时恢复和发送同一个数据库中的任务。进程退出或崩溃后，操作系统释放数据库锁。

`doctor` 仅检查配置是否存在，不代表服务已经联调成功。`--demo` 使用合成模型与传输。真实 QQ、CommandCode、搜索和网页读取的结果分别记录。

来源引用包含实际使用资料的标题、章节定位或公开链接。应用不把 Windows 本地绝对路径当作群友可访问的链接。
