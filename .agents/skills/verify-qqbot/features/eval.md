# 静态评估、规则守卫与 Scenario 回归

应用提供离线静态评测集、规则防回退守卫、实验台账、跨模型自动裁判与 Scenario 端到端回归，用于区分离线结构验证与真实模型评测。详细设计与版本变更见 [评测说明](../../../../eval/README.md) 与 [评测变更日志](../../../../eval/CHANGELOG.md)。

## Sub-features

- `eval:check`（`eval/check.ts`）与 `eval:lint`（`eval/lint.ts`）校验 6 套版本化题集（`cases.json`、`seeds-v1.json`、`dev-v1.json`、`holdout-v1.json`、`final-test-v1.json`、`real-regression-v1.json`）与 `eval/coverage.json` 的结构完整性、跨集重叠、近重复题及确定性断言配置。
- `eval:guard`（`eval/rule-guard.ts`）对照基线 Git 提交拦截删题、删轮、放宽边界、移除禁词或金标、降级严重度及删除 `check` 等规则回退；将 `sufficient` 收紧为 `precondition` 或新增条目记为合法加严。
- `eval`（`eval/run.ts`）支持合成夹具离线回放与 `--live` 真实模型运行，提供 `--concurrency 1..8` 并发池、幂等 `--resume` 断点续跑、`--no-warmup` 与确定性断言分层（`sufficient` / `precondition`）。
- `eval/facilities.ts`、`eval/ledger.ts`（`npm run eval:ledger`）与 `eval/auto-judge.ts`（拆分为 `eval/judge-prompt.ts`、`eval/judge-transport.ts`、`eval/judge-calibration.ts`）负责汇总、前后对比、27 列实验台账入账、跨家族自动裁判（引用证据 6000 字符窗口）、双盲稳定性检查与人工校准绑定。
- `eval/casebank.ts`、`eval/capture-to-case.ts`、`eval/import-human.ts`、`eval/merge-dedupe.ts` 支撑样本沉淀、捕获转草稿、人工复核导入与去重。
- `eval:scenario`（`scenario-pilot/run.mjs`）与 `test:scenario`（`npm run test:scenario`）通过独立 `scenario-pilot/` 包验证多轮澄清、搜索失败与校准绑定；`scenario-pilot/reproduce-judge.mjs` 与 `scenario-pilot/judge-controls.mjs` 支撑裁判协议对照。

## How to get to it (user POV)

- 离线门禁与结构检查运行 `npm run eval:check`、`npm run eval:guard -- --base <ref>` 与 `npm run test:scenario`（均不读取个人 API 密钥、不发起外部网络请求）。
- 真实模型评测在加载仓库外凭据后运行 `node eval/run.ts --live --suite <suite.json> --trials 3 --concurrency 4 --out <report.json>`，随后按需执行 `eval/auto-judge.ts`、`eval/facilities.ts summary|compare` 与 `npm run eval:ledger -- append`。

## Driving it with verify-qqbot

- 运行 `node .agents/skills/verify-qqbot/scripts/verify.mjs run` 会自动执行 `eval-check`（`node eval/check.ts`，严格断网下校验 `ok: true`），并在 `tests` 阶段执行 `test/eval-*.test.ts`（覆盖断言 v2、并发断点续跑、裁判拆分、规则守卫、台账不变量与负向变异回归）。
- `npm run test:scenario` 由独立 CI 作业（`.github/workflows/ci.yml` 的 `scenario` 作业，上限 8 分钟）或维护时单独运行；`verify.mjs` 的 `features.json` 将其单列为 `NOT_DRIVEN_RUN_NPM_TEST_SCENARIO`，不与默认 `run` 混淆。
- 真实 `--live` 评测与跨模型裁判需仓库外模型凭据，由独立人工或 `eval-live-smoke.yml` 工作流执行，`features.json` 保留 `NOT_DRIVEN_REQUIRES_MODEL_CREDENTIALS`。

## Gotchas

- `final-test-v1.json` 与 `holdout-v1.json` 用于无偏回归与发布前终测，不得在开发调参循环中针对保留集反复过拟合。
- 未绑定 30 条以上人工复核样本的校准报告时，仅靠自动裁判得到的综合门禁保持 `blocked`（`llm-judge-exploratory-only`），即使机械门禁已通过也不能冒充人工发布验收。
- `npm run demo`（`scripts/demo.mjs`）是仓库自带的最小演示脚本，由 CI 单独运行，不属于 `verify.mjs` 的离线取证步骤。
