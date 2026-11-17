# 日常开发

这是维护 Loom 本仓库的入口，不是安装或初始化教程。
本仓库无需 `.loom`；不要为使用检查命令而运行 init-project、修改全局配置或安装工具。
将 Loom 接入其他业务仓库时，另按该项目已批准的流程处理，不能照搬本仓库特例。
能力边界与评测结论见[当前验证状态](verification-status.md)。

## 先说清需求

小改动可以在对话中直接确认；涉及权限、业务规则或跨模块行为时，
在本次 `specs/<date+feature>/` 留下确认范围。不要为了填表猜测关键业务策略。
可以直接给代理这段请求：

```text
目标：谁在什么场景下，需要得到什么可观察结果。
当前问题：现有行为、复现步骤或实际输入输出。
验收示例：一个正常示例；一个最重要的失败、权限或边界示例。
不能改变：兼容接口、数据、权限、历史行为和本次明确不做的事项。
约束：运行环境、允许写入范围、时间/费用上限及外部操作授权。
请先核对现有实现并说明理解，再按确认范围实现、整理设计、补公开边界测试、
执行适用检查，最后列出结果、证据及未验证项。关键业务问题先问我，不要自行编造。
```

代理负责定位、实现、测试、整理证据；用户负责真实业务取舍和必要授权。
缺少业务决策与命令启动失败是不同问题，不能把两者都写成“测试未通过”。
不要伪造用户确认、独立审查意见或人工评分。

## 实现顺序

1. 阅读当前用户指令、可用 AGENTS.md 和相关模块，检查工作区已有改动。
   仓库有 CodeGraph 索引时先查询图；缺少索引则直接查源码，不自动创建索引。
2. 说明理解、非目标、改动范围和主要验收点，关键问题未确认前不写对应业务策略。
3. 沿用现有命名、框架、错误处理和目录边界实现；保留无关修改，不顺手重构其他模块。
4. 测试前整理职责和控制流。抽象必须有当前业务理由，不能仅为 mock 或多套实现而增加接口。
5. 经真实 CLI、HTTP、公开函数或持久化副作用写长期保留的行为测试。
   文件和进程优先用真实依赖；预期来自确认意图、原始复现或已有不变量。
6. 按改动影响半径验证，记录失败类别、实际命令、结果与限制，不只贴 PASS 或覆盖率。

实现可由代理完成，但“命名清楚、便于维护”仍需结合具体代码解释，
不能从 lint、类型检查或另一个模型的赞同推导人工审查已完成。

## 按能力声明验收

测试范围应从本次实际提供的能力出发，不只复述按钮或功能清单。
除正常路径外，为涉及的能力选择关键失败和恢复场景；不适用的维度写明原因，
不要为小任务机械补齐所有分类或增加没有业务依据的案例。

- 声明“已保存”时，核对真实持久化结果。写入失败后，调用方必须拿到明确结果，
  不能由后续成功提示覆盖错误；同时核对刷新后丢失或恢复的数据是否已明确告知。
- 声明“自动降级”时，核对故障后的可操作集合。不能只检查降级视图出现，
  还要确认不可用入口不能重新进入坏状态，并验证恢复后的行为。
- 声明“释放资源”时，观察实际替换、关闭或取消后的资源变化，
  不能从代码中存在 dispose、close 或 finally 就推导资源已释放。
- 声明“响应式无溢出”时，以测试设定的视口宽度作为独立预期，
  不能只比较可能被一起撑大的 scrollWidth 与 innerWidth；
  结合截图与关键控件边界核对文字、表单和图表。发现断言漏检时保留真实失败与修复后同口径证据。
- 故障控制须区分原生失败、测试包装触发的真实失败和纯模拟；
  控制没有成功诱发目标失败时，记录为准备不足，不当作产品缺陷。
- 用户确认使用体验、代理技术自审和独立维护性审查分开记录；
  单次正常使用确认不代表故障验收，也不证明跨任务稳定性。

这些指导来自[真实相册任务复盘](../specs/2026-11-06+real-task-feedback/qa-report.md)：
原有 20 项正常流程通过后，异常验收仍发现保存反馈和图形降级遗漏。
学习计划表的[后续复盘](../specs/2026-11-06+two-case-retrospective/retrospective.md)
进一步发现布局断言漏检；上面的视口示例是既有独立失败信号原则的具体应用。
这些是按真实问题改进检查方法，不是新增机器硬门禁。
能力证据共享规则的[仓库接入](../specs/2026-11-06+capability-evidence-skills/verify-report.md)
与[两个目标技能的宿主同步](../specs/2026-11-06+capability-evidence-host-sync/verify-report.md)
另有证据；不能从定向同步推导所有宿主配置或运行时都已验收。

