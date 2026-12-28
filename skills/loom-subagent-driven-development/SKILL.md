---
name: loom-subagent-driven-development
description: >
  Execute approved tasks with per-task model dispatch, host fallback, review and verification.
  Use when: implementing an approved plan locally or through available, authorized isolated subagents.
when_to_use: Implement an approved plan and record actual execution and review evidence.
argument-hint: <spec_dir>
user-invocable: true
---

# 按需隔离的编码执行

## 触发条件

主执行者保持需求上下文，开工前逐任务、逐角色解析派发配置。没有本项目实测证据，不宣称 subagent 的固定成本倍数或成功率。

有目标模型时按下方派发流程执行。无目标时默认本地执行，可在工具可用且已获授权时按以下收益选择隔离模式。

- 独立任务没有共享写入冲突，并行能降低实际等待。
- 只读审查或高风险实验需要独立上下文；注明这不等于 OS 权限隔离。
- 主上下文已明显污染，结构化交接后隔离重试有具体收益。

文件数、task 数和角色数只是风险信号，不自动要求派发。没有可调用的子任务工具时由主 agent 执行，真实记录自审，不伪造独立 reviewer。

此外仍需满足：

- `specs/<date+feature>/plan.md`、`requirements.json`、`traceability.json` 和 `tasks/` 已存在。
- git worktree 已创建（或明确不需要隔离分支）。
- 用户确认 plan 后进入执行阶段。

从 spec 所属项目核对已冻结的实现包（`loom intent packet --spec-dir <specDir> --task T1 --check`）。
有冻结包时，按其中已批准的验收预期和回归判据执行；判据变化先核对用户批准的需求和计划，再更新实现包。

### 执行接续

按当前阶段与 handoff 持续推进已批准范围内的可执行工作，直至完成、遇到真实阻塞、
等待审批或用户取消。Loom 不设接续次数、回合数或配额上限，同一范围无须重复确认。
局部验证通过后仍需完成当前阶段的全部工作。

在提供 `loom_manage_continuation` 的 OpenCode 会话中，用户批准计划后先以
`{"action":"bind","spec_dir":"当前 specDir"}` 将当前会话绑定到该任务。
正常结束回合后，插件检查流水线是否仍未完成，并接续执行剩余已批准的工作。

个别任务受阻时继续独立且就绪的任务；遇到阶段级阻塞、当前阶段无可执行项、等待授权或用户暂停时，先调用
`{"action":"pause","reason":"具体原因"}`，再向用户说明。
新用户输入、宿主错误或取消会暂停；核对真实授权并解决阻塞后，才可显式
`{"action":"resume","spec_dir":"当前 specDir"}`。状态可用 `status` 查询。
此工具只管理当前会话与任务的接续，人工 gate 和完成状态仍走正常流水线入口。
其他宿主按其实际可用的接续能力执行。宿主没有自动接续能力时，在当前回合继续可执行工作，
并保存 handoff 供后续回合恢复。

## 产物根目录

本阶段的 `specDir` 是 `specs/<date+feature>/`。所有阶段产物都必须写入该目录内；禁止在项目根目录写 `test-report.md`、`traceability.json`、`progress.md`、`task-states/`、`handoffs/` 或复制 `plan.md`、`tasks/`。

## 核心机制

主 agent 负责调度、交接和证据核对。串行任务也须逐项解析角色目标。审查从已批准需求和实际代码分别取证。自审与独立审查必须区分标注；若工作流明确要求独立或可信审查而当前无法提供，保持阻断，不降级为自填 PASS。

每个 fresh subagent 都必须以 task handoff 作为跨会话边界：上游只传递必要 spec 片段、task、subagent-context 和相关 handoff，不把主会话的原始讨论、大段搜索输出或长日志整体塞入子会话。

详细状态处理、执行循环和红线见 `references/execution-details.md`。派发前必须读取相关 prompt 模板：

