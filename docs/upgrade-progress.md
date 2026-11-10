# Upgrade Roadmap Status

Source: the approved 2026-10-26 upgrade assessment in
`outputs/2026-10-26-project-upgrade-assessment.md`, especially sections 7-10.
The older reliability plan is background, not an instruction to restore
test-first ordering, fixed batch sizes or mandatory agent counts.

The goal remains the entire M0-M3 roadmap. A passing increment is not proof
that later milestones or real-agent outcomes are complete.

| Item | Current State | Authoritative Evidence Or Remaining Work |
| --- | --- | --- |
| M0 counterexamples, honest insufficient-evidence semantics | Implemented, locally tested | validation-integrity and false-pass fixture tests |
| M0 dependency remediation and CI | Implemented, locally tested; hosted matrix not observed | package-lock.json, .github/workflows, CI contract tests |
| M1 schema/generator agreement | Implemented for current contracts | schema-contracts tests; continue testing new contracts |
| M1 actual runner, shared snapshots and Markdown/JSON evidence | Implemented, locally tested | verification-runner, receipts, code-snapshot integration tests |
| M1 reviewer, ownership and blocker gates | Opt-in, locally tested | policy-gates.md and real Git/key/subprocess tests |
| M1 workflow/host declaration checks and explicit migration | Opt-in, locally tested | workflow-contracts.md and workflow tests; not host-runtime attestation |
| M2 original input, sources, decisions, examples and invariants | Implemented, behavior-tested; semantic task evaluation pending | requirement-intent.md, source capture, readiness, change-impact, snapshot and packet tests |
| M2 project profiles and existing-tool reuse | Implemented, locally tested; strict gate opt-in | quality-profiles.md and specs/2026-10-27+m2-quality-profiles; real discovery/binding/runner CLI, signed-gate regressions, current receipts required |
| M2 golden examples, JSDoc/checkJs, lint/format, dependency checks | Incremental adoption implemented; each new boundary requires current verification; hosted CI not observed | Explicit formatting adoption is listed in config/quality-adoption.json; strict quality/guidance/failure-signal/benchmark/snapshot/receipt-contract/host-smoke/maintenance-review/Docker-grading/recovery/diagnostics/OpenCode-trace/session/Desktop-RPC/inspection JSDoc, visible lint debt, AST/guidance policy and CI; version-specific specs record verification; broader legacy adoption remains |
| M2 reconcile 6/7 dimensions, ordering and capability claims | Implemented, locally tested; semantic effectiveness unproven | canonical seven-dimension generation, shared ordering/probe guidance, honest host/graph/role claims; real-agent effect remains M3 work |
| M2 short persistent entry points | Implemented, locally distribution-tested; live hosts not attested | 38-line index, on-demand guide for every role, actual package templates, preservation/force/legacy-template tests |
| M2 independent failure signals for bugs/invariants | Executable contract/CLI and opt-in gate implemented, locally exercised | specs/2026-10-27+m2-failure-signals holds version-specific verification; source-bound baseline/current observations, actual regression and strict receipts; declared oracle origin is not independently authenticated |
| M3 initial 30-task suite and held-out set | Runnable 30+6 synthetic tasks implemented; version-specific local verification recorded separately | task-benchmarks.md and specs/2026-10-27+m3-task-benchmarks; real bad/reference controls, explicit provenance and held-out separation; human representativeness not established |
| M3 compare baseline, concise prompts and trusted kernel | Executable runner/plan/report substrate with Codex/OpenCode native JSONL support; genuine comparison pending | frozen three-variant repetitions and actual trace/outcome checks; partial OpenCode completion stays unavailable, native counters are not normalized invoices; specs/2026-10-28+m3-opencode-native-trace records this increment; controls are never model successes, live protected-kernel intervention is not attested |
| M3 candidate grading isolation | Explicit Docker grading integrated and native reference/adversarial effects observed; not protected Agent execution | specs/2026-10-27+m3-docker-grading; digest-pinned cached image, read-only snapshots, parent-only expectations, actual inspected restrictions and owned cleanup; local compatibility mode remains unprotected, host/Docker administrator trust remains |
| M3 interrupted grading recovery | Explicit selected-session preview/recovery implemented; current verification recorded separately, not task resumption | specs/2026-10-27+m3-docker-recovery; durable pre-create/pre-start session, live-controller refusal, exact native identity, exclusive recovery lock and absence records; in-flight create and recovery-lock crashes remain operator-inspection cases |
| M3 host install/discovery/approval/recovery/read-only smoke | Real Codex adapter and opt-in OpenCode controls implemented; genuine human approval/protected isolation/task recovery still open | host-smoke.md and M3 host/opencode specs; Codex discovery/call and metadata restart observed with failed native permissions; OpenCode active plugin/connected MCP/skills/commands and metadata restart observed; native decisions/replies in m3-opencode-permissions; actual fixture read, denied-write and allowed-write effects with a scripted local provider in m3-opencode-tool-control; retained transient CLI transport failure, no model-success or repeat-stability inference; no complete host acceptance |
| M3 evidence-based routing, batch/compression/retry choices | Executable current-failure/paired-diagnosis and next-experiment artifacts implemented; calibrated policy choices remain pending | specs/2026-10-27+m3-benchmark-diagnostics; exact task regressions, unavailable/control separation, compatible runner inputs and read-only current revalidation; model/batch/compression/retry/Agent-count values remain null without genuine calibrated evidence; no automatic policy learning |
| M3 human maintenance review and repeat stability | Delivery/follow-up/external-submission tooling implemented; genuine human work and repeat stability pending | maintenance-review.md and specs/2026-10-27+m3-maintenance-review; frozen anonymous code/diff/rubric, actual scoped regressions and unverified response bindings; no authenticated human scores or model-effectiveness inference |