## 本地检查

在仓库根目录执行。CLI 的 Node >=22 与开发工具的支持区间不同：
当前 ESLint 10 声明 `^20.19.0 || ^22.13.0 || >=24`，
结合本项目 CLI，开发时选择已安装的 Node 22.13+（22.x）或 24+。
先核对可执行文件，不能因为一次在旧版上运行成功就宣称受支持。

```powershell
Get-Command node -All | Select-Object -ExpandProperty Source
node --version
```

优先使用统一入口：

```powershell
npm run check:dev
```

它先预检 Node 与所需开发依赖，再逐项执行下列六项检查，即使其中一项失败也会继续汇总。
默认 Node 不支持时，检查保持“未执行”，不把环境问题算成代码失败。
不自动找其他 Node、安装依赖或修改全局版本。

PowerShell 可把本机已有的受支持 `node.exe` 完整路径赋给 `$node`，再执行：

```powershell
npm run check:dev -- --node "$node"
npm run check:dev -- --node "$node" --test tests/unit/guidance-contracts.test.js --test tests/unit/quality-profile.test.js
```

`--test` 可重复，只接受 `tests/` 内实际存在的明确测试文件，不接受目录、glob 或透传测试选项。
未指定时不运行任何测试，不触发 npm pretest。所选 Node 运行所有检查；
运行时预加载只为检查进程及其后代调整 PATH，父 shell 和全局配置不变。
手动逐条执行原有命令时，仍应自行核对子进程使用的 Node。

每次报告使用新目录，默认在系统临时目录；终端 JSON 的 `report_path` 给出实际位置。
`--output <新目录>` 可指定保留位置，父目录须已存在；已有目录会被拒绝，失败日志也不会覆盖。
仓库内输出必须位于 Git 忽略的目录（例如 `outputs/`）；会先解析真实父路径，
不能用 junction 将忽略路径指向源码目录，也不能包含已删除但仍被 Git 跟踪的路径。
默认临时目录同样检查真实位置。仓库外的新目录也可使用。
报告含每项状态、命令、退出码、stdout/stderr 文件及 SHA-256，汇总通过、失败、未执行数。
新报告使用 schema_version 2，`source_binding` 记录检查前后工作区快照：
绑定 HEAD、未提交内容及未忽略新文件，不要求工作区干净，但要求 Git 仓库已有提交。
源码在运行期间变化时，总报告为 `incomplete`，各项命令的真实结果仍保留。
无法取得快照时不得通过；检查前绑定失败不会启动检查，`source_binding.error` 保留原因。
未完成报告的 verdict 为 `incomplete`，不能拿来交付。
退出码 0 仅表示所选开发检查通过且前后快照一致，1 表示检查失败或运行期间源码变化，
2 表示环境、准备、版本绑定不可用或报告存储错误；
主动取消为 130，收到 SIGTERM 的取消为 143。
环境错误见 `preflight.errors`；非法输入等准备错误通过 stderr 输出，不产生通过报告。
报告发布失败则返回完整内存摘要，`report_saved=false`、verdict 为 `incomplete`，
立即停止后续检查；可写时将独占恢复快照路径放入 `recovery_path`。
恢复快照也不是通过报告；两次写入都失败时 `recovery_path=null`，错误保留在摘要中。
不要把旧 `report.json`、恢复快照或 `.tmp` 文件当成本次已完成验收。

报告保存后可只读复核，不执行报告中的命令，也不补写或刷新报告：

```powershell
node scripts/check-development.mjs --verify-report "<report_path>"
```

`--verify-report` 不得与运行选项混用。它核对检查范围、所选测试、命令、实际进程结果、
同目录普通日志的 SHA-256 和当前工作区快照，而不只相信 verdict 或 summary。
`pass`（退出 0）仅表示原所选检查通过且绑定仍匹配；真实失败为 `fail`（退出 1）。
当前源码变化为 `stale`，未完成为 `incomplete`，结构、日志或读取异常为 `invalid`，
旧 schema_version 1 报告为 `unbound`；这些均退出 2，文件保持原样。
公开 `verifyDevelopmentReport(reportPath)` 返回相同结构，供本仓库工具使用。
复核报告最多读取 1 MiB，每项 stdout/stderr 合计最多 10 MiB；拒绝日志链接与目录。
新文件、删除、未提交修改、HEAD 变化都可能使旧结果陈旧，需要重新运行适用范围，
不能手改摘要或为旧报告补写当前哈希。

