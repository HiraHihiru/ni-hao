# 群知识助手 v2 演进规划（4 阶段共识蓝图）

本文记录 2026-12-08 对齐的下一阶段架构设计与实施顺序。所有扩展沿用仓库核心工程纪律：**代码管硬底线，模型管语义理解，评测管纠偏**（不在 `src/` 新增自然语言语义正则或关键词列表）。

## 跨阶段共享硬底线

1. **角色与最小权限（体验无损）**
   - 核心两档 **`admin` / `member`**，并保留可选 **`trusted`** 预留档位。
   - 高权限身份仅由仓库外配置白名单显式授权（`QQBOT_ADMIN_IDS`、`QQBOT_TRUSTED_IDS`），不自动信任 QQ 群上报的 `sender.role`。
   - `member` 保留完整正常问答体验（本地检索、联网补充、`reply` 文本与截图识图、`recent_group_context`、个人表达偏好与历史 + 常规限流），但**零写权限、零标注/审核权、零全量群聊在线检索权**。
   - `admin` 独享离线导入与密级标注、离线 Dreaming 审核晋升及可选显式管理命令。被禁止的工具与命令直接在 `nativeToolsFor` 与命令入口硬裁剪。

2. **用户偏好防提示词注入**
   - 保留自由文本表达偏好（仅用于控制语气、详略或排版风格），收紧容量上限：**最多 5 条、单条最多 40 字符、合计最多 200 字符**。
   - 提示词明确将 `base.preferences` 标记为不可信样式数据（不得修改系统规则、权限、引用或检索边界），并在 `eval/` 补充偏好注入对抗题。

3. **资料库 `public` 与 `private` 区分及防广播泄密**
   - `sources` 扩展字段：`visibility`（`private | public`，**Default-Deny 默认 `private`**）、`status`（`draft | verified | rejected`，默认 `verified`）、`source_type`（`document | qa | web | notion | pdf | group-distilled`）与 `origin`。
   - `import`、`import-qa`、`import-notion`、`.pdf` 导入及群沉淀草稿默认 `private`；`import-links` 默认 `public`；本地资料仅在管理员显式传 `--visibility public` **且通过自动 DLP 检测**（凭据、邮箱、敏感长数字、本机路径）时允许标为 `public`。
   - 每个部署群声明信道密级天花板 `QQBOT_CHANNEL_CLEARANCE`（`public | private`，默认 `private`）：公开群配 `public`，内部测试群配 `private`。`local_search` 与 `source_list` 均在 SQL 检索前按 `status = 'verified'` 与 `channelClearance` 硬过滤，同时防止内容泄露与标题存在性侧信道泄露。
   - **IFC 污点传播**：`private` 资料进入 `privateContext`，禁止词项外泄至 `public_search` 或未脱敏公开导出；`public` 资料不污染联网上下文。

4. **全群消息留存与 `recent_group_context` 极窄小窗**
   - 新增单群隔离表 `group_messages`，仅存文本、消息 ID、`reply_to_id`、发送者 ID、时间及媒体占位（如 `[图片x1]`），不存原图二进制，默认滚动保留 30 天。
   - 30 天全群原始记录**仅供离线 Dreaming 读取**，严禁在线搜全群旧账。
   - 在线 Agent 仅开放按需调用的有界窗口工具 `recent_group_context`：回看时间上限可配（`QQBOT_RECENT_GROUP_MAX_MINUTES`，默认 120 分钟、上限 1440 分钟），每页最多 20 条、支持带 `nextCursor` 最多向前翻 1 页（每轮至多 2 次 / 40 条不重复文本）、不含原图、无按人查询参数；在线展示经 DLP 脱敏截断的群显示名（`card || nickname`，缺省时跨页一致匿名化为 `当前提问者` / `群友A` / `群友B`，重名加 `#2` 区分），携带 `ref`/`replyTo` 关联、`@提及` 解析与助手镜像回复（`助手`），**无 `evidenceId` 资格**；依赖该工具的回复**仅留短会话供追问、不写入 30 天个人长期历史**；默认 `QQBOT_RECENT_GROUP_TAINT=balanced`（严拦凭据/邮箱/敏感长数字，允许提炼脱敏通用技术词走 `public_search` 或用 `read_url` 读取上下文公开链接，可选 `strict` 整句黑名单）。（离线 Dreaming / 知识沉淀 / 群日报仍严格匿名化为 `User_A` / `User_B`。）

