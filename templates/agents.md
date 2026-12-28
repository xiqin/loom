> Loom 生成的常驻索引。详细流程按需读取，不把所有规范全文注入上下文。

## 先读事实

- 从用户原始请求、已批准 REQ/behavior、当前源码和实际命令输出理解任务；handoff 只是导航。
- 有活跃流水线时先读其当前阶段、任务与 handoff 摘要；缺失或冲突的关键业务事实不能自行补成需求。
- MCP 工具确实可调用时，先用 `loom_list_capabilities` / `loom_load_tool_group` 再取相关上下文；只有工具名不等于工具可用。
- MCP 不可调用时使用实际可用的 CLI（`loom --help`）或源码，不伪造调用、执行或审批结果。

## 按需索引

- 任务路由、选择、确认、推进、失败恢复与能力边界：`.loom/contexts/agent-workflow.md`。
- 项目约束与真实构建/检查/测试命令：`.loom/rules/constitution.md`（若存在）；原则三件套按需读取 `.loom/rules/product.md`、`design.md`、`security.md`。
- 流水线声明：`.loom/workflow.yaml`；当前运行：`specs/<name>/pipeline.state.json` 与 `progress.md`。
- 原始来源、需求与任务：当前 spec 的 `sources/`、`requirements.json`、`plan.md`、`tasks/`、`traceability.json`。
- 阶段或任务交接：当前 spec 的 `handoffs/`；涉及收据或 packet 时再读对应 `receipts/`、`implementation-packets/`。
- 历史决策：`.loom/memory/store.json`，按问题定向读取；不把导出视图当作当前源码。

## 不可跳过的约束

- 先澄清关键歧义、范围与非目标；沿用项目现有工具、规范和 golden examples，不自动安装另一套工具链。
- selector 使用 supplied assessment / AI assessment 提取事实，再由确定性规则选择步骤；新流水线须先展示选择并获明确确认。
- 已批准任务按当前状态续跑，Loom 不设接续次数、回合数或配额上限。同一范围无须重复确认，新增范围与人工 gate 按授权处理。
- 只改任务拥有的文件，保留已有修改；不自动创建分支、提交、推送、发布或删除工作区。
- 按任务与角色解析模型配置，已授权且可用时按目标派发，失败由宿主接手并报告。无配置时默认主执行者保持上下文，按隔离收益选择子任务。
- 实现 → 重构 → 持久化 public boundary 行为测试 → 验证；bug/关键不变量还须有独立于实现的实际失败信号。
- 不为 mock 增加生产接口、构造参数或薄壳；文件 IO 使用真实临时目录。
- 不改状态 JSON、不填一个 PASS、不把未验证任务标记 done 来清除门禁。
- 使用存在且获批准的 quality binding；改动其实际输入后须重绑定并重新审查相关审批/交接。
- 没有当前真实日志、收据和代码版本证据，不声称完成；本地哈希、actor 字符串和工具 hint 不等于独立权限隔离。

## 交接与无法执行时

- 阶段结束先保存紧凑 handoff，保留需求、范围、证据和剩余风险；续跑重新核对当前源码，不加载全部旧对话。
- 持续推进可执行工作，直至完成、遇到真实阻塞、等待审批或用户取消。跨回合自动接续使用宿主实际提供的能力。
- 阶段压缩可选。按正常门禁推进。OpenCode 可选用 `loom_compact_closed_stage` 代替普通推进，先推进再尽力请求压缩，无需等待压缩。
- 当前工作流的权限或执行门禁无法满足时，说明已尝试的路径及仍缺的条件。
- 工作流或配置缺失时不凭记忆补写；用户明确不初始化 `.loom` 时按已批准任务和仓库命令工作，并如实说明未运行流水线。
- 结束时分别报告需求完成度、真实验证、可维护性审查、未完成项和环境限制。