Trust boundary: local writable JSON, plan digests and signatures issued by
the same OS principal do not create an independent authorization system.
External protected CI/approval/credential authority and an authoritative
append-only history cannot be claimed from local integration tests.

The economical Windows Grok 4.7 pilot is retained separately in
`specs/2026-10-28+m3-windows-grok47-pilot`: its first OpenCode attempt failed,
one explicitly bounded follow-up passed independent Docker grading, and one
desktop runtime connectivity turn completed without tools. This is neither
repeat stability nor a three-variant campaign. Gateway charges remain unknown.
Desktop protected execution still has the observed Windows 1385 blocker;
global policy repair or silently weaker isolation is not an accepted result.

`specs/2026-10-28+m3-opencode-session-evidence` adds detached native V2
session corroboration: the two saved sanitized exports contain matching
completion metadata and final native usage. Original CLI streams and
historical fail/pass grades remain unchanged. Redacted transcript content,
provider billing, protected execution and frozen-campaign admission are not
established by that metadata-only result.

Working constraints: do not initialize this repository's `.loom`, preserve
existing edits, do not commit/push/publish, and keep implementation-first /
refactor / public-behavior-test as the default development order.

`specs/2026-10-28+m3-desktop-rpc-trace` adds a detached single-turn Desktop
RPC parser and unchanged connectivity replay. Native completion, model
selection metadata, cumulative/last usage and tool counts remain separate
from grades, billing and protected authority. This does not enable a new
runner or campaign. The native Windows prerequisite diagnosis remains in
`specs/2026-10-28+m3-windows-execution-readiness`; no environment repair or
weaker fallback was performed.

`specs/2026-10-28+m3-desktop-trace-cli` exposes the detached Desktop parser
through read-only `benchmark inspect-desktop`: bounded canonical file input,
explicit model/provider, JSON/hash output and nonzero insufficient evidence.
It starts no host/model, writes no artifact and does not admit a campaign.
Existing records are inspected read-only; protected Windows execution and
genuine repeated comparisons remain open.

`specs/2026-10-28+m3-task-subsets` adds explicit bounded campaign planning via
`benchmark plan --tasks <ids...>`, preserving full default plans, all variants
and repetitions, exact selected schedules and source/runner checks. Reported
selection metadata and planned denominators are limited to the chosen tasks.
Version-specific tests and quality evidence belong to that spec; previous
harness-bound plans/grades/calibration artifacts are historical, not migrated
into new campaigns. This enables economical screening preparation, not paid
trial readiness, protected intervention, human acceptance or repeat stability.

`specs/2026-10-28+m3-plan-execution-gate` closes a reproduced launch-before-
validation defect: changed frozen runner budgets used to execute before the
report refused them. Bound `run` now requires an explicit current plan and
checks its digest, exact cell and runner inputs before launching. Saved bound
records keep the plan reference for completion/current validation. Detached
execution remains separate and cannot be attached at launch. This local gate
does not repair or attest the native Windows sandbox, protected live kernel,
provider identity, human acceptance or genuine comparison outcomes.

`specs/2026-10-30+m3-execution-completion-gate` connects the existing APIs
through explicit `benchmark execute`: current bound-plan checks, a native
Docker grading-readiness control before runner launch, actual post-run
grading and current-evidence completion gating. `completion-check` rechecks
saved decisions read-only. This is a local controller entry, not protected
live Agent/kernel enforcement or evidence of real model improvement.
Version-specific verification and native control outcomes belong to that
spec; historical source-bound artifacts are not migrated.

The explicit user decision in
`specs/2026-10-30+m3-unprotected-execution-authorization` permits continuing
approved tasks without the Agent Windows sandbox; this supersedes the earlier
no-weaker-execution restriction only for that named mode. Docker grading
remains separate. The one Desktop development observation in
`specs/2026-10-30+m3-desktop-unprotected-task` passed no-inference read/write
and grading readiness but timed out after native transport disconnects,
without a candidate. It is not a model success or repeat-stability result.

