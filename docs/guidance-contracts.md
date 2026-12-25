# Guidance And Entry Contracts

The default review framework has seven ordered dimensions. The source is
`config/review.schema.json`, validated with `config/review-contract.schema.json`.
The renderer supplies both summary tables and the full combined-reviewer
section. Do not maintain separate manual copies or a hard-coded dimension
count in generation code.

The seventh dimension is complexity/necessity. Its rule is actual production
need and multiple real business scenarios, not mechanically creating two
implementation classes. File I/O uses real temporary files in tests; public
contracts and necessary explanations replace forced per-function comments.
Database and browser checks are conditional on the real project.

## Persistent Entries

`templates/agents.md` is a short index capped at 80 lines. Initialization writes
the on-demand `templates/agent-workflow.md` to
`.loom/contexts/agent-workflow.md` for all selected roles. Codex/OpenCode/Claude
receive AGENTS.md; Claude imports that entry, while Cursor and Copilot receive
the same compact index in their native wrapper locations.

The package includes `templates/`, so installed initialization does not depend
on files that exist only in a source checkout. Existing entries and reference
customizations are preserved unless force is explicitly requested. An older
custom template set without the new guide falls back to the bundled guide;
it does not silently replace an existing consumer guide.

This repository itself does not initialize .loom. Initialization verification
uses isolated temporary consumer projects.

## Executable Checks

`npm run check:guidance` checks the actual canonical framework, generated
sections, shared-rule blocks, single-source implementer prompt variants
(`config/implementer-prompt.schema.json` → `implementer-prompt.md` redlines +
`implementer-prompt.concise.md` line budget and redline parity), template distribution declaration, short entry
budget and a bounded set of known contradictory claims. It is read-only,
reports `semantic_verification: not_performed`, and is included in `quality`
and therefore the CI quality job. Negative tests exercise real files and
subprocesses, not injected filesystem or generator substitutes.

Generation validates framework data and every target marker before writing.
Check mode never rewrites checked files. Incremental inputs include actual
untracked source bytes; extracted non-Git source trees use real directory
hashing rather than attempting to read a directory as a file.

## Capability And Policy Limits

An advertised tool name, adapter supportLevel, readOnlyHint, actor string or
local JSON does not prove a callable host operation or protected authority.
Use actual exposed tools, with real CLI/source fallback when unavailable.
The current index CLI delegates to CodeGraph only; other graph declarations
are not automatically implemented by that command.

Native compaction is an optional context optimization. After saving the stage
handoff, use the normal advance operation. On OpenCode, `loom_compact_closed_stage`
is an alternative advance operation that applies the same stage checks and then
requests native compaction when available. Continue from the resulting pipeline
state without waiting for a compaction event.

Model-routing tiers remain uncalibrated heuristics. Task/file counts alone do
not require isolated agents or establish cost/quality benefits. Default local
execution, genuine independent review and same-agent self-review are reported
separately.

The failure-signal guidance in `docs/failure-signals.md` does not itself create
an executable independent-probe gate. That gate, broader legacy type/format
adoption and M3 real-agent/host/human-maintenance evaluation remain work on
the complete roadmap. Deterministic text checks do not prove agent behavior.
