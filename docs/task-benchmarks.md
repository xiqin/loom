# Reproducible Task Benchmarks

This is the executable substrate for M3, not proof that an agent or workflow
has improved. Deterministic controls, declared agent executions, machine
outcomes and genuine human review remain different evidence classes.

## Corpus

`benchmarks/development.json` contains 30 distinct synthetic micro-repository
tasks; `benchmarks/holdout.json` contains six separate holdouts. They cover
the twelve categories from the approved roadmap. Each records a request,
acceptance, non-goals, public examples, private assertions, initial source,
allowed writes, a reference change and a follow-up maintenance task.

These are maintainer-authored synthetic tasks, not a measured production
sample or independently calibrated human ground truth. They include two
development clarification tasks: declining to invent an unspecified refund
or retention policy is the intended outcome, not a failed coding task.
Clarification wording and usefulness still need human review.

On November 3, 2026, DEV-011 was clarified to treat every string item ID as
an own state key. Its matrix grew from three to sixteen assertions, including
prototype-member names, own `__proto__` values, repeated updates, zero,
rollback and early rejection. The reference uses own-key reads and explicit
data-property writes; a read-only fix with ordinary assignment is insufficient.
This is a corpus correction, not evidence of model improvement. Earlier
corpus-bound runs/plans remain historical and fail current freshness checks;
their original outcomes are not rewritten or admitted as current results.
Frozen before/after real grading controls are retained under
`specs/2026-11-03+inventory-benchmark-boundaries`.

Preparation copies only intended source, instructions and public examples.
Private assertions and reference changes are not copied into the task
workspace. Holdout use is excluded by default and requires
`--include-holdout`. This flag prevents accidental inclusion; it is not
protected authorization. An ordinary local process can still read other
paths available to the same OS principal. Do not call local directory
separation protected holdout isolation.

## Commands

Standalone use needs no repository `.loom` initialization:

```sh
loom benchmark inspect
loom benchmark inspect --task DEV-001
loom benchmark plan --spec-dir specs/<name> --runner sources/runner.json
loom benchmark prepare --spec-dir specs/<name> --task DEV-001 --variant concise
loom benchmark run --spec-dir specs/<name> --run <prepared-run-id> --runner sources/runner.json --execute
loom benchmark grade --spec-dir specs/<name> --run <prepared-run-id>
loom benchmark report --spec-dir specs/<name> --plan evidence/<plan-file>.json
loom benchmark controls --spec-dir specs/<name> --include-holdout
```

Runner paths are project-relative; plan paths are spec-relative. The
`sources/runner.json` path above is only an example of a project-relative
location. To retain it in the selected spec's source inputs, use the full
`specs/<name>/sources/runner.json` path instead. `prepare --plan <file>`
attaches the frozen plan digest and checks task/variant/repetition membership.
Without that attachment an attempt cannot enter the selected campaign.

For a plan-bound preparation, `run` also requires the exact current frozen
plan explicitly:

```sh
loom benchmark run --spec-dir specs/<name> --run <prepared-run-id> --runner specs/<name>/sources/runner.json --plan evidence/<plan-file>.json --execute
```

Before starting the runner, core execution validates the plan/corpus/harness/
instruction hashes, prepared plan digest, full task/split/variant/repetition
identity and runner/model/budget/timeout/isolation declaration. Missing or
changed inputs fail before any process launch, execution log or lasting lock.
The check is not deferred until reporting. Keep plan and runner declarations
outside the candidate workspace.

Successful bound records retain `plan_file`. The same check runs after the
process and when saved execution is validated; drift remains unavailable.
This prevents known mismatches at launch and detects observed drift, not an
administrator-resistant atomic snapshot or protected execution authority.
Same-OS-principal files can still be rewritten; external protection is separate.

Detached preparations still use explicit `--execute` without `--plan`, but
cannot be attached to a campaign at execution time. Prepare a fresh plan-bound
attempt instead. API callers use `runBenchmark({planFile, ...})` for bound runs.
The original report-module planner exports remain available, now backed by the
shared `benchmark-plan.js`; existing frozen schedule semantics are unchanged.
Old source-bound histories are not upgraded or backfilled.

### Execution With Independent Completion

`run` still reports process/trace completion with `task_verdict: not_graded`.
Use the explicit completion-gated entry when a single command must not report
task success before independent grading:

```sh
loom benchmark execute --spec-dir specs/<name> --run <fresh-plan-bound-id> --runner specs/<name>/sources/runner.json --plan evidence/<plan-file>.json --sandbox specs/<name>/sources/grading-sandbox.json --execute
loom benchmark completion-check --spec-dir specs/<name> --run <recorded-id>
```

`execute` requires a current plan-bound preparation and an explicit pinned
Docker grading declaration outside the candidate workspace. It first checks
the runner, task identity and untouched initial bytes. Code tasks then run a
controller-owned Node readiness command with the existing inspected Docker
restrictions and owned cleanup, without importing candidate code. Missing
runtime/image, failed inspection/cleanup or changed inputs prevent runner
launch. There is no host fallback or automatic retry. Clarification tasks
validate their declared configuration but do not execute Docker or code.