该入口复用工作区快照，但不选择 spec：不会额外绑定被 Git 忽略的 spec 输入。
不覆盖被忽略的依赖、环境、外部服务、链接目标内容或暂存区独有字节；
前后快照不是原子文件系统快照，无法发现修改后恢复的瞬时变化。
日志和报告摘要可被有写权限者一起重写，不是签名、独立认证或人工维护性审查。

单项命令仍可使用。下列 `node` 指已确认受支持的执行器：

```powershell
node scripts/check-lint.mjs
node scripts/check-format.mjs
node node_modules/typescript/bin/tsc -p tsconfig.quality.json
node scripts/check-dependencies.mjs
node scripts/check-guidance.mjs
node scripts/generate-incremental.mjs --check
```

以上不自动修复。`npm run check:dev` 包含全部六项；原有 `npm run quality` 仍是前五项的便捷汇总，
不包含生成一致性、测试或依赖安全审计，不能拿它代替完整验收。
格式范围以 config/quality-adoption.json、类型范围以 tsconfig.quality.json 为准，
不是对整个历史代码库的格式/类型承诺。

按实际改动选择测试文件。下面是文档与质量入口相关示例，不是所有任务的固定测试集：

```powershell
node node_modules/vitest/vitest.mjs run tests/unit/guidance-contracts.test.js tests/unit/quality-profile.test.js tests/commands/verify.test.js
```

涉及共享执行、公共接口或跨模块行为时扩大回归，覆盖依赖它们的调用方。
统一入口每项命令默认限时五分钟，合计输出上限每项 10 MiB；超时或输出截断不算通过。
受限会话可用 `--timeout-ms <1..300000>` 缩短每项预算，不允许超过默认上限。
需要更大范围或更长时限时，应显式选择已有测试/验证工具，不修改门禁来掩盖失败。
Ctrl+C 会请求取消，尽力终止当前自有进程树、释放监听和计时器并保存未完成报告；
后续检查保持“未执行”。清理等待也有限制，未能确认关闭时结果中保留错误，不能报通过。
可编程入口 `runDevelopmentChecks` 及共用 `recordBenchmarkProcess` 接受可选 `AbortSignal`，
已取消的信号不会启动命令；CLI 信号监听只在本次运行期间注册。
强制结束进程、断电及刻意脱离控制树的进程不保证执行 JS 收尾。
Windows 控制台 Ctrl+C 与向子进程调用 `kill('SIGINT')` 不是同一种信号验证；
不能把后者的进程退出当作前者的正常收尾证据。
完整套件可直接运行 `node node_modules/vitest/vitest.mjs run`；
仅运行相关文件时明确写“未全量重跑”，不要把多个历史范围相加成当前通过数。
`npm test` 的 pretest 会运行生成器；需要观察原始生成差异时，先使用只检查模式。
不要为通过检查重写 lint 基线、关闭规则、清空失败记录或自动覆盖生成文件。

依赖安全审计是单独、可能访问网络的检查；本次未执行就写未执行，
不要由质量汇总或历史报告推导“当前依赖安全”。测试本身也会启动本地进程并写临时文件，
未经审查的代码不应被“只读检查”这个称呼掩盖其副作用。
统一入口不执行安全审计、完整套件或模型评测，也不是沙箱；明确选择的测试仍可能产生外部副作用。
报告日志不自动脱敏；系统临时目录也不是长期留存或防篡改认证。

## 证据与可选工具

只查看当前声明，不初始化项目：

```powershell
node bin/loom.js quality discover
node bin/loom.js quality inspect --profile config/quality-profile.json
```

inspect 成功不等于 checks 已执行。quality bind 会写清单，quality run 会执行
profile 内全部命令，可能包括全量测试与网络审计；不要作为本入口的隐式下一步。

需要命令回执时，在本次独立 spec 下使用已有 verify run，
参数与写入规则见[验证运行器](verification-runner.md)。
它会保存命令输出和报告视图，不自动脱敏；不要把输出写到已结束的历史实验目录，
也不要让多个写入者并行覆盖同一报告。代码或输入变更后重做对应验证，
不手改旧摘要来“刷新”证据。

