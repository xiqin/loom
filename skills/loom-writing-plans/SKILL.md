---
name: loom-writing-plans
description: >
  Break a confirmed spec into ordered, independently-verifiable task files with dependency analysis.
  Use when: an approved spec must be decomposed into ordered, testable implementation tasks.
when_to_use: Decompose an approved spec into ordered, independently verifiable implementation tasks.
argument-hint: <spec_dir>
user-invocable: true
---

# 实现计划拆解

## 触发条件

- `specs/<date+feature>/spec.md` 与 `specs/<date+feature>/requirements.json` 已存在并经用户确认。
- 需要把 spec 拆为可独立验证的 task 文件。

## 输出

- `specs/<date+feature>/plan.md`：交付摘要、按依赖排列的任务链接、关键决定和主要验证。
- `specs/<date+feature>/tasks/T1.md`、`T2.md`...：每个 task 一个独立文件。
- `specs/<date+feature>/traceability.json`：REQ 与 behavior 到 task/test/evidence 的结构化追踪账本；planning 阶段至少写入 REQ/behavior 到 task 的初始映射，tests/evidence 可先为空并由 executing 补齐。
- `specs/<date+feature>/handoffs/planning.json`：规划阶段交接摘要。

## 产物根目录

本阶段的 `specDir` 是 `specs/<date+feature>/`。所有阶段产物都必须写入该目录内；禁止在项目根目录写 `spec.md`、`plan.md`、`tasks/`、`progress.md` 或 `handoffs/`。

使用 `assets/plan-template.md` 和 `assets/task-template.md` 作为输出模板。

## plan.md 的阅读顺序

1. 开头用一句话说明交付结果，链接 `spec.md` 供读者查范围和需求。
2. 在 `## Task 执行顺序与依赖关系` 中按依赖排列任务。每项使用 `- [T1 任务名称](tasks/T1.md)`，注明直接前置和可交付结果。任务标题写具体动作，读者可直接跳到对应文件。执行进度查阅 `progress.md`。
3. 只写会影响实施的决定和跨任务验证。具体文件、实现步骤、测试命令和逐条验收留在 `tasks/Tn.md`；需求和 behavior 的完整映射留在 `traceability.json`。

按实际任务替换示例，删去不适用的条目。任务文件的 `depends_on` 是调度依据，正文中的依赖说明与其一致。

## 执行流程

1. 读取 `specs/<date+feature>/spec.md` 与 `specs/<date+feature>/requirements.json`，提取功能点、接口、数据模型、边界场景、Requirement ID 和 behaviors。
2. 读取 `.loom/rules/constitution.md`；如存在，读取 `.loom/contexts/subagent-context.md`。
3. 先规划文件结构：创建/修改哪些文件、每个文件职责、哪些文件一起变化。
4. 按项目实际分层和依赖顺序拆 task：数据/模型 → 业务逻辑 → 接口/UI → 路由/配置 → 集成。
5. 按上述阅读顺序写 `specs/<date+feature>/plan.md`，再为每个 task 写完整 `specs/<date+feature>/tasks/TN.md`。
6. 写 `specs/<date+feature>/traceability.json`，把每个 `REQ-xxx` 及其 `REQ-xxx-Bnn` behavior 映射到负责的 task；planning 阶段不允许遗漏 behavior。
7. 自检并运行自动校验。
8. 写入 `specs/<date+feature>/handoffs/planning.json`，摘要说明 task 拆分、依赖顺序、关键接口约束、REQ/behavior 映射、并行/串行边界和主要产物。

如果 spec 涵盖多个独立子系统，建议拆成多个计划；每个计划都应能产出可工作、可测试的独立软件。

## Task 粒度

- 每个 task 是一个可独立验证的交付物。
- 每个 task 包含层级、复杂度、依赖、涉及文件、Requirement ID 验收映射、测试步骤、测试说明。
- **每个 task 文件必须声明 YAML frontmatter**，包含 `owns`（独占写入的文件/目录）、`reads`（只读依赖）、`depends_on`（前置 task）、`requirements`（覆盖的 `REQ-xxx`）、`behavior_ids`（覆盖的 `REQ-xxx-Bnn`）、`complexity`（枚举 `low | medium | high`），以及可选的 `touches_public_api` / `security_sensitive`（布尔值）。这些字段驱动 `loom tasks` 命令的冲突检测、批次调度、复杂度下限校验和 traceability 初始映射。
- **复杂度下限**（由 `loom_validate_plan` 强制校验，防低报复杂度逃避契约）：
  - `owns` 超过 2 个路径、或 `depends_on` ≥ 2、或 `behavior_ids` 超过 3 个、或正文含 `UNKNOWN` → 至少 `medium`。
  - `touches_public_api: true` 或 `security_sensitive: true` → 至少 `high`。