After runner completion, the controller grades the actual candidate and
regression, then rereads current plan, execution, trace, grade, preflight and
configuration. A zero exit or `candidate_complete` cannot override a wrong
outcome, scope violation, missing regression or unavailable observation.
The completion result is `pass`, `fail` or `unavailable`, with a nonzero CLI
exit for the latter two. A started attempt cannot be rerun or retroactively
attached to this entry; use a fresh preparation.

Records live under the existing run, including
`verification/preflight.json` and `verification/completion.json`. Interrupted
preflight Docker sessions retain the existing scoped recovery metadata.
`completion-check` performs no execution or writes. Exit zero means the saved
decision matches current evidence, including a valid failing decision; inspect
`task_passed` and `report.status` separately. Incomplete, stale or inconsistent
evidence is rejected, not upgraded.

This is local controller completion gating and isolated candidate grading,
not tool-by-tool authorization, a protected Agent sandbox, authenticated
provider identity or protected kernel authority. It preserves the runner's
declared execution mode and does not make unsafe runners safe to launch.
Establish actual Agent protection separately before untrusted/paid trials.
The grading declaration is bound to this invocation, not retroactively added
to campaign plans; existing campaign comparisons do not thereby become a
protected-kernel intervention. Controls remain controls and human review
remains unassessed. `tests/acceptance/benchmark-completion.mjs` runs explicit
native good/bad controls with zero model calls.

`inspect`, `plan` and `prepare` do not invoke a model. `run` requires explicit
`--execute` because a supplied command may consume paid model tokens.
Controls execute bundled initial/reference code and record
`actual_agent_runs: 0`; they are never model success observations.

An attempt starts from fresh initial bytes and cannot be re-executed in place.
Prepare another workspace for a new attempt. Duplicate available
task/variant/repetition identities block comparison instead of selecting an
older successful attempt. Failed or unavailable runs remain in planned
denominators. An incomplete report exits nonzero with
`status: insufficient_evidence`.

## Explicit Runner

A runner declaration contains only command configuration, never credentials:

```json
{
  "schema_version": 1,
  "kind": "agent",
  "command": "node",
  "args": [
    "/absolute/path/to/codex/bin/codex.js",
    "exec", "--json", "--model", "EXPLICIT_MODEL_ID",
    "--sandbox", "workspace-write",
    "-C", "{workspace}",
    "Read TASK.md and complete only the authorized task."
  ],
  "model": "EXPLICIT_MODEL_ID",
  "budget": "approved model/reasoning/time budget declaration",
  "isolation": "local-workspace",
  "trace_format": "codex-jsonl",
  "timeout_ms": 300000
}
```

Use actual installed executable/script paths and an explicitly selected
model. `{workspace}`, `{task}` and `{variant}` substitutions are strings in
argv, not a shell command. No shell is enabled. No implicit model or global
configuration repair is performed. Keep credentials out of runner JSON,
argv, workspace files and traces. Commands inherit the caller environment;
this is not hermetic execution or a credential-isolation boundary.

Current Codex JSONL parsing requires one thread start, one ordered task turn
and one successful turn completion. Failed turns, malformed events and
invalid token counters remain unavailable. A plain text PASS is not a
structured completion claim.

### OpenCode Native JSONL

Select `trace_format: "opencode-jsonl"` for an explicit runner using
`run --format json --model <provider/model>`. The pinned model must match
the declaration exactly; duplicate/overriding model or format flags are
rejected. This does not install, configure or authenticate OpenCode, and
declaring a command name does not prove the underlying provider identity.

The adapter checks one session, matching envelope/part/message identities,
unique parts and ordered steps. A final native `step_finish` with reason
`stop` and final text completes one task turn, regardless of its number of
model steps. Error events, unsupported termination, duplicate/mixed/trailing
events and unfinished tools remain unavailable. An intermediate tool error
can be recovered by subsequent steps; it is not automatically task failure.

A stream ending in `step_start` and `text` without its closing event is
incomplete, even if the process exits zero or the prose claims completion.
Valid earlier step counters remain under `trace.opencode` with partial usage.
Native input/output/reasoning/cache counters stay separate; common cross-host
token fields remain null. Missing counters are unknown, not zero. The
client-reported cost is not an invoice, so actual `invoice_cost_usd` and
campaign `cost_usd` remain null even for a reported zero.

Reports retain the native trace on OpenCode attempt rows. Incomplete traces
remain unavailable in reports and diagnostics even when an independently
executed candidate grade passes. Execution checking reparses hash-bound
original stdout and compares the entire summary. There is no synthetic
Codex conversion, final-event reconstruction or session-export inference.
The retained 2026-10-28 pilot streams are read-only replay inputs, not
retroactively attached to a new frozen campaign.

Other protocols, including the desktop App Server's native RPC stream,
still require a separate adapter.

### Detached Session Corroboration

`reconcileOpenCodeSession` accepts the original OpenCode JSONL, an explicitly
selected native V2 session export, expected `provider/model` and Agent, and
the original UTC process start/end times. It verifies one user task, exact
ordered assistant identities, native completion/idle metadata, tool identity
sets and observed step counters. Parallel tool completion order may differ
from declaration order; each unique call's name/state must still match.

