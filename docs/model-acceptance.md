# 验证模型切换

先用知识库里的代表问题验证模型，再启动问答助手。`doctor` 只检查配置，合成口令只证明接口能调用。

## 准备问题和预期来源

在仓库外保存 case.json。使用已导入知识源中的真实问题，并填写该来源实际保存的 HTTPS 链接。此命令适用于带来源链接的知识。

```json
{
  "schemaVersion": 1,
  "question": "根据知识库，Agent 评测体系的四个模块分别是什么？",
  "requiredAnswerTerms": ["离线评测", "在线评测与在线监控", "Case 挖掘与归因", "观测基建"],
  "expectedSourceUrl": "https://example.org/replace-with-your-source"
}
```

问题最长 2000 字符。最多声明 20 个答案词，每个最长 100 字符。整个文件最多 16 KiB。示例链接须替换为知识库里的原始来源。

## 调用当前模型

加载仓库外的实际配置，再从应用目录执行。

```powershell
. C:\qqbot-ops\config.ps1
node src/cli.ts doctor
node src/cli.ts model-check --db C:\qqbot-ops\data\knowledge.sqlite --group 101 C:\qqbot-ops\case.json
```

成功时返回 status=passed、mode=live-model、provider、model，以及三项 checks。答案必须包含所需词，引用必须来自实际检索结果并符合群回复的来源规则，且必须使用预期来源。失败时返回非零退出码。

模型调用抛出异常时，命令仍输出 schemaVersion=1 的 JSON 报告，status=failed，三项 checks 均为 false，evidenceIds 为空，并返回退出码 1。可选的 failure 只包含固定分类和允许的 HTTP 状态。例如 HTTP429 返回 `{"kind":"request","code":"http","httpStatus":429}`。HTTP429 本身不能区分限流与额度。未知异常仅返回 `{"kind":"internal","code":"unexpected"}`，不输出原始异常、响应正文或凭据。成功报告保留原字段，不附加 failure。

命令只读检索当前群的知识，不联网补充，不写消息账本，也不调用 QQ 发送接口。报告不输出问题、答案或证据正文。它会消耗一次所选模型的额度，失败不会自动换模型或重试。

使用 `--demo` 时输出 mode=synthetic-offline-demo，只验证检索和验收规则，不证明真实模型可用。`npm run verify` 在合成知识上同时检查成功、错误群和账本不变。

## 核对启动版本

提交代码后，在干净检出执行 `npm ci --ignore-scripts` 和 `npm run verify`。启动助手时，核对 ready 行中的模型、Git 提交和 gitDirty。工作区有修改时，提交号不能单独代表正在运行的文件。

最后在群里重新 @ 提问，核对实际答案、来源和单次回复。model-check 的通过不代替这一步。用量和模型权限仍由所选服务管理。