- `implementer-prompt.md`（标准/强档位完整版）或 `implementer-prompt.concise.md`（配置了 `model_policy` 且当前档位 `prompt_variant: concise` 时使用，与完整版同源生成）
- `acceptance-tester-prompt.md`（`medium` / `high` 任务实现后独立黑盒验收测试，禁止修改生产代码）
- `combined-reviewer-prompt.md`
- `test-reporter-prompt.md`

## Codex 子任务派发

通过现有开工门禁后，按以下顺序执行每个角色。模型配置不授予权限，不改变主会话或规划阶段的模型。

1. 写 `executing` 或改代码前，为当前 TN 单独调用 `loom_get_pipeline_context`，传 `spec_dir`、`task_id`、`role: "implementer"` 和 `detail: "dispatch"`。修复重派、独立验收、审查都要重新查询，后两者各用 `reviewer`。逐字段读取完整 `dispatch`，禁止截取响应前缀、跨任务复用或用 reviewer 代替 implementer。也可在项目根目录执行 `loom tasks --spec-dir <specDir> --dispatch TN --role implementer` 并解析完整 JSON。
2. 有完整宿主能力清单时可传 `host_capabilities`。`action: "spawn_agent"` 且已授权时，即使串行、目标与主模型相同或未另选隔离，也必须实际调用派发工具。把返回的 `spawn_agent` 对象逐字段传入 Codex 原生 `spawn_agent`，包括 `fork_turns: "none"` 以及返回的 `model`、`reasoning_effort`。补充唯一的 `task_name`，将 `message_prefix` 原样放在 `message` 第一行，换行后附上完整任务交接和约束。不能只把模型名写进提示词，也不能依赖钩子代填。缺省模型字段保持省略，继承宿主。
3. 拿到子任务 ID 后立即按下两步登记，再等待其工作结果，主会话不抢写。若 `action: "use_host"`、工具缺失、无法授权派发、模型或强度不支持、启动失败或拒绝切换，在已批准范围内立即用宿主模型接手。不要循环重派、消耗业务重试次数或因派发失败暂停。独立验收可用已授权的宿主默认模型独立会话，不带目标覆盖或原 `LOOM_TASK` 标记。启动结果不明时先排除并发写入，已启动任务的业务失败、超时、取消照原规则处理。路径、依赖、所有权、策略、审查与人工审批门禁仍须满足。
4. 任务负责方通过 `loom_update_task_state` 写入当前 TN 的 `status`（实现用 `executing`，验收和审查用 `reviewing`）和 `dispatch_result`。示例为 `{"role":"implementer","outcome":"spawned","agent_id":"宿主返回的实际子任务 ID"}` 或 `{"role":"reviewer","outcome":"host_fallback","reason":"unsupported_model"}`。每次启动或兜底分别记一条，原因简短脱敏。无配置的常规宿主执行沿用原流程，不用补造兜底事件。若状态响应返回 `next_required_action`，先执行派发或兜底并补记，不能据状态认定已派发。
5. 仅按宿主回执填顶层 `executed_by` 或 `reviewed_by`（如 `{"source":"host","model":"实际模型"}`），未知填 `{"source":"unknown","model":null}`。实际强度可核实时填 `dispatch_result.reasoning_effort`。禁止把目标冒充实际值。交接、测试报告和最终用户回复逐项披露任务、角色、目标与实际模型及强度、执行方式、兜底原因和未核实项。自审不作独立审查。

## 模型策略与升级梯度（可选用户配置）

若 `.loom/workflow.yaml` 或被忽略的 `.loom/model-policy.local.yaml` 配置了 `model_policy`（两者均未配置时使用宿主模型）：

1. **派发前档位检查**：
   - 模型身份已知（`source: "host"` 或 `"declared"`）且其档位 `allowed_complexity` 不包含当前 task 复杂度 → **阻断派发**，提示用户升级模型或按互斥 `owns` 拆分任务（不可制造重叠 `owns`）。
   - 模型身份未知（宿主未提供且未显式声明，`source: "unknown"`）→ **放行并使用 agent 当前模型**，按 `model_policy.unmapped` 档位套用 `prompt_variant` 与重试阈值，并在 handoff/task-state 中记录 `source: "unknown", model: null`，禁止猜测或自报模型名。
