---
name: loom-verification-before-completion
description: >
  Final integrity check before declaring work complete: compile, test, placeholder scan, spec coverage.
  Use when: code changes appear complete and need final compile, test, and integrity verification.
when_to_use: Run final compile, test, placeholder, and spec coverage checks before declaring work complete.
argument-hint: <spec_dir or verification scope>
user-invocable: true
---

# 完成前验证

## 铁律

1. 没有证据就不能声称通过。
2. 当前消息没有新鲜验证证据，就不许声称完成。
3. 已有 `specs/<date+feature>/test-report.md`、reviewer 判定等前置报告也算证据，但必须读取并引用。

## 产物根目录

本阶段的 `specDir` 是 `specs/<date+feature>/`。所有验证产物都必须写入该目录内；禁止在项目根目录写 `verify-report.md`、`progress.md` 或 `handoffs/`。

## 门禁函数

做状态声明前：识别证据 → 运行命令或读取报告 → 验证输出确实支持断言 → 再声明。

## 自动校验

进入人工判断前运行：

调用 MCP 工具 `loom_verify_artifacts`，参数：`spec_dir: "specs/<date+feature>"`。

不要在用户项目或全局 opencode skill 目录中直接执行 `node <skill-dir>/scripts/verify-artifacts.mjs`。该脚本是 loom MCP 服务器进程内的工具实现，直接执行部署后的 skill 脚本会因为相对导入脱离 npm 包运行时而失败。

工具返回 `ok: true` 只代表产物齐全且没有明显机械性缺陷；返回 `ok: false` 时，先修复或补齐证据。

## 执行流程

1. 前置产出核验：读取 `specs/<date+feature>/test-report.md` 和 combined-reviewer 报告，确认最终通过。
2. 编译验证：读取 `.loom/rules/constitution.md` 中的 BUILD_CMD、VET_CMD 并执行；TEST_CMD 已由 test-reporter 执行时不重复。
3. 占位符扫描：搜索 `TBD`、`TODO`、`implement later`、`fill in details`。
4. 类型一致性检查：后续 task 使用的类型、方法签名和属性名与前序定义一致。
5. 最终一致性核验：spec 功能清单在 test-report 中有对应验证；按下方能力证据规则逐项读取适用场景的实际执行结果，核对其支持交付声明，缺证据则补做或明确保留未验证项，不得声称该能力已验证。
6. Drift Check：确认实现仍匹配 spec 中的用户目标、没有遗漏验收标准、没有引入 spec 外范围、没有违反 constitution、没有留下未声明的盲区。
7. 按**面向人读的全中文三段式《自动验真报告》标准**输出 `specs/<date+feature>/verify-report.md`（见 `assets/verify-report-template.md`）：
   - **首屏结论卡**：顶部引用块直接给出 `> **结论：通过**`（或 `不通过`）与一句话实测摘要；
   - **① 本次测试的默认前提**：用自然中文列出实现与测试依赖的默认选择或环境前提（命令行可通过 `--assumption` 记录）；
   - **② 实测项目与结果**：用简明中文表格展示各检查项/探针状态与现场日志/截图路径（配置了 `.loom/harness.json` 或具备本地服务入口时，优先用 `loom verify live` 自动完成启服务 → 正常/故障探针 → 抓产物 → 销毁进程树闭环）；
   - **③ 覆盖范围与未测盲区**：列出已验证的 `REQ-xxx` / `REQ-xxx-Bnn`，并以 `- 未测盲区：...` 如实声明尚未覆盖的外部边界（命令行可通过 `--unverified` 记录），并将 `evidence-sha256`、`evidence-receipt` 等机器对账凭据统一收入文档底部的 `<details>` 折叠块中。
8. 写入 `specs/<date+feature>/handoffs/verification.json`，摘要说明验证结论、证据命令、关键产物和剩余风险。

如果当前工作流后续有代码审查，用 `loom verify run --cwd <候选工作区> --spec-dir <原规格绝对路径> --stage verification -- <验证命令>` 生成
绑定候选快照的 `verify-report.md` 和执行收据。候选在隔离工作树时，运行命令的目录使用该工作树，报告仍保存到原 spec。
收尾时复用仍有效的收据；快照或证据已变化时，完成所有写入后复验，并刷新引用旧报告的过期 handoff。

<!-- loom:generate:rule:capability-evidence -->
**按实际能力核验失败、恢复与资源证据**

从本次需求和交付声明选择适用场景，不要求所有任务模拟所有故障。在既有测试/验证报告中记录适用能力、触发方式、预期、实测结果和证据路径：

- 保存：检查实际持久化/重读结果及失败反馈，失败不得被后续成功提示覆盖。
- 降级：检查故障后仍可操作的集合，不得重新进入已不可用状态；恢复只按声明支持的范围验证。
- 资源：观察实际替换、关闭或取消后的资源变化，不能只凭代码存在 `dispose/close/finally` 判定；有限次数观察不等于长期无泄漏。

区分原生失败、测试包装触发的真实失败和模拟，不混称真实故障；未诱发目标失败属于准备不足，不算该失败路径通过。证据缺失或场景不适用须说明依据，不用正常流程通过、覆盖率或体验确认替代失败/恢复证据。本规则是执行指导，不新增机器门禁，也不证明模型稳定性。
<!-- /loom:generate:rule:capability-evidence -->

构建/检查的长输出保存到 `specs/<date+feature>/evidence/verification.log`；报告只保留 command、exit code、相对路径和 SHA-256。这样可验证且不占用后续上下文 token。

按 `task-states/TN.state.json` 的 `dispatch_history` 核对报告与最终用户回复。列出每个任务和角色的目标、实际模型及推理强度、执行方式与兜底原因，缺少回执时明确标记未知。模型异常不改变业务验证结论。

报告模板见：

- `assets/verify-report-template.md`
- `assets/fix-instructions-template.md`

## Red Flag

以下措辞意味着未验证就声称：`应该通过了`、`probably passes`、`似乎没问题`、`seems fine`、`我觉得可以`。发现后立即停止，补证据再声明。

## 约束

- 所有检查通过才能提交。
- 已有证据不须重做，但必须读取确认。
- 缺失证据的项必须执行或补做。
- 验证失败时输出结构化修复指令，回到 executing 阶段，只派发 implementer 修复模式。
- 不把完整测试日志塞进 handoff；handoff 只保存结论、证据命令、关键路径和 artifacts。
<!-- loom:generate:rule:build-vet-test-cmd -->
**构建/检查/测试命令**

读取 `.loom/rules/constitution.md` 中的 BUILD_CMD/VET_CMD/TEST_CMD 并执行验证。
<!-- /loom:generate:rule:build-vet-test-cmd -->

## 完成条件

验证通过时完成 `specs/<date+feature>/verify-report.md` 和 `specs/<date+feature>/handoffs/verification.json`；验证失败时标记失败，输出修复指令，禁止全量重跑 Step 4。阶段结束后压缩验证过程中的长日志和中间排查，只保留报告、progress 和 handoff。
