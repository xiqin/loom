---
name: loom-requesting-code-review
description: >
  Prepare a code review request with change summary, self-test results, and focus areas for reviewers.
  Use when: verified changes are ready for reviewer handoff or a PR needs a review request summary.
when_to_use: Prepare a review request after verification, including change summary, tests, and reviewer focus areas.
argument-hint: <spec_dir or PR context>
user-invocable: true
---

# 请求代码审查

在 Codex 中获授权派发具体 Loom 任务的独立审查时，按 `loom-subagent-driven-development` 的“Codex 子任务派发”执行。运行 `loom tasks --spec-dir <specDir> --dispatch TN --role reviewer`，把返回的 `spawn_agent` 参数直接传给同名工具，`message` 第一行使用 `message_prefix`，随后附审查交接。模型、强度或工具不可用、启动失败时用宿主兜底，记录 reviewer 的 `dispatch_result`、原因及实际身份。保留独立审查要求，自审不得代签。仅准备审查材料时不启动子任务。

## 触发条件

- verification-before-completion 通过后，需要人工代码审查时
- 用户主动要求发起代码审查
- 分支开发完成、准备合并前

## 完成条件与下一步

- Spec 遗漏自审已完成（或已写明跳过原因），遗漏 blocker 已修复
- 审查请求已生成并发送
- 下一步：等待审查反馈 → 使用 `loom-receiving-code-review` 处理反馈

## 预审查清单

在请求审查前，确保：

- [ ] 变更范围和 fixed point 已明确；允许审查未提交修改，不为发起审查自动提交
- [ ] 编译通过（BUILD_CMD）
- [ ] 静态分析通过（VET_CMD）
- [ ] 所有测试通过（TEST_CMD）
- [ ] 代码符合项目编码红线
- [ ] 图后端状态已确认（可用时通过 `loom_graph_status` 查询，否则注明图查询已跳过）
- [ ] 已完成 Standards + Spec 双轴预审查，或已说明跳过某一轴的原因
- [ ] 已完成 Spec 遗漏自审，或已说明跳过原因

## 执行流程

### Step1：准备审查材料

1. 确认所有变更已完成
2. 运行验证确保代码质量（读取宪章中的 BUILD_CMD、VET_CMD、TEST_CMD 并执行）

### Step2：双轴预审查

请求人工审查前，先对当前 diff 做本地预审查。必须先确定 fixed point，例如用户指定的 commit/branch/tag、PR base、`main` 或 `HEAD~1`；fixed point 不明确时先问用户。

#### Standards 轴

检查代码是否符合项目标准和通用工程质量：

- `.loom/rules/constitution.md`、ADR、CONTRIBUTING、CODING_STANDARDS 等项目规范。
- 架构分层、模块边界、命名、错误处理、日志、配置、安全和性能。
- 测试质量：是否测行为、是否覆盖边界、是否避免实现耦合。
- 固定坏味道基线：重复、过长函数、霰弹式修改、循环依赖、全局状态、过度 mock、临时兼容层、未解释的复杂度。

#### Spec 轴

检查实现是否忠实满足来源需求：

- 从 commit message、PR 描述、`specs/<date+feature>/spec.md`、`plan.md`、issue/PRD 或用户原始请求定位 spec 来源。
- 对照验收标准、Requirement ID、边界条件和不做范围。
- 缺少 spec 来源时，明确写“Spec 轴跳过：未找到来源”，或向用户请求来源；不得凭想象补需求。

  输出必须分成独立区块，不合并、不重排：

```markdown
## Standards

- <finding 或 无发现>

## Spec

- <finding、跳过原因 或 无发现>

## Spec 遗漏自审

- <见 Step3>

## 预审查摘要

- Standards findings: <数量>，worst: <最严重问题或 none>
- Spec findings: <数量/跳过>，worst: <最严重问题或 none>
- Spec 遗漏: <数量/跳过>，worst: <最严重遗漏或 none>
```

  若任一轴或遗漏自审发现 blocker，先修复并重新验证，再生成审查请求。

### Step3：Spec 遗漏自审

有 spec 来源时必须执行；缺少 spec 来源时写明跳过原因，不得凭想象补需求。本步检查的是“spec 里有的是否都实现了”，与 Spec 轴的符合性检查分开记录。

逐条对照 `spec.md`（及 `requirements.json` / `traceability.json`，若存在）：

1. **需求条目**：每个 REQ / 验收标准是否都有对应代码实现。
2. **Behavior**：每个 `REQ-xxx-Bnn` 是否有代码落点；`traceability.json` 是否有 `tests` / `evidence`。
3. **边界与失败**：边界条件、无效输入、失败场景、禁止行为是否有实现或保护。
4. **确定性辅助**：若存在 `requirements.json` 与 `traceability.json`，调用 `loom_omission_hunt`（参数 `spec_dir`）。blocker 视为本步失败。
5. **不做范围**：spec 明确不做的内容若被实现，记为 scope 偏差，不记为遗漏。