- **中高复杂度契约化（仅 `medium` / `high` 必填）**：`medium` 和 `high` 任务必须填写 `## 接口契约`、`## 参考实现`（引用项目中真实存在的路径或明确说明无现有同层参考的理由）、`## 已定决策`、`## 禁止项`、`## 失败路径` 五节。契约**只约束对外边界，不规定内部实现细节**；若契约中新增了构造参数、接口或抽象，必须在 `## 已定决策` 写明真实生产调用方与业务理由，避免过度设计。
- 依赖必须无循环；有循环依赖时拆开或合并。
- 后续 task 使用的类型、方法签名和属性名必须与前序 task 匹配。
- 每个 spec Requirement ID 必须至少映射到一个 task；task 不得使用 spec 中不存在的 Requirement ID。
- `requirements.json` 中每个 behavior 必须至少映射到一个 task；task 不得使用 `requirements.json` 中不存在的 `behavior_ids`。
- **`owns` 集合不得有交集**：跨 task 的写入归属重叠会阻断计划校验，增加依赖或改为串行不能豁免。同一文件的多处改动不要硬拆成共享 `owns` 的多个 `low` 任务；要么按模块职责拆出独立文件归属，要么合并为一个 `medium/high` 任务并补齐上述五节契约。
- 下游只读取上游产物时，在 `reads` 声明实际路径，并通过 `depends_on` 保证生产者先完成；有顺序的写读协作不违反计划的独占写入规则。

## 开工前核对验收预期

- 按已批准需求或原始复现写出可观察的输入和结果。对 bug 或关键不变量，先确认代表性的失败、边界或恢复结果，以及原有正常行为；新能力只记录真实可验证的预期。
- 采用 v2 需求账本时，用当前行为的 `test_plan.inputs` 和 `test_plan.expected` 记录需验证的输入和结果。可用 `test_plan.regression_expected` 明确需要保留的既有正常路径，写明输入条件和可观察结果。测试文件和隔离方式可在实现后补齐。
- 用 `loom intent packet --spec-dir <specDir> --task T1` 预览任务的验收、示例、约束和验证命令。已批准的预期可加 `--freeze` 保存实现包，并在开工或恢复前用 `--check` 核对。预期发生实质变化时回到相应需求确认，随后用 `--freeze --force` 按新决定重新生成实现包。
- 交给实现者和审查者同一份判据。修复前后复用同一条件和预期，并执行正常路径的回归。审查时核对断言实际观察到的结果，比较它能否区分正确行为与最可能的错误实现。已采用独立失败信号的项目复用 `loom failure-signals` 记录探针和回归。

## traceability.json 初始账本

planning 阶段必须生成 `specs/<date+feature>/traceability.json`。结构示例：

```json
{
  "requirements": {
    "REQ-001": {
      "tasks": ["T1"],
      "tests": [],
      "evidence": [],
      "behaviors": {
        "REQ-001-B01": {
          "tasks": ["T1"],
          "tests": [],
          "evidence": []
        }
      }
    }
  }
}
```

- planning 阶段至少填写 `tasks`；`tests` 与 `evidence` 可为空，由 executing 阶段补齐真实测试和证据。
- 每个 `REQ-xxx` 必须出现，且每个 `REQ-xxx-Bnn` behavior 必须出现。
- `traceability.json` 里的 task 引用必须对应真实 `tasks/TN.md`。
- 不允许用一个 REQ 级映射替代 behavior 级映射；behavior 级遗漏会在 verification 阶段阻断。

## 自动校验

完成 `specs/<date+feature>/plan.md`、`specs/<date+feature>/tasks/Tn.md` 和 `specs/<date+feature>/traceability.json` 后运行：

调用 MCP 工具 `loom_validate_plan`，参数：`spec_dir: "specs/<date+feature>"`。

不要在用户项目或全局 opencode skill 目录中直接执行 `node <skill-dir>/scripts/validate-plan.mjs`。该脚本是 loom MCP 服务器进程内的工具实现，直接执行部署后的 skill 脚本会因为相对导入脱离 npm 包运行时而失败。

