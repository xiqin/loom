# Personal model policy

Model selection is runtime-local state. Keep `.loom/workflow.yaml` focused on the shared pipeline, gates, validators, and security rules.

Create `.loom/model-policy.local.yaml` for a developer-specific model policy. Add that file to `.gitignore`. The loader merges only its `model_policy` object into the shared workflow and rejects attempts to override pipeline fields.

```yaml
model_policy:
  unmapped: standard
  models:
    - { match: "gpt-6.2-sol*", tier: standard }
    - { match: "gpt-6.3-astra*", tier: strong }
  dispatch:
    low: { model: "gpt-6.2-sol", reasoning_effort: high }
    medium: { model: "gpt-6.2-sol", reasoning_effort: high }
    high: { model: "gpt-6.2-sol", reasoning_effort: high }
  profiles:
    standard:
      allowed_complexity: [low, medium, high]
  review:
    require_different_model: []
    dispatch:
      low: { model: "gpt-6.3-astra", reasoning_effort: high }
      medium: { model: "gpt-6.3-astra", reasoning_effort: high }
      high: { model: "gpt-6.3-astra", reasoning_effort: high }
```

When neither the shared nor local policy specifies a target for the current role and complexity, use the host model. A missing reviewer target also falls back to the host model. Same-model review is allowed unless `require_different_model` explicitly lists the task complexity.

Receipts should record the actual host-reported model and the policy scope. Personal model names must not be added to the tracked workflow.

## Codex task dispatch

Run `loom update --tool codex` to refresh installed skills and register the optional command in `$CODEX_HOME/hooks.json`. Start a new session in the project root. Review **Loom task model dispatch** in Codex `/hooks` before trusting it. Registration alone does not activate an untrusted hook.

To inspect a ready task without starting work or writing a receipt, run

```sh
loom tasks --spec-dir specs/demo --dispatch T1 --role implementer
loom tasks --spec-dir specs/demo --dispatch T1 --role reviewer
```

Before writing `executing` or changing code, call `loom_get_pipeline_context` for that specific task. Repeat for each repair, acceptance pass and review. Even sequential tasks need separate requests. The task declaration determines complexity, defaulting to medium for legacy tasks. Dependency, ownership, tier, review independence and approval checks still apply.

```json
{"spec_dir":"specs/demo","task_id":"T1","role":"implementer","detail":"dispatch"}
```

Read the full `dispatch` object. This mode omits stage data. Summary and full mode also put it first when given a task and role. Optionally supply `host_capabilities` with `can_spawn` and an authoritative `models` array of objects with `model` and optional `reasoning_efforts`. Omit unknown limits. An empty list means none are supported.

For an authorized task with `action: "spawn_agent"`, the skill must invoke the host tool, passing the returned `spawn_agent` fields directly to Codex with a unique `task_name`. The first line of `message` is the exact `message_prefix`, followed by the handoff. Implementation and fixes use `implementer`. Independent acceptance and review use `reviewer`. When the tool, target or effort is unavailable, the plan returns `action: "use_host"` with a reason. On this action or a rejected or failed launch, continue the approved work on the host without model overrides or the original marker. Do not loop or charge a business retry. If launch status is ambiguous, check for an active writer first. Respect cancellations and independent review requirements.

Record each outcome through `loom_update_task_state`. Use `executing` for implementation and `reviewing` for acceptance and review. For example, after a failed launch with no reported identity, send

```json
{"spec_dir":"specs/demo","task_id":"T1","status":"executing","dispatch_result":{"role":"implementer","outcome":"host_fallback","reason":"spawn_failed"},"executed_by":{"source":"unknown","model":null}}
```

For a confirmed launch, set `outcome` to `spawned` and include the returned `agent_id`. Supply host-reported identity in `executed_by` or `reviewed_by` with `source: "host"`. Include `dispatch_result.reasoning_effort` only when observed. A CLI-only caller can run

```sh
loom run --spec-dir specs/demo --task T1 --task-status executing --dispatch-result '{"role":"implementer","outcome":"host_fallback","reason":"tool_unavailable"}'
```

The CLI accepts the observed `model` inside this JSON. Keep reasons short and free of secrets. The task's `dispatch_history` feeds progress, verification reports and the default final Markdown evidence. A missing outcome for a configured role produces an unverified entry and a prompt to dispatch or record fallback. A status write never launches a child or proves which model ran. Include all task and role outcomes, targets, actual models and efforts, unknowns and fallback reasons in the final reply.

The optional [Codex PreToolUse hook](https://developers.openai.com/codex/hooks/) rechecks marked requests immediately before spawning. It preserves the handoff, enforces the configured model and effort, and uses `fork_turns: "none"` for overrides. Unmarked calls and absent targets pass through unchanged. Direct arguments work without a trusted hook. Neither path changes the parent session, planning model, or authorization to delegate.