2. **指令变体与推理强度**：按当前档位的 `prompt_variant` 读取 `implementer-prompt.concise.md` 或 `implementer-prompt.md`；若配置了 `reasoning_effort`（优先级 `dispatch.<complexity>.reasoning_effort` > `profiles.<tier>.reasoning_effort`）且宿主支持按子任务传入推理强度，则一并透传。
3. **失败升级梯度**：同一 task 连续被 `acceptance-tester` 或 `reviewer` 判 FAIL 的次数达到当前档位 `escalate_after_failures` 时，若存在更高档位（`light → standard → strong`），**升级到更高档位模型重做该 task**，而不是继续在弱模型上重试到熔断；宿主无法切换时记录原因并用宿主继续修复，业务 FAIL 仍受熔断限制。
4. **异构审查**：当 `model_policy.review.require_different_model` 包含当前 task 复杂度时，`reviewer` 模型须不同于 `implementer`（已知同模型则阻断，不降级为自审 PASS；身份未知时放行并显式标注 `model_independence: "unverified"`）。
5. **强模型弹性 `owns`（`elastic_owns`）**：`strong` 档位默认开启 `elastic_owns: true`（`light` / `standard` 默认 `false`，可在 `model_policy.profiles.<tier>.elastic_owns` 显式覆盖）。启用后，允许在隔离 worktree 内进行合理的跨文件微调而无需因 `owns` 越界停机重批；但仍严格阻断 `.loom/policy.json` 敏感路径、`.env*`、`.loom/workflow.yaml` 及当前 spec 的冻结契约文件，所有越界文件均自动记录到 `elastic_expanded` 审计清单并在尾部审查中显式披露。

## 中高复杂度任务冻结与独立验收

对 `complexity` 为 `medium` 或 `high` 的任务：

1. **开工前冻结判据**：进入实现前必须先生成并冻结 `specs/<date+feature>/implementation-packets/TN.json`（`loom intent packet --spec-dir <specDir> --task TN --freeze`）；实现完成后用 `--check-expectations` 核对冻结预期未被改写。
2. **实现后强制独立黑盒验收**：实现者完成实现、重构与自写测试后，必须按 `acceptance-tester-prompt.md` 执行实现后独立黑盒验收（仅调用 public API，不看实现者测试，严禁修改生产代码）。验收失败视为 BLOCKER，回流 implementer 修复模式。

## 熔断配置

从 `.loom/workflow.yaml` 的 `defaults` 读取全局配置，step 级别配置可覆盖全局值：

```yaml
# 全局默认（workflow.yaml defaults 区块）
max_retries: 3          # 单个 task 的最大修复重试次数
timeout_minutes: 60     # 单个隔离 subagent 的超时时间（分钟）
```

**每个 task 独立计算重试次数**，不跨 task 累计。

## 执行前准备

启动执行阶段前，若 loom CLI 已安装，运行批次调度分析：

```bash
loom tasks --spec-dir specs/<date+feature>
```

输出告知哪些 task 无 owns 冲突及依赖；它只说明可并行，不证明应该并行。主线工作也按当前角色目标执行。

## Handoff 协议（任务交接）

每个 subagent task **完成后必须生成交接文件** `specs/<date+feature>/handoffs/TN.json`，格式：

```json
{
  "task_id": "T1",
  "status": "done",
  "summary": "认证接口已完成，JWT 密钥从环境变量 JWT_SECRET 读取，未硬编码",
  "artifacts": ["src/auth/index.ts", "tests/auth.test.ts"],
  "exported_interfaces": [
    {
      "name": "Authenticate",
      "path": "src/auth/index.ts",
      "signature": "(token: string) => Promise<User>"
    }
  ],
  "breaking_changes": []
}
```

