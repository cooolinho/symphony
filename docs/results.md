# Result contracts

Every agent stage of the multi-agent pipeline reports a typed, validated and versioned result instead of free text.
Symphony renders it as an issue comment and reads it back from a hidden marker, so later stages, round limits and the
dashboard work from structured data. The contracts live in `src/workflow/results.ts`; agents report through the
[`report_result` tool](#the-report_result-tool) (`src/orchestrator/result-tool.ts`).

## Envelope

| Field | Set by | Content |
|---|---|---|
| `schema` | Symphony | `symphony.result/v1` |
| `kind` | Symphony | the stage kind (see below) |
| `verdict` | agent | one of the kind's verdicts, required |
| `summary` | agent | 1–4000 characters of Markdown, required |
| `blockers[]` | agent | `{description, needs: human\|info\|access\|infra}` |
| `follow_ups[]` | agent | work worth a separate issue |
| `omitted_findings` | Symphony | findings dropped to respect the size cap |
| `omitted_refuted` | Symphony | `refuted[]` entries dropped to respect the size cap |

Only `verdict` and `summary` are required; every other field is optional, lists default to `[]`. Unknown fields are
reported to the agent instead of being dropped silently.

## Kinds

| Kind | Verdicts | Fields |
|---|---|---|
| `analysis` | `ready`, `needs_info` | `type`, `complexity` (S/M/L/XL), `components[]`, `acceptance_criteria[]`, `added_criteria[]` (criteria Symphony appends to the issue body, see [Acceptance criteria](#acceptance-criteria)), `risks {security, data_migration, breaking_change}`, `docs_needed`, `open_questions[]`, `plan[]`, `refactoring_goals[]` (refactor issues: what the refactoring has to achieve) |
| `design` | `ready`, `split`, `blocked` | `options[]`, `decision`, `components[]`, `interfaces[]`, `migrations[]`, `compatibility`, `work_packages[]` (optional; with `split` at least two), `plan[]` (implementation steps in order, each with its files), `tests[]` (one test per acceptance criterion) |
| `implementation` | `done`, `blocked` | `changed_files[]`, `tests_added[]`, `notes`, `plan_deviations[]`, `screenshots_problem` (a UI change without screenshots: the failed step and its error message) |
| `test` | `passed`, `failed`, `blocked` | `cases[] {criterion, test, status: passed\|failed\|skipped, red_at_base?: {command, output?}, existing?}`, `commands[]`, `uncovered_criteria[]`, `mutation_score` (0–100), `mutation_command`, `mutation_problem` (see [Test evidence at L/XL](#test-evidence-at-lxl)) |
| `review` | `approved`, `changes_needed`, `blocked` | `findings[] {severity: blocker\|major\|minor\|nit, category?, file, line, problem, fix, verification?: {status: confirmed\|refuted, evidence}}` (`category`: kebab-case slug of at most 40 characters for the pattern of the problem, required by the role prompts for blocker and major findings; see [brain.md](brain.md#review-lessons)), `lessons[]` (vault paths of the lessons for the recurring categories), `refuted[]` (candidates the verification refuted: a finding with a refuted `verification`; see [Verified findings at L/XL](#verified-findings-at-lxl)), `checked[]`, `criteria[] {criterion, status: met\|unmet\|manual, evidence?, reason?}` (see [Acceptance criteria](#acceptance-criteria)), `confirmed_goals[]` (refactor issues: the analysis's refactoring goals the review confirms) |
| `security` | `passed`, `issues_found`, `blocked` | `findings[]`, `refuted[]` and `lessons[]` (as in `review`); at L/XL with the refutation panel `verification.votes[] {lens: reachability\|impact\|defenses, verdict: confirmed\|refuted, evidence}` (see [Security panel at L/XL](#security-panel-at-lxl)) |
| `docs` | `done`, `not_needed`, `blocked` | `files[]` |
| `skipped`, `reset` | same as the kind | internal, recorded by Symphony without agent input (`skipped`: a stage passed [without a session](configuration.md#skipping-stages-without-a-session)) |

## Acceptance criteria

The checkboxes in the issue body show which acceptance criteria are proven. The criteria are:

- every `- [ ]` line under a heading of `pipeline.criteria_headings` (default `Acceptance criteria` and
  `Akzeptanzkriterien`; any level, up to the next heading of the same or a higher level). Task lists elsewhere, in code
  blocks or in HTML comments do not count;
- the lines of the block Symphony appends, between `<!-- symphony:criteria:start -->` and
  `<!-- symphony:criteria:end -->`.

An issue without any of these uses the analysis's `acceptance_criteria`. This list is in the prompts of the test engineer
and the reviewer and in the context of the session's subagents.

1. **Analysis** (`ready` only): Symphony writes `added_criteria` into its block, without those the body already states as
   checkboxes. A later analysis replaces the block; a line that stays keeps its tick. An issue without any criteria
   checkbox gets the block with `acceptance_criteria` when `added_criteria` is empty.
2. **Review**: `criteria` holds one entry per criterion, copied word for word (case and spacing do not matter).
   `report_result` refuses the result with `invalid_result` when one is missing, unknown or listed twice (not for
   `blocked`), when `met` has no `evidence` or `manual` no `reason`, and when `approved` leaves one `unmet`.
3. **Ticks**, after the result comment is posted and before the issue moves (a move may merge and close it):

| Status | Box | Note behind the criterion |
|---|---|---|
| `met` | ticked | `✅ R<round> · Beleg: <evidence> · Review` (link to the result comment) |
| `unmet` | unticked | `❌ R<round> · <reason> · Review` |
| `manual` | left to the human; only a tick Symphony set itself is removed | `👤 manuell prüfen R<round> · <reason> · Review` |

Every review round judges afresh, so a box can lose its tick again. The note follows a `<!-- symphony:ac -->` comment,
which separates it from the criterion's text; it is cut to 120 characters and holds no HTML or notifying @mention. The
first review of an issue that has no checkbox at all (analysed before this feature) adds them in the block. When the body
cannot be written (permissions, GitHub's 65,536 character limit), the result is recorded and the issue moves with a
warning. `pipeline.tick_criteria: false` leaves every issue body alone; the rules of step 2 stay.

## Labels from the analysis

When an `analysis` result is recorded, `report_result` sets the issue's `Type:` and `Complexity:` labels from the
result's `type` and `complexity`, right before it moves the issue (so the next stage, its workflow profile and its model
see them):

- Only a family the issue has no label of is filled in. A human's `Type:` or `Complexity:` label is never overwritten, an
  alias such as `bug`, `enhancement`, `feature` or `refactoring` counts as a type label, and so do labels that are
  unusable (an unknown value, conflicting values): such an issue is left alone.
- The reported `type` maps to `Type: bugfix`, `Type: feature` or `Type: refactor` (the aliases `bug`, `enhancement` and
  `refactoring` included, case-insensitive). Any other value (`docs`, `chore`) adds no `Type:` label. `complexity` is
  `S`, `M`, `L` or `XL`.
- Both verdicts apply it (`needs_info` too, when the fields are given). The labels are created in the repository when
  it lacks them. The labels it added show in the tool's `labels.added`. A failure to add them is a warning; the result
  and the move stand.

## Consistency rules

- `blocked` needs at least one blocker.
- `approved` (review) and `passed` (security) allow no `blocker` or `major` findings; `changes_needed` and
  `issues_found` need at least one finding.
- A `review` judges every [acceptance criterion](#acceptance-criteria) in `criteria`; `approved` allows no `unmet` one.
- `failed` (test) needs a case with status `failed`; `passed` allows none.
- `mutation_score` (test) needs `mutation_command`, the `pest --mutate --covered-only` call.
- A `passed` or `failed` test result of an **L/XL issue that is not a refactor** needs `red_at_base` for every new case
  (see [Test evidence at L/XL](#test-evidence-at-lxl)).
- A `review` or `security` result of an **L/XL issue** needs a confirmed `verification` for every entry of `findings`
  (see [Verified findings at L/XL](#verified-findings-at-lxl)).
- `needs_info` (analysis) needs at least one open question.
- `approved` (review) of a **refactor issue whose analysis has `refactoring_goals`** needs every goal in
  `confirmed_goals`, compared trimmed and case-insensitive (the reviewer copies each goal verbatim); the message lists
  the missing goals and nothing is recorded. The goals come from the newest analysis since the last reset, the issue's
  type from its `Type:` labels (not the analysis of the same report). The rule does not apply to other issue types, to
  refactors without goals, or to `changes_needed` and `blocked` reviews. Both fields are optional, so results stored
  before they existed still read. The analysis's goals are available to later stages as `results.analysis.refactoring_goals`.
- `ready` (design) needs a `decision`, at least one entry in `components` and at least one in `interfaces`, so a design cannot
  stay generic. The comment renders the decision, the components and the interfaces; the developer's prompt gets them as
  `results.design`.
- `split` (design, see [Work packages](#work-packages)) needs the same as `ready` and at least two `work_packages`.

`parseResult(kind, input, context?)` checks the schema, these rules and the size, and returns every problem in one
message the agent can act on, e.g. ``- `findings[0].severity`: Invalid option: expected one of "blocker"|"major"|"minor"|"nit"``.
The `report_result` tool passes the `context` of the session (the issue's complexity, whether it is a sub-issue, the
role's `max_sub_issues`), so the rules about the issue apply only there; a result read back from its marker is not
checked against the issue again.

### Work packages

A `split` design hands an issue of complexity `XL` to sub-issues instead of one developer
([Work packages (`split`)](configuration.md#work-packages-split)). Besides the rules above, `report_result` refuses it
with `invalid_result` when:

- the issue's `Complexity:` label is not `XL` (or it has none): report `ready`;
- the issue is a sub-issue itself (it has a parent): a work package is never split again;
- the role has no `max_sub_issues`, or there are more `work_packages` than it allows;
- the issue has fewer sub-issues than `work_packages` when the tool is called (read fresh from the tracker, so the
  sub-issues the agent filed in the same turn count).

The comment shows the verdict as `🧩 Design: split` and lists the packages under **Work packages**, numbered in
implementation order. Its `head_sha` (see [Meta](#meta)) is the commit the integration review and the security check
measure the merged packages from.

A role that reports a `design` gets `create_sub_issue` only on an issue it may split (`XL`, not a sub-issue): on any
other issue the tool is not offered, so a `ready` design cannot come with sub-issues of its own.

## Meta

Symphony adds facts the agent never sets: `role`, `run`, `round`, `profile`, `workflow_hash`, `head_sha`, `checks`
(summary of the entry check: result, exit code, duration, commit), `target` (the column the stage hands over to) and
`created_at`.

## Comment and marker

`renderResultComment(result, meta)` returns the Markdown section (`renderResultMarkdown`) followed by the marker
(`encodeMarker`):

```
<!-- symphony:result:v1 <base64url(JSON of the result plus meta)> -->
```

- Base64url contains no `>`, so values such as `-->` cannot end the marker early. Agent text in the Markdown section
  cannot open an HTML comment (`<!--` is escaped), so it can neither hide the rest of the comment nor fake a marker.
- `decodeMarker(text)` reads the last marker of a comment and returns `{result, meta}`, or `null` when there is none or
  it is damaged (bad base64, bad JSON, unknown schema version, invalid fields). It never throws.
- Size cap: the comment stays below 60,000 characters (GitHub allows 65,536). Above it, `refuted[]` is dropped first
  (counted in `omitted_refuted`), then the least severe findings and counted in `omitted_findings`; the Markdown notes the omission. A result that does not fit even
  without findings is rejected (`result_too_large`).

## The `report_result` tool

Claude Code parses the tool input as JSON before the tool runs; a call with broken JSON (a Markdown list instead of a JSON
array in a list field such as `files` - 16 of 18 cases, all haiku in the docs role -, an unescaped quote or backslash, raw
control character) is rejected as `InputValidationError` and never reaches Symphony. To keep that rare, the tool
description and every role prompt with a result step carry `JSON_ARGUMENT_HINT` (escape, `/` in paths, regexes in words,
short summary, details in the array fields; list fields are JSON arrays, never bullet lines).

A role with [`result`](configuration.md#result-driven-transitions) hands off with the tracker tool `report_result`
(`mcp__tracker__report_result`) instead of `set_status`: such a role never gets `set_status` (`toolsForRole`), so a
stage cannot end just because the agent moves the issue. The tool is built per session; its input is the kind's agent
fields (`verdict`, `summary`, the common and the kind-specific fields above). The worker builds it at session start,
after reading the issue's persisted results (`readResults`, `buildStageHistory`): the round counters come from that
history, and the same history fills the prompt variables `results`, `round` and `result_required` (see
[Prompt template](configuration.md#prompt-template)). Roles without `result` get neither the tool nor the read. If the
read fails, the run ends as `failed` with the code `results_read_error` and is retried like any failed run; no session
starts without the history.

If the newest marker handed the issue to a column that is not active (a round limit or Blocked) but the issue now sits
in an active column, a human moved it back. The session start then posts a `reset` marker (role `symphony`), removes
`pipeline.limit_label` and rebuilds the history, so the round counters start at 1. Nothing else writes a `reset`.
A result whose move to such a column never happened looks the same, but the column has not changed since the result
was posted: that is an [interrupted transition](#interrupted-transitions), and no `reset` is written for it.

A call runs these steps, one call at a time:

1. **Validate** the input (`parseResult`). An invalid result returns `invalid_result` with every problem; nothing runs.
2. **Route.** The target column is computed from the verdict, the profile and the round counters of the history
   loaded at session start (`resolveTransition`, see
   [Result-driven transitions](configuration.md#result-driven-transitions)). A configuration that cannot route the
   verdict returns `transition_error`. For a reviewer's `approved`, the tool first decides whether the issue needs the
   [security review](configuration.md#the-security-auditor) (a `security` label, `risks.security` in the latest
   analysis, or a changed file matching `pipeline.security_paths`, looked up with git before the guard runs): if it does,
   the target is the `Security review` column instead of `In review`; if the changed files cannot be determined, it is
   needed to be safe. The answer's `reason` says which trigger decided. A `security` result is the audit's verdict:
   `passed` leads to `In review`, `issues_found` to the developer (counted by `pipeline.max_security_rounds`).
3. **Guard.** For a role with `result: test`, the [path rule](#path-rule-of-the-test-engineer) comes first. The
   target passes the [transition guard](configuration.md#transition-guard) like a `set_status` call:
   `may_move_to`, then the column's entry check. `check_failed`, `check_timeout` and `check_error` return the guard's
   message (naming `report_result`) and write nothing, so a failed check never counts as a round and the agent can
   fix the problem and report again in the same session. On `check_error` the agent is told to comment and end its
   turn instead of moving the issue to `Blocked`, which it cannot.
   **`on_check_failed`:** a `check_failed` for a `read_only` role or the docs role that sets [`on_check_failed`](configuration.md#roles)
   (it cannot fix the code, so repeating the report is pointless) does not stop the call: the guard checks the
   `on_check_failed` column instead (`may_move_to`, that column's entry check), and the result is recorded with the
   agent's verdict, a note with the failed check's output appended to the summary, `checks` of the failed check and
   `target` of the fallback column. The result then carries `check_failed_for` (the column whose check failed; it is
   also in the marker's meta, optional, so older markers still read) and the round limit label is neither added nor
   removed. These hand-offs are counted per issue (across rounds and roles, back to the last `reset`):
   the one that reaches `pipeline.max_check_failures` (default 3) goes to `on_round_limit` (else the blocked column)
   instead of `on_check_failed`, gets `pipeline.limit_label`, and the note in its summary names the checks that failed
   repeatedly. If the fallback is the column that failed, or its own check fails,
   the agent gets the denial as before. `check_timeout` and `check_error` never redirect. A session whose newest entry
   check timed out ends after the turn without a reminder: a timeout is a runtime limit, not a missing result.
4. **Confirm the column.** Right before writing, the tool re-reads the issue. If it has left the role's columns (a
   human moved it while the agent worked or the check ran), it returns `issue_moved` and writes nothing, so a result
   never moves an issue back; if the read fails, it returns `tracker_error` and the agent may report again.
5. **Comment.** The result comment (Markdown and marker) is posted. Its meta records the role, the run, the round, the
   profile, the workflow hash, the workspace commit, the entry check that cleared the move (`checks`; a pass reused
   from the check cache keeps the record of the check that ran; `null` when the column has no check) and the target.
   A failed post returns `comment_failed`; nothing is recorded.
6. **Move** the issue to the target with the adapter's `setStatus`, including [auto-merge](adapters/github-project.md#auto-merge)
   (the result then carries `auto_merge`, as with `set_status`). If the move fails after the comment, the call returns
   `status_failed`: the result stands (its marker keeps the `target`), the labels stay as they are, the agent ends its
   turn and the issue stays in its column for now; the next dispatch completes the move without a session (see
   [Interrupted transitions](#interrupted-transitions)).
7. **Labels.** After the move, at the round limit `pipeline.limit_label` is added (the default `needs-human` is created when the
   repository lacks it); every other result removes it when the issue carries it. Label failures and a missing custom
   label are returned as `warnings`; the result and the move stand.

The success result is `{kind, verdict, target, status, previous_status, round, reason, checks, comment_url, labels?,
auto_merge?, warnings?, note: "Result recorded — end your turn now."}`.

**One result per run.** Once the comment is posted, every further call of the run, with any input, returns the stored
outcome (`already_recorded: true` on success) without running the checks or touching the tracker, and the run ends
after the turn that recorded the result; when the move led to another column of the same role, its stage starts in a
new session. The tool writes only
after the guard allowed exactly the computed target; called without the guard's approval it refuses (`tool_error`).

## Lessons for recurring findings

A `review` or `security` result whose `blocker` or `major` findings have a recurring `category` (again in this issue, or in
`brain.review_lessons.min_issues` issues of the repository within `window_days`; see [brain.md](brain.md#review-lessons))
needs a lesson: the result names its vault path in `lessons`, or the session wrote or appended to a note with
`brain_write` or `brain_append`. Otherwise the first call is refused with `invalid_result`, listing the recurring
categories with their issues and existing lessons; nothing is recorded. The second call is accepted: its summary gets the
note "Lesson missing" and the log a `lesson_missing` warning. The verdict `blocked` is not checked, and the rule only
applies to sessions with `brain: write` while `brain.review_lessons.enabled` is on.

## Screenshots for UI changes

A developer's `implementation` result with the verdict `done` is refused with `invalid_result` when all three hold:

1. The branch changes a file that matches `pipeline.ui_paths` (compared with the base branch, as for the documentation stage).
2. The project asks for screenshots: `pipeline.require_screenshots` is `always`, or `auto` (the default) and `AGENTS.md` or
   `CLAUDE.md` in the workspace root, or the issue title or description, mention "screenshot". `never` turns the rule off.
3. No changed file matches `pipeline.screenshot_paths`, and the result has no `screenshots_problem`.

The message lists the UI files and tells the developer what to do: build the frontend, start the app from the workspace,
run `symphony-screenshot`, check and commit the image, embed it in the pull request description, and report again. If a
step really fails, the developer reports again with `screenshots_problem`: the step and its exact error message; the
result is then accepted and the reviewer sees the field. The verdict `blocked` is not checked. If git cannot list the
changed files, the call fails with `tool_error` and nothing is recorded. Whether the screenshot fits the change is still
the reviewer's call.

## Verified findings at L/XL

Decision D1 (option B, [subagents concept](concepts/subagents.md#d1-deterministic-orchestration-step-or-optional-subagent)):
a finding of a `review` or `security` result carries `verification: {status: confirmed|refuted, evidence}` (`evidence`:
1–1000 characters, the file:line the check looked at). The field is optional in the schema, so results stored before it
existed still read.

- **L/XL issues** (the `Complexity:` label, refactors included): `report_result` refuses with `invalid_result` a result
  whose `findings[i]` has no `verification` or a refuted one. The message names the entry (index, file:line, shortened
  problem) and says what is missing; a refuted candidate goes to `refuted[]`. A `blocked` result is never refused, and
  nothing is recorded for a refused one.
- **`refuted[]`**: candidates the verification refuted, shaped like findings with a required `verification` of status
  `refuted`. They are not posted and do not count for the verdict rules; the marker keeps them as data.
- **S/M issues**, issues without a `Complexity:` label and results read back from a marker are never refused;
  `verification` stays optional. A finding reported there with status `refuted` is moved to `refuted[]`.
- **Comment**: only `findings` are listed (with a `Verified:` line when they carry a verification), plus a note with the
  number of refuted candidates.
- **Metrics**: the `stage_result` history line carries `findings_confirmed` (findings with status confirmed) and
  `findings_refuted` (`refuted[]` plus refuted findings) for L/XL results and for any result with verification data; the
  analytics show them per role and model.

### Security panel at L/XL

The security auditor's refutation panel (E3-5) puts the three votes of one candidate into
`verification.votes[] {lens, verdict, evidence}` (`lens`: `reachability`, `impact` or `defenses`; `verdict`:
`confirmed` or `refuted`; `evidence`: the file:line the judge cited). `votes` is optional in the schema (stored
results still read) and holds at most three entries; at L/XL the check requires exactly one entry per lens.

- **The rule** is one constant, `PANEL_MAX_REFUTING_VOTES` in `src/workflow/results.ts` (default `0`: a finding is kept
  only when no lens refutes it; open question 9 of the [subagents concept](concepts/subagents.md)). The arithmetic runs in
  `panelOutcome()`, outside the model. To keep a finding that one lens refutes, raise the constant to `1` and change the
  sentence in `roles/security-auditor.md`.
- **Refused with `invalid_result`** (L/XL, security result, not `blocked`): a finding whose `verification.votes` do not
  hold exactly one vote per lens (the message names the finding and the missing or duplicated lens), and a finding the
  panel refuted (the message names the refuting lenses and says to move it to `refuted[]` with status `refuted`; the
  auditor does it, Symphony does not move it). `refuted[]` entries need no votes.
- **Only with the judge in the session.** The vote rule applies when the session may start `refutation-judge` (the
  shipped `roles.security-auditor.agents`). A workflow with `agents: []` for the auditor keeps the plain L/XL rule above.
- **Metrics.** A security `stage_result` line with panel votes carries `panel_candidates` (candidates in `findings` and `refuted` with votes), `panel_confirmed` and `panel_refuted` (votes per lens, `reachability:<n>,impact:<n>,defenses:<n>`) and `panel_single_refuted` (candidates refuted by exactly one lens). The statistics sum them over the period and repository as `subagent_evaluation.security_panel` and show them on the statistics page: candidates, votes per lens, and `refuted_by_one_lens`, the candidates that a rule with `PANEL_MAX_REFUTING_VOTES = 1` would keep and the current rule drops. Old lines without the fields give empty values.
- **S/M issues** and issues without a `Complexity:` label are not checked for votes.

To switch to option A (optional fields only), drop `verifiedFindings` from `resultContext()` in
`src/orchestrator/result-tool.ts`; the fields stay.

## Test evidence at L/XL

The test designer's information boundary (it writes tests from the criteria alone) is checked by two pieces of evidence in
the `test` result. They apply to issues of complexity **L or XL that are not refactors** (a refactor writes
characterization tests, which must be GREEN at the base commit). S/M results and results read back from a marker are not
checked; the fields are optional there.

- **RED at base.** Every case that was run (status not `skipped`) and is new needs `red_at_base: {command, output?}`: the
  command that showed the case failing at the base commit, with an output excerpt (at most 1000 characters). A test that was
  already on the base commit is marked `existing: true` instead. The refusal (`invalid_result`) names the cases
  (`cases[i]`, criterion and test). `blocked` is never refused. The comment shows the command next to each case.
- **Mutation score.** A `passed` result needs `mutation_score` (percent, 0–100) with `mutation_command` (the
  `pest --mutate --covered-only` call over the changed classes) **where Pest mutation testing is available**, or
  `mutation_problem` (the step and error) when the run really fails. Availability is detected lazily, only for such a
  result without a score: a Laravel app in the workspace (`artisan` and `composer.json` with `laravel/framework`), `pestphp/pest`
  3 or newer in that app's `composer.lock`, and PCOV or Xdebug 3+ loaded in `php` (`php -r` in the app directory). If
  detection fails or one condition is missing, no score is required (TypeScript mutation testing is not part of this). The
  Symphony image provides neither PCOV nor Xdebug, see [docker.md](docker.md#php-and-mutation-testing), so the rule is
  inactive there until an image or a project provides one.

The mutation check runs after the path rule and the screenshot check, before the split check. The score per issue (the
newest one) appears in the statistics page, in the subagent evaluation, as `subagent_evaluation.mutation_scores`.

If you prefer to keep the evidence optional (decision D1 option A on #480), turn `testEvidence` off in `resultContext` and
drop `mutationViolation`; the fields stay.

## Path rule of the test engineer

A role with `result: test` (the [test engineer](configuration.md#the-test-engineer)) may only change test files. Right
before a result reaches the guard (step 3), `report_result` compares the workspace with a baseline commit: the head the
developer's newest finished `implementation` result recorded (`head_sha`) when `HEAD` descends from it, else the commit
the session started from. A session that started on the base branch (its start commit is on `origin/<base>`) and
descends from that hand-off measures from its start instead: what lies between are pull requests merged meanwhile that
`before_run` fetched (a developer hand-off without an issue branch, such as a spike), not the engineer's work. Commits an
earlier session made locally are not on `origin/<base>`, so they stay counted. The value is fixed before the agent
acts. It looks at the files committed since, changed or deleted in the working tree or the index,
and untracked ones (ignored files do not count; a renamed file counts at both ends). Every file that matches none of the globs of
`pipeline.test_paths` ([path globs](configuration.md#path-globs)) refuses the result: For a Laravel app in a subdirectory the default globs include its prefix (`laravel/tests/**`) and the message lists them.

```
invalid_result: The test result is invalid: role test-engineer may only change files matching `pipeline.test_paths`
(tests/**, test/**, **/*.test.*, **/*Test.php), but 1 file(s) that differ from commit 0123456789ab (the developer's last
hand-off, else where your session started) are outside them:
- src/app.ts
Nothing was recorded. Undo the changes you made yourself: restore a changed or deleted file with
`git checkout 0123456789ab -- <file>`, delete a new one, commit, and report again. Leave a file alone that you did not
change, … report the verdict `blocked` with a blocker that names it … …
```

- It applies to `passed` and `failed` and comes after the input check: an invalid result is reported as
  `invalid_result` without looking at the files. `blocked` is always accepted, as the way out for an agent that cannot go
  on (for example because of a commit it did not make): the result carries a note under its summary, "Pfadregel: N
  Datei(en) außerhalb `<setting>` seit `<base>`: …" (cut to fit the summary limit), and the issue moves to `Blocked`.
- Nothing is recorded or moved, and the entry check of the target column does not run, so the engineer does not wait
  for a check that cannot lead to a result. The call may be repeated in the same session once the files are restored.
- Over 25 offending files, the message lists the first 25 and counts the rest.
- If git cannot list the changes, or the session has no start commit (the workspace is no git checkout), the call fails
  with `tool_error` and nothing is recorded; the rule is never skipped. A `blocked` result is recorded anyway, with a note
  that the files could not be checked.
- Roles with another `result` are not restricted.

The tool declares the check as `precheck`, which `guardTools` runs for a call with a target before it asks the guard.

## Interrupted transitions

If the move after the result comment did not happen (`status_failed`, or Symphony crashed between the comment and the
move), the next dispatch of the issue completes it instead of paying for the whole stage again. Before it starts a run
of a result-driven role, the orchestrator reads the issue's results (the run reuses that read) and looks for an
interrupted transition (`interruptedTransition` in `src/orchestrator/recovery.ts`). All of these must hold:

- The tracker reports when the column last changed (`native_ref.status_updated_at`, the `updatedAt` of the GitHub
  Status field). Without it there is no recovery.
- The newest result marker (by the comment's time) comes from the role of the issue's current column.
- Its `target` is another column than the current one.
- The column has not changed since: `status_updated_at` lies in an earlier second than the comment. Both timestamps
  come from GitHub and have second precision; a move in the same second counts as a move after the comment.

A human who moved the issue after the result (away and back, or to another column) changed `status_updated_at`, so
such a move is never "recovered"; who moved it plays no part, since Symphony's moves carry the token owner's name like
a human's. An operator's **Start now** always runs the stage.

The recovery starts no session. The move passes the [transition guard](configuration.md#transition-guard) like
`report_result`: `may_move_to`, then the target's entry check, run in the issue's workspace (the issue stays claimed
meanwhile; a check here does not take an agent slot). Right before the move a fresh read confirms that the column and
`status_updated_at` are unchanged. The issue then moves, gets the transition's labels (the round limit label, routed
again from the earlier results; none when the route no longer leads to the recorded target, e.g. after an
`on_check_failed` fallback) and the timeline logs `transition_recovered`, the repository history the line of the same
name. The next stage follows as a continuation, as after any hand-off, and the continuation count starts again.

| Outcome | What follows |
|---|---|
| Moved | The next stage starts as a continuation. |
| The guard denies the move (`may_move_to` changed in a reload) or the entry check fails, or the stage's workspace is gone | The timeline logs `transition_recovery_declined`; the next tick runs the stage again with its round counters unchanged (no `reset`). The same result is not tried again. |
| The issue moved or left the board meanwhile | Nothing changes; the next tick decides for the new column. |
| The move, a read, the workspace lock, `check_timeout` or `check_error` fails | A retry with the failure backoff tries the recovery again; no session starts. A `check_timeout` counts like one in a session: the second in a row on the same commit [pauses the issue](usage.md#repeated-entry-check-timeouts) instead. |

## Stages without a result

A run of a result-driven role never ends silently. When a turn ends with the issue still in the role's column and no
result recorded (the tool reports it to the worker the moment the result comment is posted), the next turn is a
reminder: Symphony appends a mandatory hint to the continuation prompt (the default and a custom
`agent.continuation_prompt` alike). It tells the agent to call `report_result` (verdict `blocked` if it cannot
finish), that this is the last turn and nothing still running in the background reports back after it, and names
the column the issue moves to otherwise.

The run ends without a result when the reminder turn did not produce one, or when `max_turns` is reached first (with
`max_turns: 1` there is no reminder). The orchestrator then handles it in `#endStageWithoutResult`:

1. It **re-fetches** the issue. If it is no longer in one of the role's columns (a human or another run moved it),
   nothing is changed and the usual continuation follows.
2. Otherwise it posts a plain comment ("Stage ended without a result", no marker, so it never counts as a stage
   result) and moves the issue to the role's [`on_missing_result`](configuration.md#roles) (`Blocked` by default),
   then releases the issue. Background tasks the last turn left running (`background_tasks_changed` from Claude
   Code) are named in the comment and in the `missing_result` trace (`detail.background_tasks`): an agent that ends
   its turn to wait for a background subagent is the usual cause, which is why sessions run with
   [background tasks disabled](agent-claude.md#subagents).
3. A tracker error while fetching or moving schedules a retry like a failed run.

A run whose newest entry check timed out (`check_timeout`) is not a missing result: it ends without the reminder turn,
and the stage runs again in a continuation session. After the second timeout in a row on the same commit the issue is
[paused](usage.md#repeated-entry-check-timeouts) instead, also for roles without `result`.

## Dashboard and history

Every recorded result is also written to the repository history as a `stage_result` line (see
[configuration.md](configuration.md#repository-logs)); `/api/v1/history/analytics` groups them as `by_profile` and
`verdicts_by_role`. The team view lists each result as a row in the sidebar "Ergebnisse" (role, verdict chip, round,
shortened summary, findings and blockers to fold out, and a link to the comment), fed by `results` of `GET /api/v1/<identifier>`. A dashboard
card shows a `needs human` chip for an issue with the `needs-human` label and, with `agent.max_issue_cost_usd` set, the
spent share of the budget (`budget` of `issues[]` in `GET /api/v1/state`).

## Scenario tests

`test/pipeline-flow.test.ts` drives the developer → reviewer loop end to end without Claude: the real orchestrator,
worker, transition guard, entry checks and `report_result` tool, with scripted sessions (`FakeRunner`; `callTool` in
`test/helpers.ts` calls a session tool the way the agent does), an in-memory board (`FakeTracker`) and manual timers.
It covers an approval in round 1, two `changes_needed` rounds before an approval, the round limit, a developer
`check_failed` fixed in the same session, a failed reviewer check (`on_check_failed`), forged markers, a stage without a
result, a restart mid-review, duplicate `report_result` calls and a session limit during the review. The failure paths
of [Failures of result-driven stages](usage.md#failures-of-result-driven-stages) each have a scenario there too: a move
that fails after the result comment (completed by the next dispatch, retried while it keeps failing, after a crash, at
the round limit, without an entry check, with an entry check that now fails, and a human move in between that is never
recovered), `check_timeout` inside `report_result`,
`tracker_rate_limited` while reading the results, a check that outlasts the stall timeout, a workflow reload mid-stage,
damaged markers, and a human moving the issue during the session.

The `test engineer stage` suite in the same file runs developer → test engineer → reviewer in a real git workspace: a
pass, a test engineer that changes `src/` (refused with `invalid_result`, no entry check, accepted once undone), uncommitted
and untracked changes, a workspace that is no git checkout, `failed` with the failed cases in the developer's prompt and
the engineer's next round, the round limit (`Blocked` with `needs-human`), a human resuming the issue, `max_test_rounds` 1
and `blocked`. The rule itself is unit-tested against temporary git repositories in `test/changed-files.test.ts`.

`test/work-packages.test.ts` runs a [split](#work-packages) with the shipped `WORKFLOW.md` on an in-memory board that
treats sub-issues like the GitHub adapter: the architect files three packages mid-session (reconciliation leaves its
session running), `split` moves the parent to `Agent review` past the developer, the packages start in `Ready` (the
dependent one only after the two it builds on), and the parent gets no session, no *Start now* and a
`waiting for sub-issues …` line in the queue and the dry run until the third package is closed. The integration review
then lists the packages with their state (one closed as not planned), its `changes_needed` goes to the parent's own
developer, and that pull request gets a normal review. Further cases: a split refused for complexity `L`, for a
sub-issue and while a package has no sub-issue yet, an architect of a work package or of an `L` issue without
`create_sub_issue`, an architect interrupted after filing the packages, the security review of the merged packages
(a security path the packages changed, measured from the design commit, and the `security` label send the approved
integration review to the security auditor in integration mode; `issues_found` goes to the parent's developer; no
trigger goes straight to `In review`), and the `before_run` hook that fast-forwards a workspace on the base branch and
fails when the fetch fails.