`specs/2026-10-30+m3-desktop-stream-compatibility` adds offline validation of
reasoning/command streams, a narrowly matched agent snapshot and bounded
retry/prefix diagnostics. The original interrupted transcript remains
unavailable for completion. No additional model request, global configuration
repair, protected execution or campaign admission is introduced.

`specs/2026-10-30+m3-desktop-scoped-task` retains one genuine bounded Desktop
development task: native completion and independent Docker grading passed,
while the then-current strict parser rejected an account rate-limit event.
Two prior zero-turn startup stops each inserted an owned workspace trust table;
the selected exact-cwd phase reused an enrolled workspace without further drift.
Those historical observations remain unchanged, not current source receipts.

`specs/2026-10-30+m3-desktop-rate-limits` adds offline validation of that pinned
native account-notification schema. Reinterpretation of the unchanged completed
transcript now observes completion; the older interrupted transcript stays
unavailable. Neither event handling nor replay establishes invoice cost,
transport causality, repeat stability, human acceptance or campaign membership.

## 任务调度元数据修复

`specs/2026-10-30+task-scheduler-metadata` 修复已复现的任务约束丢失：
块状 YAML 列表、Windows CRLF/BOM 和包含逗号的引号路径现在使用结构化解析；
非法元数据在输出调度结果前失败并指明文件；目录 `/**` 纳入写写、写读冲突检测。
公开函数与真实 CLI 回归范围见 [任务调度器](task-scheduler.md)。
这不改变依赖调度算法，也不证明模型能力提升；此前版本绑定的证据继续作为历史记录保留。

## 任务依赖校验

`specs/2026-11-02+task-dependency-validation` 补齐调度前的依赖检查：
统一任务编号及后缀，拒绝缺失、自依赖、非法引用和重复编号，报告真正的闭合循环链。
普通模式与 `--validate` 共享检查入口，非法图不能先打印调度结果或校验成功。
合法计划的文件冲突策略及批次分组保持不变；不新增执行器、仓库配置或模型评测。

## 计划与调度共同规则

`specs/2026-11-02+shared-task-contracts` 将具体任务语义移入核心模块，计划校验与
调度器共用结构化 YAML、字符串列表、编号、依赖分析及路径重叠判断。
修复带后缀引用、引号内逗号、Windows 头部和目录归属在不同入口的相反结论，
保留计划格式/连续编号/需求行为映射要求及调度旧任务兼容性。
计划仍聚合可观察错误，不将有顺序的写读合作当作写写所有权冲突。
原公开调度导出保持兼容，不新增框架、全局部署或模型评测。

## 任务启动门禁

`specs/2026-11-02+task-start-gate` 将已有声明的启动检查接入共用状态更新入口：
任务进入 `executing` 前验证依赖图及直接、间接前置的规范完成记录，
非法或未就绪请求不写任务状态和进度。
MCP 的任务状态更新加入 CLI 已使用的 spec 锁，避免参与协议的并发检查与写入互相穿插。
保留无声明旧流程、无头部任务和非启动更新；重复合法启动不清空已有重试数和元数据。
这是本地状态协议，不认证 `done`、不提供权限隔离，也不涵盖显式强制覆盖锁。
本轮不新增 `.loom`、部署依赖或模型评测。

## 启动时的文件冲突门禁

`specs/2026-11-02+task-concurrency-gate` 修复调度声明与实际启动准入之间的缺口：
进入 `executing` 前复用共同写写/写读冲突规则，检查重叠声明任务的规范状态。
`executing/reviewing` 或不安全状态阻断启动，错误指出任务、状态和路径，
拒绝不改写状态或进度；仅检查与目标重叠的声明，不全局禁止顺序复用。
CLI/MCP 沿用现有 spec 锁，使并发竞争同一声明资源至多一个启动；
保留只读共享、无声明旧流程、非启动更新及依赖门禁。
这仍是同一 spec 内的协作状态协议，不是实际文件权限、进程存活认证或跨 spec 隔离。

## 声明路径词法归一化

`specs/2026-11-02+task-path-normalization` 修复仓库相对路径不同写法绕过共同冲突判断：
`./`、内部 `..`、重复分隔符及根声明现在使用标准路径 API 生成内部比较键。
计划、调度和启动门禁统一获得结果，拒绝仍不改写任务状态、进度或原始声明，
错误保留用户写法；只读共享与释放后复用保持兼容。
不新增真实路径、大小写或符号链接解析，不改变严格实际写入所有权策略，
也不把词法归一化当作 OS 权限或沙箱。

## 当前宿主接入与技能同步

