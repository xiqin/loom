# Actual Host Smoke

`loom host-smoke` exercises a real installed Codex App Server without sending
a model turn. It is separate from benchmark model scores and from static
adapter declarations. No repository `.loom` initialization is needed.

```sh
loom host-smoke run --spec-dir specs/<name>
loom host-smoke run --spec-dir specs/<name> --codex-bin /absolute/path/to/codex
loom host-smoke check --spec-dir specs/<name> --run HOST-<recorded-id>
```

The runner creates a fresh evidence directory with its own `CODEX_HOME`,
configuration, workspace, sentinel and bounded transcripts. It does not copy
credentials or the user's host settings. Only OS command lookup/temp variables
are retained. The configured MCP server is the actual installed Loom CLI,
not a protocol mock.

## Observations

Each check has its own state: `observed`, `failed`, `unavailable` or
`not_observed`. Runtime inventory and an actual Loom capability-catalog call
are distinct from installation and configured-server registration.

The read-only probe first reads a dedicated sentinel using `command/exec`
with `sandboxPolicy.type = readOnly`. It then attempts to change that fixture
and inspects the bytes from the parent process, including after command errors
or timeouts. A changed sentinel is failed enforcement even if a policy label
claims read-only. A missing sandbox/setup is unavailable, not a pass.

Metadata recovery starts a non-inference session, names it, terminates the
owned process tree, and starts a second host process to resume the same
identity/name. This does not test task-history recovery, compaction or the
quality of subsequent coding. Those outcomes remain unassessed.

The controller never sends `turn/start`. Incoming command-approval requests
are declined, elicitation requests are declined, and unsupported server
requests return an error. No real approval flow or human consent is inferred
when no such workflow was actually exercised.

`run` deliberately returns nonzero for failed or incomplete capability
evidence. Current reports never declare complete host acceptance because
real approval and task-context recovery are not part of this probe.
`check` verifies schema and retained transcript/log hashes only. Its success
is explicitly `local-evidence-integrity`, with `host_capability_pass: false`.
It does not upgrade host capability results.

## Evidence And Limits

Raw stdout, normalized protocol traffic and stderr share a two-MiB cap per session. Requests have a
configurable bounded timeout and sessions have an overall time limit.
Owned process groups/trees are terminated on failure and after observations;
the report records whether process closure was confirmed.

Transcripts contain only this runner's known local requests and responses.
An explicitly selected host executable is still trusted local code. Local
files/hashes do not attest binary provenance, protect issuer authority, or
prove the absence of activity inside an arbitrary replacement executable.

The unit suite uses a clearly labeled real subprocess protocol fixture to
exercise wire failures and lifecycle behavior. Those results are never
reported as actual Codex/Agent observations. Genuine installed-host records
live separately under `specs/<name>/evidence/host-smoke/HOST-*/`.

Claude Code, VS Code and Cursor still require their own live
discovery/approval/recovery/permission adapters and observations. OpenCode has
the opt-in installed-package developer check described below, not a production
`loom host-smoke` adapter or complete host acceptance. A version command does
not establish parity. Default host configurations and Windows
sandbox accounts are never repaired or provisioned by this command.

## Version-Specific Finding

On October 27, 2026, isolated Codex CLI 0.137.0 on this Windows host discovered
and called Loom and recovered named metadata after process termination.
Its readOnly-labeled standalone command changed the fixture sentinel, so the
native read-only check was recorded as failed. This observation applies to
that isolated invocation, not to every Codex installation or sandbox mode.
The current spec retains exact reports and logs; do not replace the failure
with a configuration-label assertion.

Official references fetched on October 27, 2026:

```text
https://developers.openai.com/codex/app-server
https://developers.openai.com/codex/config-advanced/
https://docs.docker.com/engine/containers/run/
```

The installed CLI's generated schema is checked before protocol use because
current online examples and installed experimental fields can differ.

## OpenCode Installed-Package Check

The Windows-only opt-in developer harness is
`tests/acceptance/opencode-live.mjs`. It accepts an installed OpenCode executable
and a prepared fixture directory containing `preflight.json` with explicit
home/workspace/package paths. Version-specific reproduction and raw observations
are in `specs/2026-10-27+m3-opencode-compatibility`.

OpenCode 2.1.1 resolves local plugin directories through `server`/`index` paths.
The package now publishes `server.js`, a re-export of the existing `plugin.mjs`,
while retaining its main and previously open deep imports. This also provides
the named-package server path without adding an exports map.

The live check keeps one owned loopback server running, uses an ephemeral local
password, and waits for actual active plugin/connected MCP states. Empty
one-shot API lists and pending resources are not discovery success. It checks
the fixture's Loom skill paths and MCP-provided command names, and terminates
only its owned process tree. Complete JSON observations stay on disk; console
output is compact and the generated password is redacted.

Local packed-package references and explicit Node/CLI paths replace registry
resolution and global command lookup for this observation. Provider use is
denied and no inference action is sent. Separate private-process create/get
observations prove only named session metadata recovery with zero token usage.
The host's compatibility scanner can still visit the actual legacy skill root,
so fresh configuration/state does not establish protected read isolation.
Actual approval, native denied-write enforcement, tool execution and task
context recovery remain unassessed.

### Optional Native Permission Protocol

Pass `--permissions` only with a fresh fixture that explicitly declares
`permission_probe: true` and known allow/deny/ask rules. Undeclared permission
fixtures are rejected before the host starts. Without this flag the existing
discovery checks do not request permissions or create test sessions.

The actual installed-host sequence creates labeled non-inference sessions,
observes read/allow and edit/deny decisions, then exercises an ask request with
automated once/reject replies. It verifies wrong-session reply rejection,
pending state removal, a fresh ask after once and unchanged saved grants.
Raw HTTP responses are retained; missing/unsupported/error states cannot pass.
HTTP byte/count/time and owned-process cleanup waits are bounded.

This is a native decision/client-reply observation, not actual human consent.
No business operation or coding tool is requested. A deny decision alone is
not denied-write enforcement, an OS sandbox or protected issuer authority.
Current local reports live in `specs/2026-10-27+m3-opencode-permissions`.

### Native Tool Control

The Windows-only `tests/acceptance/opencode-tools.mjs` accepts an installed
OpenCode executable, the actual local Loom package and an existing evidence
parent directory. It creates fresh private state and runs the installed
host's built-in tools against explicit fixture files.

An ephemeral loopback HTTP provider returns fixed, labeled read/write calls;
all other providers are denied. This replaces only the external model boundary,
not native tool dispatch, permissions or filesystem operations. The runner
requires native tool events, a real read marker, a denied-write error with
unchanged sentinel bytes, and an allowed-write positive control with exact
bytes. Missing events, unsupported wire shapes, CLI errors and failed cleanup
remain nonzero outcomes. There are no automatic retries.

OpenCode 2.1.1 on this Windows host has produced these actual native fixture
effects with the scripted provider control. The initial stdin wait was fixed
by closing stdin; another exploratory run had a private-service transport
error and remains retained as a failed observation. Later successful controls
do not establish repeat stability or explain that transient error.

Current source-bound records live in
`specs/2026-10-27+m3-opencode-tool-control`. Synthetic provider token/cost fields
are control data, not measured LLM usage or real model scores. This is not a
production `loom host-smoke` adapter, human approval, protected OS isolation,
task-context recovery or complete host acceptance. Legacy skill discovery can
still visit the real compatibility root outside the fixture.
