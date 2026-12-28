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

When the local file or `model_policy` is absent, the host model is used for implementation and review. A missing reviewer target also falls back to the host model. Same-model review is allowed unless `require_different_model` explicitly lists the task complexity.

Receipts should record the actual host-reported model and the policy scope. Personal model names must not be added to the tracked workflow.

## Codex task dispatch

Run `loom update --tool codex` to refresh installed skills and register the optional command in `$CODEX_HOME/hooks.json`. Start a new session in the project root. Review **Loom task model dispatch** in Codex `/hooks` before trusting it. Registration alone does not activate an untrusted hook.

To inspect a ready task without starting work or writing a receipt, run

```sh
loom tasks --spec-dir specs/demo --dispatch T1 --role implementer
loom tasks --spec-dir specs/demo --dispatch T1 --role reviewer
```

The MCP tool `loom_get_pipeline_context` returns the same `dispatch` object when given `spec_dir`, `task_id` and `role`. The task declaration determines complexity, defaulting to medium for legacy tasks. The existing dependency, ownership, tier and review independence checks still apply.

For an authorized isolated task, the skill passes the returned `spawn_agent` fields directly to Codex with a unique `task_name`. The first line of `message` is the exact `message_prefix`, followed by the handoff. Implementation and fixes use `implementer`. Independent acceptance and review use `reviewer`. Report unsupported targets instead of silently changing models.

The optional [Codex PreToolUse hook](https://developers.openai.com/codex/hooks/) rechecks marked requests immediately before spawning. It preserves the handoff, enforces the configured model and effort, and uses `fork_turns: "none"` for overrides. Unmarked calls and absent targets pass through unchanged. Direct arguments work without a trusted hook. Neither path changes the parent session, planning model, or authorization to delegate.