输出必须单独成块：

```markdown
## Spec 遗漏自审

- 检查条目: <N>
- 遗漏: <列表或无>
- omission-hunter: <pass/blocked/跳过原因>
```

若发现遗漏（含 omission-hunter blocker），先修复并重新验证，再进入下一步。不得用“整体看起来完整”代替逐条核对。

### Step4：整理变更摘要与反认知投降简报

```bash
git diff --stat
git log --oneline -10
loom review brief --spec-dir specs/<date+feature>
```

（若宿主已挂载 Loom MCP，可直接调用 `loom_review_brief` 获取变更模块调用影响图与理解度自检问答卡；若任务涉及 UI 手感、布局节奏或交互体验等主观品味选择，运行 `loom review ab-demo --spec-dir specs/<date+feature>` 生成双变体对比原型供人类拍板。）

### Step5：生成面向人读的全中文《交付验收单》（review-request.md）

必须遵循**“10 秒首屏结论卡 + 1 分钟短表格 + 自检题附折叠代码核对卡 + 底层统计折叠沉底”**的减负排版，禁止把英文日志键名或 64 位哈希直接堆在首屏：

````markdown
# 交付验收单：<功能中文名称>

> **当前状态**：✅ 自动编译、测试与运行态探针全部通过（共改动 <N> 个文件，+<added> / -<deleted> 行，分支 `feature/<date>-<name>`）。
> **拍板前请重点看**：下方 **<X> 条关键假设/微调** 与 **<Y> 项未测盲区**；确认无误并核对末尾 2 道自检题后即可批准合并。

---

## 1. AI 替你做的关键假设与计划外微调（先看这里）

| 类型 | 具体内容 | 影响与代码位置 |
| :--- | :--- | :--- |
| **核心前提假设** | <用大白话写清实现依赖的默认前提或设计取舍> | <说明若前提不成立的影响及 `path/to/file:L行号`> |
| **计划外顺手微调** | <若触发强模型 `elastic_owns`，列出额外微调的文件及原因；无则删去本行> | <确认未触碰配置与安全红线> |

## 2. 测了什么 vs 还有什么没测到？

### 已实测通过项
| 验证场景 | 验证方式 | 实测结果 |
| :--- | :--- | :--- |
| <正常主路径场景> | <单元测试 / 本地真实服务探针> | ✅ <简明实测表现> |
| <关键故障 / 边界降级场景> | <故障注入 / 手机视口截图等> | ✅ <简明实测表现> |

### 尚未测试的盲区（需你知晓并决定兜底方式）
- **未测盲区 1**：<如实写出本地沙箱无法覆盖的外部真实环境、限流压测或真机表现；严禁留空冒充全覆盖>

## 3. 模块改动与上下游影响图

```mermaid
flowchart LR
  Caller["上游入口模块 (上游调用) | path/to/caller.js"] --> Changed["核心业务模块 【本次修改】 | path/to/changed.js"]
  Changed --> Callee["下游依赖模块 | path/to/dep.js"]
```

- **界面手感二选一原型（适用时）**：`specs/<date+feature>/ab-demo/index.html`（非主观 UI/交互任务删去本行）

## 4. 改动文件清单

| 文件路径 | 改动性质 | 一句话说明 |
| :--- | :--- | :--- |
| `path/to/file1` | 新增 / 修改 | <一句话大白话讲清职责变化> |

---

## 5. 拍板前 30 秒理解度自检（防“看着顺眼直接点通过”）

1. **问（异常与恢复）**：<针对本次最核心失败分支的具体大白话追问？>
   <details>
   <summary>点击核对本次代码真实逻辑</summary>
   <直接给出代码真实处理方式与对应文件行号，省去人工翻找代码的时间>
   </details>

2. **问（盲区或假设兜底）**：<针对上方核心假设或未测盲区的上线前兜底追问？>
   <details>
   <summary>建议兜底动作</summary>
   <给出如“预发真机 1 分钟冒烟”或“灰度观察某指标”的具体建议>
   </details>

<details>
<summary>展开查看自测核对项与底层变更统计（人工免读）</summary>

- [x] 编译与静态分析通过（BUILD_CMD / VET_CMD）
- [x] 行为测试与冻结预期校验通过（TEST_CMD / `frozen-expectations-pass`）
- [x] Spec 遗漏负空间自审通过（`loom_omission_hunt`）
- 底层验真单：[verify-report.md](verify-report.md)

```text
<git diff --stat 原始输出>
```

</details>
````

## 约束

- 审查请求必须包含完整的变更摘要
- 必须标注重点关注项
- 必须提供自测情况
- Findings 必须优先于总结，且包含文件/行号或明确的证据来源。
- 缺少 spec 来源时不得伪造 Spec findings。
- 有 spec 来源时不得跳过 Spec 遗漏自审。
- 遗漏 blocker 未修复前不得生成审查请求。
