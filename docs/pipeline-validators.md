# 流水线验证器（Pipeline Validators）

## 概述

Loom 流水线用声明式 validator 替代"只看 PASS 文本"。每个阶段离开前，状态机运行一组确定性 validator；任一失败则阻断推进。validator 在 `templates/workflow.yaml` 的 step 上通过 `validators` 字段声明，也可由 `step_catalog` 或状态机隐式追加。

## validator 注册表

`src/core/pipeline-engine.js` 的 `ADVANCE_VALIDATORS` 注册表：

| validator id | 生效阶段 | 说明 |
|--------------|----------|------|
| `task-state-closure` | `executing` | 每个 `tasks/Tn.md` 都有对应 `task-states/Tn.state.json` 且 status 为 done，无多余/缺失 |
| `requirement-task-closure` | `executing` | `spec.md` 中每个 `REQ-xxx` 至少被一个 task frontmatter `requirements` 引用 |
| `planning-artifacts` | `planning` | `traceability.json` 存在，每个 REQ/behavior 至少映射到一个 task（tests/evidence 可空） |
| `verification-artifacts` | `verification`（显式声明） | `test-report.md`/`verify-report.md` PASS 覆盖每个 REQ，`requirements.json`/`traceability.json` 闭环，引用文件真实存在 |
| `detail-expansion-pass` | `detail-expansion` | 每个 behavior 有结构化 test_plan，必要维度齐全，无待澄清或占位描述 |
| `artifact-analysis-pass` | `analyze-artifacts` | spec、requirements、task 与 traceability 的映射一致 |
| `convergence-pass` | `converge` | tests/evidence 指向可读取的非空本地文件；失败回流 executing，最多 3 轮 |
| `review-receipts-pass` | 显式声明的阶段/审批门禁 | 每个任务和必需角色的最新 v3 审查收据必须为 PASS、有效签名、当前快照，报告及 findings 哈希一致；已知阻断 finding 也必须关闭 |
| `diff-within-ownership` | 显式声明的阶段/审批门禁 | 相对初始化提交检查工作区、暂存区、后续提交和未跟踪文件，变更必须在任务 owns 并集内（另有单 task 增量检查 API `validateTaskOwnership`） |
| `diff-quality-pass` | 显式声明的阶段/审批门禁 | 扫描新增代码 diff 中的偷懒残留（`TODO/FIXME`、空 `catch`、`it.skip/only`、`debugger`、连续 5 行以上注释代码）；需要 `ownership_base_commit` |
| `frozen-expectations-pass` | 显式声明的阶段/审批门禁 | 强制 `medium` / `high` 复杂度任务存在冻结实现包并通过 `--check-expectations`（允许执行期更新 `traceability.json` 的 `tests`/`evidence` 与 behavior `status`） |
| `no-blocking-findings` | 显式声明的阶段/审批门禁 | 检查 findings/*.json；缺失/无效账本、未关闭 error/blocker、缺少当前可信测试关闭证据均阻断 |
| `quality-profile-pass` | 显式声明的阶段/审批门禁 | 质量档案全部命令必须有当前、完整、可信签名的实际 runner 收据；使用外部 `LOOM_RECEIPT_PUBLIC_KEY`，不能只看质量报告 PASS |

后六项已实现，但默认模板未静默启用，不能将“可用”误报为所有旧流程均已强制执行。审查、关闭证据及权限边界见 [policy-gates.md](policy-gates.md)；质量档案见 [quality-profiles.md](quality-profiles.md)。

工作流加载时会拒绝未知 validator、重复 step/validator、无效 reviewer 数组、非布尔 evidence/runner 字段及缺少报告门禁的 runner step。动态初始化、调整和推进也校验相同字段。此处是策略相关的早期契约校验，不是完整的工作流图或宿主能力校验。

## workflow.yaml 声明

feature / refactor 主线在对应 step 上显式声明：

```yaml
- id: planning
  validators: [planning-artifacts]
- id: executing
  validators: [task-state-closure, requirement-task-closure]
- id: verification
  validators: [verification-artifacts]
```

quickfix / chore / hotfix / bugfix 等轻量流程不在 verification 声明 `verification-artifacts`，避免无 spec/plan/test-report 的流程被 full validator 阻断。

`step_catalog` 也声明同样的 validators，由 `tests/templates.test.js` 的 `keeps step_catalog validators aligned with pipeline validators` 测试防漂移。

有 `verification` 执行证据门禁且后续包含 `code-review-response` 的流程，在最终阶段完成前
复核 `verify-report.md` 对应的真实验证收据和当前候选快照。有效的原收据可直接复用。
审查补丁或收尾操作改变了快照时，在所有写入完成后用 `loom verify run` 重跑验证，
并刷新引用了旧验证报告的 handoff。隔离工作树使用同一仓库中交接指向的候选目录。
已有流程若仅有旧格式的文本报告，在首次通过此收尾检查前需生成 v2 执行收据。

## 审批门禁

`approve()` 除常规检查外：

- `approval_requires`：human-approval gate 通过前必须存在的文件。feature/bugfix/refactor 的 `review-gate` 声明 `approval_requires: [review-feedback.md]`。
- `review-feedback.md` verdict 校验：必须 `verdict: PASS`，不能含 `BLOCKER` / `FAIL` / `CHANGES_REQUESTED` 等阻断标记。
- 审批指纹：`approvalArtifactPaths()` 收集审批时的关键 artifact sha256，写入 stage history。后续 `advance()` 通过 `checkApprovalFreshness` 检测变化并阻断。
- `APPROVAL_FINGERPRINT_EXCLUDES`：`traceability.json` 被排除，因为 executing 阶段允许合法更新该账本。
- 显式配置的 validators 也会在 `approve()` 中执行，不能通过人工审批入口绕过 ownership、review 或 blocker 策略。

## handoff 指纹

`state-store.writeHandoff()` 记录 artifact 指纹用于检测 stale handoff。`MUTABLE_LEDGER_ARTIFACTS` 排除 `traceability.json`，避免执行期合法更新被误判为 stale。

## 产物校验脚本

| 脚本 | 说明 |
|------|------|
| `skills/loom-writing-plans/scripts/validate-plan.mjs` | plan/tasks/requirements/traceability 一致性；`complexity` 枚举与复杂度下限；`medium/high` 五节契约与参考实现路径存在性；依赖环；owns 冲突 |
| `skills/loom-verification-before-completion/scripts/verify-artifacts.mjs` | test-report/verify-report PASS + REQ 覆盖；requirements/traceability 闭环；引用文件存在 |
| `src/core/requirements.js` | requirements.json 生成/校验；behavior status 状态机 |
| `src/core/traceability.js` | traceability.json 生成/校验；REQ/behavior 级闭环；引用文件解析 |
| `src/core/implementation-packets.js` | implementation packet 生成/校验、`expectations_sha256`（`--check-expectations`）与 `medium/high` 冻结预期检查 |
| `src/core/diff-quality.js` | 新增 diff 偷懒检测（`diff-quality-pass`）与隔离 worktree 基线回退测试强度校验（`checkBaselineRevertTestStrength`） |
| `src/core/di-smell.js` | JS/TS AST 级 DI 异味启发式扫描（仅警告，交审查维度 7 裁决） |
| `src/core/receipts.js` | 结构化收据构建/写入/校验；日志存在、非空、SHA-256 和 artifact fingerprint 校验；限制日志目录逃逸 |
| `src/core/evaluators.js` | 顺序聚合 requirements / architecture / security-test 静态检查；缺少必需输入时 FAIL，不代表独立 Agent 语义审查 |

### 引用完整性与行为验证

`loom_converge` 的机器报告使用 `classification: mapped` 和 `coverage.reference_coverage`，不再将文件存在率称为 `behavior_coverage`。报告标注 `assessment_scope: reference-integrity`、`semantic_verification: not_performed`；保留 `status: converged` 作为引用检查完成的状态，供现有阶段推断使用。

读取旧报告字段的集成需要迁移：用 `coverage.reference_coverage` 替代 `coverage.behavior_coverage`，用 `mapped` 替代机器报告中的 `covered`。`contradicts_count` 不再输出固定的 0，因为引用检查未执行语义矛盾分析。

引用指向空文件、目录、URL/URN 或裸哈希时，不能计为 mapped。独立语义审查仍需检查测试断言、实际执行结果和用户验收，不得把引用完整率直接作为交付结论。

### 结构化收据的路径约定

`log_file` 相对于 spec 根目录解析。收据位于 `receipts/<subdir>/` 时，校验器从该布局推导 spec 根目录；独立位置的收据默认相对于文件所在目录，也可传入显式 `specDir`。

日志不能使用绝对路径或通过 `..`、符号链接逃逸。测试收据必须有 evidence，日志内容必须非空且 SHA-256 匹配；声明的 artifact fingerprint 也必须与实际文件一致。文件缺失、格式错误返回诊断，不抛出无上下文的解析错误。

旧格式收据的这些检查只证明本地内容完整性。新版 `loom verify run/check` 增加真实命令执行、包含未跟踪文件的代码快照和可选外部公钥验签；它不证明测试断言的语义充分性。

### 可选严格执行门禁

`runner_required: true` 配合 `gate_verdict` 可要求当前阶段使用 v2 runner 收据。引擎从可信父进程环境变量 `LOOM_RECEIPT_PUBLIC_KEY` 读取 PEM 公钥内容，不从收据或 MCP 调用参数采信公钥；未配置公钥、签名无效、代码快照过期均阻断。该开关不依赖 `evidence_required` 才生效。

含 `evidence-receipt` 的 Markdown 报告统一委托 JSON 收据校验，并核对命令、退出码、日志路径/哈希、快照哈希及阶段。默认模板保持旧格式兼容，不自动将历史证据视为可信来源。完整 CLI 用法、迁移及权限边界见 [verification-runner.md](verification-runner.md)。

## 防漂移测试

| 测试 | 说明 |
|------|------|
| `tests/templates.test.js` | workflow 与 schema feature 状态/迁移一致；结构化账本产物；CLI scripts；step_catalog validators 对齐 |
| `tests/e2e/pipeline-flow.test.js` | 真实 workflow 端到端；负例覆盖 task state 缺失、REQ 未映射、traceability 缺失/引用不存在、审批失效、review-gate 空/阻断审批、planning traceability 缺映射、executing 合法更新 traceability |
| `tests/skills/workflow-scripts.test.js` | plan/verification/requirements/traceability/packet/receipt/evaluator 单元测试 |
| `tests/eval/false-pass-fixtures.test.js` | 10 个历史故障 fixture 回归基准 |
| `tests/unit/validation-integrity.test.js` | 缺失/篡改/空日志、目录逃逸、无效引用、空评估输入等反例与合法收据 |
| `tests/unit/schema-contracts.test.js` | 使用 Ajv 实际校验生成账本、test_plan、applicability 和运行时维度白名单 |
| `tests/unit/code-snapshot.test.js` | 新增/修改/删除/二进制/暂存文件、忽略的规格输入、工作树及输出排除 |
| `tests/unit/verification-runner.test.js` | 真实执行、失败/超时/输出上限、版本绑定、签名与篡改反例 |
| `tests/commands/verify.test.js` | 真实 CLI run/check、参数透传、退出码、严格流水线门禁 |
| `tests/unit/ownership.test.js` | 当前/暂存/后续提交/重命名/二进制/未跟踪路径及规范、junction 边界 |
| `tests/unit/review-gates.test.js` | 角色矩阵、最新裁定、签名/哈希/快照、阻断 finding 与可信执行关闭证据 |
| `tests/unit/pipeline-policy-gates.test.js` | 初始化基线、动态配置早期拒绝、真实工作树、advance/approve 阻断 |
| `tests/commands/review.test.js` | 真实审查记录 CLI、可信复核和 finding ID 声明 |

## CI 硬门槛

`.github/workflows/ci.yml` 对 push 和 pull_request 运行 Windows/Linux、Node 22/24 矩阵：

- `npm ci` 安装锁定依赖。
- 生成检查、版本同步检查和 Skill 格式检查必须通过。
- `npm run quality` 检查新增 lint 诊断、明确采用范围内的格式、严格 JSDoc 类型和 AST 依赖策略；不会将历史债务基线解释为全仓零诊断。
- 全量测试包含历史 false PASS fixture 和契约回归。
- 测试后 `git diff --exit-code` 检查生成产物漂移。
- `npm pack --dry-run --ignore-scripts` 检查分发文件。
- 独立审计 job 运行 `npm run audit:deps`，moderate 及以上依赖告警阻断。

CI 不执行发布，不需要项目根目录的 `.loom` 配置。GitHub 分支保护是否要求这些 job 通过，需要仓库管理员在远端设置。