`specs/2026-11-02+current-host-acceptance` 保留当前源码在实际 Codex 桌面
二进制和 OpenCode 的独立实例中的调用记录：各 10 次状态调用，
包含 4 次预期拒绝且拒绝前后文件哈希一致；相关 262 项回归通过。
这是当前源码接入观察，不是现有聊天重载、模型质量或完整宿主验收。

随后经用户授权，`specs/2026-11-02+codex-skill-sync` 完整备份
16 个 Codex 技能目录，同步 32 份正文及配套资源；
22 个技能、73 份受管文件与工作区一致，未选中文件和两份配置哈希不变。
新桌面 App Server 强制扫描识别全部 22 份技能并返回匹配元数据；
OpenCode 同组 73 份资源只读比对一致。旧报告仍是历史观察，不改写旧结论。
没有新增付费模型评测或仓库 `.loom`；现有聊天刷新、
模型遵循技能与稳定开发质量仍须进一步观察。

## 库存原子性单任务观察

`specs/2026-11-02+grok47-atomicity-pilot` 保留一次新的 OpenCode /
Grok 4.7 开发集观察：评分准备通过后启动，120 秒截止时没有候选改动，
原生流缺完整结束事件，严格轨迹 unavailable，未评分且未自动重试。
当前会话的技能目录描述已刷新，但不能据此认定模型遵循或稳定性已验证。
两次目录读取拒绝、一次新文件不存在及控制器提示缺少可读文件清单
已有原始工具事件和离线核验；下一轮导航提示仅预览，未新增模型调用。
这些是夹具可用性与超时观察，不作为模型编码能力失败或通过的结论。

`specs/2026-11-02+grok47-navigation-followup` 经用户继续指令，
将该导航提示实际用于一次新的相同任务：初始字节、模型、权限和
8 步/120 秒限制保持一致，7 次读取全部成功，未重现上轮 3 次读取错误。
随后记录 2 次原生上游响应流中断，截止时仍没有候选，严格轨迹不足且未评分。
控制器没有再启动任务，宿主内部错误后恢复迹象单独记录，不称为零 API 重试。
原始两轮记录与离线对照保留；单次导航改善不证明任务成功、因果关系或稳定性。
下一步先诊断模型服务流式连接，暂缓追加付费开发评测。

`specs/2026-11-02+grok47-task-outcome` 承接用户将流中断视为正常波动并
要求继续的指令，新增一次 240 秒上限的同任务观察；约 90 秒写出实现和回归，
既有 3 项评分、smoke/回归及 4 项独立探针通过。
追加审查证明特殊编号 constructor/toString 的缺失库存处理错误，
两项真实探针失败；既有参考答案同样使用有风险的属性读取方式。
原始候选与评分保留，完整语义仍 partial，下一步以零模型控制补齐评测边界
和参考实现。最终 stop 事件缺失继续单列，不将其当作候选评分的前置阻断，
也不放宽正式 campaign 规则或宣称稳定性已验证。

## 库存评测边界修正

`specs/2026-11-03+inventory-benchmark-boundaries` 将 DEV-011 从 3 项扩充到
16 项案例，明确字符串编号是自有数据键，参考实现同时修正原型成员读取
和 `__proto__` 写入。原始实现、旧参考及原模型候选保留，
新增案例在真实 Docker 评分中拒绝旧参考和模型候选，当前参考全部通过。
持久化回归还覆盖仅修读取却漏掉安全写入的反例。
语料更新使旧 prepared/plan 按原约定过期，不回填历史评分，
不冒充模型自主修复或真实稳定性提升。本轮没有付费模型调用。

## 新语料单任务开发观察

`specs/2026-11-03+grok47-boundary-outcome` 经用户继续授权，
使用新语料重新准备一次 OpenCode / Grok 4.7 任务，
保持 8 步与 240 秒上限，不提供参考实现或私有案例。
8 次读取全部成功，但读取后约 227 秒没有新事件，截止时所有文件哈希仍未变，
没有候选或回归测试，因此未评分，也未启动 Codex 桌面版第二任务。
原生日志无 error 事件但缺最终 stop；不能据此确认或排除网络问题，
也不能判定模型实现正确性。准备与离线完整性核验通过，
原始记录保留，本轮只启动一个任务、没有自动重跑或修复候选。
下一步优先检查已有日志，不因这个单样本自动修改指导或扩大付费评测。

