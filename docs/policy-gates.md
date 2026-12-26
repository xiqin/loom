# Policy Gates

These validators are opt-in. They do not initialize `.loom`, invoke reviewers,
create additional agents, or silently change legacy workflow templates.

## Workflow

A consumer can add deterministic gates to a stage:

```yaml
- id: verification
  gate_verdict: verify-report.md
  runner_required: true
  validators:
    - diff-within-ownership
    - review-receipts-pass
    - no-blocking-findings
  required_reviewers: [standards, spec]
```

The default required review roles are `standards` and `spec`. Roles are scopes
of judgment, not proof that two separate people or agents performed reviews.
Configure explicit alternative roles when appropriate. A step's validators
also run when leaving a human gate through `approve`; human approval cannot
override a failing declared validator.

New workflow loading validates validator IDs, duplicate steps/validators,
review role arrays, boolean evidence/runner flags and the runner's report
gate. Dynamic initialization, adjustment and advancement validate the same
declarations. This is focused policy validation, not a complete workflow
schema, transition-graph or host-capability validator.

## Ownership

Initialization in a Git worktree records HEAD as
`metadata.ownership_base_commit`. Re-initializing an existing pipeline does
not reset this baseline. The gate compares working and index paths to that
commit and includes non-ignored untracked files. Consequently, later commits
do not hide earlier task changes. Both rename sides, binary files, deletions
and staged-only changes are checked.

Every `tasks/Tn.md` must have valid YAML frontmatter and nonempty `owns`:

```yaml
---
owns:
  - src/subscriptions/
  - tests/subscriptions/**
  - package.json
reads:
  - src/users/
---
```

Supported ownership syntax is an exact file, a directory ending in `/`, or a
directory ending in `/**`. General globs, root-wide ownership, absolute paths,
parent traversal and Git metadata paths are rejected. Windows separators in
task declarations are normalized. `reads` never grants write ownership.
Directory prefixes respect component boundaries: `src/` does not own
`src-other/`. Changed links/junctions must also resolve within project-owned
paths; an owned alias cannot grant writes outside the checkout.

The comparison is against the union of all task ownership declarations. For
single-task incremental checks during multi-task execution,
`captureTaskBaseline` and `validateTaskOwnership` (or
`validateOwnership({ taskId })`) scope checks to one task's `owns` without
blaming later tasks for earlier uncommitted edits. Existing dirty changes are
not automatically grandfathered by the stage union gate. Use an isolated
checkout when unrelated changes would otherwise be included.

Only known runtime outputs of the selected spec are excluded: evidence,
receipts, findings, handoffs, task states, implementation packets, runtime
locks, reports/progress/state, artifact analysis and convergence output.
Spec, plan, requirements, tasks and traceability are not ownership exemptions.

Out-of-scope changes block. Revise the declared scope and obtain any required
plan approval again; there is no unsigned waiver. When `model_policy` enables
`elastic_owns: true` (default on the `strong` tier), cross-file adjustments inside
the Git worktree are audited in `elastic_expanded` instead of halting for plan
re-approval, while protected redline paths (`.env*`, `.loom/workflow.yaml`,
`.loom/policy.json`, configured `sensitivePaths`, and frozen spec contracts)
continue to block unconditionally. Old pipeline states missing
the baseline fail closed if ownership is enabled. Initialization/adjustment
does not invent an earlier baseline; start a new run or perform a separately
audited migration.

For CI-side tamper protection against unauthorized test deletion, `.skip`/`.only`
injection, or edits to frozen spec contracts, run `loom policy check-tamper --base <ref> --head HEAD`.
`loom policy check` also automatically evaluates any promoted validators saved under
`.loom/validators/promoted-*.json`.

## Review Receipts

Write a nonempty report and a canonical findings ledger below the spec:

```json
{"findings": []}
```

Then record the explicit reviewer judgment:

```sh
loom review record --spec-dir specs/2026-10-27+change --task T1 --role standards --actor reviewer-name --verdict pass --report-file evidence/T1-standards.md --findings-file findings/current.json --signing-key /secure/review-private.pem
```

Repeat for the required tasks/roles. With `--cwd <root>`, relative spec and key
paths use that root; report/findings paths are relative to the spec.
Unsigned recording is permitted as a candidate (`signed: false`), but cannot
satisfy a strict review gate. Recording a rejection preserves its receipt and
exits 1. Invalid inputs return structured diagnostics.

