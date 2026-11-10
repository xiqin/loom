# Workflow Contracts And Explicit Migration

Existing templates and unversioned workflows retain legacy execution order.
Nothing in this feature initializes `.loom`, enables signed gates by default,
or automatically upgrades an existing run.

## Check A Consumer Workflow

```sh
loom workflow check --cwd /path/to/consumer
```

The command reads the consumer's existing `.loom/workflow.yaml`, writes
nothing and reports JSON. A missing file is an error, not a request to set up
the repository. `workflow_version` may be absent/1 for compatibility or 2 for
the strict ordered contract; other values fail closed.

```yaml
workflow_version: 2
host_tool: codex
requires_capabilities: [mcpConfig]
defaults:
  pipeline_type: feature
pipelines:
  feature:
    steps:
      - id: planning
        next: approved
        outputs: [plan.md, tasks/]
        requires_capabilities: [skills]
      - id: approved
        gate: human-approval
        approval_requires: [plan.md, tasks/]
        next: verification
      - id: verification
        requires: [plan.md, tasks/]
        outputs: [verify-report.md]
        gate_verdict: verify-report.md
        next: null
```

V2 checks unique safe step IDs, typed artifact lists and policy fields,
supported gates, known validators and safe relative artifact declarations.
Absolute paths, traversal, backslashes, wildcards, control characters and
Windows reserved path components are rejected. Directory references may end
in `/`; `gate_verdict` must name a file. These are declaration checks, not an
OS sandbox or proof that existing symlink contents are trusted.

Steps execute in array order. Every declared `next` must equal the actual
successor; the terminal step accepts omitted `next` or `null`. Skipped,
backward and dangling declarations are errors, not alternate graph branches.
A human-approval gate needs a successor. Catalog entries are validated
independently, not as a sequence; their declared edges are checked once a
sequence is selected. `convergence-pass` belongs to `converge` and requires an
earlier `executing` step for its bounded retry path.
Stage-specific validators must be attached to their actual stage, rather than
silently doing nothing on an unrelated step.

Root/step `requires_capabilities` need an explicit `host_tool`. Support comes
only from `true` entries in the shipped adapter contracts generated from
`config/tools.schema.json`, never `supportLevel: full`. False and undeclared
values both block. This checks **Loom adapter declarations**, not an installed
host version, live API, native compaction/subagent support or vendor features.
`loom doctor` remains a separate installation diagnostic.

New v2 runs pin selected steps, host and root requirements in
`pipeline.state.json`. Editing/removing the workflow does not silently change
those pinned definitions. An invalid remaining workflow file still reports
a configuration error. Initialize, adjust, advance, approve and recover
recheck the active contract; v2 approval also checks its outputs, declared
report evidence and the successor's inputs. Unknown state contract versions,
malformed states and incomplete migrations are not treated as legacy.

Adjustments retain entered definitions. If an entered step declares `next`,
the adjusted sequence must still honor it. Omit optional `next` declarations
when the intended sequence is deliberately adjustable.

The selector preserves explicit runner/reviewer/ownership/blocker/capability
policy fields and their associated inputs/outputs, including lightweight
selection. A selected v2 sequence is validated before persistence.

## Preview And Approve Migration

Migration creates a **new run starting at its first stage**. It does not resume
the old stage under new semantics. Configure the desired consumer workflow
first, then:

```sh
loom workflow migrate plan --source specs/old --target specs/new --out migration/preview.json
loom workflow migrate apply --plan migration/preview.json --approve <approval_sha256>
```

Options accept `--cwd <consumer-root>`. `--type <pipeline>` explicitly selects
the configured sequence; otherwise the old state's pipeline type is used.
The old `dynamic_steps` are not implicitly imported. Even when migrating
from a legacy workflow, the selected sequence must satisfy the v2 contract.
Preview the complete `files` list and each transformation before approval.
Without `--out`, the full preview JSON is printed without writing anything.
Saved plans are created exclusively inside the consumer project but outside
both source and destination; existing plan files are never overwritten.

Supported source inputs:

- A legacy `pipeline.state.json` object with pipeline type, current stage and
  history; a nonempty UTF-8 `spec.md`.
- Optional UTF-8 `plan.md` and `requirements.json` matching the shipped schema.
- Optional immediate `tasks/Tn.md` files with YAML `requirements` arrays and
  optional declared `behavior_ids`. IDs must match the filename when present.

Unknown task layouts and unsupported ledger shapes fail instead of being
silently converted. The tool copies supported planning inputs, resets
requirement/behavior statuses to `failing`, creates `pending` task states,
clears pipeline history/approvals/completion and rebuilds trace links with
empty test/evidence lists. Behavior-to-task mappings are retained only when
explicitly declared in task metadata. Old traceability, reports, receipts,
findings, handoffs, logs and runtime states remain in the source and are not
current evidence in the new run. Freeform Markdown is copied as intent input,
not interpreted or certified as correct, current or complete.

Ownership gates need an available historical full Git commit SHA. An existing
initialization baseline can be retained; otherwise supply an explicitly
reviewed `--baseline <sha>`. Migration never substitutes the current HEAD for
a missing historical baseline. Keys, signing gates and external trust
configuration are not fabricated.

## Safety And Recovery

The preview digest binds the canonical project/source/destination, source
inventory (including excluded legacy proof files), workflow bytes, baseline,
timestamp and exact output bytes/hashes. Apply requires the matching digest
and recomputes the plan from current inputs before writing.

Source and destination must be immediate `specs/<name>` or `qa/<name>`
directories. Traversal and symlinks/junctions are rejected. A source process
lock prevents cooperative engine writes; file publication is exclusive and
does not replace an existing empty destination. Payloads are published first
and state last through temporary files and exclusive hard links on the same
filesystem. A filesystem without hard-link support returns an error and
leaves a blocked partial destination; there is no unsafe overwrite fallback.

`.migration-in-progress.json` blocks execution until publication finishes.
Rerun the same approved apply to resume: only missing planned files are
written, existing bytes must match, and unexpected files/directories stop
recovery. A fully completed destination is not reapplied. There is no
recursive cleanup or automatic rollback of user data. A crash between
creating the directory and publishing its marker, or an unplanned residual
temporary file, needs manual inspection before choosing another destination.

Serialize task writers, manual edits and other tools while migrating. The
source lock does not control non-cooperating processes; rechecks detect
observed drift, not arbitrary hostile filesystem races. Plan digests are
integrity/approval bindings, not signatures or authorization. The workflow,
baseline, verifier, plan approval and writable directories still need an
external permission/CI boundary for adversarial use. Semantic verification,
trusted append-only history and anti-deletion/replay protection remain out of
scope.
