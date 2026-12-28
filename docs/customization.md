---
title: 自定义指南
description: loom 框架多级自定义说明
---

# 自定义指南

## 概述

loom 框架支持多级自定义：

1. **项目级自定义**：在 `.loom/` 目录中覆盖默认配置
2. **Skill 级自定义**：创建项目专属 skill
3. **模板自定义**：修改生成模板

## 项目级自定义

### 宪章自定义

编辑 `.loom/rules/constitution.md`：

```markdown
# 项目宪章

## 核心原则

1. **分层架构**：...
2. **DI**：...
3. **配置驱动**：...
4. **统一错误处理**：...
5. **代码生成**：...

## 编码红线

1. 禁止在 Controller 中写业务逻辑
2. 禁止使用 fmt.Println（必须用 Zap）
3. 禁止硬编码配置值
   ...

## 项目特有的约束

- 自定义约束 1
- 自定义约束 2
```

### 架构与目录约束自定义

编辑 `.loom/rules/constitution.md` 中的架构模式和目录结构章节：

添加项目特有的目录结构、编码规范、开发流程。

### 审查维度自定义

创建 `.loom/rules/review-dimensions.md`：

```markdown
# 自定义审查维度

在默认七维之后追加，序号从 8 开始。默认已含“复杂度与必要性”；业务特有检查应说明适用范围、严重等级和证据。公共接口兼容性已由“变更影响范围”覆盖，不要重复添加相同职责的维度。
```

## Skill 级自定义

### 覆盖默认 Skill

在 `.loom/skills/` 中创建同名 skill：

```
.loom/skills/
  writing-plans/
    SKILL.md        # 覆盖 loom 默认的 writing-plans
```

### 创建项目专属 Skill

```
.loom/skills/
  my-custom-skill/
    SKILL.md
    references/
      custom-reference.md
```

### Skill 格式

```markdown
---
name: my-custom-skill
description: >
  自定义 skill 描述。
---

# Skill 标题

## 触发条件

...

## 执行流程

...

## 完成条件与下一步

...
```

## 模板自定义

### 修改宪章模板

编辑 loom 框架的 `templates/constitution.md`。

可用变量：

- `{{PROJECT_NAME}}` — 项目名称
- `{{ARCH_PRINCIPLE}}` — 架构原则
- `{{CODING_REDLINES}}` — 编码红线
- ...

## 流水线自定义

### 修改流水线步骤

如果项目需要自定义流水线（如添加额外步骤），编辑 `.loom/rules/constitution.md`：

```markdown
## 开发流程
```

brainstorming → writing-plans → git-worktree → subagent-dev → 代码扫描 → index-update

```

### 添加流水线步骤

在 `skills/` 中创建新 skill，并在宪章中添加步骤说明。

### 自定义 step_catalog + selection_rules（智能模式）

编辑 `.loom/workflow.yaml` 中的 `step_catalog` 和 `selection_rules` 可控制 AI 选择行为：

**step_catalog**：定义可选步骤池，每个 step 含 skill、requires、outputs、description、skip_when、mandatory。

**selection_rules**：
- `must_include`：必须包含的步骤（如 executing、verification）
- `never_skip_gates`：human-approval gate 不可跳
- `dependency_closure`：选 step 必须带依赖生产者
- `max_steps`：防过度膨胀
- `short_circuits`：规则短路，关键词命中 → 0 token 直接返回
- `risk_profiles`：风险等级推荐策略

```yaml
selection_rules:
  must_include: [executing, verification]
  short_circuits:
    - name: my-custom-rule
      match:
        keywords_any: [内部关键词]
        file_scope_max: 3
      steps: [planning, approved, executing, verification]