同一 spec 的 `stall-diagnosis.md` 随后记录零模型请求的只读诊断：
目标数据库中第二条 assistant 已有未结束的空 reasoning 项，
关联宿主日志提取 327 条元数据，发现配置拉取 401 等背景警告，
但没有证据把它们定为模型请求失败原因。
固定版本官方源码表明 reasoning 增量不持久化，JSON CLI 也不输出逐增量心跳；
因此 CLI 静默及空数据库记录不能证明没有上游活动。
已明确缺少 HTTP 发送、首帧和未结束增量时点，根因仍未确定；
建议后续先用模拟流验证纯元数据观察，不自动重跑或改全局配置。
本轮脱敏自测 8 项和脚本/快照/原始观察等 8 项检查通过，
零新增模型请求；最新诊断交接见同 spec 的 handoffs/stall-diagnosis.json。

## 元数据观察核心与模拟

`specs/2026-11-03+opencode-activity-observer` 新增无 I/O 的
OpenCodeActivityObserver，分别记录支持事件、心跳和 execution 终态，
不保存正文，也不把静默、EOF 或推理结束解释成任务成功。
新增 72 项公开行为测试、邻近 209 项及 5 项本地对象流模拟通过，
新模块定向语句/分支/函数/行覆盖率均为 100%，质量检查无新增 lint 诊断。
全量 2658 项中 2657 项通过，1 项 Cursor 夹具目录清理 ENOTEMPTY；
原测试未改，单独复跑 13 项通过，但整轮失败仍保留，未确认冲突来源。
本轮没有模型请求、全局配置修改或真实宿主接入，
不声称 HTTP/SSE、旧停顿原因或稳定产出目标已经验收。

## 只读 SSE 生命周期与本地传输

`specs/2026-11-03+opencode-activity-stream` 新增独立 OpenCodeActivityStream，
接管调用方创建的 CONNECTING EventSource，提供中途快照及最终元数据。
显式 execution 终态、首次断流/错误、中断、截止时间或超大已分发消息
均关闭连接并清理监听，不自动重连、不生成任务评分、不保存原始正文。
固定版本的 server.connected 被识别为控制消息；原生解析器不暴露注释心跳，
此限制明确写入结果，不把 heartbeat_count=0 解释成上游没有心跳。

新增 43 项、邻近合计 252 项、普通 Node 入口另跑 43 项及
7 个独立真实 loopback HTTP/SSE 场景通过，22 项质量/一致性检查通过。
新模块行/函数覆盖率 100%、语句 98.52%、分支 97.5%，剩余防御分支已说明；
lint 无新增诊断。本轮未重跑全量，保留上轮 Cursor ENOTEMPTY 警告。
没有启动真实宿主或模型、安装依赖、改全局配置或新增仓库 .loom。
端点信任、认证、重定向、parser 缓冲上限及旧执行重放仍不在本适配器保障内，
不能由本地模拟倒推历史停顿原因或声称稳定开发产出已验收。

## 固定端点与真实只读握手

`specs/2026-11-03+opencode-local-activity` 新增受限连接工厂：
只直连 127.0.0.1 显式端口的 GET /api/event，认证参数按本次调用提供，
拒绝重定向、压缩、非 SSE 和无界响应，不读取环境凭据或 Cookie。
自有一次性 relay 的随机路径、方法和重复访问限制均有真实 HTTP 测试。
向原生 parser 转发的 body 总量限 4 MiB，元数据不含正文或凭据。

新增 59 项、邻近合计 311 项、普通 Node 入口另跑 59 项及
21 项验证检查通过；新模块函数覆盖率 100%，语句 92.3%、
分支 88.42%、行 93.27%，未覆盖防御与异常时序边界已说明。
中途响应断开曾导致错误类别遗漏，保留真实失败 baseline，
已修复并以原场景验证；没有把失败记录改写成通过。

安装的 OpenCode v2.1.1 在隔离 HOME 和工作区中做了两次零提示词观察，
修复后的新观察绑定当前源码哈希：无凭据 401、有凭据 200，
收到 server.connected；没有创建会话或模型任务。
拥有的 serve 进程树被主动终止并确认关闭，临时目录移除，
两份受查全局配置哈希不变。原始观察与复核分开保存。
这是本地握手证据，不是模型活动、进程身份认证、静默根因或稳定开发质量验收。
未重跑全量，保留此前 Cursor ENOTEMPTY 警告；未新增仓库 .loom、
依赖安装、全局配置修改、提交或发布。

## 单任务控制器活动报告

`specs/2026-11-03+benchmark-activity-controller` 将活动观察以显式可选参数接入
runBenchmark JavaScript 入口。默认不连接、不写旁路文件、不改原返回字段；
启用后在命令前确认订阅就绪，并重新核对异步等待期间的冻结输入。
独立报告按秒更新，结束后绑定 execution 摘要、关闭连接并释放锁。
断流、观察取消和报告写入失败不会重跑任务、延长原超时或替代评分。
报告不保存上游会话标识、凭据或正文，写入失效由返回摘要明示。

