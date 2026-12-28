# Loom 按需工作流指南

这是常驻入口引用的操作指南，不是独立的第二套状态机。当前源码、已批准需求、
实际 `.loom/workflow.yaml` 与运行状态优先；不得从旧对话恢复已过期的假设。

## 路由与需求

- 新开发任务先理解用户原始来源、关键正反例、非目标和不变量；对权限、数据破坏、
  兼容性等关键歧义先确认，能从当前仓库回答的问题先查仓库。
- 需求/设计取舍交给 brainstorming；已有失败或 bug 先建立可复现反馈环；
  审查、QA、索引或分支收尾使用相应能力，不强行创建开发流水线。
- 新任务需要选择流程时，用 `loom select --spec-dir <dir> --request "<request>"`
  或实际可调用的 selector 工具先预览。supplied assessment / AI assessment
  只提供事实；风险、治理与步骤由确定性规则计算。
- 展示所选步骤、来源、风险、范围和理由，等用户明确确认后才初始化；
  quickfix/chore 也不能绕过首次确认。已批准范围的续跑不重复要求同一确认。
- 用户指定类型或 selector 不可用时，按实际 workflow 的类型声明回退，
  不凭记忆假设步骤、`max_steps`、人工门禁或宿主能力。

## 当前阶段与实际工具

1. MCP 可调用时先发现能力，再读取当前流水线/任务概要与相关上下文；
   `loom_load_tool_group` 返回工具名不保证当前宿主已经暴露该调用。
2. 不可用时用 `loom run --spec-dir <dir> --context`、`loom status`、
   当前 `pipeline.state.json` 和 `progress.md` 定向恢复。
3. 只加载当前 step 指定的 skill 和必要 REQ/behavior、task、source 与证据。
4. `.loom` 不存在且用户明确不要初始化时，不创建它；按已批准规格、
   目标仓库规范和真实命令执行，并声明没有经过状态机门禁。

不要仅凭 adapter 的 supportLevel、工具 annotations、Skill 文案或角色名称
声称原生压缩、子任务、只读隔离或执行拦截已经生效。

## 实现、规范与测试

- 写入范围来自当前 task 的 `owns`；`reads` 不授予写权限。保留已有未提交修改。
- 先找项目同类实现和实际配置；命令为 UNKNOWN 时检查项目清单，不猜测 npm test。
- 复用已有 formatter/linter/类型与架构工具；`loom quality discover` 只读发现，
  `inspect` 校验声明，`bind` 显式冻结输入，`run/check` 使用实际执行证据。
- quality profile 的 golden examples、例外和实际范围文件都属于绑定事实；
  改动后不能只重写一个报告，须显式重绑定并刷新相关审批和 handoff。
- 默认实施顺序是实现 → 重构 → 持久化 public boundary 行为测试 → 验证。
  不为隔离测试增加 FileSystem 接口、角色接口、构造参数或无逻辑转发层。
- bug 和关键不变量须保留来自已批准意图/原始复现的独立预期、真实 baseline
  观察和修复后回归；命令导入失败、缺依赖或超时不能当作 bug 被复现。
- 每个任务按角色解析模型配置，已授权且可用时按目标派发。派发失败由宿主接手并记录原因和实际模型。
  无目标时按上下文或隔离收益选择子任务，不虚构 reviewer 或 test-reporter。

## 账本、来源与证据

- `spec.md` 开头说明要解决的问题、变更范围和关键验收；`plan.md` 开头给出实施顺序和任务链接，
  再写影响实施的决定与验证。正文链接到对应任务和账本，避免重复展开字段、映射或测试步骤。
- planning：当前 REQ/behavior 到真实 task 的映射完整；不要为了固定维度数量
  填无价值条目。新需求账本优先使用有原始来源、决策和示例的版本化契约。
- 开工前核对关键行为的正常结果、具体失败或恢复结果及必须保留的旧行为。用
  `loom intent packet` 检视 v2 任务的验收预期；确认后可冻结，执行和复核沿用同一判据。
- executing：当前 behavior 有实际实现、持久化行为测试和真实日志/收据。
  只补 REQ 级映射而遗漏 behavior 级映射不算闭环。