```

### 用户自定义 `model_policy` 与复杂度下限

可在 `.loom/workflow.yaml` 中按需配置 `defaults.complexity_floor` 与 `model_policy`（Loom 不内置任何模型名；未配置时功能关闭，不影响既有流程）：

- `defaults.complexity_floor`：覆盖 `validate-plan` 的默认复杂度下限（默认 `owns > 2`、`depends_on >= 2`、`behavior_ids > 3` 或含 `UNKNOWN` 至少 `medium`；`touches_public_api: true` 或 `security_sensitive: true` 至少 `high`）。`medium` / `high` 任务必填五节契约与实现后独立黑盒验收（`acceptance-tester-prompt.md`，禁止修改生产代码）。
- `model_policy`（完整结构见 `config/model-policy.schema.json` 与 `templates/workflow.yaml` 注释示例）：
  - `unmapped`（必填）：未登记模型或宿主拿不到模型身份时的兜底档位（未知身份按当前模型放行并记录 `source: "unknown", model: null`，不伪造模型名）。
  - `models`：支持 `*` 通配的模型到档位（`light` / `standard` / `strong`）映射。
  - `dispatch`：按任务复杂度（`low` / `medium` / `high`）指定派发模型，支持纯字符串或 `{ model, reasoning_effort }` 对象（单独覆盖该复杂度的推理强度，优先于 `profiles.<tier>.reasoning_effort`）。
  - `profiles`：按档位配置 `prompt_variant`（`concise` / `full`，由 `config/implementer-prompt.schema.json` 单源生成）、`allowed_complexity`、失败升级阈值 `escalate_after_failures`、可选推理强度 `reasoning_effort`（`none` / `minimal` / `low` / `medium` / `high` / `xhigh` / `max`），以及 `elastic_owns`（`strong` 默认 `true`，允许隔离 worktree 内跨文件微调并纳入审计，敏感红线路径仍阻断）和 `macro_packet`（`strong` 默认 `true`，放宽 `low`/`medium` 细碎拆步下限，保留公开接口/安全 `high` 与五节契约）。
  - `review.dispatch` 按复杂度单独配置独立验收和审查目标。每个任务开工前读取[派发参数](model-policy-local.md)，目标或工具不可用、启动失败时由宿主接手并在报告中记录目标、实际身份与原因。
  - `review.require_different_model`：指定需异构审查的复杂度；已知同模型阻断，未知身份放行并显式标为 `model_independence: "unverified"`。
- 原则三件套、运行态脚手架与无人值守巡检：
  - `.loom/rules/product.md`、`design.md`、`security.md`：由 `loom init-project` 自动生成，支持通过 `loom_get_context` 按节召回。
  - `.loom/harness.json`（Schema：`config/harness.schema.json`）：配置本地受管启动命令、健康检查与正常/异常探针，由 `loom doctor --harness` 诊断、`loom verify live` 执行并签发收据。
  - `.loom/routines/*.yaml`（Schema：`config/routine.schema.json`）：配置定时/事件巡检任务，须先通过手动 `loom routine dry-run` 方可 `enable`、`run` 或 `export-ci`（`auto_merge: false`、`max_retries <= 3`）。
- 诊断与被动度量：
  - `loom doctor` 检查 `model_policy` 合法性并生成非破坏性修复建议（`fix-model-policy`）。
  - `loom evidence --by-model` 被动汇总各模型/档位的首轮通过率、重试/升级、阻断分布与独立性状态，并仅输出人工可审阅建议（不自动修改策略）。

### 运行时调整

流水线执行中可通过 `loom_adjust_pipeline` MCP 工具追加步骤（保留已完成阶段）：

```
loom_adjust_pipeline(spec_dir, new_remaining_steps)
```

调整后的步骤会写回 `pipeline.state.json` 的 `dynamic_steps`，并反映到自动生成的 `progress.md`。无上下文续跑时以这两个文件和 MCP pipeline context 为准，`pipeline-plan.md` 只作为人工审查/手动调整的可选产物。

## 进度追踪自定义

修改 `config/pipeline.schema.json` 中的 `progressFileFormat` 定义，或在项目宪章中指定自定义格式。

## 注意事项

- 自定义文件放在 `.loom/` 目录中，优先级高于 loom 默认
- 修改 loom 框架模板会影响所有使用 loom 的项目
- 建议使用项目级自定义而非修改框架本身

## 完成前自检清单

- [ ] 自定义文件放在了 `.loom/` 目录而非 loom 框架目录？
- [ ] 覆盖的 skill 保持了与原 skill 相同的输出格式？
- [ ] 修改模板后更新了对应文档？
- [ ] 添加了项目级 hooks 后验证了执行权限？
- [ ] 变更记录已通过 `loom memory add` 或 MCP `loom_add_memory` 写入结构化 memory？
```