新增 23 项集成测试、benchmark/schema 合计 21 文件 995 项、
普通 Node 入口另跑 23 项、6 个独立零模型场景及 25 项统一检查通过。
首次就绪后二次清单比较因对象原型不一致而误拒绝，保留真实失败 baseline；
按既有清单归一化方式修正后，同一测试和夹具字节未改，正常与漂移场景均通过。
lint 仍为 94 项既有诊断，无新增，定向文件零诊断。

执行器和新活动链路纳入 harness 摘要，因此旧 prepared/plan 按原约定过期；
未回填历史摘要、operator、评分或证据。未启动真实宿主或模型，
未重跑全量，保留既有 Cursor 清理警告。本轮是 Node control + HTTP 模拟接入，
不是模型理解能力、编码可维护性或稳定开发质量已经验收。

## 真实宿主控制器零提示词联调

`specs/2026-11-03+opencode-controller-smoke` 通过新持久化验收入口，
将 runBenchmark(activity) 连到本机已有 OpenCode 2.1.1 的隔离 serve，
不再用模拟 HTTP 服务。四个场景全部通过：认证拒绝未启动命令；
认证成功后运行中采样与最终摘要绑定；观察窗口到期及主动终止自有服务后，
Node control 仍正常结束，没有补偿重跑。三次 control 各执行一次，
报告、连接和锁均完成清理，自有服务已确认关闭，临时目录移除。

相关 2 文件 82 项回归和 20 项统一检查通过，无新增 lint 诊断，
145 文件静态依赖图无禁用依赖或循环。11 份宿主观察源码摘要稳定，
四个受查全局设置/认证文件摘要未变。生产代码未修改。
观察使用随机诊断标记，没有创建真实会话、发送提示词或运行模型任务；
不把真实连接证明升级为真实模型任务关联、历史停顿根因或稳定编码质量。
未重跑全仓，既有 Cursor ENOTEMPTY 警告继续保留。

## 专用会话元数据关联

`specs/2026-11-03+opencode-session-metadata` 为已有验收入口增加显式模式，
通过同版本固定提交核对元数据 API，并在隔离的 OpenCode 2.1.1
创建两个真实空会话。双连接逐一改非空标题：另一会话只增加目标忽略计数，
目标会话只增加自身未支持计数，反向观察一致；前后 ID/标题匹配、消息均为空。
两个会话删除后 GET 均为 404，连接、锁、自有进程和临时目录均已清理。

元数据场景、原四场景复跑、相关 3 文件 154 项及 23 项统一检查通过，
无新增 lint 诊断。没有生产代码、评分或执行 schema 修改，没有回填历史记录。
当前观察保留 partial：两边各有 14 条当前输入形态未识别的事件，
没有逐一归因；元数据不当作推理或任务成功。
没有提交模型提示词，仍未认证真实模型执行关联、历史停顿根因或稳定编码质量。
此前全量 Cursor 清理失败警告保留。下一步可准备一个有明确上限的小型真实任务。

## 分页小任务计划冻结

`specs/2026-11-03+grok47-pagination-plan` 选定当前 DEV-002、concise、一次尝试，
固定 OpenCode 2.1.1 / seasun/grok-4.7、6 步、180 秒、任务级自动重试 0。
全新模型可见工作区不含参考实现或私有断言；独立本地 Docker 控制确认
原始错误实现被拒绝、参考实现 5/5，通过后保留准备清单与摘要。

首次查询未出现自定义 agent，在全新目录复现约 3 秒后声明才可用；
准备脚本改为有界只读等待，仍匹配完整 6 步/primary/权限顺序，不重试模型任务。
另一次 lint 拒绝 ANSI 正则，改为 Node 标准 API；保留旧失败和首次冻结，
另存 final 新包，当前入口拒绝旧冻结，不回填 hash。
相关 3 文件 110 项与最终 26 项检查通过，包含 4 个预期拒绝场景，无新增 lint。

这轮只有准备，没有付费启动器、供应商凭据核验或模型请求，
180 秒和单次限制尚须实际启动器落实，不称为金额硬上限或模型质量验收。
下一步接好自有服务/会话启动和超时清理，再按新启动器重新冻结。
未改生产代码、语料、指导或评分 schema；未重跑全仓，既有 Cursor 警告继续保留。

## 单次真实分页任务与独立评分

`specs/2026-11-03+grok47-pagination-outcome` 完成自有服务/新会话/固定原生客户端，
复用既有宿主验收。运行时凭据不进 argv 或旁路正文，元数据核对默认变体、
6 步 agent 与 12 条权限；先订阅、复核输入，再共享排他预留唯一任务。
到期分别停止 CLI 和后台服务，失败也清理后台，不恢复或自动重跑。

准备中复现并保留 provider 延迟加载、错误模型列表路径及默认变体读回拒绝；
两次准入拒绝均未提交模型任务。邻近 352 项两轮通过，最终受改动影响 43 项
与 10 组检查通过，含真实零模型截止和原控制器/双会话回归，lint 无新增。