原始需求引用与关键问题检查见[需求意图](requirement-intent.md)；
profile 的绑定与权限边界见[质量配置](quality-profiles.md)。
这些都是显式选择的工具，不要求先给本仓库初始化 `.loom`。
有状态的 run/workflow 命令则需要该目标项目既有配置，不能混为一谈。

## 交付清单

本仓库交付前必须使用交付入口重新复核，不能只引用之前终端里的 pass。
它不要求初始化 `.loom`，也不修改其他项目的 handoff 或流水线完成规则。
在本次 `specs/<date+feature>/delivery-input.json` 声明需求、范围和必需测试，例如：

```json
{
  "schema_version": 1,
  "summary": "新增交付前自动复核",
  "requirements": [
    {
      "id": "REQ-001",
      "description": "交付状态来自当前有效的检查证据",
      "status": "addressed",
      "tests": ["tests/unit/development-delivery.test.js"]
    }
  ],
  "changes": [
    {
      "path": "scripts/deliver-development.mjs",
      "summary": "新增只读交付入口"
    }
  ],
  "required_tests": ["tests/unit/development-delivery.test.js"],
  "unverified": ["未执行全量测试或网络安全审计"]
}
```

这是格式示例，实际清单必须对应本次已确认需求和真实改动，不能照抄成验收结论。
清单 schema 为 `config/development-delivery.schema.json`。
路径使用 `/` 分隔的仓库相对路径；拒绝越界、重复和未知字段。
改动路径须在 Git 发现的已跟踪/未忽略文件清单内，允许已跟踪删除项；
它是本次执行者声明的范围，不推导整个脏工作区都是本次修改，也不自动认证范围完整性。
需求测试必须列入 `required_tests`；未满足需求写 `not_addressed`，不能删掉来换取通过。
纯文档任务可以明确声明空测试列表，但不能据此声称行为测试已执行。

先运行适用范围的检查，再用实际 `report_path` 交付：

```powershell
npm run check:dev -- --node "$node" --test tests/unit/development-delivery.test.js
npm run deliver:dev -- --manifest "specs/<date+feature>/delivery-input.json" --report "<report_path>"
```

需要纯 JSON stdout 时可直接使用 `node scripts/deliver-development.mjs` 加相同参数。
公开 API 为 `prepareDevelopmentDelivery({ manifest, report })`。
交付入口每次自动复核源码、报告和日志，并核对必需测试是否在实际通过的精确选择中。
报告缺失、过期、未绑定、无效、未完成或失败时交付为 `blocked`，不得当成“验证通过”。
需求仍未满足或必需测试未执行也阻断；CLI 退出 1 表示检查失败/需求或测试不足，
退出 2 表示准备、清单、报告完整性或新鲜度问题。只有当前所选范围通过才是 `verified`/0。

结果统一包含需求覆盖声明、改动说明、所需/缺失测试、报告复核和未验证项，
并记录本次读取的清单与报告 SHA-256；复核只在通过时返回已核对的测试选择。
交付默认只向 stdout 返回摘要，不执行检查命令、不写状态或覆盖旧文件；
需保存命令证据时由现有录制器处理。源码或日志随后变化，必须再次交付复核。
此结果不是原子快照、完整验收或独立认证，也不能强制 Codex/OpenCode 的自由文本回复。
人工审查固定单列为 `not_assessed`；覆盖关系仍是执行者声明，
测试选择匹配不能替代需求语义验收、可维护性的人审或真正的业务授权。

- 需求：目标、非目标、兼容约束和可观察示例清楚；关键问题已由真实用户决定。
- 范围：只改授权文件和行为，保留无关工作；新增接口或抽象有实际理由。
- 维护：命名、职责、控制流、失败恢复和测试可读；指出真实修改点与未审查部分。
- 行为：正常与重要边界/失败有长期回归；不是只测实现细节或覆盖率数字。
- 资源：权限、部分写入、取消、超时、重复调用与清理按风险核对，适用性不凭空编造。
- 验证：相关测试和适用门禁实际执行；环境问题、行为失败和未测项分开说明。
- 证据：命令、退出、日志/报告和代码版本相互对应；不混淆完整性与独立可信认证。
- 授权：未擅自发布、提交、改全局配置、运行付费模型或恢复旧会话。

最终回复简要说明改了什么、验证了什么和还缺什么，并链接本次验收记录。
“稳定产出”需要多次真实任务与维护反馈，不是某个文档开关或单个通过样本。