Schema v3 receipts have kind `review`, task/actor/role, current code snapshot,
report and findings hashes, optional `executed_by` / `reviewed_by` model identity
declarations (`{ host, model, tier, source: "host" | "declared" | "unknown" }`,
where `source: "unknown"` requires `model: null`), and an optional signature.
`loom review record` accepts optional `--host`, `--model`, `--tier`, and
`--identity-source` flags. When `.loom/workflow.yaml` configures
`model_policy.review.require_different_model`, `review-receipts-pass` blocks
known same-model reviews on matching complexities; when either model identity is
unknown, execution proceeds using the current model while reporting
`model_independence: "unverified"` and a warning rather than claiming verified
independence. The gate requires the signature. Reports with an explicit verdict contradicting the JSON judgment
are rejected. The receipt records an issuer's declared review, not a command
execution or machine proof of semantic correctness.

Configure `LOOM_REVIEW_PUBLIC_KEY` with trusted PEM **content**, outside the
receipt and tool-call arguments. Keys are Ed25519, using the same PKCS8/SPKI
PEM conventions as the execution runner. Private key paths must be outside
the project and spec. Existing `loom verify check --require-trusted
--public-key <file> --receipt <file>` supports both v2 execution and v3 review
receipts; it checks an individual receipt, not the whole task/role matrix.

For each task/role, the latest available record by `created_at` is selected.
A newer rejection overrides an older PASS. Equal latest timestamps are
ambiguous and block. Superseded timestamp ties do not override a later record.
Malformed/legacy JSON in `receipts/reviews/` blocks explicit strict checking;
move historical nonconforming artifacts out of the active review directory
during a reviewed migration. No fallback chooses an older PASS after the
selected receipt fails authentication or freshness.

All required reviews bind the whole worktree plus spec/requirements/plan/task
inputs. Code or task changes invalidate all of them, including changes made
by another task. Issue the final reviews after code has stabilized.

## Blocking Findings

The gate requires at least one immediate `findings/*.json` ledger. Explicit
empty findings are valid; missing, malformed, nested or schema-invalid
ledgers are not evidence of zero blockers. IDs must be unique across active
ledgers. The shared severity vocabulary is `info`, `warning`, `error`,
`blocker`; legacy HIGH/CRITICAL strings require explicit migration and are
not silently ignored.

Missing status means open. `error` and `blocker` entries block unless resolved
with explicit trusted execution evidence:

```json
{
  "findings": [{
    "id": "F-1",
    "kind": "missing",
    "severity": "blocker",
    "message": "Cancellation must not double-publish",
    "requirement_id": "REQ-001",
    "behavior_id": "REQ-001-B01",
    "status": "resolved",
    "resolution": {
      "receipt_file": "receipts/tests/test-<timestamp>.json",
      "receipt_sha256": "<actual SHA-256 of receipt bytes>"
    }
  }]
}
```

Run the real regression first, explicitly naming what it verifies:

```sh
loom verify run --spec-dir specs/2026-10-27+change --requirement REQ-001 --behavior REQ-001-B01 --resolves F-1 --signing-key /secure/execution-private.pem -- npm test
```

`--resolves` is repeatable; invalid or duplicate IDs are rejected before
execution. Configure `LOOM_RECEIPT_PUBLIC_KEY` with the trusted execution
public key PEM content. Closure checks the receipt bytes, signature, actual
log, passing result, current snapshot, finding ID and any declared
requirement/behavior IDs. A command's generic success without those explicit
references does not close the finding.

Record the closure reference in the ledger, then issue reviews that hash the
updated ledger. `review-receipts-pass` also checks blocking findings; a signed
reviewer PASS cannot override unresolved blocking entries.

Findings are excluded from the code snapshot because they are generated
review outputs and can reference execution receipts. Their bytes are instead
bound by review receipt hashes. This avoids a receipt/ledger hash cycle.
Changing a ledger invalidates reviews. Closure evidence must be refreshed
after source changes; it is not a permanent exemption.

## Trust And Limits

These gates check declared artifacts and authenticated statements, not the
truth or completeness of their semantic assertions. A signed test cannot
prove that its assertions are adequate, and an empty ledger alone cannot
prove that no issue exists. Combine the gates with actual independent review.

Protect the workflow, baseline state, active review/findings directories,
keys and verifier implementation with an external account/CI boundary.
Signatures do not make a writable directory an append-only authoritative log:
selection is over available records, so deleting a newer rejection can expose
an older still-current PASS. There is no external monotonic issuer log,
anti-deletion or anti-replay authority in this increment. A same-permission
agent can also rewrite policy or access an unprotected external private key.

No `.loom` configuration is needed to use standalone execution/review
recording APIs and CLI. Pipeline integration uses the consumer's existing
configuration. Full workflow/host-capability validation and a general legacy
contract migration command remain outside this increment.