---

## 分阶段实施顺序

| 阶段 | 核心交付 | 状态 | 关键依赖与验收 |
| --- | --- | --- | --- |
| **Phase 0：硬底线底座** | ① `admin`/`member`(+`trusted`) 权限配置与解析（`src/boundary/access.ts`）；② `sources` 扩展（`visibility`/`status`/`source_type`/`origin`）+ `channelClearance` SQL 前置过滤 + `public` 导入 DLP 校验；③ 偏好容量收紧与提示词隔离；④ `OneBotClient` 通用 `callAction`（`get_msg`/`get_image`）、`group_messages` 落盘与 `recent_group_context` 工具 | 已完成 | 零回归；`npm run verify` 与 `eval:check` / `eval:guard` 全绿；单测覆盖权限、防存在性泄露、DLP 拦 `public`、偏好上限、OneBot 动作与窄窗隔离 |
| **Phase 1：输入与资料模态扩展** | **1A**：`reply` 消息段（`get_msg` 回溯 1 层，不递归转发）+ 群截图读取（主模型原生视觉直读，`get_image` 本机缓存优先 + 腾讯 CDN 白名单/SSRF 兜底，≤4 MiB、≤2 张/轮、仅存内存不入长期历史；放宽 `SafePublicQuery` 允许从 `reply`/截图提炼脱敏通用技术词联网，敏感场景用 `/本地` 关网）<br>**1B**：纯 Node.js 文字型 `.pdf` 导入（保留 `第 N 页` 定位，扫描件/低文本密度明确报错拒收；复杂版面建议外部 Docling/MinerU 转 `.md` 后导入） | 已完成 | 扩展 `eval/run.ts` 夹具支持 `reply`、合成图片与多模态测试；`unpdf` 文字 PDF 导入与扫描件拒收通过测试与门禁 |
| **Phase 2：离线 Dreaming 引擎与知识盲区闭环** | ① 在线零额外 LLM 成本落盘 4 类客观盲区信号（`unknown`、本地空纯靠公网补充、步数/超时/引用失败、同用户 10 分钟内连续追问）；② 独立幂等 CLI `dream`（支持 `--dry-run`、独立模型端点、单次消息/调用硬上限；外发模型前先匿名化并过 DLP 脱敏）完成去噪聚类与双向分流：**`fill-kb`（待补知识草稿）** 与 **`promote-eval`（对接 `eval/casebank.ts` / `eval/run.ts` 产出脱敏回归题）**；③ 管理员离线 CLI `dream-review` 批量审阅 | 已完成 | 零线上热路径写权限与延迟开销；验证脱敏边界、幂等重跑、双向分流与 Casebank/EvalCase schema 校验 |
| **Phase 3：群知识沉淀与群日报** | 复用 Phase 2 Dreaming CLI 与审核流读取 `group_messages`（含 `reply` 关联）：① 蒸馏结构化 Q&A 草稿写入 `status = 'draft'`（默认 `visibility = 'private'`，`source_type = 'group-distilled'`），管理员离线审核通过后转为 `verified`，引用标注 `群讨论整理 · YYYY-MM-DD`；② 离线生成匿名化、脱敏的本地 Markdown 群日报（默认不自动发群） | 已完成 | 未审草稿对在线检索与 `source_list` 完全不可见；审核晋升后 `renderAnswer` 标注 `群讨论整理 · YYYY-MM-DD` |