下游 task 的 subagent **派发前必须读取上游 handoff 作为紧凑索引，并按 artifacts 定向核对当前源码**。handoff 不覆盖源码事实；自动保存的指纹过期时必须刷新 handoff。

1. 读取 `specs/<date+feature>/plan.md` Task 概览和 `specs/<date+feature>/tasks/TN.md` 详细内容，创建任务追踪列表。
2. 读取 `specs/<date+feature>/requirements.json` 与 `specs/<date+feature>/traceability.json`，确认每个 task frontmatter 的 `behavior_ids` 已在账本中映射到该 task。
3. 读取 `.loom/workflow.yaml` 的 `defaults`，获取 `max_retries` 和 `timeout_minutes`；当前 step 有 `config` 字段时以 step 级别为准。
4. 读取 `.loom/contexts/subagent-context.md`，必要时读取 `specs/<date+feature>/spec.md` 相关章节。
5. 对每个 task 执行以下循环（`retry_count` 初始为 0）；本地执行也须满足相同的需求、审查与证据义务，不虚构派发动作：

   ```
   LOOP:
     每次实现、修复、验收、审查前均执行上方“Codex 子任务派发”，按当前角色传参并记录结果
     派发 implementer（首次实现 或 修复模式）
     
      若 subagent 超时（> timeout_minutes）：
        → 通过 loom task/pipeline 状态记录失败，progress.md 由 loom 自动更新
       → 上报用户：任务名、已耗时、建议（拆分 task 或手动介入）
       → 停止当前 task，等待用户指示，禁止自动重试超时任务
     
     处理状态：
       DONE / DONE_WITH_CONCERNS → medium/high 先执行 acceptance-tester（黑盒 public API，不改生产码）；PASS 后继续派发 reviewer
       NEEDS_CONTEXT             → 补充上下文（或由规划者更新契约并重冻结 packet）后重新派发，不计入 retry_count
       BLOCKED                   → 上报用户，等待解除后继续，不计入 retry_count
     
     派发 combined reviewer（核对 --check-expectations、断言口径、DI 异味与 acceptance-tester 上报）
     
     若 reviewer PASS：
       → 进入下一个 task
     
     若 acceptance-tester 或 reviewer FAIL：
       retry_count += 1
       若 retry_count > max_retries：
         → 触发熔断（见"熔断处理"）
       否则若已配置 model_policy 且达到当前档位 escalate_after_failures 且存在更高档位：
         → 升级到更高档位模型重做当前 task（宿主无法切换时记录兜底，按原重试上限修复）
       否则：
         → 提取修复指令，派发 implementer（修复模式），回到 LOOP 顶部
   ```

6. 每个 task PASS 后，更新 `specs/<date+feature>/traceability.json`：该 task 的每个 `behavior_ids` 都必须补齐真实持久化测试文件引用到 `tests`，并记录对应 evidence 引用到 `evidence`。
7. 所有 task PASS 后，执行 test-reporter 的报告职责；仅在已选隔离模式且工具可用时派发。
8. test-reporter 编写持久化集成测试、运行回归测试、对照 spec/requirements/traceability 验证并输出 `specs/<date+feature>/test-report.md`，同时复核 `traceability.json` 中每个 behavior 的 `tests` 和 `evidence` 都指向真实文件。
9. test-reporter FAIL 时提取修复指令，派发 implementer（修复模式），再重跑 test-reporter。
   - test-reporter 的修复重试同样受 `max_retries` 限制，超限触发熔断。
10. 执行阶段整体完成后写入 `specs/<date+feature>/handoffs/executing.json`，摘要说明已完成 task、验证命令、`traceability.json` 更新情况、关键产物和遗留风险。

## traceability.json 执行闭环

planning 阶段只负责把 `requirements.json` 中的 REQ 与 behaviors 映射到 task；executing 阶段必须把 behavior 级账本补到可验证闭环：

```json
{
  "requirements": {
    "REQ-001": {
      "tasks": ["T1"],
      "tests": ["tests/example.test.js"],
      "evidence": ["evidence/test.log"],
      "behaviors": {
        "REQ-001-B01": {
          "tasks": ["T1"],
          "tests": ["tests/example.test.js#covers REQ-001-B01"],
          "evidence": ["evidence/test.log"]
        }
      }
    }
  }
}
```