- verification：重新核对当前版本、实际命令结果、日志/收据内容与哈希；
  共享快照涵盖未跟踪代码和明确绑定的忽略输入。
- `mapped` 是引用完整，不等于语义验证；机器质量命令不会评估人工可维护性。
- v2 runner / v3 review 收据与 legacy `git_tree` 字段的强度不同，
  不把旧字段齐全视为已通过当前快照或外部验签。
- 本地可写 JSON、actor 名称、自签公钥和 readOnlyHint 不是受保护的授权边界。
  严格策略需要可信父进程/CI 配置的外部公钥和真实权限边界。

## 审批、交接与压缩

- `gate: human-approval` 必须等待明确审批；所需反馈必须是真实审查结论，
  不为清除门禁补一行 PASS。要求 runner/reviewer/ownership 的 gate 不因 approve 被绕过。
- `feature` / `refactor` 流水线采用**单次前置意图与红线 Gate（`approved`）**：brainstorming 达成
  shared understanding 后自动衔接 detail-expansion → planning → analyze-artifacts，再于 `approved`
  一次确认业务结果、正反验收示例、红线约束、隐含假设与规划摘要，减少中间人工停机。
- 配置 `model_policy` 时，`strong` 档位默认开启 `elastic_owns: true`，允许在隔离 worktree 内进行
  跨文件微调并记录到 `elastic_expanded` 审计清单，但仍严格阻断敏感红线路径与冻结规格契约。
- outputs 声明阶段 handoff 时，先写 handoff/checkpoint，再调用 `loom_advance_pipeline`
  或 `loom run --advance` 按正常门禁推进。checkpoint 只保存紧凑事实。
- 阶段压缩可选。OpenCode 可选择 `loom_compact_closed_stage` 代替普通推进。它先按相同门禁
  推进，随后尽力请求宿主压缩。按工具返回的当前状态继续，无需等待压缩。
- 续跑时读取当前阶段与 handoff，核对已批准事实并持续推进可执行工作，直至完成、
  遇到真实阻塞、等待审批或用户取消。Loom 不设接续次数、回合数或配额上限。
- 任务局部受阻时，保留该任务的阻塞原因，先做当前阶段已获批准且前置满足的独立任务。
  交接记录最近一次有效验证和下一条可执行动作。同一失败重复出现时，先复现并定位根因，
  再按结果修正或拆分任务。
- 宿主提供可调用的自动接续能力时，按其实际接口使用。否则继续当前回合的可执行工作，
  并保存 handoff 供后续回合恢复。
- 长日志保存在 evidence 中，只把命令、结果、哈希、路径和剩余风险写入交接。
  Handoff 指纹过期时核对源码与已批准需求后刷新，不把旧摘要当作事实。

## 被拒绝、恢复与范围变化

- validator 返回错误时只修复对应事实或证据，不重跑整条流水线。
- task-state-closure：核实真实任务是否已经实现并验证，再通过正常任务 API
  更新状态；未完成不能为了消除错误而标记 done。
- planning / requirement closure：修复实际 REQ、behavior、task、traceability
  映射，不把不存在或无关的测试路径当作覆盖。
- verification / quality / review：执行并记录当前命令或真实审查；
  日志缺失、输入漂移、签名不可信、未关闭 blocker 均不得自填 PASS。
- stale approval / handoff：重新审查已变化的真实输入并按既有授权规则刷新。
  旧的质量采用前记录不被自动迁移为新质量策略的批准。
- 失败用正常 fail/recover API 记录；恢复前核对目标阶段和最新批准范围。
  根因不明、外部不可用或超时应报告具体证据，不无限重试或静默降低门禁。
- 新范围、写入冲突、权限或兼容性影响须更新任务及授权。文件数量是风险信号，
  不自动决定需要几个 agent、固定几项行为或强制换会话。

## 交付

分别报告用户需求覆盖、行为回归、项目规范与类型、当前代码版本证据、
人工维护性判断、未完成项和环境限制。没有执行证据就不能声称通过。
不因准备审查而自动创建提交；未经用户要求不合并、推送或发布。
