# Verification Runner

`loom verify` executes a real command, records its actual outcome and binds the
record to a code snapshot. It does not initialize `.loom`, invoke an AI model,
or prove that assertions adequately cover a requirement.

## Local Execution

From a Git worktree with at least one commit:

```sh
loom verify run --spec-dir specs/2026-10-26+change -- npm test
loom verify run --spec-dir specs/2026-10-26+change --stage executing -- npm test
```

Options precede `--`; everything after it is the executable and its arguments.
Use `--cwd <root>` to select another Git worktree. Relative spec, receipt and
key paths are resolved against that root. A `qa/<name>` directory is also
supported. Source directories are not valid output destinations.

The default timeout is 300000 ms; `--timeout` accepts 1 to 3600000 ms. Captured
stdout/stderr are limited to 10 MiB, excluding the runner's small metadata.
Nonzero exit, launch error, timeout, output truncation, an unreadable final
snapshot or code changes during execution produce a failure receipt and CLI
exit code 1. Timeout/output overflow trigger process-tree termination (a POSIX
process group or Windows `taskkill /t`). This is best-effort cleanup, not a
sandbox; detached descendants are not a security boundary.

Artifacts are written below the selected spec:

- `evidence/<run-id>.log`: actual stdout/stderr and execution metadata.
- `receipts/tests/test-*.json`: schema v2 receipt.
- `test-report.md` for `executing`, otherwise `verify-report.md`: compact view.

Report publication replaces the previous view; receipts and logs remain
separate. Serialize runs that share a spec directory. Keep test output free of
credentials: stdout/stderr are persisted, not automatically redacted.

`--requirement REQ-001` and `--behavior REQ-001-B01` are repeatable declarations,
not semantic coverage attestations. Reports explicitly say
`semantic-verification: not_performed`.

## Check Current Evidence

```sh
loom verify check --receipt specs/2026-10-26+change/receipts/tests/<file>.json
```

This checks schema, actual log bytes and the current snapshot. A failure
receipt can be structurally valid but the CLI still exits 1. Without a trusted
key, successful local checking reports `authenticated: false`.

The snapshot algorithm `git-worktree-sha256-v1` binds:

- HEAD commit and the selected spec location.
- Sorted tracked and non-ignored untracked paths, current file bytes,
  executable bits, symlink targets and tracked deletions.
- `spec.md`, `requirements.json`, `plan.md` and immediate `tasks/` entries,
  even when specs are ignored.

The selected spec's runtime artifacts are excluded from the Git file list:
`evidence/`, `receipts/`, `findings/`, `handoffs/`, `task-states/`,
`implementation-packets/`, `.loom-tasks/`, the test/verification/progress/state
reports, analysis/convergence reports, `review-request.md`, `review-feedback.md`,
`review-response.md` and `.loom-run.lock`. Loom's generated
`.loom/compliance/history.json` is also excluded. Spec, plan,
requirements and task inputs remain bound. Other non-ignored files still
affect the snapshot. Git-ignored dependencies, caches, environment
variables, runtime versions, external services, external symlink contents and
staged bytes differing from the working file are not covered. Populated
submodule directories are rejected rather than silently considered verified.
Snapshot comparison uses the current filesystem's executable bits; it is not
a portable reproducible-build attestation across operating systems.

Commands that regenerate tracked sources, update lockfiles or modify spec
inputs must finish those changes first and then rerun verification. New
untracked source after a run also invalidates the evidence.

## Trusted Signatures

Use an Ed25519 private key stored outside both the project and its spec
directory. Supply the corresponding trusted public key separately:

```sh
loom verify run --spec-dir specs/2026-10-26+change --signing-key /secure/private.pem -- npm test
loom verify check --receipt specs/2026-10-26+change/receipts/tests/<file>.json --public-key /secure/public.pem --require-trusted
```

Keys must be PEM encoded (PKCS8 private key and SPKI public key). On Windows,
use an absolute path such as `C:\secure\private.pem`. Key generation can use
Node's standard `generateKeyPairSync('ed25519')` with those encodings.

Authentication covers the receipt's canonical, recursively key-sorted JSON
body, excluding its root `signature`. It indirectly authenticates the log
through its hash. The verifier never trusts a public key embedded in the
receipt. Missing/incorrect keys, changed signed fields, changed logs and stale
code all fail trusted checking.

**Trust limitation:** placing a private key outside the checkout is only a
path guard. A developer agent with the same OS permissions can still read it.
For adversarial isolation, a separate account or CI boundary must protect both
the private key and the runner/verifier implementation. Do not expose signing
credentials to arbitrary test code. A signature authenticates its issuer's
record, not the safety of executed commands or the quality of their assertions.
The trusted public key and workflow policy must also be protected outside the
implementation agent's write authority.

## Pipeline Migration

Legacy Markdown evidence remains accepted by legacy steps. To opt a consumer
workflow into signed, current-snapshot evidence:

```yaml
- id: verification
  outputs: [verify-report.md]
  gate_verdict: verify-report.md
  runner_required: true
```

Configure `LOOM_RECEIPT_PUBLIC_KEY` in the trusted parent/CI environment with
the PEM public key **content**, not a file path. `runner_required` forces
receipt authentication even if `evidence_required` is omitted. Missing trust
configuration or `gate_verdict` fails closed. The receipt's stage must match
the pipeline stage. This option does not change the default templates.

Whenever a report declares `evidence-receipt`, its command, exit code, log
path/hash and snapshot hash must match the v2 receipt; the current snapshot is
always checked. Editing a Markdown PASS or relabeling its evidence cannot
override a failed receipt. Legacy reports do not gain v2 freshness or issuer
authentication merely by retaining their old fields.

The runner view alone is not a full feature acceptance report. Existing
`verification-artifacts` still requires its other requirement/traceability
artifacts and checks. Add genuine acceptance findings separately without
changing the runner-owned evidence fields.

## Delivery Scope

The execution increment adds snapshots, versioned evidence and an opt-in
trust gate. The subsequent [policy-gates.md](policy-gates.md) increment adds
opt-in reviewer/ownership/blocker validators and focused early configuration
validation. The subsequent [workflow-contracts.md](workflow-contracts.md)
increment adds opt-in ordered workflow contracts, adapter-declaration checks
and explicit fresh-run migration. These do not provide host runtime
attestation, semantic proof, or the later requirement-source and code-quality
profiles.