真实任务只提交 1 次，约 128 秒、未超时。模型只改允许的两个文件，控制器未修复。
首次评分因 Windows 路径格式在运行候选前拒绝，原失败保留；
只评分补充将同一冻结候选复制到新工作区，固定既有 Docker 镜像独立评为 5/5，
候选回归通过，容器均移除，不增加模型任务。

CLI 退出 0 但缺最后 step_finish，完整轨迹仍未通过；活动旁路另观察到成功事件，
保留 partial，不相互回填。用量仅部分可见，原生 reported_cost=0 不表示免费，
发票及供应商重试未知。维护性为执行者自审；一个简单样本不能证明稳定产出。
共享额度已耗尽，不再执行/恢复该任务。下一步先离线分析已有轨迹的收尾事件，
不增加付费请求。未重跑全量，Cursor ENOTEMPTY 与 EventSource 实验性警告保留。

## 原生 CLI 收尾的零推理复现

`specs/2026-11-04+opencode-terminal-replay` 离线复核旧记录，并让固定摘要的
OpenCode 2.1.1 只连接人工 loopback 协议端点，不启动真实服务或供应商。
同一 CLI 在步骤结束先于 wait 返回时输出完整；晚于 wait 时端点虽已发送结束，
CLI 仍退出 0 却漏掉 step_finish。完全缺失步骤结束的拒绝对照也成立。
固定版本来源的 finalizing 过滤与投影补读逻辑支持这一机制，
但历史没有原始 SSE 顺序，不能认证昨天的唯一根因。

新增 16 项、相关合计 145 项测试与 24 项统一检查通过，三种原生本地时序通过；
进程、端点和隔离临时目录已清理，lint 无新增。夹具保留原摘要并明确声明换行规范化。
生产解析器、旧轨迹与评分均未改，不用正文、退出 0 或旁路计数补造终态。
本轮模型请求 0，旧共享额度仍为 1；未修改上游二进制，也不称为稳定产出已证明。
下一步先设计有界只读收尾采集并做零推理对照，不自动恢复或重跑旧任务。
未重跑全量，既有 Cursor ENOTEMPTY 警告保留。

## 有界只读收尾采集

`specs/2026-11-04+opencode-terminal-collection` 新增显式的单次 loopback GET 导出采集，
最多 5 秒/4MiB 缓存并支持更小剩余预算、取消和消息数量上限。
无重定向、重试、环境凭据或隐式服务启动；传输报告不含凭据/正文，
完整导出仅在内存返回，sanitize 请求不冒充脱敏认证。

退出后的投影复用现有会话核对器，不改变 CLI 严格结果、旁路或候选评分。
新增 57 项、相关合计 210 项测试和 25 项统一检查通过；
三场景原生本地采集与三场景默认行为回归通过，进程、端点和临时目录已清理，
lint 无新增。旧测试夹具变更前已归档来源；历史付费记录和唯一额度摘要保持不变。

本轮真实模型请求 0，没有恢复旧会话或改已冻结的付费启动器。
采集器尚未自动接入通用控制器，实际启用须另行冻结调用方与预算。
使用与风险见 `docs/opencode-terminal-collection.md`；不宣称真实导出全兼容、
完整计费、硬实时中断或稳定产出已证明。未重跑全量，既有 Cursor 警告保留。

## 通用运行器收尾接入

`specs/2026-11-04+opencode-runner-collection` 已将只读采集接入 runBenchmark，
默认关闭，要求新 runner 冻结策略并显式传入内存连接。启动前验证配置/预留证据路径，
CLI 退出后只用原进程预算的剩余时间；失败、过期、取消或身份缺失不发导出。
收尾元数据独立绑定 prepared/runner/execution，不存原始导出，不改变 CLI/评分。
活动观察和收尾采集都在 finally 收束，原锁释放。

新增 31 项、相关合计 577 项测试无跳过，33 项统一检查通过；lint 新增 0。
原生 EventSource 联动及原生 CLI 的采集/默认六场景均通过。首次依赖检查阻断了
循环，现已抽出共用轨迹模块；原函数体 AST 相同，核对器仅导入变化，没有放宽门禁。
该模块与采集器均纳入新 harness 摘要。

修改前 16 份原字节已归档；历史结果与付费记录摘要不变，旧源码复核器自然过期，
不回填 hash。本轮真实模型请求 0，额度仍为 1，历史付费启动器没有启用采集。
没有新增 CLI 自动启用或真实模型认证；下一步可先做实际服务所有者的零模型
预算/清理接入验证，不能复用旧付费许可。未重跑全量，历史 Cursor 与 EventSource 警告保留。

## 自有服务预算与零模型收尾

