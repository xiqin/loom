# Requirement Intent And Original Sources

The opt-in requirements `schema_version: 2` extends the existing ledger. It
does not create `.loom`, automatically upgrade old ledgers or infer that a
matching quote proves a correct interpretation.

## Capture, Draft And Confirm

```sh
loom intent capture --spec-dir specs/change --source-file request.txt --id SRC-001 --source-version 1
loom intent draft --spec-dir specs/change
loom intent check --spec-dir specs/change --draft
loom intent check --spec-dir specs/change
loom intent impact --before specs/previous --spec-dir specs/change
```

`--cwd <root>` selects the consumer repository. Capture reads exact nonempty
UTF-8 bytes (up to 10 MiB), preserves line endings/BOM, and creates
`sources/SRC-001/v1.txt` exclusively. It refuses traversal/symlink output
paths, unsupported kinds, binary input and overwrites. Capture returns a
source descriptor for the ledger's `sources` array. It does not register
requirements, edit the ledger, approve anything, or authenticate the declared
origin. `--kind` supports `user-request`, `document`, `issue`, `repository`;
optional `--locator` preserves a declared external version/URL identifier.

Add the descriptor to `sources`, then link each requirement to the relevant
exact quotes. Do not reconstruct original input from a model summary.
Capturing a new version never replaces an earlier one.

Draft generation extracts REQ IDs from an existing spec and produces failing
requirements with proposed, unlinked intent. It is deliberately not ready for
implementation. `--draft` verifies schema, source hashes, safe paths, exact
quotes and declared decision record integrity, but reports unresolved
readiness separately. Ordinary check blocks on unresolved readiness. A legacy
ledger is not accepted as source-assured merely because it has REQ IDs.

## Ledger Fields

The normal requirement/behavior fields remain unchanged:

```json
{
  "schema_version": 2,
  "sources": [{
    "id": "SRC-001",
    "version": 1,
    "kind": "user-request",
    "artifact": "sources/SRC-001/v1.txt",
    "sha256": "the-actual-64-hex-capture-digest"
  }],
  "requirements": [{
    "id": "REQ-001",
    "status": "failing",
    "acceptance": ["Return the requested item without changing it."],
    "behaviors": [],
    "intent": {
      "origin": "explicit",
      "source_refs": [{"id": "SRC-001", "version": 1, "quote": "Show my existing item."}],
      "decision": {"status": "approved", "actor": "actual-requester", "reason": "Confirmed read-only scope and examples."},
      "examples": [{"kind": "positive", "given": "An existing item", "when": "Its owner reads it", "then": "Return its current value."}],
      "non_goals": ["Editing or deleting an item"],
      "invariants": ["Reading does not change stored values."],
      "assumptions": [],
      "questions": []
    }
  }]
}
```

The digest above is explanatory, not a valid fixture; use capture output.
Real behavior obligations still need their existing descriptions, acceptance
and test plans. This is not a second parallel requirements system.

`intent.origin` distinguishes `explicit` from `inferred`; inferred intent
needs a concrete `rationale`. Both require actual source references. Examples
use `positive`, `negative` or `boundary` with `given`/`when`/`then`; choose the
small set that exposes important business misunderstandings. Non-goals and
invariants are explicit arrays, allowed to be empty when none are known,
not invented to satisfy a word/count target.

Decisions are `proposed`, `approved`, `rejected`; a declared decision needs
`actor` and `reason`. Assumptions have stable `ASM-nnn` IDs, a description,
`critical` flag and `proposed`/`accepted`/`rejected` status. Decided assumptions
also need actor/reason. Questions have `Q-nnn`, description, critical flag and
`open`/`resolved`; resolved questions need actor/answer.

Readiness blocks active requirements with no approved decision, no source
references, no observable examples, no behavior/test-plan definitions, rejected assumptions, unaccepted critical
assumptions or open critical questions. Noncritical proposals/questions remain
visible warnings. A reference to an older version than the latest registered
version of the same source blocks until reviewed. Superseded requirements are
retained for history but cannot be selected for new implementation packets.
Every declared source is hash checked; quotes must occur verbatim. Source
metadata, assumption IDs and question IDs cannot silently duplicate.

An actor string is a declaration, not authentication. Store approved ledgers
and source files under real user/CI permissions when independent authority is
required. The deterministic checker cannot infer whether a question should
have been marked critical, whether a quote was interpreted correctly, or
whether the user actually approved a claim.

## Change Impact And Execution

`impact` compares schema-valid before/after ledgers and reports added, removed,
materially changed and source-dependent requirements needing reapproval.
Implementation-status-only changes do not request a new business decision;
supersession, acceptance, examples, invariants, assumptions and source changes
do. It does not authorize the changes or produce a semantic diff.

Source bytes participate in new snapshots even when `specs/` is Git ignored.
V2 approvals and handoffs fingerprint requirements and sources. Changes
invalidate corresponding evidence rather than silently retaining old
confirmation. The engine checks readiness before entering/leaving executing,
approving a gate, recovering into executing or building a v2-intent packet.
The optional `requirements-intent-ready` validator can require v2 provenance
at another workflow step. Legacy flows without intent retain legacy behavior;
they do not acquire source assurance.

## Frozen Implementation Packets

New packets use `schema_version: 2`. They preserve actual behavior acceptance,
mapped intent/invariants and input fingerprints. `owns` alone grants write
scope; `reads` is read-only context. Task frontmatter supplies argv commands:

```yaml
verification_commands:
  - command: node
    args: [--test, tests/read-item.test.js]
```

V2 intent requires explicit commands. Legacy tasks without declared commands
are labeled `requires-project-commands`, never assigned a guessed `npm test`.
No command is executed by packet generation. Source/input/payload hashes
provide integrity, not test success or semantic coverage.

Preview the current task's behavior, examples, invariants, and verification
expectations before implementation. After the expectations are agreed, freeze
them with the task inputs and verify the same packet when resuming:

```sh
loom intent packet --spec-dir specs/<name> --task T1
loom intent packet --spec-dir specs/<name> --task T1 --freeze
loom intent packet --spec-dir specs/<name> --task T1 --check
loom intent packet --spec-dir specs/<name> --task T1 --check-expectations
```

A behavior's optional `test_plan.regression_expected` lists existing behavior
that should keep working. Review it alongside the expected outcome for the change.

Packet checking (`--check`) rebuilds from current inputs and detects edited
payloads even if their self-hash was recomputed. `--check-expectations` verifies
the separate `expectations_sha256` digest (binding `tasks/Tn.md`, behavior
`acceptance`/`test_plan`, `intent`, sources and `traceability.json` `tasks`
mappings while ignoring execution-time updates to `traceability.json`
`tests`/`evidence` and behavior `status`), so reviewers and independent
acceptance testers can confirm that approved expectations did not drift during
implementation. Opt-in stage validator `frozen-expectations-pass` enforces this
check for all `medium` and `high` complexity tasks. An old unversioned packet requires explicit
regeneration. Freeze refuses existing files unless `--freeze --force` is
explicitly selected after approved expectations change. It refuses symlink
outputs and publishes through a temporary file. Packet operations leave the
active pipeline state intact.

An updated task file or traceability ledger can make the full packet stale even
when the approved expectations still match. Compare the preview with the frozen
packet before replacing it. Changes confined to execution evidence need no new
business decision. Changes to acceptance expectations follow the existing review
and approval process.

Legacy-run migration now preserves v2 source artifacts when present, resets
requirement statuses and intent decisions to proposed, and still does not
import old runtime approvals or PASS evidence. Unknown history is never
fabricated.