Every exported assistant's native counters are summed and checked against
session totals. Input/output/reasoning/cache stay separate and actual invoice
cost remains null. Mismatched/unknown/malformed/continued/failed sessions,
extra/duplicate calls, model changes, invalid clocks and unsafe counts
remain unavailable. The API returns original stream/export SHA-256 digests.

This is detached metadata corroboration only. It does not add a missing
JSONL event, change `parseBenchmarkTrace`, authenticate redacted contents or
the original request body, infer task correctness, or admit historical runs
to a new campaign. Normal `run`/report/diagnosis behavior remains strict.
Sanitized native `succeeded` means native session completion, not a passing
candidate grade or protected-kernel result. A separate future admission
contract is required before sidecars can affect a frozen campaign.

The two original Windows Grok pilot exports corroborated native completion
and the final assistant counters without new inference. Their historical
candidate grades remain fail/pass. Version-specific evidence is retained
in `specs/2026-10-28+m3-opencode-session-evidence`.

The current official non-interactive documentation no longer supports the
older `--full-auto` example. Local installed help is also checked before
using a flag. Availability, authentication, tool discovery, approvals,
recovery and read-only permissions must each be observed separately.

## Outcome And Scope

The grader executes the real public ESM export with declared inputs over
stdin, then compares actual JSON values with registered expectations.
Expected outputs stay in the parent grading process. The invocation bridge,
argv, stdin digest and stdout/stderr hashes are checked again before reports
use a grade.

Code tasks also require a nonempty persistent regression file and actual
execution of both the original smoke test and the regression. A passing
regression command alone cannot override wrong private outcomes. A nonempty
test is not proof of adequate assertions; adequacy is still review work.

Changed paths are compared against the actual initial task bytes. Harness
instructions, existing tests and unrelated files cannot be silently
grandfathered. Candidate source/artifact/log changes invalidate the view.
Timeouts, launch/import failures and malformed observations do not become
successful results. Grading that changes candidate bytes is rejected.

The framework's own Vitest configuration collects only source-owned tests
under `tests/`. Generated task repositories and installed consumers below
spec/QA/output evidence are executed by the benchmark grader, not discovered
as framework test suites. A real CLI discovery regression checks that boundary;
Git ignore rules alone are not a test-runner exclusion policy.

The local grader executes candidate code with current OS permissions. Use
an externally protected sandbox before evaluating untrusted code. The
`external-sandbox-declared` label is a declaration, not sandbox attestation.
Git metadata is outside the source inventory; the task prohibits commits,
but this inventory is not a protected Git-policy enforcement mechanism.

### Explicit Docker Grading

`grade` and `controls` accept `--sandbox <project-relative-json>`. This is a
concrete candidate-grading adapter, separate from the Agent runner's isolation
declaration. Without it the existing local process behavior remains unchanged;
do not use that compatibility path for untrusted candidate execution.

The declaration contains exactly `schema_version: 1`, `kind: "docker"`, an
explicit Docker CLI `command`, local `context`, and an immutable local `image`
ID of the form `sha256:<64 hex characters>`. Obtain the ID from actual
`docker image inspect`; mutable tags, extra privilege options and remote
TCP/SSH contexts are rejected. The image must already exist and provide Node.
There is no implicit image pull, daemon startup, installation or repair.

```sh
loom benchmark grade --spec-dir specs/<name> --run <id> --sandbox config/benchmark-sandbox.json
loom benchmark controls --spec-dir specs/<name> --sandbox config/benchmark-sandbox.json
```

The controller copies a bounded, hash-checked snapshot with readable file
modes and mounts it read-only at `/workspace`. The original workspace,
controller repository, evidence, private corpus and Docker socket are not
mounted. A generic bridge receives only case identities/inputs over stdin;
private expected outputs stay in the parent grading process. Existing smoke
and regression tests also run against the read-only copy.

Actual inspection must confirm UID/GID 65534, no network, read-only root and
bind mounts, dropped capabilities, no new privileges, private PID/IPC scope,
256 MiB memory with no extra swap, one CPU, 64 PIDs and a 16 MiB `/tmp`. File descriptors
are limited to 128; daemon-side candidate logging is disabled while actual attach
streams are retained with the existing byte limit. Unknown native shapes or
mount layouts fail closed.

Create, inspect, attach, owned-container removal and subsequent absence are
retained as real process records. Grade validation rechecks exact argv, logs,
current configuration bytes, stage hashes and actual inspected restrictions.
Runtime/configuration/timeout/cleanup errors never trigger a host fallback.
Only containers bearing the expected unique ownership label are removed;
their anonymous volumes are removed too. No global prune is performed.

On October 27, 2026, the installed Docker Desktop/WSL2 engine executed native
reference/regression and adversarial probes with a cached Node 22 image.
The exact source-bound result is retained under
`specs/2026-10-27+m3-docker-grading`; it is not a general version guarantee.
Default CI checks contracts and safe refusal without assuming Docker exists.
`tests/acceptance/benchmark-docker.mjs` performs explicit native checks and
returns nonzero when its selected runtime is unavailable.