工具返回 `ok: false` 时，先修复计划文件，再进入用户确认 gate。

如已安装 loom CLI，追加查看调度预览，核对依赖顺序和并行/串行边界：

```bash
loom tasks --spec-dir specs/<date+feature>
```

普通调度会提示全局文件重叠，但可以把冲突任务串行安排；退出成功不替代计划校验通过。
缺失依赖、循环或非法元数据必须修复；无顺序的写读共享须核对是否缺少 `depends_on`，
有生产者/消费者关系时补齐依赖，不把调度器的串行回退当作业务顺序。

需要检查所有任务间都没有写写/写读冲突时，再运行严格检查：

```bash
loom tasks --spec-dir specs/<date+feature> --validate
```

`--validate` 对全局写写/写读重叠及缺少 `owns` 返回失败，即使任务已有依赖顺序也不豁免；
它不是每个合法串行计划都必须通过的门禁。有序写读可在计划校验通过、调度顺序正确后保留，
并在 `handoffs/planning.json` 说明重叠路径、依赖顺序与严格检查结果；执行时仍须遵守任务启动门禁。
不要仅为通过严格检查删除真实 `reads`、伪造 `owns` 或合并合理的分层任务。

## 上下文交接

planning 完成后，拆分过程、中间推理和探索性搜索输出可以压缩；executing 阶段只应依赖 `specs/<date+feature>/spec.md`、`specs/<date+feature>/requirements.json`、`specs/<date+feature>/plan.md`、`specs/<date+feature>/tasks/`、`specs/<date+feature>/traceability.json`、`specs/<date+feature>/progress.md`、`specs/<date+feature>/handoffs/brainstorming.json`、`specs/<date+feature>/handoffs/planning.json` 和必要规则文件。

## 检查清单

<!-- loom:generate:rule:placeholder-scan-ban -->
**占位符扫描禁止**

禁止使用以下占位符，发现即视为未完成：TBD、TODO、implement later、fill in details、Similar to Task N、"add appropriate error handling"
<!-- /loom:generate:rule:placeholder-scan-ban -->

- [ ] `specs/<date+feature>/plan.md` 开头能看到交付结果、任务顺序及链接，且依赖关系与任务文件一致。
- [ ] 每个 task 文件包含完整字段和可执行步骤。
- [ ] 每个 task 的 `requirements` 与 `behavior_ids` 覆盖 `requirements.json` 中对应 REQ/behavior。
- [ ] `specs/<date+feature>/traceability.json` 包含每个 REQ/behavior 到 task 的初始映射。
- [ ] task 可独立编译或验证。
- [ ] 写入归属互斥；上游产物的真实读取与依赖顺序已声明，未把严格全局冲突检查等同于计划合法性。
- [ ] 分层顺序来自 constitution.md。
- [ ] 遵守 constitution.md 编码红线。

<!-- loom:generate:model-selection -->
## 模型选择策略

执行时按每个 task 和角色解析 model_policy。已授权且可用时必须派发配置的模型和推理强度，失败时由宿主兜底并报告。无目标时沿用宿主。以下启发式仅供规划参考，不覆盖配置，也不承诺成本或成功率。

**机械实现任务**（隔离函数、1-2 个文件、Requirement ID 与验收映射完整、上下文无 UNKNOWN）：使用快速、便宜的模型。只有事实已落盘且不存在接口/安全判断时，才把任务视为机械实现

**集成和判断任务**（多文件协调、模式匹配、调试）：使用标准模型

**架构、设计和审查任务**：使用可用的最强模型

**任务复杂度信号：**

- 触及 1-2 个文件、Requirement ID/验收映射完整、无 UNKNOWN、无公开接口或安全影响 → 便宜模型
- 任一关键事实为 UNKNOWN、handoff 指纹过期或源码与 handoff 冲突 → 标准模型
- 触及多个文件且有集成问题 → 标准模型
- 需要设计判断或广泛的代码库理解 → 最强模型
<!-- /loom:generate:model-selection -->

## 完成条件

`specs/<date+feature>/plan.md`、所有 `specs/<date+feature>/tasks/TN.md`、`specs/<date+feature>/traceability.json`、自动校验和 `specs/<date+feature>/handoffs/planning.json` 完成。
