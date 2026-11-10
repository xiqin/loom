# Independent Failure Signals

Default delivery order remains implement, refactor, persistent public-boundary
behavior tests, then verify. The writing order of test code is not correctness
evidence. A reproducible bug/invariant observation may precede implementation
without requiring a test-first production design.

## Required Observations

For a bug or critical invariant, preserve:

1. Approved intent, an original reproducer or a pre-existing invariant defining
   expected behavior independently of the proposed implementation.
2. Exact probe inputs/argv, relevant baseline revision or snapshot, environment
   preconditions and actual baseline observation.
3. The unchanged expectation applied to the current implementation, actual
   execution result and persistent public-boundary regression coverage.
4. Logs, hashes and receipts identifying which code and inputs were exercised.

A CLI reproducer, HTTP request, captured trace, property/invariant probe or
existing test can provide the signal. A missing dependency, import/parse error,
timeout, unavailable network or command-launch error is a setup/external
problem, not proof that the target behavior was reproduced.

For a newly introduced invariant with no historical bug, use approved intent
and an independent observable/property check; distinguish baseline evidence
from controlled counterexamples or mutation probes. Do not fabricate a red
baseline that never existed. Unobservable or unavailable checks remain
explicitly unverified, not PASS.

## Independence And Authority

Derive the oracle from approved inputs or a real external reproducer, not by
copying the new implementation's output into expected values. Changing the
oracle during repair requires an explained requirement decision; it is not
routine test repair.

Different role names do not create independence. Writable local source,
receipts, actor declarations and self-selected keys do not create protected
issuer authority. A protected CI/verifier and input/oracle permissions are
needed when defending against deliberate modification.

Machine execution can check identical probe bytes, actual commands and
version binding. It cannot infer that an arbitrary failing exit is the
specific bug, that a passing test is semantically sufficient, or that a
declared origin was genuinely independent.

## Current Adoption

Active debugging, implementation, task and test-report guidance share the same
generated rule. `check:guidance` checks prose consistency, not execution.
The separate executable contract below is opt-in. Real-agent effectiveness
and human calibration remain M3 work.

## Executable Contract

No project initialization is needed for standalone use. Keep the manifest in
`specs/<name>/sources/failure-signals.json`; all source bytes, including the
probe and its input files, are bound by the existing code snapshot. Its
`source_refs` must occur in the approved v2 intent for its active behavior.
Source-reference matching is mechanical, not proof of semantic independence.

```json
{
  "schema_version": 1,
  "signals": [{
    "id": "SIG-001",
    "behavior_id": "REQ-001-B01",
    "mode": "invariant",
    "source_refs": [{"id": "SRC-001", "version": 1}],
    "probe_file": "sources/probes/public-value.mjs",
    "args": [],
    "expected": {"published": 1},
    "timeout_ms": 30000
  }],
  "regression": {
    "command": "node",
    "args": ["--test", "tests/public-value.test.mjs"],
    "files": [{"path": "tests/public-value.test.mjs", "sha256": "<actual file SHA-256>"}]
  }
}
```

The Node probe runs in the target worktree cwd. Resolve production imports
from `process.cwd()`, not from the probe's directory. The same absolute probe
path and declared args are used in both worktrees. Print exactly one line:

```text
LOOM_OBSERVATION {"protocol":"loom-observation-v1","status":"observed","value":{"published":1}}
```

Use `status:"unavailable"` plus a nonempty `reason` instead of `value` when
preconditions cannot be met. A probe must exit zero even when it observes the
bug; the runner, not an assertion exit, compares the observation with
`expected`. Nonzero exit, import error, timeout, output truncation, malformed
or repeated observation and snapshot drift are unavailable/invalid evidence.
The actual regression command separately must pass.

For `mode:"bugfix"`, also supply `baseline` containing an absolute
`project_root` and its actual `snapshot_sha256` from
`loom failure-signals snapshot --cwd <baseline-root>`. The root must be a
separate existing Git worktree. This command does not create or reset one.
Baseline observation must differ from the unchanged expectation; current
observation must match. `mode:"invariant"` forbids baseline evidence rather
than fabricating a historical failure. Controlled counterexamples and
mutation probes are not represented as historical baselines.

```sh
loom failure-signals inspect --spec-dir specs/<name>
loom failure-signals run --spec-dir specs/<name>
loom failure-signals check --spec-dir specs/<name> --behavior REQ-001-B01
loom failure-signals run --spec-dir specs/<name> --signing-key /secure/private.pem
loom failure-signals check --spec-dir specs/<name> --require-trusted --public-key /secure/public.pem
```

Inspect is read-only. Run executes explicitly declared code with current OS
permissions, not in a security sandbox. Use disposable baseline worktrees;
probes must not write source or produce irreversible side effects. Outputs
are retained as real v2 execution receipts/logs and
`failure-signal-report.json`. Current evidence checks re-read the manifest,
regression hashes, observations, logs and available matching command history.
An older success cannot hide a newer matching execution or timestamp tie.

The baseline must remain available and unchanged for revalidation. The shared
runner binds spec inputs for both worktrees. If the same spec has a quality
binding whose project files differ in the baseline, that run is unavailable;
it is not silently exempted from the binding. Use a dedicated probe spec with
the required source/intent inputs when evaluating such an older baseline.
External services, environment variables, installed dependencies and the
runtime binary are not made hermetic merely by recording argv and Git bytes.

## Strict Gate

Existing consumer workflows may opt in:

```yaml
- id: verification
  validators: [failure-signals-pass]
  required_failure_signals: [REQ-001-B01]
```

The explicit behavior list must be nonempty and unique; a declaration without
the validator is rejected. Every required behavior needs at least one
executed observation plus the actual passing persistent regression. Set
`LOOM_RECEIPT_PUBLIC_KEY` to separately trusted Ed25519 public key PEM content.
The gate requires authentic current executions; unsigned local candidates
cannot satisfy it. Human approval does not bypass the validator. No existing
consumer workflow is silently opted in.

This gate validates recorded observations against declared expectations.
It cannot prove oracle adequacy, actual review independence, genuine human
maintainability or protected append-only history. Protect manifests, probes,
workflow, keys and verifier with an external authority when those guarantees
matter. Deleting newer records can expose older available history; same-OS
signatures alone do not prevent that attack.