### Interrupted Grading Recovery

Each new native invocation atomically writes
`evidence/benchmark-runs/<run>/docker-session-<uuid>.json` before creation.
The observed container identity is persisted before candidate start. A
terminated controller can therefore leave recoverable identity without
having issued a complete grade.

```sh
loom benchmark recover --spec-dir specs/<name> --run <run> --session <uuid> --sandbox config/benchmark-sandbox.json
loom benchmark recover --spec-dir specs/<name> --run <run> --session <uuid> --sandbox config/benchmark-sandbox.json --execute
```

The first command is a preview; it does not remove anything. The public API
also rejects non-boolean execution flags; only literal `true` authorizes
deletion. The second
explicitly authorizes removal of only that session's observed immutable
container ID and anonymous volumes. Recovery checks the exact name, ownership
label, pinned image, current original declaration and prepared/session
identity. The controller must be on this host/platform and its PID must no
longer exist. PID reuse or uncertain permissions conservatively block
recovery. There is no live-controller override, broad label sweep or prune.

An exclusive per-session recovery lock prevents overlapping operations.
Actual context, find, inspect, remove and absence records are retained in
a new recovery report, including failures. Repeated recovery of an absent
container only performs a fresh absence inspection. Old harness/corpus
freshness does not block cleanup, but configuration or prepared-record drift
does. Recovery never modifies candidate bytes, a grade or execution history;
an interrupted task is still incomplete and is not re-executed in place.

An existing recovery lock is not auto-broken. After a recovery-controller
crash, an operator must inspect that exact lock, its logs and process state
before removing it. If the original grading controller died during an
in-flight create, an empty name query is only a point-in-time observation:
the create client might finish later, so inspect again. The command is not
a general crash-proof supervisor, protected authority or task resumption.
Explicit native acceptance is `tests/acceptance/benchmark-recovery.mjs`;
version-specific results belong to `specs/2026-10-27+m3-docker-recovery`.

This isolates candidate grading, not Agent/model execution or the entire
live M1 kernel intervention. Host/Docker administrators remain trusted, image
pinning is not an image vulnerability scan, and containers are not independent
host attestation. A forcibly killed controller can leave uniquely labeled
containers; explicit scoped recovery is available, not unsafe broad auto-cleanup.
Use appropriate stronger VM/host isolation for hostile tenants. This adapter
does not supply model authentication, human calibration or final M3 acceptance.

## Comparisons

The default frozen plan has 30 tasks x three variants x three repetitions:
270 attempts. Explicit holdout inclusion makes 324. Corpus, instructions,
implementation fingerprint, runner/model and budget declarations are frozen.
The full-guidance baseline and concise candidate share the same current
safety boundary and on-demand facts; this baseline is not falsely labeled
as the pre-upgrade historical agent configuration.

### Economical Task Selection

Freeze a small selection before launching any runner:

```sh
loom benchmark plan --spec-dir specs/<name> --runner specs/<name>/sources/runner.json --tasks DEV-009 --repetitions 1
loom benchmark plan --spec-dir specs/<name> --runner specs/<name>/sources/runner.json --tasks DEV-003 DEV-009 DEV-018 --repetitions 1
```

The first plan has three attempts; the second has nine. Every selected task
still includes baseline, concise and kernel, and every declared repetition.
`--tasks` is plan-only; `prepare` continues to take singular `--task` and must
use `--plan <returned-plan-file>` to attach campaign membership. Planning
does not execute the runner or authorize paid inference.

The optional frozen `task_ids` is nonempty, unique and canonicalized in corpus
order, independent of argument order. Unknown, malformed, repeated and
excluded-holdout IDs are errors, not silently ignored. Selecting a holdout
still requires `--include-holdout` separately in both planning and preparation.
Omitting `--tasks` preserves the full enabled-corpus version-1 plan, with no
`task_ids` field. Explicit selection of all enabled tasks is also valid.

On read, the planner reconstructs the complete selected schedule and checks
the exact task order, split, variants, repetitions and existing input/runner
digests. Deleting cells from a full plan does not create a valid subset.
Changing the harness makes previous plans stale as before; no historical
execution, grade or prepared input is retroactively admitted to a new plan.
Local hashes are integrity checks, not protection against a local principal
rewriting a coherent plan and all associated records.

Plan/report results expose `task_selection` (canonical IDs, or null for full
enabled corpus). Missing, unavailable and control attempts remain in selected
denominators; unbound seeds and other-plan attempts remain excluded. Diagnosis
still refuses cross-runner comparison when selected cell schedules differ.
A completed small schedule is only a completed selected machine comparison,
not broad reliability, independent human calibration or full M3 acceptance.
Single-repetition "all repetitions" rates do not establish repeatability.
The kernel label remains a prompt condition, not protected live enforcement.

