# Benchmark Maintenance Review

This workflow delivers frozen code for sampled external review and captures
actual follow-up modifications. It does not generate human judgments or
upgrade local declarations into independently authenticated acceptance.
Machine benchmark comparisons and routing policy are unchanged.

## Prepare Delivery

Select explicit, actually graded benchmark runs:

```sh
loom benchmark-review prepare --spec-dir specs/<review> --source-spec-dir specs/<runs> --runs RUN-<first> RUN-<second>
loom benchmark-review check --spec-dir specs/<review> --pack REVIEW-<id>
loom benchmark-review report --spec-dir specs/<review> --pack REVIEW-<id>
```

Preparation validates current prepared/grade/source evidence and freezes a
randomized case order. Each opaque case includes original request, acceptance,
non-goals, public examples, initial/candidate source and an actual Git diff.
Private oracle cases, workflow prompts, variant/model labels and origin
mapping are not part of the reviewer directory.

Distribute only the returned reviewer directory. Its sibling `binding.json`
retains source/control provenance for the operator. Ordinary local directories
do not protect this mapping against the same OS principal. Code content is not
scrubbed and may identify its origin. Report any such exposure.
This is presentation-metadata blinding, not protected blind evaluation.

Unexecuted candidates remain calibration samples. A declared Agent execution
is still not an authenticated provider result. Neither kind becomes a genuine
model/human observation merely because it appears in a package.
Held-out selection requires explicit `--include-holdout`, which is not an
authorization or isolation boundary.

Snapshots must be bounded UTF-8 text. Initial harness bytes must still be
available and intact. Changed source, grade, rubric, implementation or delivery
bytes invalidate the current package view rather than silently using stale
evidence. The original records are not overwritten.

## Review And Follow-Up

```sh
loom benchmark-review start --spec-dir specs/<review> --pack REVIEW-<id> --case CASE-<id>
loom benchmark-review submit --spec-dir specs/<review> --pack REVIEW-<id> --session MAINT-<id> --response <project-relative-response.json> --execute
loom benchmark-review check --spec-dir specs/<review> --pack REVIEW-<id> --session MAINT-<id>
```

`start` creates a separate maintenance workspace and editable `response.json`;
their paths are returned by the command. The delivery's response template
remains frozen. No timer is started on behalf of an absent reviewer.
Session timestamps measure wall elapsed only, not active effort.

The reviewer explains the current behavior, identifies the next modification
point and describes failure/recovery consequences. The six maintenance axes
are naming, responsibility, control flow, abstraction necessity, error
recovery and test readability. These are maintenance subdimensions, not a
replacement for the project's seven-dimension general code-review contract.

Each numeric rating needs a reason and exact candidate path/line/quote.
Unknown or non-applicable ratings remain null with an explicit reason;
they are never imputed as zero. The separate rubric anchors 1-5 but defines
no automatic passing threshold. Reviewer alias, origin, blinding exposure
and reported minutes/iterations/corrections remain external declarations.

After performing the stated follow-up, add `tests/followup.test.mjs`.
Only original writable source paths and that new regression may change.
Original smoke/regression tests and harness remain unchanged.
Clarification samples can be packaged for review, but executable maintenance
requires separately resolved business policy/code scope; the tool will not
invent it.

Submission requires a non-draft response with a concrete follow-up scope and
acceptance points, actual source changes and the new persistent regression.
`--execute` explicitly authorizes the Node test subprocess. It runs with the
caller's local OS/environment permissions, not an implicit sandbox.
Use an externally protected execution environment for untrusted code.
The known native read-only finding in host-smoke.md is not waived here.

Actual commands, outputs, hashes, source changes and timestamps are recorded.
Failures/timeouts stay failed/unavailable; input mutation during execution
cannot become successful current evidence. Attempts are immutable; start a
new session instead of overwriting one. An interrupted attempt is unavailable,
not a new untouched pending session.

## Interpretation

Passing supplied tests does not prove those assertions cover the new business
acceptance. The result explicitly retains
`follow_up_acceptance: not_semantically_verified`.
Local integrity checks verify bindings/references/execution, not the truth or
adequacy of a review. Local writable evidence is not protected attestation.

Imported assessments remain `unverified-external-submission`.
`human_verified` is false, authenticated-human counts stay zero and human
score/active-effort aggregates remain null. A JSON origin declaration or
another model's praise cannot fill these fields. Genuine independent reviewer
work and applicable protected authority/calibration are still required for
the original M3 outcome. No model route is automatically recommended.

The test suite uses explicitly labeled unverified submission fixtures and real
files/Git/Node subprocesses. These are implementation regressions, never human
ratings, reviewer effort measurements or actual Agent comparisons.