- 每个 task 文件的 `behavior_ids` 必须逐项更新到 `traceability.json` 对应 behavior。
- `tests` 必须引用持久化测试文件，可带 `#测试名` 或 `::测试名` 定位；不得引用临时文件或不存在路径。
- `evidence` 必须引用 `specs/<date+feature>/evidence/` 下真实日志或 receipt，且与 `test-report.md` 的 evidence receipt 一致。
- 不能只更新 REQ 级 `tasks/tests/evidence`，必须同步更新 behavior 级 `tasks/tests/evidence`。
- 若某个 behavior 没有可写测试或证据，返回 BLOCKED 或 NEEDS_CONTEXT，禁止把 task 标记为 done。

## 熔断处理

触发条件：单个 task 的 `retry_count > max_retries`，或 subagent 超时。

熔断后**必须执行以下步骤，禁止自动继续**：

1. 通过 loom task/pipeline 状态记录熔断原因（已重试 N 次 / 超时），让 `progress.md` 自动反映失败状态；不要手动编辑 `progress.md`。
2. 输出熔断报告给用户，包含：
   - 熔断的 task 编号和名称
   - 最后一次 reviewer 的阻断问题列表（或超时信息）
   - 已完成的 task 列表
   - 三个处置选项供用户选择：
     ```
     [A] 拆分此 task，重新规划后继续
     [B] 我来手动修复，修复完告诉我继续
     [C] 跳过此 task，继续后续 task（需确认影响）
     ```
3. 等待用户明确选择，禁止自动推进。

## 上下文规则

### 何时开 fresh session

- 每个独立 task 的首次实现。
- 需要隔离重试的复杂修复。
- prototype 或高风险实验，不应污染主上下文。
- 并行任务确认无共享文件冲突后。

### 何时不新开 session

- reviewer 要求的同一 task 小修复，优先使用修复模式传递结构化指令。
- 上游 handoff 缺失或过期时，先补 handoff 或核对源码，不用新会话掩盖上下文缺口。

首次实现模式传入：

- `specs/<date+feature>/spec.md` 相关章节
- `specs/<date+feature>/requirements.json` 中当前 task 的 Requirement 与 behavior 条目
- `specs/<date+feature>/traceability.json` 中当前 task 的 REQ/behavior 映射
- `specs/<date+feature>/tasks/TN.md`
- `.loom/contexts/subagent-context.md`

修复模式只传入：

- reviewer / test-reporter / verification 输出中的结构化修复指令
- `.loom/contexts/subagent-context.md`
- 原 task 的 Requirement ID、behavior_ids 与对应验收标准（只传相关行，不传全文）

不要在修复模式重新传递完整 task 和 spec 全文。

## 关键红线

- 禁止在 spec 未批准、plan 未确认前开始实现。
- 禁止跳过 reviewer 审查或 test-reporter。
- 禁止有未修复 BLOCKER 时进入下一个 task。
- 禁止默认并行派发；需要并行时使用 `loom-dispatching-parallel-agents`。
- 禁止把测试文件作为临时验证后删除。
- 禁止在未补齐 `traceability.json` behavior 级 `tests` 与 `evidence` 时把 task 标记为 done。
- 禁止在熔断后自动继续，必须等待用户指示。
- 禁止对超时任务自动重试。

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

全部 task、所需真实审查和测试报告通过，`traceability.json` 中每个 `behavior_ids` 对应 behavior 都有真实 `tests` 与 `evidence` 引用，并完成 `specs/<date+feature>/handoffs/executing.json`。报告区分本地自审、独立审查和外部可信收据；不能把同一执行者换角色名当作独立证据。按正常门禁推进。OpenCode 可选择 `loom_compact_closed_stage` 代替普通推进，由插件先推进再尽力请求压缩，无需等待压缩。