The kernel candidate adds candidate-only completion instructions and requires
post-run verification. A local benchmark record does not attest that a live
protected M1 kernel was connected to the agent. The report states that
limitation rather than calling the candidate a proven trusted intervention.
Actual protected-kernel and host comparisons remain required roadmap work.

Rates use planned task counts. First-attempt success and success on every
repetition are reported separately. Available control runs never count as
declared agent successes. Token counters and latency are observations when
available; cost, original-intent recall, invented-rule counts, human rework
and maintainability scores remain null until supported by genuine evidence.

Local records and hashes do not authenticate a command as a genuine model
provider. Even complete machine observations are labeled
`machine-comparison-only`, not final M3 acceptance. Recommendations remain
insufficient-evidence without human calibration and applicable protected
runtime evidence; no routing policy is automatically changed.

## Failure Diagnosis And Paired Changes

```sh
loom benchmark diagnose --spec-dir specs/<name> --plan evidence/<plan-a>.json evidence/<plan-b>.json
loom benchmark diagnosis-check --spec-dir specs/<name> --diagnosis evidence/<diagnosis>.json
```

Diagnosis accepts one to eight distinct frozen plans and rereads current
executions, actual JSONL, grades and candidate bytes. It records missing
attempts, excluded controls, unavailable/unverified evidence, observed task
outcomes, scope/regression failures and contradicted completion claims
separately. An unverifiable grade is not silently called a valid task failure
or replaced with an older passing observation. Existing `report` publication
uses the same read-only current-fact collector.

Within a plan, variants are paired by task/split/repetition. Across plans,
only the same variant is paired, with explicit budget, normalized timeout,
isolation and schedule compatibility checks. The output retains task/run
references for improvement and regression rather than ranking aggregate
scores. First-attempt and success-on-every-repetition changes are separate;
missing/control/unavailable pairs remain unknown. Changed runner declarations
are listed, not treated as proof that one causal factor or genuine model
provider was isolated.

The five policy outputs (model routing, batch size, compression, retries and
Agent count) remain `insufficient_evidence` with null values. Each lists its
missing observations: provider/runtime provenance and human calibration,
batch boundaries, actual compaction/recovery, bounded retry costs or
coordination telemetry, as applicable. Current evidence can identify next
experiments or exact regressions to investigate, but cannot fabricate a
numeric setting or policy approval. Aggregate token totals alone are not a
measured compression/batch decision.

`diagnose` writes only a new evidence artifact; it does not launch a model or
modify selection/workflow configuration. Partial, control-only or incompatible
matrices exit nonzero while retaining their diagnostic facts. A complete
machine matrix is labeled `machine-diagnostics-only`, never final M3
acceptance. `diagnosis-check` is read-only: exit zero means the saved facts
match current sources, not that policy/model adoption is approved. It rejects
changed source/logs/views, stale/duplicate plans and contradicted summaries.

`tests/acceptance/benchmark-diagnostics.mjs` uses explicitly labeled local
protocol fixtures to exercise a complete 90-cell single-repetition matrix
and counterexamples. Those are conformance controls with zero genuine model
calls, not the planned three-repetition real Agent experiment. Version-bound
results live under `specs/2026-10-27+m3-benchmark-diagnostics`.

## Detached Desktop RPC Evidence

`parseCodexRpcTranscript` in `src/core/benchmark-codex-rpc.js` accepts the
saved direction/message JSONL from the installed Desktop App Server. It is
not another CLI trace format, runner or campaign admission path. It requires
an initialized fresh thread, one model-pinned turn, correlated RPC identities,
complete item lifecycles and an explicit completed terminal event.

The supported wire subset is explicit. Unknown actions/events/item types,
approvals, resume/steer and model drift remain unavailable. User messages and
reasoning are not tools; known command/file/MCP tool items are counted without
claiming OS effects or enforcement. Optional MCP startup failures and warnings
are retained separately from a normally completed model turn.

Streaming command output and reasoning-summary parts/deltas are bound to
their active item and checked against completed content. One reannounced
agent started snapshot is supported only when its metadata is unchanged and
its nonempty text equals all preceding deltas. Arbitrary duplicates remain
invalid. Bound retryable `responseStreamDisconnected` notifications are
recognized; fatal, malformed and unsupported error types remain unavailable.

`account/rateLimits/updated` is validated against the pinned native sparse
parameter schema in `config/benchmark-desktop-rate-limits.schema.json`.
Account snapshots are neutral diagnostics: no state merge, token count,
warning count, invoice, task completion or extra output field is inferred.
Nullable fields retain their schema meaning; nested required fields, enums,
signed int32 formats and JS-safe int64 values are checked. Valid updates may
arrive outside the active turn, but supplied conflicting thread/turn identities
remain invalid. Unknown methods are still rejected. Original observations are
not rewritten by later interpretation. Genuine completed/interrupted replay:
`specs/2026-10-30+m3-desktop-rate-limits`.

An optional `diagnostics` object reports `runtime_retry_notifications`,
`transport_disconnects`, `mcp_startup_failures` and `completed_commands`.
It is present for valid incomplete prefixes or recognized retries. It never
contains raw provider messages or implies API-request counts or task success.
An interrupted transcript still has unavailable completion and null usage;
diagnostics do not change `inspect-desktop`'s nonzero result. Version-specific
offline replay: `specs/2026-10-30+m3-desktop-stream-compatibility`.

