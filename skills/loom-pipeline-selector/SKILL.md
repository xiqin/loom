---
name: loom-pipeline-selector
description: >
  Collect engineering facts, compute risk/governance deterministically, and preview pipeline steps.
  Use when: a development request needs a pipeline choice; initialize only after explicit confirmation.
when_to_use: Select a pipeline from supplied or assessed facts, preview it, and wait for confirmation before persistence.
argument-hint: <user request>
user-invocable: true
---

# 开发流程选择

## 触发条件与边界

- 当前请求已被识别为开发任务，用户未指定类型或明确要求选择流程。
- 已批准流水线的正常续跑不重新选择；router、QA、审查反馈和分支收尾不是本 skill 的职责。
- 本 skill 只解释和调用实际 selector；不手写第二套风险计算或直接改状态 JSON。

## Step 1：收集有来源的事实

读取当前请求、源码范围、测试影响、公开接口/权限/数据一致性影响、
已有 spec 与 worktree 状态。关键词和估计文件数只是信号，不是已验证事实。
关键影响未知时不能把任务归为 lightweight；不要用已有 spec 文件代替风险判断。

## Step 2：按当前实现的顺序选择

`PipelineSelector.select` 的顺序：

1. 有效的 supplied assessment 优先。
2. 注入 aiClient 时，AI assessment 只提取工程事实、置信度和依据；
   不返回任意 steps，不直接决定 risk/governance。
3. 没有有效 assessment 时，按现有 workflow 的 short_circuits 匹配。
   当前模板 hotfix 优先；不要在其他配置里凭记忆复刻这个顺序。
4. 事实不足或 AI 不可用时，使用保守的确定性兜底。

CLI 未注入 aiClient 时不会秘密调用模型。AI 失败或无效时必须如实报告
实际返回的来源：supplied-assessment、ai-assessment、short-circuit 或 fallback。

## Step 3：校验当前配置的约束

- 以 `selection_rules` 中 must_include、dependency_closure、never_skip_gates、
  max_steps 和 step_catalog 为准，不在提示词里维护另一份固定步骤表。
- detail-expansion、analyze-artifacts、converge 是否必需由治理级别、
  mandatory_for、实际输入和工作流约束决定；不能只因存在文件就升级旧流程。
- structured 任务即使暂未生成 spec/requirements，也不能省略对应结构化质量阶段。
- 只有真正 optional 的步骤可按实现规则裁剪；不能为了满足 max_steps 裁掉必要门禁。
- runner、reviewer、ownership、host capability 等显式策略必须保留；
  adapter 声明检查不是宿主运行时功能证明。

## Step 4：展示并等待明确确认

首次使用 `loom select --spec-dir <dir> --request "<request>"`，
或实际可调用的 selector 工具且 initialize=false。展示：

- 用户需求、已知范围和待确认的关键事实。
- 实际来源、风险、治理级别、步骤及 requires/outputs。
- 选择理由、人工 gate、能力限制和不可省略的验证。

禁止在展示前运行 `loom run --auto` 或 initialize=true。
quickfix/chore 的轻量步骤也不跳过首次选择确认。
确认是调用方需要遵循的授权规则，不是 actor 字符串或本地 JSON 能认证的事实。

## Step 5：确认后持久化并执行

用户明确确认后，使用已确认的选择初始化。需人工编辑步骤时可使用
pipeline-plan.md 与 `loom run --spec-dir <dir> --approve-pipeline`；
否则使用实际可调用的初始化 API 或已确认的 `loom run --auto` 路径。
状态与 progress 由正常 API 管理，不手动改写。

后续按当前 dynamic_steps、stage、task 和紧凑 handoff 续跑。
新增范围或未批准的策略变化要重新确认，不重复要求批准同一执行范围。

## 失败与恢复

- 工具只列出名字却不可调用：用真实 CLI；CLI 同样不可用时报告限制。
- max_steps 超限：保留必要门禁，建议拆分已识别的范围，不静默减弱治理。
- 关键事实不完整：继续取证或向用户澄清，不伪造 assessment。
- 无写权限：保持只读预览，不声称已初始化。
- 用户明确不要初始化 `.loom`：遵守，不以缺少配置为理由自动建仓库状态。

## 完成条件

选择结果、来源和限制已展示；没有明确确认不持久化。
已有确认时，当前状态能通过正常 CLI/API 恢复，并以实际返回结果为证据。

## 参考

- `references/step-catalog.md`：步骤职责索引，不代替当前 workflow。
- `assets/pipeline-plan-template.md`：可选的人工审查视图。
