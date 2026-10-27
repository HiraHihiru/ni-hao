# 公开链接与联网补充

管理员可导入公开链接，资料不足的群提问可搜索并读取公开证据，网络故障要与无可靠信息区分。

## Sub-features

- `public-link-import` import-links 获取公开页面并入库。
- `web-supplement` 本地资料不足时使用搜索和网页证据回答。
- `public-page-body` HTML 优先提取顶层 main 或 role=main 正文；没有时保留全部顶层 article，再回退到 body。移除导航等模板内容，嵌套正文不重复。
- `web-excerpt` 联网补充从完整正文选择相关片段，并保留分散覆盖；每页最多 3500 字符，避免只取开头而漏掉后段依据。
- `web-boundary` 查询词投影、地址检查、跳转、响应上限和错误分类。

## How to get to it (user POV)

- 管理员执行 `node src/cli.ts import-links`，指定数据库、群范围与逐行 URL 文件。
- 群友 @ 助手提出现有资料不能完整回答的问题。
- 操作员可用不带 `--demo` 的 replay 重现相同问答路径。该路径会访问真实服务。

## Driving it with verify-qqbot

Preconditions:

- 默认离线 helper 不具备真实网络服务前提，不能证明 public-link-import 或真实搜索路径。
- 链接导入只需本轮独占数据库、已授权的公开 URL、公开网络与单独证据目录。问答补充还需 Tavily 和所选模型的有效配置：CommandCode key，或已授权且可实际调用的 ChatGPT 套餐。真实搜索不需要先安装 NapCat，真实群入口需要。

- 运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run`，查看本轮 tests 中 public-web、importer、assistant 的边界结果。
- 在 tests 输出核对 `test/public-web.test.ts` 的五项正文回归均通过：长文章后段与纯文本尾段进入证据、main 不被前置 teaser article 遮蔽、main 内后续 article 不丢失、无 main 时保留全部顶层 article 且嵌套不重复。长页场景还须保持每条摘录不超过 3500 字符、对外查询只含允许的公共词。
- 查看 `features.json`。publicLinkImport 必须为 NOT_DRIVEN_REQUIRES_PUBLIC_NETWORK，liveSearch 必须为 NOT_DRIVEN_REQUIRES_TAVILY，不能据测试通过改为 VERIFIED。
- 需要真实联调时先按应用 `docs/configuration.md` 配置仓库外凭据，再使用实际 import-links 与不带 demo 的 replay。捕获命令、入库后的只读状态、实际回答及其可访问来源。
- 搜索服务超时、读取失败与无可靠信息分别取证。没有足够资料或有效服务前提时报告阻塞原因，不改成纯知识库问题让它通过。

## Gotchas

- 链接导入需要公开网络，但不需要 Tavily 凭据。搜索补充需要 Tavily，二者的缺失前提不同。
- 本地假搜索与假 DNS 是生产网络边界替身，不是已经接入真实搜索服务的证据。
- 正文提取同时用于链接导入与搜索补充；3500 字符摘录限额只用于补充证据，不代表链接导入只保存网页开头。选段是有界启发式，不能保证覆盖任意长页的所有事实；证据仍不足时允许明确不知道。
- 安全策略拒绝的地址和查询应保留拒绝结果，不能关闭边界让场景通过。
