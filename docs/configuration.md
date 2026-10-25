# 配置本地运行环境

应用使用 Node.js 24。先在应用目录执行 `npm ci`。将凭据保存在仓库外，通过当前进程的环境变量传入。

## 模型与搜索

`COMMANDCODE_API_KEY` 是模型服务凭据。`COMMANDCODE_MODEL` 默认采用 `z-ai/glm-5.3-flash`。`COMMANDCODE_BASE_URL` 默认使用现有 CommandCode 兼容接口。

联网补充使用 Tavily Search API。配置 `TAVILY_API_KEY` 后，应用可以调用搜索并读取结果网页。未配置时，知识足够的提问仍可回答，知识不足的提问会明确报告外部服务不可用。真实搜索尚需使用可用凭据单独验证。

搜索词仅由当前问题命中的公共技术词表构造，不包含未匹配的自由文本，不从私有资料中生成查询。无法构造有效公共查询时会说明限制。这会漏掉部分罕见术语。词表不会从导入资料自动扩充。

网页读取仅接受公开 HTTPS 目的地址。每次跳转重新检查 DNS，实际连接固定到检查过的地址。地址策略依据 [IANA IPv6 特殊用途登记](https://www.iana.org/assignments/iana-ipv6-special-registry/)，保守拒绝 IETF 特殊用途段、文档段和转换地址，包含其中少数可全局路由的例外。

## 资料格式

文档导入支持 UTF-8 Markdown 和纯文本，最大 4 MiB。链接清单每行一个公开 HTTPS URL，每批最多 20 个，网页只读取 HTML 或纯文本。其他格式会明确失败。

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

SQLite 数据库保存资料、群可见范围和消息处理状态。应用另建一个运行锁数据库，避免多个进程同时恢复和发送同一个数据库中的任务。进程退出或崩溃后，操作系统释放数据库锁。

`doctor` 仅检查配置是否存在，不代表服务已经联调成功。`--demo` 使用合成模型与传输。真实 QQ、CommandCode、搜索和网页读取的结果分别记录。

来源引用包含实际使用资料的标题、章节定位或公开链接。应用不把 Windows 本地绝对路径当作群友可访问的链接。