`specs/2026-11-04+opencode-owned-collection` 为现有 armDeadline 增加内存采集连接、
剩余预算和共享取消信号；提前中断前关闭读取，停止/退出会收束全部定时器。
自然退出回归复现了服务已关闭却仍等长截止的问题，修复后同口径通过。
单句柄 finish 不影响另一句柄，所有者关闭收束全部窗口。

新增 13 项、相关合计 281 项测试及 35 项统一检查通过，lint 无新增。
固定原生版本的空会话导出、结束窗口拒绝、硬截止三个场景通过；
既有服务生命周期和原生活动观察也回归通过。空会话保持空、投影不可用，
Node 合成不完整 CLI 不冒充模型完成。服务端口关闭、运行目录删除，
二进制和全局配置摘要不变；原始导出未落盘。

修改前 14 份原字节与失败/修复证据保留；运行器、严格解析、核对和评分源码不变，
旧付费结果及唯一额度不变。本轮提示词和真实模型请求均为 0，
历史付费启动器没有启用收尾，也不恢复旧任务。
下一步先汇总质量门禁与评测的实际可用范围，不继续无预算追加样本。
未全量重跑，历史 Cursor 和 EventSource 实验性警告保留。

## 日常开发与验证状态入口

`specs/2026-11-04+daily-development-entry` 新增中文日常开发和验证状态索引，
README/LOOM 分开本仓库维护与业务项目接入，明确无需在本仓库初始化 .loom。
集中需求模板、代理/用户职责、实现后整理设计与公开边界测试、实际检查命令和交付清单；
区分质量汇总、完整 profile、测试、安全审计及证据写入，不把机器通过当人工维护性结论。

使用已有 Node 24.19.0 执行 89 项相关回归、47 项核对和 16 处本地链接检查，
lint 无新增；子进程运行时一致，默认 Node 仍为 22.11.0，没有修改全局配置。
19 份修改前来源保留，运行时/门禁、配置/锁文件、旧证据和额度不变。
未运行全量套件、安全审计或模型任务，不增加真实样本或稳定产出主张。
后续以这两个入口服务实际开发，按真实失败和维护反馈改进，不为增加评测数字追加开销。

## 当前版本完整回归收口

`specs/2026-11-05+full-regression-closeout` 对当前工作区执行完整 Vitest：
124 个测试文件通过，3170 项通过、0 失败、2 项条件跳过，合计 3172 项。
使用已有 Node 24.19.0 直接运行，没有触发 npm pretest 或安装依赖。
六项开发检查全部通过；lint 保留 90 项既有诊断、无新增，
154 文件静态依赖图无禁用依赖或循环，生成只检查模式通过。

跳过项分别是原生 EventSource 联动与 Windows 不适用的 POSIX SIGINT。
首次补充 EventSource 只传主进程开关，worker 仍跳过，补充验收未通过且原结果保留；
随后显式传递 worker 开关，该文件 31 项全部通过，无跳过。
补充数不累加成新的全量通过数，也不证明 Windows 控制台 Ctrl+C。
Cursor 13 项本轮通过，历史 ENOTEMPTY 未复现但根因未确认；
没有因未复现而修改代码或删除历史警告。

全量及补充测试前后工作区快照一致，随后仅更新中文验证状态与本记录。
474 项文件清单用于核对非文档字节不变；文档相关回归与当前交付复核另存同 spec。
代码、测试、配置、生成器、包/锁和旧证据均保留。
本轮不创建仓库 .loom，不修改全局运行时，不提交、发布或调用模型，付费预留标记仍为 1。

这次补齐当前版本本地完整回归，不是所有独立验收脚本、安全审计、托管 CI、
真实宿主模型任务或独立人审通过。验证状态与具体限制见
[当前验证状态](verification-status.md)；单轮通过不证明稳定开发产出目标已经验收。

## 真实相册任务技术验收回流

`specs/2026-11-06+real-task-feedback` 记录一次用户真实提出、在临时目录完成的
3D 相册开发。用户已确认正常使用体验；后续本地技术验收复现保存反馈与图形降级两类遗漏，
修复前后日志与来源保留，修改不涉及已确认的视觉布局。
原生配额、测试包装触发的真实事务中止及原生图形上下文控制明确区分，
控制未诱发删除失败的首次准备记录没有冒充产品失败。

复盘只补充日常开发的能力声明、失败结果、恢复与资源观察指导，
并更新验证状态索引；不新增流水线硬门禁、全局部署、仓库 .loom 或付费评测。
原 20 项正常回归与新 9 项异常/资源回归分别记录，不与旧完整套件相加。
用户体验确认与代理技术自审分开，不宣称独立人工维护性或跨任务稳定性已验收。
具体范围与最终证据见同 spec 的 qa-report.md、test-report.md 与 verify-report.md。
