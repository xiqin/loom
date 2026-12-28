# Subagent 执行细节

## 使用机制

每次实现、修复、验收与审查前先按主技能的“Codex 子任务派发”逐任务解析相应角色。配置目标已获授权且可用时调用派发工具，缺少目标时默认本地工作。派发失败由宿主接手，记录 dispatch_result 和真实身份，保留独立审查门禁。

```text
首次实现:
  Task N -> implementer(完整 task + spec + subagent-context) -> reviewer -> PASS/FAIL

修复:
  reviewer/test-reporter/verification FAIL
  -> 提取修复指令
  -> implementer(修复指令 + subagent-context)
  -> 重新审查或重验
```

修复模式只传递修复指令和 `.loom/contexts/subagent-context.md`，不重新传递完整 task 定义和 spec 全文。

## Implementer 状态处理

- **DONE**：继续合并审查。
- **DONE_WITH_CONCERNS**：先读疑虑。正确性或范围疑虑需先解决；观察类疑虑记录后继续审查。
- **NEEDS_CONTEXT**：提供缺失上下文并重新派发。
- **BLOCKED**：判断 blocker 是上下文不足、模型能力不足、task 太大还是计划错误；分别补上下文、换强模型、拆 task 或上报用户。

不要忽略升级，也不要在没有任何改变时强制重试。
记录受阻任务与具体原因，继续同一阶段已获批准且前置满足的独立任务；依赖受阻任务的工作保持等待。
同一失败再次出现时，核对最近一次真实输出，对失败路径建立更小的复现再修复，或按根因重新拆分任务。
交接保留最近一次有效验证和下一条可执行动作。OpenCode 已绑定自动接续时，若当前阶段已无可执行工作、
等待用户授权或收到暂停请求，调用 `loom_manage_continuation` 的 `pause` 并写明原因。
解决阻塞或获得新的真实授权后，显式调用 `resume` 恢复绑定。

## 执行循环

```text
读取 plan -> 对每个 task:
  (可选 model_policy) 校验档位准入与 prompt_variant（身份未知时按 unmapped 沿用当前模型放行）
  medium/high 任务开工前冻结 implementation packet
  -> 派发 implementer(首次实现，按档位选 full / concise)
  -> medium/high 任务强制执行 acceptance-tester(实现后黑盒 public API，禁止改生产码)
  -> 派发 combined reviewer(核对 --check-expectations、异构模型身份、DI 异味)
  -> acceptance-tester / reviewer FAIL 时：达到 escalate_after_failures 则升级档位重做，否则提取修复指令派发 implementer(修复模式)
  -> reviewer PASS 后进入下一个 task
全部 task PASS:
  派发 test-reporter
  -> 编写集成测试、运行回归测试、对照 spec 验证、输出 test-report.md
  -> FAIL 时提取修复指令并派发 implementer(修复模式)
```

本地或隔离执行都可以运行真实编译和测试；已有当前收据可复核复用，不为角色分工机械重复运行。由独立执行者产生的证据和主 agent 自审必须如实区分；无法提供工作流要求的可信审查时不能用自审替代。

## 红线

- 禁止在未批准 spec、未确认 plan 前开始实现。
- 禁止跳过审查循环。
- 禁止默认并行派发多个实现 subagent；需要并行时使用 `loom-dispatching-parallel-agents` 并确认无依赖和文件冲突。
- 禁止接受 spec 合规的"足够接近"。
- 禁止让实现者自检替代 reviewer 审查。
- 禁止将测试文件作为临时验证后删除。
- 禁止跳过集成测试和回归测试。

## Prompt 模板

派发前读取并填充：

- `implementer-prompt.md`（或 `model_policy` 指定 `prompt_variant: concise` 时使用同源生成的 `implementer-prompt.concise.md`）
- `acceptance-tester-prompt.md`（`medium` / `high` 任务必用）
- `combined-reviewer-prompt.md`
- `test-reporter-prompt.md`

禁止手写简化 prompt 绕过模板。