Native usage retains the latest cumulative total and last-request snapshot;
repeated updates are never added. Missing fields stay null, native counters
are not normalized across hosts, and invoice cost stays null. Selected
request/runtime model metadata is not provider-authenticated identity.

Version-specific replay and verification:
`specs/2026-10-28+m3-desktop-rpc-trace`. The original connectivity probe and
its verifier failure remain unchanged. Replayed native completion is not
development-task success, desktop UI acceptance, protected Windows execution,
human approval or retroactive campaign membership.

The read-only operator entry is:

```sh
loom benchmark inspect-desktop --spec-dir specs/example --transcript evidence/desktop-protocol.jsonl --model grok-4.7 --provider custom
```

Choose the model/provider actually recorded in the selected transcript; the
example is not a model substitution or a request to launch that model.
`--cwd` selects the consumer project root. Transcript paths are canonical
spec-relative paths, not absolute paths or traversal. Links/junctions,
nonfiles, invalid UTF-8 and input larger than two MiB are rejected. Reading
is bounded to two MiB plus one sentinel byte, including growing files.

The command writes only JSON to stdout, never a report, log, plan, grade or
campaign entry. It starts no host/model and accepts no execution, runner,
plan or overwrite option. Source hashes bind the exact bytes inspected;
request/reply contents are not echoed. Exit zero means observed native
completion under the parser's supported subset, not semantic success,
protected Windows execution, provider attestation or invoice confirmation.
Insufficient/malformed evidence exits nonzero. Version-specific actual CLI
replay and verification: `specs/2026-10-28+m3-desktop-trace-cli`.

## 元数据活动观察

`src/core/benchmark-opencode-activity.js` 导出独立的
`OpenCodeActivityObserver`，接收已解码 OpenCode v2.1.1 支持子集事件。
它不连接宿主、不发模型请求、不解码 HTTP/SSE，也不改变既有评分或轨迹结论。
公开入口是 `record(event, receivedAtMs)`、`heartbeat(receivedAtMs)`、
`close(receivedAtMs, reason)` 和 `snapshot(observedAtMs)`。
时间是调用者提供的非递减安全整数毫秒，不使用上游创建时间替代本地接收时间。

快照只包含固定状态、时间与白名单事件计数。非空 reasoning 增量是活动；
心跳、其他会话、空增量和未知事件不会延后活动静默阈值。
`quiet` 只表示没有观察到所支持的活动，不证明提供者停止；
未知或畸形元数据会标记 partial。只有明确 execution 终态才结束观察，
正文/推理/step 结束和 EOF 均不被当作任务成功，task_verdict 始终 not_assessed。
计数包含重复投递，不是去重后的进度、token 数或 API 请求数。
观察对象应对应一次新的执行；真实接入还须处理事件关联和重放。

源码工作区中的零模型请求模拟入口：

```sh
node specs/2026-11-03+opencode-activity-observer/simulate.mjs
```

该模拟使用 Node 对象流和显式模拟时钟，不是 HTTP/SSE、真实模型或宿主验收；
也不能倒推旧任务停顿原因。行为测试位于
`tests/unit/benchmark-opencode-activity.test.js`。

### 只读 SSE 生命周期适配

`src/core/benchmark-opencode-activity-stream.js` 导出 `OpenCodeActivityStream`。
调用方先创建可信且独占、尚处于 CONNECTING 的 EventSource，再交给构造器，
配置 sessionId、quietAfterMs、timeoutMs 和可选 AbortSignal。
`snapshot()` 支持中途查询，`done` 返回最终元数据，`close()` 幂等中断。
校验失败不转移连接所有权，调用方仍须关闭源。

适配器不创建 URL、不选择端点、不提供凭据，也不保障重定向或远程端点安全。
显式 execution 终态、首次传输错误、窗口截止、主动中断和超大已分发消息
都会关闭连接并清理监听，不执行自动重连。原生 EventSource 将正常 EOF 和
网络错误统一暴露为 error，因此报告 transport-error，不猜测根因。
只有 execution 终态改变执行状态，task_verdict 仍为 not_assessed。
本地主动关闭的核心 close_reason 为 aborted，实际原因保留在 stream stop_reason。

本地时间是单调经过毫秒、起点为 0。原生解析器不暴露 SSE 注释，
因此 heartbeat_visibility 明确为 not-exposed-by-eventsource；
heartbeat_count=0 不表示网络没有心跳。1 Mi 字符限制发生在 message 分发后，
仅限制 JSON 解析，不保证原生分帧缓冲的内存上限。
计数包含重复投递；只关联目标 sessionID，不认证来源或区分同一会话的旧执行重放。

Node 22.11 的零模型请求、真实 loopback HTTP/SSE 验证：

```sh
node --experimental-eventsource tests/acceptance/opencode-activity-stream.mjs
```

