---
name: loom-using-loom
description: >
  Overview of the loom engineering framework: pipeline stages, skills catalog, and review dimensions.
  Load when the user asks about loom capabilities or how to use it.
  Use when: the user asks how loom works, what skills exist, or how to run the engineering pipeline.
when_to_use: Explain Loom concepts, pipeline stages, skill catalog, or framework usage.
argument-hint: <question about Loom>
user-invocable: true
---

# Using loom — AI 工程化框架

loom 是一个 AI 工程化框架，把需求、规范、上下文、执行过程"织"成一套稳定工程流程。流水线由 `.loom/workflow.yaml` 集中定义。

<!-- loom:generate:rule:no-skip-step -->
**严令禁止跳步**

严令禁止跳过任何步骤。每个步骤完成后必须显式触发下一步，不可自行终止。
<!-- /loom:generate:rule:no-skip-step -->

## Skills 清单

<!-- loom:generate:skills-catalog -->
所有 skills 通过 `/` 命令或 Skill 工具调用。详见 `.loom/skills/` 目录（完整定义）

**核心流水线 Skills：**

| Skill                               | 输出                           | 说明                                               |
| ----------------------------------- | ------------------------------ | -------------------------------------------------- |
| loom-brainstorming | `specs/<date+feature>/spec.md` | 需求头脑风暴, +可视化伴侣、设计自检、用户审查 Gate |
| loom-detail-expansion | `specs/<date+feature>/requirements.json` | 按 15 维度展开 Behavior Obligation，补齐 test_plan 与 applicability |
| loom-writing-plans | `specs/<date+feature>/plan.md` | 分层拆解 task, +模型选择、类型一致性检查 |
| loom-analyze-artifacts | `specs/<date+feature>/artifact-analysis.json` | planning 后审批前跨产物一致性只读分析 |
| loom-using-git-worktrees | feature 分支 | 创建隔离分支, +测试基线验证 |
| loom-subagent-driven-development | 源码 + 测试报告 | 主执行者工作；按收益选择隔离，真实审查/回归与交接证据 |
| loom-converge | `specs/<date+feature>/convergence-report.json` | executing 后 verification 前对照意图清单，missing/partial 回流 executing |
| loom-omission-hunter | `specs/<date+feature>/findings/omission-hunter.json` | 只读对抗式审查，负空间检查（应存在但不存在） |
| loom-verification-before-completion | 验证报告 | 完成前验证, +Spec覆盖、类型一致性、编译测试 |
| loom-index-update | codegraph 同步 + 结构化记忆 | codegraph 同步 |

**辅助 Skills：**

| Skill             | 说明                               |
| ----------------- | ---------------------------------- |
| loom-init-project | 项目初始化（扫描 + 生成宪章/记忆/入口） |
| loom-router | 轻量入口路由（分流到 skill 或 pipeline selector，不写流水线状态） |
| loom-pipeline-selector | 事实评估后确定性选择步骤，明确确认后写入 dynamic_steps |
| loom-using-loom | loom 框架使用指南（本 skill） |

**通用 Skills：**

| Skill                               | 说明                                              |
| ----------------------------------- | ------------------------------------------------- |
| loom-test-after-implementation | 实现后测试，先实现再重构再写行为验证测试，+流程图、好/坏示例、常见误区表 |
| loom-systematic-debugging | 系统化调试, +4阶段流程图、条件等待、纵深防御 |
| loom-requesting-code-review | 请求代码审查, +预审查清单、Spec遗漏自审、审查模板 |
| loom-receiving-code-review | 接受代码审查, +响应模板、流程图 |
| loom-dispatching-parallel-agents | 并行 agent 派发, +模型选择、并发工作流图 |
| loom-writing-skills | 编写自定义 skills, +方法论深度、流程图 |
| loom-finishing-a-development-branch | 分支完成流程 , +选项展示（Merge/PR/Keep/Discard） |

**测试 Skills：**

| Skill      | 输出                           | 说明                                                        |
| ---------- | ------------------------------ | ----------------------------------------------------------- |
| loom-qa | `qa/<date+target>/qa-report.md` | QA 验收流水线，测试人员使用：新功能验证 + 回归 + 集成测试 + 持久化用例库 |
<!-- /loom:generate:skills-catalog -->

<!-- loom:generate:review-summary -->
### 7 维审查

| 维度 | 关键检查项 |
|------|----------|
| 架构合规 | 是否遵循项目架构分层（从 constitution.md 读取）、是否存在跨层调用 |
| 代码质量 | 命名、职责和控制流是否便于人工理解及后续修改、是否沿用目标项目的错误处理、日志和配置约定 |
| 安全风险 | 授权和输入验证是否与已批准需求一致、敏感信息是否进入源码、日志、报告或公开输出 |
| 性能隐患 | 时间、内存、输出和并发是否符合项目的实际预算、循环内 IO、重复解析和资源生命周期是否形成热点 |
| 规范一致性 | 命名是否符合项目规范、CLI、API、事件或组件输出是否遵循项目已有契约 |
| 变更影响范围 | 使用当前实际可用的图工具或源码搜索识别变更的调用方和影响半径；明确不支持或索引过期的限制、公开接口的参数签名是否变化（新增必填参数、删除字段、类型变更） |
| 复杂度与必要性 | 新增构造参数、接口、方法或转发层是否有当前生产调用方和独立业务理由、通用策略、插件或业务抽象是否对应至少两个真实生产场景；不是机械要求两个实现类 |
<!-- /loom:generate:review-summary -->
