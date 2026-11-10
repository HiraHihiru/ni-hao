# 协作约定

PR 标题和正文使用中文。技术名称、命令、标识符及 GitHub 自动关闭 Issue 所需的 `Closes` 等关键字保留原文。

验证使用本仓库的 [.agents/skills/verify-qqbot/SKILL.md](.agents/skills/verify-qqbot/SKILL.md) 和 `npm run verify`。配置、启动与故障排查先读 [docs/operations.md](docs/operations.md)。模型配置见 [docs/configuration.md](docs/configuration.md)。

开始验证前，使用验证技能的 `doctor` 确认输出的应用路径是目标工作树。快速故障回归入口为 `npm run verify:fast`，完整验证仍使用 `npm run verify`。

切换模型或验证知识回答时，读 [docs/model-acceptance.md](docs/model-acceptance.md)，以实际检索、答案词和来源通过为准。