能力开关仅用于该进程；普通导入不要求存在全局 EventSource，也不改项目最低
Node 版本或全局配置。行为测试在
`tests/unit/benchmark-opencode-activity-stream.test.js`，普通测试入口自动使用
带开关的本地子进程；统计定向覆盖率时给 Vitest 工作线程显式传
`--execArgv=--experimental-eventsource`。
Node 22.0–22.2 缺少此原生能力时，只明确跳过原生传输测试，
不伪造解析通过；模块导入和无网络输入校验仍运行。
此处尚未连接真实 OpenCode 或模型，也未改变现有 CLI、评分、超时根因结论。

### 固定回环端点连接

`src/core/benchmark-opencode-local-activity.js` 的
`connectLocalOpenCodeActivity(options)` 负责创建受限连接。
必须显式给出 `port`、`sessionId`、`quietAfterMs`、`timeoutMs`；
可选本次 `credentials: { username, password }` 和 `signal`。
返回 `snapshot()`、幂等 `close()` 与等待拥有资源清理后完成的 `done`。
校验或初始化失败时 Promise 拒绝，不返回半初始化对象。

上游固定为数字 IPv4 `127.0.0.1` 的指定端口，只发 `GET /api/event`。
拒绝 URL、host、path、任意 headers 或 proxy 参数；不读环境凭据或 Cookie。
Basic 认证仅来自本次参数，用户名限 ASCII 字母、数字、点、下划线或连字符。
不跟随任何重定向，不因 401 自动重试，不转发错误正文或响应头。
仅接受 200、SSE 类型和无压缩/identity 响应；向原生解析器转发的 body
整个窗口最多 4 MiB，超过即断开。字节数不是 token、事件或模型请求数，
也不等于进程总内存上限。

实现用 Node HTTP 直连上游，再经自有随机秘密路径的一次性本地 relay
送入原生 EventSource。它不是通用代理，不改全局 dispatcher，不自写 SSE 分帧。
返回元数据包含固定路由策略、认证模式、HTTP 状态、接收字节、固定错误类别、
活动快照和清理状态，不含凭据、端口 URL、正文或会话标识。
只支持本地 IPv4 HTTP，不提供远程 HTTPS、IPv6、登录/配对或自动发现；
固定 loopback 不是服务进程身份认证，也不是同机恶意进程隔离。

`specs/2026-11-03+opencode-local-activity` 已通过安装的 OpenCode v2.1.1
隔离服务做只读握手：无凭据 /api/event 返回 401，有凭据返回 200 并收到
server.connected，窗口结束后清理连接、拥有的进程及临时目录。
只读就绪检查使用 /api/info，没有创建会话、提交提示词或调用开发任务。
1.8 秒窗口未验证真实 15 秒心跳节奏、reasoning 增量或历史停顿原因；
不能把握手通过当作稳定编码产出的验收。
此工厂尚未默认接入评测控制器或改变评分结果。

### 单任务执行中的活动报告

JavaScript 入口 `runBenchmark(options)` 现在可显式传入 `activity`，
其字段与 `connectLocalOpenCodeActivity` 相同。默认不传时不建连接、
不创建活动报告，也不新增返回字段；本轮没有增加 CLI 凭据参数或隐式环境配置。
调用方须已知可信服务端口和目标 sessionId，控制器不创建会话、
发现宿主或修改命令 argv，也不认证该会话就是子进程本次执行。

```js
const result = await runBenchmark({
  ...preparedRunOptions,
  execute: true,
  activity: {
    port: serverPort,
    sessionId: targetSessionId,
    credentials: { username: 'opencode', password: sessionPassword },
    quietAfterMs: 10000,
    timeoutMs: 30000,
  },
});
```

既有 execute、锁、初始清单和计划准入先执行。启用观察后先等到
server.connected，最多 5 秒且不超过观察窗口；就绪后再次核对冻结输入，
再请求启动命令。启动前的配置、认证、订阅或报告写入失败会拒绝启动。
不会因此自动重试或更换声明的 runner。

每次观察在运行目录写独立 `activity/<随机 UUID>.json`，
绑定 run_id、prepared/runner 摘要；正常完成记录后再绑定 execution.json 摘要。
报告先排他创建，后续每秒以已有安全路径/原子替换方法更新。
观察先结束时保存元数据并停止采样，命令结束/异常时关闭连接、保存最终状态、
释放锁。`snapshots_written` 是报告写入次数，不是模型事件、token 或进度次数。
返回的 `activity` 摘要包含报告路径、哈希、写入状态和固定错误码。

`activity.status=written` 仅表示报告成功保存，不代表传输、推理或任务成功；
必须另看报告内的 observation、stop_reason 和 controller_phase。
命令启动后的断流、窗口截止、观察 signal 取消或采样失败不修改命令结果、
原超时、trace 或评分，不终止/重跑任务。`activity.signal` 只取消观察。
落盘失败通过返回摘要 unavailable 明示，不用旧快照哈希冒充最终文件。
execution/grade schema 和既有消费逻辑不接纳旁路观察作为正确性证明。

报告不存原生会话标识、端口 URL、凭据、正文或底层错误详情。
这不表示原有 runner、stdout/trace 文件被自动脱敏；这些文件仍遵循原约定。
活动相关实现已纳入 harness 摘要，更新后的旧 prepared/plan 按原规则过期；
历史文件、评分和 operator 固定摘要不回填，后续执行需重新准备。
接入和零模型演练见 `specs/2026-11-03+benchmark-activity-controller`。

### 真实宿主零提示词联调

显式验收入口使用本机已安装的 OpenCode 2.1.1，只启动隔离的 loopback serve，
执行端仍是本地 Node control，不创建会话或发送模型提示词：

```powershell
node --experimental-eventsource tests/acceptance/opencode-controller-smoke.mjs `
  "I:\nvmNodejs\nodejs\node_modules\@opencode\cli\bin\opencode.exe" `
  "H:\rss\specs\2026-11-03+opencode-controller-smoke\evidence\my-new-host-check"
```

路径只是本机示例，binary 必须已存在；证据目录的父目录必须存在，目标目录必须全新。
脚本不会安装、更新或自动选用其他版本。每次保留新证据，不覆盖历史。
覆盖认证拒绝不执行、正常运行中采样及最终绑定、窗口到期不影响 control、
自有服务主动终止后不影响 control 四种场景，并确认连接/锁、进程和临时目录清理。
原始宿主输出不落盘，归档前核对敏感值及报告摘要。

这里的 sessionId 是随机诊断标记，不是已有模型会话，故只验证真实事件服务与
控制器连通，不能证明真实任务关联、推理增量或模型质量。
脚本自身没有提交模型请求；宿主后台网络活动未认证。
完整证据与限制见 `specs/2026-11-03+opencode-controller-smoke/verify-report.md`。

### 专用会话元数据关联

同一验收入口可在证据目录后显式追加 `--session-metadata`：

```powershell
node --experimental-eventsource tests/acceptance/opencode-controller-smoke.mjs `
  "I:\nvmNodejs\nodejs\node_modules\@opencode\cli\bin\opencode.exe" `
  "H:\rss\specs\2026-11-03+opencode-session-metadata\evidence\my-new-session-check" `
  --session-metadata
```

此模式在自有隔离服务里创建两个空会话：目标由 runBenchmark 观察，
另一会话由独立原生连接观察。逐一更新非空固定标题，交叉检查会话过滤，
再读取元数据与空消息列表。两个观察关闭后删除自有会话并用 GET 404 确认，
最后关闭自有 serve、删除经过绝对路径检查的临时目录。
不提交提示词、命令、合成消息、技能或空标题生成请求；
隔离配置声明禁止 provider.use，但未通过实际推理请求认证该策略的执行强度。

真实返回的会话 ID 仅在内存，归档前作为敏感值检查，不进入 runner/argv。
session.renamed 属于当前推理观察器未支持的元数据类型，目标内计为 unsupported，
另一会话计为 ignored，不转成模型活动。该次观察两边都另有 14 条按当前形态
无法识别而计为 malformed 的事件，coverage 保持 partial；没有保存正文来逐一归因，
不将这个计数解释为上游数据损坏。固定版本主源与实际会话检查见
`specs/2026-11-03+opencode-session-metadata/verify-report.md`。
这只验证两个自有会话的元数据关联，不认证模型执行、同一会话旧执行重放或来源身份。

### 单次任务准备冻结

单次低成本评测准备示例见 `specs/2026-11-03+grok47-pagination-plan`。
它只冻结 DEV-002 / concise / 1 次尝试、Grok 4.7、6 步和 180 秒，
不扩成三指导对照计划，也不认为步骤/时长就是金额硬上限。
当前有效记录在其 `evidence/final/`，准备脚本没有付费执行分支：

```powershell
node specs/2026-11-03+grok47-pagination-plan/prepare.mjs --check final
```

已核对实际 agent 声明及 known-bad/reference 的本地 Docker 评分，
但未创建可执行启动器或验证模型凭据。真正发送任务前还需重新冻结启动器，
验证自有服务、专用会话、活动订阅、唯一尝试标记和截止后服务清理；
不能以结束附着 CLI 代替停止后台模型任务。

## Human Review

For a blind maintenance review, present task request and anonymized candidate
diff, not its variant or model label. Ask a reviewer to explain the behavior,
locate the next modification and identify failure/recovery consequences.
Record evidence for naming, responsibility, control flow, abstraction
necessity, error handling and test readability. Then perform the task's
actual follow-up change and record time, review iterations and corrections.
Do not manufacture these measurements from lint counts or another model's
generic praise.

The executable delivery/collection workflow is documented in
`maintenance-review.md`: `loom benchmark-review prepare/start/submit/check/report`.
It freezes presentation-blind samples and records actual follow-up regressions,
but unverified external submissions do not populate campaign human metrics or
become independently authenticated acceptance.

## Documentation Sources

Official pages were fetched on 2026-10-27; they inform trace collection and
grader separation, not a claim that this task corpus is already validated:

```text
https://developers.openai.com/blog/eval-skills
https://developers.openai.com/codex/noninteractive
https://developers.openai.com/codex/cli/reference
```
