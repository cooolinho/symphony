# Usage

## The lifecycle of an issue

The bundled `WORKFLOW.md` works with three **roles**: an *issue analyst* examines the issue before anything is built
(requirements, risks, refined acceptance criteria, `Type:` and `Complexity:` labels), a *developer* implements it, a
*reviewer* checks it without changing anything. The column decides which role runs. Between the roles there are **checks**
(`checks/laravel.sh`: clean and pushed branch, lint, static analysis, the changed tests; the full suite before
`In review`) that Symphony runs itself before a card
may move to `Agent review` or `In review`. In repositories without a Laravel app the checks pass right away
(exit 0).

1. Symphony polls the board every 30 seconds (`polling.interval_ms`). Candidates are issues in `Ready`,
   `In progress` and `Agent review`. Work already in flight starts first, then new candidates by priority, then by
   age; with several repositories the repository order comes before priority (see [Dispatch order](#dispatch-order)).
2. Symphony creates `~/symphony-workspaces/<owner>_<repo>_<nr>-<hash>` for the issue. The `after_create` hook clones
   the issue's repository there and uses `hooks/laravel-env.sh` to set up a separate `.env` with an SQLite database for
   each Laravel app. Before each run, `before_run` fetches the latest state (`git fetch`). If the clone contains a
   Laravel app with Laravel Boost, Symphony prepares Boost (see [Laravel Boost](#laravel-boost)).
3. **Issue analyst** (`Ready`): a short read-only session. It reads the project instructions and the code, then
   reports the requirements, affected components, risks, refined acceptance criteria and a plan with `report_result`.
   Symphony sets `Type:` and `Complexity:` where the issue has no such label (yours stay) and moves the issue to
   `In progress`. If the analyst needs an answer first (`needs_info`), the issue goes to `Blocked` with the open
   questions in the comment; answer in a comment and move it back to `Ready`.
   **Developer** (`In progress`): Claude Code starts in the workspace with the developer part of the prompt.
   The agent
   - reads the repository's `AGENTS.md`, `CLAUDE.md` and `README.md`, plus the issue's comments and pull requests
     (including earlier reviews),
   - comments its plan (a developer cannot change the status itself: the issue moves when it reports its result),
   - works on the branch `symphony/issue-<nr>`, or on a branch you linked in the issue,
   - implements and tests, merges the base branch in, commits, pushes and opens a pull request with
     `Closes #<nr>`,
   - hands off with `report_result` (verdict `done`, summary, changed files, tests): Symphony posts the result as the
     issue comment and moves the issue to `Agent review` (a bug, feature or refactor issue goes to `Testing` first, see
     [Bug issues](#bug-issues-the-bugfix-profile) and [Features and refactorings](#features-and-refactorings-the-feature-and-refactor-profiles)).
4. **Checks before `Agent review`:** Symphony runs the checks in the workspace. If they pass, the card moves to
   `Agent review` (or `Testing`) and the developer session ends. If they fail (`check_failed`), the card stays and the agent gets
   the output, fixes the errors and tries again. If the checks run longer than `checks.timeout_ms`
   (`check_timeout`), the agent tries once more and otherwise ends its turn; the card keeps its column and never goes
   to `Blocked` for a timeout. The second timeout in a row on the same commit
   [pauses the issue and notifies you](#repeated-entry-check-timeouts). If the environment is broken (`check_error`, e.g. a missing `vendor/`), the agent
   comments that and ends its turn.
5. **Reviewer** (`Agent review`, at most one at a time, model `opus`, read-only, 6 turns): checks
   `git diff origin/<base>...HEAD`, the pull request and the comments against a checklist (correctness, tests,
   authorization, validation, N+1, migrations, secrets, changed test/CI/lint configuration) and reports **one**
   `review` result with `report_result` (verdict, findings with severity, file and line), which Symphony posts as the
   comment. The verdict decides the column:
   - **`approved`:** `In review`, or `Security review` first when the change is security-relevant (step 5a). The
     checks run once more first; for an unchanged commit Symphony uses the stored result.
   - **`changes_needed`:** back to `In progress`; the developer works through the findings (step 3).
   - **third `changes_needed`** (`pipeline.max_review_rounds`): no further loop. The issue goes to `Blocked` with the
     label `needs-human` and the open findings in the review comment. How to continue: [Rounds, limits and manual resume](#rounds-limits-and-manual-resume).
   **Security auditor** (`Security review`, step 5a): only for approved issues that need it.
6. After each turn Symphony checks the issue. If it moves to a column of another role, the session ends and the
   next role starts one second later in a fresh session. If it is still in a column of the same role, the agent
   gets more turns up to `max_turns`, then a new session. At most `SYMPHONY_MAX_CONTINUATIONS` (default 6) such
   sessions, role changes included, then the issue is paused.
7. You review the pull request, merge it and move the card to `Done`. Symphony then deletes the workspace. Only you
   set `Done`; Symphony refuses this move for agents.

| Column | What Symphony does |
|---|---|
| `Backlog` | nothing. Issues here are not released yet. |
| `Ready` | starts the issue analyst as soon as a slot is free; it hands the issue on to `Design` (larger changes) or `In progress` |
| `Design` | starts the architect (read-only), who decides on the approach of a larger change and hands the design to `In progress`; small issues skip the column without a session, see [Design for larger changes](#design-for-larger-changes-the-architect). An `XL` issue may be split into [work packages](#work-packages-for-very-large-changes) instead |
| `In progress` | a developer is working (it gets the analysis and the design); if Symphony finds an issue here without an agent, it starts one |
| `Testing` | starts the test engineer (at most one at a time), who writes independent tests and may only change test files; reached by bug, feature and refactor issues after the developer, by every issue with `SYMPHONY_AFTER_IMPLEMENTATION=Testing` |
| `Documentation` | starts the docs agent (at most one at a time, `haiku`) for a finished implementation that needs documentation (`docs_needed`, or a changed file in `pipeline.docs_trigger_paths` without a change in `pipeline.docs_paths`); other issues skip the column without a session, see [the documentation stage](configuration.md#the-documentation-stage) |
| `Agent review` | starts a reviewer (at most one at a time); only reachable after passing checks. An issue split into work packages waits here until all of its sub-issues are closed and then gets an integration review |
| `Security review` | starts the security auditor (at most one at a time, read-only) for an approved issue with a security trigger; other approved issues skip the column without a session, see [Security review](#security-review-for-security-relevant-changes) |
| `Blocked` | stops a running agent; the workspace is kept. The agent needs you, see its comment. |
| `In review` | stops a running agent; the workspace is kept for follow-up work. Only the reviewer moves cards here, after passing checks. |
| `Done` | stops a running agent and deletes the workspace, at the latest on the next poll |

If you want follow-up work, comment in the issue and move it back to `Ready` or `In progress`. The developer
continues in the same workspace and reads your comments. Move an issue out of `Blocked` the same way once the
problem is resolved. The optional [Blocked watchdog](watchdog.md) does this for you where it can: it diagnoses every
blocked issue from the logs, comments, and moves it back or adds `needs-human`.

### Acceptance criteria

The checkboxes under `## Acceptance criteria` (or `## Akzeptanzkriterien`) are the issue's acceptance criteria. The
analyst's new or sharpened ones are appended to the body in a block of their own. In "Agent review" the reviewer proves
each one, where possible by running a test or command or taking a screenshot, and Symphony ticks the proven boxes, with
a short note and a link to the review. This happens in every round, so you see the progress after `changes_needed` too,
and a box is unticked when a later round finds it broken. The reviewer cannot approve while a criterion is unmet. A
criterion only a human can check (production, a real device, a third-party system) is marked `👤 manuell prüfen`, does
not block the approval, and its box is yours to tick. The dashboard's issue page shows the same list. Details:
[results.md](results.md#acceptance-criteria).

### Bug issues: the bugfix profile

An issue of type `bugfix` (label `Type: bugfix`, or `bug`; the analyst sets it when the issue has no type) follows the
`bugfix` [workflow profile](configuration.md#workflow-profiles) of the shipped `WORKFLOW.md` and runs through every
stage on its own:

```
Ready (issue analyst) → In progress (developer) → [checks] → Testing (test engineer) → [checks] → Agent review (reviewer) → [checks] → In review
```

- The developer writes a regression test that fails first, confirms that it fails for the right reason, then fixes the
  bug and sees the test pass.
- The independent test engineer checks the acceptance criteria. `failed` sends the issue back to the developer with the
  failed cases (up to `pipeline.max_test_rounds`, then `Blocked` with `needs-human`), `passed` leads to `Agent review`.
- Only a bug of complexity `L` or `XL` goes through `Design` first (`Ready → Design → In progress`); for `S` and `M`
  the architect is skipped without a session. Features and refactors also pass `Testing` (see
  [Features and refactorings](#features-and-refactorings-the-feature-and-refactor-profiles)); issues without a type keep the
  flow without it, unless `SYMPHONY_AFTER_IMPLEMENTATION=Testing` switches the test stage on for all of them.

The board needs the columns in this order: `Backlog`, `Ready`, `Design`, `In progress`, `Testing`, `Documentation`, `Agent review`,
`Security review`, `Blocked`, `In review`, `Done` (see [Getting started](getting-started.md#2-set-up-the-github-project-board)). `Testing` is always
an active state, so a board without it fails the dry run and the dispatch preflight with
`unknown board column "Testing"`. The order matters: `next` and the pipeline view follow the board.

**A board without a test stage.** Add the `Testing` column anyway (it stays empty), and switch the stage off for bug
issues in `WORKFLOW.md`:

```yaml
pipeline:
  profiles:
    bugfix:
      on_result:
        developer: { done: Agent review }
```

`skip: [test-engineer]` is only an option where the column that follows the skipped stage has no `checks.on_enter`
script: a skipped stage moves the issue without a workspace and cannot run the check. With the shipped `Agent review`
check the preflight rejects it. `skip` also leaves the `Testing` column itself on the board, because it only changes
`next`.

Slots: the test engineer has no reserved slot and shares the slot that is always open (see
[Reserved slots](configuration.md#reserved-slots)) with the issue analyst. With the default of 3 agent slots both take
turns on that one open slot; with 4 (`SYMPHONY_MAX_CONCURRENT_AGENTS=4`) they run side by side. With 2 slots every stage
still gets its turn. `agent.max_concurrent_agents_by_state.Testing` is 1.

### Features and refactorings: the feature and refactor profiles

An issue of type `feature` or `refactor` (label `Type: feature` / `Type: refactor`, or `feature`, `enhancement`,
`refactor`, `refactoring`; the analyst sets it when the issue has none) runs the full chain of the matching profile:

```
Ready (issue analyst) → Design (architect, not for complexity S) → In progress (developer) → [checks] → Testing (test engineer) → [checks] → Agent review (reviewer) → [checks] → In review
```

**Feature.** The developer implements the design and the acceptance criteria, with a test for every criterion, and says in
the result's `summary` which test covers which criterion. The reviewer checks the change against the design and the
criteria.

**Refactoring.** A refactoring stays behaviour-preserving and has to meet its stated goals:

- The analyst lists the goals in `refactoring_goals` (one checkable goal per entry); every later stage sees them in its
  prompt.
- The developer loads `symphony:refactor-safely` (unless the issue starts with `/refactor-safely`, which loads it
  anyway), commits characterization tests that pass on the unchanged code first, and then refactors without touching
  public interfaces or existing tests.
- The test engineer verifies and extends the characterization tests: green on the base commit and on `HEAD`. A test that is
  green on the base and red on `HEAD` means behaviour changed; the verdict is `failed` and the issue goes back to the
  developer.
- The reviewer checks that public interfaces and existing tests are unchanged and lists every confirmed goal, copied
  verbatim, in `confirmed_goals`. `report_result` refuses an `approved` review that leaves a goal out
  (`invalid_result`, naming the missing goals); `changes_needed` and `blocked` are not affected. Without goals in the
  analysis the rule does not apply. See [Results](results.md#consistency-rules).

`Testing` is optional for them like for bugs: set `pipeline.profiles.feature.on_result.developer.done` (or `refactor`) to
`Agent review` to skip the stage, see [A board without a test stage](#bug-issues-the-bugfix-profile).

### Design for larger changes: the architect

A larger change gets an explicit architecture decision before the implementation. The architect works in the `Design`
column between `Ready` and `In progress`: a short read-only session that compares the options and reports a `design`
result (decision, components, interfaces, migrations, compatibility). `ready` moves the issue to `In progress`, where
the developer gets the design in its prompt; `blocked` sends it to `Blocked`.

```
Ready (issue analyst) → Design (architect) → In progress (developer) → …
```

The stage runs only where it pays off, decided by the `skip_when` condition of the issue's
[workflow profile](configuration.md#workflow-profiles) and the issue's `Complexity:` label (set by the analyst):

| Type | Design runs for complexity | Skipped without a session for |
|---|---|---|
| `feature`, `refactor`, untyped | `M`, `L`, `XL` | `S` |
| `bugfix` | `L`, `XL` | `S`, `M` |

An issue without a usable `Complexity:` label (none, an unknown value or conflicting labels) is **not** skipped: the
architect runs. A skipped stage posts a `skipped` result, logs `stage_skipped`, and the issue goes from `Ready` straight
to `In progress`; the pipeline view shows `Design` as skipped. Details and the configuration:
[The architect](configuration.md#the-architect).

### Work packages for very large changes

An issue of complexity `XL` can be too large for one developer session and one pull request. If its design falls into
parts that can each be implemented, reviewed and merged on their own, the architect splits it: it files one sub-issue
per work package and reports the verdict `split` instead of `ready`.

```
#7 Invoice export (XL)   Ready → Design (architect: split) → Agent review … waits …        → integration review → In review
├─ #8  CSV writer  (M)   Ready → … → In progress → … → PR into develop → merged, closed
├─ #9  PDF writer  (M)   Ready → … → In progress → … → PR into develop → merged, closed
└─ #10 CLI command (S)   blocked by #8, #9 → Ready → … → PR into develop → merged, closed
```

- **The packages** land in `Ready` and run in parallel, each through the normal pipeline (analysis, design where needed,
  implementation, tests, review, pull request). A package that builds on another one carries `Blocked by #N` and starts
  once that one is closed. Each package gets `Type:` and `Complexity:` labels of its own size; as a sub-issue it is
  never split again.
- **The parent** goes from `Design` straight to `Agent review`, without a developer, test engineer or docs agent, and
  waits there: the dashboard and `npm run dry-run` show `waiting for sub-issues owner/repo#8, owner/repo#9,
  owner/repo#10`, and *Start now* refuses it. A sub-issue closed as **not planned** counts as closed, so a dropped
  package does not hold the parent forever.
- **Conflicts.** Packages that touch the same code can conflict once the first one is merged. With
  [auto-merge](#auto-merge-into-develop) the conflicting pull request goes back to its developer (`auto_merge.on_conflict`)
  with the base it conflicts with; the parent keeps waiting.
- **Integration review.** When the last sub-issue is closed, the reviewer reviews the integrated base branch: the
  packages with their state, the commits they brought in, and the parent's acceptance criteria, with the entry checks
  of `In review` on the base branch. A package closed as not planned is a finding where a criterion still needs it.
  `approved` moves the parent to `In review` for you. `changes_needed` sends it to `In progress`: the parent's own
  developer fixes the findings on the parent's branch with its own pull request, which then takes the normal path
  (`Testing` for a feature, then a normal review).
- **Security review.** An approved integration review goes to the [security auditor](#security-review-for-security-relevant-changes)
  first when the parent carries the `security` label, its analysis flags a security risk, or the packages changed a
  security path (counted from the commit of the design). The auditor then audits the merged packages together on the
  base branch; `issues_found` goes to the parent's own developer like `changes_needed`.
- **When the architect does not split:** for any issue below `XL`, for a sub-issue, or when the parts only work
  together. Then it reports `ready` and one developer implements the design, as before. `report_result` refuses a
  `split` that breaks these rules, and on such an issue the architect does not get `create_sub_issue` at all.

The limit is `roles.architect.max_sub_issues` (`SYMPHONY_ARCHITECT_MAX_SUB_ISSUES`, default 5). Details:
[Work packages (`split`)](configuration.md#work-packages-split); why there is no integration-engineer role:
[the concept](concepts/multi-agent.md#work-packages-instead-of-an-integration-engineer).

### Security review for security-relevant changes

An approved issue that touches security gets a dedicated read-only audit before a human sees the pull request. When the
reviewer reports `approved`, Symphony decides which column comes next, without a session of its own:

```
Agent review (reviewer) → approved → Security review (security auditor) → passed → In review
                                   ↘ no trigger ──────────────────────────────→ In review
```

The audit is needed when **any** of these holds, otherwise the issue goes straight to `In review`:

| Trigger | Example |
|---|---|
| the issue carries the label `security` (exactly that label; `area:security` does not count) | a human labels the issue |
| the latest analysis flags `risks.security` | the analyst saw an auth change |
| a file the branch changes (against the merge base with the base branch: commits, uncommitted and untracked files) matches `pipeline.security_paths` | `app/Policies/PostPolicy.php`, `routes/web.php`, `database/migrations/…` |

A docs-only diff (`README.md`, `docs/**`) matches none of the Laravel defaults and skips the stage; the pipeline view
shows `Security review` as skipped. If Symphony cannot list the changed files (no git checkout, unknown base branch, git
error), it sends the issue to the audit to be safe. The auditor reports a `security` result: `passed` leads to
`In review`; `issues_found` sends the issue back to the developer, whose prompt lists the open findings, and after the fix
the reviewer runs again, then the triggers are evaluated on the new diff. `pipeline.max_security_rounds` (2) bounds that
loop like the review rounds: the last round goes to `Blocked` with `needs-human`. The result of the reviewer names the
decision in the `reason` of the `report_result` answer. An issue split into
[work packages](#work-packages-for-very-large-changes) has no branch of its own: for its integration review the files
the packages changed since the design count, and the auditor audits the merged packages on the base branch.
Configuration and the paths: [The security auditor](configuration.md#the-security-auditor).

### Rounds, limits and manual resume

The review, the test and the security stage can send an issue back to the developer. Symphony counts these rounds itself, from the
[stage results](results.md) on the issue, so a loop cannot run forever:

| Loop | Verdict that counts | Limit (default) | At the limit |
|---|---|---|---|
| Reviewer → developer | `changes_needed` | `pipeline.max_review_rounds` (3) | the issue goes to the role's `on_round_limit`, else `Blocked`, and gets the label `needs-human` |
| Test engineer → developer | `failed` | `pipeline.max_test_rounds` (2) | as above |
| Security auditor → developer | `issues_found` | `pipeline.max_security_rounds` (2) | as above |

- **Rounds.** The Nth `changes_needed` is round N (the 3rd with the default limit ends the loop; the findings stay in the
  review comment). Rounds are read from the results on the issue, not kept in memory, so they survive restarts, retries
  and continuation sessions. A workflow profile can set its own limits ([profiles](configuration.md#workflow-profiles)).
  The dashboard shows the round of each result in the stage list and a `needs human` chip on the card.
- **`needs-human`.** The label (`pipeline.limit_label`; created when the repository lacks it) marks an issue that waits
  for a decision. It is not a status: the column (`Blocked` by default) is what stops the agents. Any other
  transition removes the label again.
- **Resuming.** Read the findings and fix the cause (answer in a comment, change the issue, adjust the acceptance
  criteria or the code yourself), then move the card back to an active column, usually `In progress`. When Symphony
  starts the next stage it sees a human moved the issue out of the limit, writes a `reset` result (role `symphony`,
  no agent run), **removes the label** and rebuilds the history: **the counters start at 1** again, so the developer and the
  reviewer get a full set of new rounds. Earlier results stay on the issue as history; the next stage reads them.
- **Not the same as pause and cost.** A round limit is about progress and ends with a human decision on the board. The
  operator's **Pause**/**Resume now** ([Intervening](#intervening-while-symphony-runs)), the continuation limit
  (`agent.max_continuations`, [Continuations and pausing](#continuations-and-pausing)) and the cost cap
  (`agent.max_issue_cost_usd`, [Cost budget per issue](#cost-budget-per-issue)) pause an issue without moving it,
  never set `needs-human`, and **Resume now** does not reset the round counters. A pause after
  [repeated entry-check timeouts](#repeated-entry-check-timeouts) does set `needs-human`, but it is no round limit
  either: the issue keeps its column and its rounds.
- **A move that did not happen.** If a result was recorded but the move to its column failed, the issue is still in
  the stage's column: that is not a manual resume, no `reset` is written and the next dispatch completes the move
  ([Interrupted transitions](results.md#interrupted-transitions)).

### Migrating from the single-prompt setup

Up to this version the `WORKFLOW.md` had a single prompt: one agent worked from `Ready` to `In review`.
To switch to roles:

1. **Board:** add the columns `Agent review` and `Blocked` (see
   [Set up the board](getting-started.md#2-set-up-the-github-project-board)). Running issues can stay in their columns.
2. **`WORKFLOW.md`:** take over the bundled file. If you have your own, add:
   - `tracker.active_states: [Ready, In progress, Agent review]`,
   - the `roles` section (`developer` for `Ready` and `In progress`, `reviewer` for `Agent review`),
   - `checks.on_enter` for `Agent review` with `checks/laravel.sh` and for `In review` with `checks/laravel.sh --full`,
   - `agent.max_concurrent_agents_by_state: { "Agent review": 1 }` and a limit for `agent.max_continuations`
     (without a limit Symphony warns, because every role change counts as a continuation),
   - `bash "$SYMPHONY_WORKFLOW_DIR/hooks/laravel-env.sh"` in the `after_create` hook,
   - in the prompt, `{% case role %}` with sections `{% when "developer" %}`, `{% when "reviewer" %}` and an
     `{% else %}` with your previous prompt as fallback.
   A complete example is in [configuration.md](configuration.md#complete-example-roles-checks-and-laravel).
3. **`.env`:** set `SYMPHONY_MAX_CONTINUATIONS=6`. The old value `2` is not enough for developer, reviewer and one
   round of fixes.
4. **Verify:** `npm run dry-run` must not report `unknown board column` and shows the prompt for the role of the
   first candidate. The preview uses `project_types` `["laravel"]` (as for a workspace with a Laravel app), so it shows the Laravel parts of a prompt.

Existing workspaces do not get the `after_create` hook retroactively. For Laravel apps in them, run
`bash ~/projects/symphony/hooks/laravel-env.sh` once in the workspace, or delete the workspace.
To go back to the old behavior, remove `roles` and `checks`: then every issue runs with the role `default` and the
`{% else %}` prompt.

## Intervening while Symphony runs

| Goal | How |
|---|---|
| Stop an agent | Move the issue to `Backlog`, `Blocked` or `In review`. It stops on the next poll, at the latest after 30 s. |
| Cancel and clean up | Move the issue to `Done` |
| Pause all new starts | Set `agent.max_concurrent_agents: 0` in the `WORKFLOW.md` (or `PUT /api/v1/settings/agents` with `0`); the slot controller on the Tasks page (`/tasks`) steps from 1 to 8. Running agents keep working. |
| Change the number of agent slots | In the pill at the top right of the Tasks page (`/tasks`), use **−** / **+** for the total (1 to 8; a higher or lower value from the `WORKFLOW.md` or `curl` is shown as is). Column limits and the slots reserved per role are in the collapsible block *Spalten-Limits, Reservierungen und Modelle* below the head (**×** returns a column or a role to its `WORKFLOW.md` value, **Auf WORKFLOW.md zurücksetzen** removes every override). The change applies from the next tick without a restart and survives a restart; a reload of `WORKFLOW.md` does not overwrite it, and the dashboard shows the `WORKFLOW.md` value next to it. Lowering it below the running count stops no agent: nothing new starts until the count is below the limit ("3 running, limit 2: no new starts until 2 finish"). With `curl`: `PUT /api/v1/settings/agents` with `Content-Type: application/json`, see [Dashboard and API](#dashboard-and-api). The same rights as restart apply. See [Agent slots set on the dashboard](configuration.md#agent-slots-set-on-the-dashboard). |
| Change the repository order | With several repositories, the block *Repositories* on the Tasks page (`/tasks`) moves a repository with **↑**, **↓** or **Nach oben**; **Auf .env zurücksetzen** returns to `GITHUB_REPOSITORY` (order, added, removed and paused repositories). It applies from the next tick and stops no running agent. See [Repository order set on the dashboard](configuration.md#repository-order-set-on-the-dashboard). |
| Add, check, pause or remove a repository | In the block *Repositories* on the Tasks page (`/tasks`): the form *Repository hinzufügen* checks (**Prüfen**) and adds (**Hinzufügen**, or Enter) an `owner/name`; each row has **Prüfen**, **Pausieren** / **Fortsetzen** and **Entfernen**. `.env` is not written; see [Repositories on the Tasks page](#repositories-on-the-tasks-page). The same rights as restart apply. |
| Change the prompt or settings | Edit `WORKFLOW.md`. This applies right away to new sessions, without a restart. |
| Restart a waiting or paused worker right away | On the issue card (or the agent page) click **Retry now** or **Resume now**, or `curl -X POST http://127.0.0.1:4000/api/v1/<identifier>/retry` (the identifier URL-encoded, e.g. `owner%2Frepository%2312`). This is the way out of a session limit when you have topped up credits and do not want to wait for the reset. On a non-loopback address (`SYMPHONY_HOST`) it only works with `SYMPHONY_ALLOW_REMOTE_CONTROL=true`; with `curl` through the proxy, pass `-H 'Origin: https://<domain>'`, see [Dashboard and API](#dashboard-and-api). |
| Start an issue now, even when every slot is taken | On the first card (place 1) of the *Als Nächstes* column of the Tasks page (or on the agent page) click **Jetzt starten**, or `curl -X POST http://127.0.0.1:4000/api/v1/<identifier>/force`. The issue starts at once in an extra slot, for one session; see [Retry now or Start now](#retry-now-or-start-now). The same rights as restart apply. |
| Pause an issue or a model | On a card in the Tasks page (or on the agent page) click **Pause**: a running agent stops at once (the workspace stays), nothing is retried, and the card moves to *Paused* ("paused by operator"). **Resume now** starts it again like a restart. In the *Modelle* list in the collapsible block below the head of the Tasks page, **Pausieren** next to a model family (e.g. `fable`) stops its running agents and keeps every issue of that model waiting (reason `model_hold`), while the other models keep running; no issue moves to another model. **Fortsetzen** retries them at once, as slots allow. With `curl`: `POST /api/v1/<identifier>/pause` and `/resume`, `POST /api/v1/models/<model>/hold` and `/release`. Board changes (comments, labels, column moves, also to `Backlog` and back) do not lift these pauses; an issue reaching a terminal column or leaving the board does. Both survive a restart. The same rights as restart apply (`SYMPHONY_ALLOW_REMOTE_CONTROL` on a non-loopback address). |
| Poll now instead of waiting 30 s | In the header of any page click **Jetzt pollen**, or `curl -X POST http://127.0.0.1:4000/api/v1/refresh` |

If the `WORKFLOW.md` is invalid after a change, Symphony keeps running with the last valid version. It only starts
new agents again once the error is fixed. The message is in the log and in the dashboard.

## Failures and retries

If a run fails, Symphony tries again. Reasons can be a failed hook, an agent error, a timeout or a stalled session
(10 minutes without activity). The wait doubles each time: 10 s, 20 s, 40 s and so on, at most 10 minutes
(`agent.max_retry_backoff_ms`). The dashboard shows the issue card as *Retrying*, with the reason and the next attempt. On the next
attempt the agent knows from `attempt` that there is earlier work in the workspace. Symphony handles a reached
session limit separately, see [Session limit](#session-limit).

The **retry queue** and **Paused** are two different things: in the queue, Symphony has scheduled a next attempt
with a time for the issue (after a failure, a continuation or a session limit). *Paused* lists an issue that no time
is scheduled for: either the operator paused it (*paused by operator*, lifted only by **Resume now**, a terminal
column or leaving the board), or it is still active after `SYMPHONY_MAX_CONTINUATIONS` continuations (*paused after N
continuations*, lifted by any change on the board), see [Continuations and pausing](#continuations-and-pausing). An
issue whose model the operator paused is not under *Paused*: it waits in the retry queue (*Waiting*, reason
`model_hold`) until the model is resumed.

### Failures of result-driven stages

A stage of a role with [`result`](configuration.md#result-driven-transitions) ends with exactly one recorded result
(see [Result contracts](results.md)). When GitHub, an entry check, a reload or a human gets in the way, Symphony
behaves like this:

| Case | What happens |
|---|---|
| The result comment cannot be posted | `report_result` returns `comment_failed`: nothing is recorded and the issue stays. The agent calls it again; if it keeps failing, the stage ends [without a result](results.md#stages-without-a-result). |
| The move fails after the result comment (`status_failed`), e.g. a GitHub error or a token that may comment but not edit the project, or Symphony crashes between the comment and the move | The result stands; the labels stay as they are. The agent is told to end its turn, and the run ends after that turn (no reminder, no `on_missing_result`). The next dispatch completes the [interrupted transition](results.md#interrupted-transitions) without a session: the guard and the target's entry check again, then the move and the labels. A move that keeps failing is retried with the failure backoff, never with a new session. Symphony does not retry the mutation within one attempt: GitHub mutations are never retried, because a request that timed out may have been applied. A human who moves the issue in the meantime takes over: the recovery never undoes a move. |
| An entry check times out inside `report_result` (`check_timeout`) | Nothing is recorded and the issue stays. As the message says, the agent calls `report_result` once more; if that times out too, it ends its turn. A timeout is a runtime limit, not a missing result: the run ends after that turn without a reminder and without `on_missing_result`, and a continuation session runs the stage again (it counts toward `agent.max_continuations`). The second timeout in a row on the same commit [pauses the issue](#repeated-entry-check-timeouts): no further session, no third check run. |
| The test engineer's workspace differs from its start commit outside `pipeline.test_paths` | `report_result` returns `invalid_result` naming the files (the [path rule](results.md#path-rule-of-the-test-engineer)); nothing is recorded, no entry check runs and the issue stays. The engineer undoes the changes and reports again in the same session, or reports `blocked` for files it did not change (always accepted, the files are noted in the result). Only `passed` and `failed` are refused. If it never does, the stage ends [without a result](results.md#stages-without-a-result). If git cannot list the changes (or the workspace is no git checkout), the call fails with `tool_error` and nothing is recorded. |
| A check inside `report_result` runs longer than `claude.stall_timeout_ms` | No stall: stall detection pauses while an entry check runs (phase `RunningChecks`) and starts fresh after it. The check is bounded by `checks.timeout_ms`, the tool call by `checks.timeout_ms` plus one minute. |
| Reading the stage results at session start fails, e.g. `tracker_rate_limited` | The run fails with `results_read_error` before the agent starts (no agent cost) and is retried with the backoff above. No session runs without its history, so the round counters stay right. |
| `WORKFLOW.md` is reloaded in the middle of a stage | The session keeps the snapshot it started with: prompt, `max_turns`, role, routing (`on_result`, round limits), entry checks, `on_missing_result`, and the `workflow_hash` in the result's meta. Only the check after each turn (has the issue left the role's columns?) reads the current workflow. The next session uses the reload. |
| A comment of Symphony's own account carries a damaged marker (cut off, unknown version, invalid fields) | It counts as no result, and the log shows the warning `ignoring a damaged result marker` with the comment's URL. A damaged review marker may leave the round counters one short. Markers in comments of other accounts never count. |
| A human moves the issue during the session | Right before writing, `report_result` re-reads the issue: if it has left the role's columns, nothing is recorded (`issue_moved`) and the agent ends its turn, so a result never moves the issue back. After the turn the run ends (`role changed` or `issue left the active states`): the next role starts in a new session, or the issue is released. There is no "Stage ended without a result" comment and no `on_missing_result` move. A move right after the last turn is caught by the same check before `on_missing_result` applies. |

## Session limit

When your Claude subscription hits its usage limit (message `You've hit your session limit · resets 7:30pm`, the
5-hour window or a weekly limit), retrying after 10 seconds does not help. A limit applies either to the **whole
account** (session limit, weekly limit) or to **one model** (for example `You've reached your Fable limit. Switch to
another model to continue.`, or a weekly Opus or Sonnet limit). Model limits are described in
[Model limits](#model-limits). For an account-wide limit Symphony works in two stages:

1. **Retries:** Up to `SYMPHONY_MAX_SESSION_LIMIT_RETRIES` times (default 3), Symphony retries the issue after the
   first session-limit error, with the usual wait (10 s, 20 s, 40 s …).
2. **Waiting for the reset:** If the limit is still reached after that, the worker waits for the reset. `retry at`
   is the reset time plus 1 minute. With `0`, Symphony waits after the first error. After that it continues like a
   normal retry. If the card leaves the active columns or is closed in the meantime, Symphony releases the issue.

**Where you see it:**

- In the dashboard on the issue card: badge *Session limit*, window, reset time, `retry N of M` or
  *waiting for reset*, plus the original message. While waiting, the issue is not listed under *Paused*.
- On the agent page (`/issue?id=<identifier>`) as the notice *Session limit reached* with window, reset and retries.
  The run appears as `run_finished` with the result `session_limit` and as the event `session_limit_wait`.
- In `GET /api/v1/state` in the entry under `retrying[]`: `kind` is `session_limit`, and the field `limit` contains
  `window`, `resets_at`, `source`, `text`, `hits`, `max_retries`, `waiting`, `overage_disabled_reason` and
  `observed_at`. For other retries `limit` is `null`.
- In the [repository log](#logs-and-statistics) as `session_limit_wait`.

**How Symphony finds the reset:** First it takes the time from Claude Code's structured `rate_limit_event`
(`source` = `event`). If that is missing, it reads the time from the message (`source` = `message`, e.g.
`resets 7:30pm (Europe/Berlin)`). If the reset is unknown or more than 8 days ahead, the normal failure backoff
applies and the worker does not wait for a point in time.

**No new issues while waiting:** The 5-hour window (`five_hour`) and the weekly limit (`seven_day`) apply to the
whole account. While a worker waits for the reset of one of these limits, Symphony starts no new issues instead of
letting each of them run into the limit (each would create a workspace, fail right away and use up its own retries).
Running agents, retries and reconciliation with the board continue. The gate ends by itself when the wait ends (reset
reached, issue released, **Retry now**) or when a turn of any agent finishes successfully after the limit. If several
workers wait, the gate lasts until the latest time. The overview head then shows an amber chip *Dispatch pausiert*; its tooltip names until when, the window and the
issue. `GET /api/v1/state` carries the field
`health.dispatch_gate` (`reason`, `window`, `until`, `issue_identifier`, else `null`). Model limits, `overage` and
limits without a known window never close this gate.

### Model limits

A limit whose message names a model family (`fable`, `opus`, `sonnet`, `haiku`), or the structured windows
`seven_day_opus` and `seven_day_sonnet`, applies to that model only. Symphony then puts **the model on hold**:

- The issue that hit the limit leaves its agent slot and waits in the retry queue until the hold ends. There are no
  quick retries, because a model limit does not go away within seconds.
- No issue that would run on that model starts until the hold ends. Symphony resolves the model the same way as at
  dispatch: `Model: …` label, else the role's `claude.model`, else `claude.model`. Issues with the
  [Claude Code default model](configuration.md#claude) (no model configured) are never held.
- Issues on other models keep running and start as usual, in the same tick.
- **No fallback:** Symphony never moves an issue to another model. An issue labelled `Model: fable` runs on Fable or
  waits.
- The hold lasts until the reset plus 1 minute when the message names a reset, otherwise for `agent.model_hold_ms`
  (default 1 hour). Another limit of the same model while it is held extends the hold, it never shortens it.
- When the hold ends, the next issue of that model is the probe. If it hits the limit again, a new hold starts.
- **Retry now** on an issue that waits for a held model does not bypass the hold: the issue goes back into the queue
  until the hold ends.

The message wins over the event: the Agent SDK has no window for every model (there is no Fable window), so a model
limit can arrive with the window `seven_day`. A message like `You've hit your weekly Fable limit` is therefore a
Fable limit, and it does not stop the other models. Claude Code sometimes reports a limit as a successful turn whose
whole answer is the limit message; Symphony treats such a turn as a limit too (no continuation, and it does not count
as a successful turn). A normal answer that merely mentions a limit stays a normal answer.

**Where you see it:** the alerts dialog behind the bell and the *Modelle* list on the Tasks page list every held model (model, end of the hold, original message), and
waiting cards say *Waiting for model fable (limit until …)*. `GET /api/v1/state` lists the holds under
`model_holds[]` (`model`, `source`, `since`, `until`, `text`, `issue_identifier`), and waiting issue rows carry
`model_hold` (`model`, `source`, `until`, else `null`). A model the operator paused from the dashboard has a hold with
`source: "operator"` and `until: null`; it may coexist with a limit hold, and the model is available only when
neither holds it. `model_controls[]` lists every model family in use with `paused` (by the operator) and
`limit_until`. The issue timeline and the [repository log](#logs-and-statistics) show
`model_hold` and `model_hold_ended`.

**Restart:** holds are stored in `<logDir>/state/<repositories>.json` (one file per instance, named after the
configured repositories, so several instances can share one log directory) and restored on start; holds that ended
in the meantime are dropped. Several Symphony instances on one subscription do not share holds: each one hits the
limit once and then holds the model.

**Limitations:**

- The wait for an account-wide limit is kept in memory only. If you restart Symphony, it is forgotten: the issue is
  fetched again like any active issue and starts, and if the limit is still active, the process starts over. Model
  holds survive a restart (see [Model limits](#model-limits)).
- Only session limits of a Claude subscription count. Rate limits (HTTP 429) of an `ANTHROPIC_API_KEY` remain
  ordinary failures with backoff.
- A model limit holds only the affected model. Issues with a different model keep running.
- **Retry now** (section [Intervening while Symphony runs](#intervening-while-symphony-runs)) ends the wait right
  away, for example after topping up credits (`overage_disabled_reason` = `out_of_credits`). The retry counter then
  starts over. If the limit is still active, the worker is back in waiting mode after a few failures.

## Dependencies and sub-issues

An issue waits as long as something it depends on is still open. It stays in `Ready`, and Symphony starts it
automatically as soon as everything is done. Three kinds of dependencies count:

| Kind | How to create it |
|---|---|
| Relationship | In the issue sidebar under **Relationships → Blocked by** |
| Text in the issue | In the description, e.g. `blocked by #12`, `blocked #12` or `Blocked by: #12, #13`. `#N` means the same repository, others are written as `owner/repo#N`. |
| Sub-issues | In the sidebar under **Sub-issues**. The parent issue waits until all sub-issues are closed. Exception: an issue whose description starts with a [command](#commands-in-the-issue-refactoring) does not wait, because for it the sub-issues are the result of the run. A role with `wait_for_sub_issues` (the [autopilot](#autopilot-auto-code)) still waits: it only starts again once its sub-issues are closed. The architect's [work packages](#work-packages-for-very-large-changes) use the same wait. |

The `/concept` and `/plan` agent commands set both types at the same time: the relationship (`blocked_by` on
`create_sub_issue`) and the line `Blocked by #N` in the text. Both count as one dependency.

A dependency is done when the issue is **closed**; for a referenced pull request, when it is merged or closed.
Agents do not close issues themselves. So a dependency resolves as soon as you merge the related pull request with
`Closes #N`. That way the next issue builds on merged code. References to issues that do not exist are ignored.
`npm run dry-run` shows why an issue waits. The agent sees parent, sub-issues and dependencies in the prompt.

## Images and files in the issue

An agent reading an issue only sees text: an image in the description is a link, not a picture. So before every
session (after `before_run`), Symphony downloads the files uploaded to the issue's description and comments (images,
PDFs and other files dragged into the issue) into the workspace:

- `.issue-assets/attachment-<n>.<ext>` in order of appearance (the description first, then the comments), plus
  `.issue-assets/INDEX.md` naming each file's label and source. The directory is listed in `.git/info/exclude`, so no
  stage commits it, and it is replaced on every session.
- The prompt lists the files ([`attachments`](configuration.md#prompt-template)) and tells the agent to open each one
  with the Read tool before it plans or changes anything; a mockup counts as part of the requirements. The issue
  analyst describes what each attachment shows in its analysis comment, so you can check that it looked at them; the
  developer names the mockups it implemented.

Symphony downloads with its own GitHub token, which the agent never sees. Private repositories work: their image URLs
are signed for a few minutes, so the download follows right after reading the issue. The token is only sent to
`github.com` (the web host of a GitHub Enterprise endpoint); redirects to the signed storage URLs go without it.
A classic token with the `repo` scope is needed (fine-grained tokens cannot download attachments of private
repositories). Only uploads count: emojis and images from other sites are skipped. At most 20 files of up to 20 MB
each; a file that fails is listed in the prompt with its error, and the session starts anyway.

Tips for mockups: PNG, JPG, WebP or PDF (no SVG or Figma links: the agent cannot open them), one screen per image, a
meaningful alt text (`![Mockup desktop – start page](…)` instead of `![image](…)`), and no large transparent areas
(Claude Code's Read tool can fail on those).

## Commands in the issue (`/refactoring`)

A task that works the same in many repositories does not go into each repository, but once into Symphony as a skill
(`.claude/skills/`). An issue calls it with a command line: if the **first non-empty line** of the description is
`/<name>` (optionally with arguments), the agent loads the skill `symphony:<name>`. The issue text stays short, the
instructions live in the skill. Mechanics and selection rules:
[configuration.md](configuration.md#issue-commands).

Symphony ships these commands:

| Command | Purpose |
|---|---|
| `/refactoring [scope]` | Audit of a Laravel/Filament repository: context, baseline, bugs and refactoring candidates. The result is sub-issues. |
| `/refactor-safely` | Restructure without changing behavior, with tests as a safety net. Is the first line of every refactoring sub-issue. |
| `/auto-code [description] [wave=3] [checkpoint=5] [issue-models=auto]` | [Autopilot](#autopilot-auto-code): develops the repository continuously from its project description, in waves of sub-issues that are implemented right away. |
| `/concept <path> [issue-models=auto] [milestone=auto]` | [Concept to Backlog](#concept-to-backlog-concept): breaks down a concept (Markdown file) into epics and sub-issues with dependencies, as well as model and effort labels. Everything ends up in the backlog. |
| `/plan [<path>] [issue-models=auto]` | [List to Backlog](#list-to-backlog-plan): turns every item of a list (a file in the repository, or the issue description itself) into one sub-issue with a detailed implementation plan, dependencies and category, effort and model labels. Everything ends up in the backlog. |
| `/brain-garden` | Tidies the knowledge vault: duplicates, orphans and broken links become candidate notes. |
| `/release [vX.Y.Z]` | [Release per issue](#release-per-issue-release): once its *Blocked by* issues or epics are done, turns everything merged since the last tag into a version: bump, merge into the default branch, tag and GitHub release, fully automatic. |

### How the audit works

1. Create an issue in the target repository. Title e.g. "Refactoring audit", description just `/refactoring`, or
   with a scope `/refactoring app/Filament`.
2. Move it to **Ready**. The role `auditor` takes over (`fable`, read-only, no entry checks, budget from
   `roles.auditor.claude.max_budget_usd`).
3. The agent determines the context from `composer.lock` and `package.json` (PHP, Laravel, Filament, Livewire, Pest,
   Vite …), measures the baseline (tests, analysis, Pint, `composer audit`, `npm audit`, build) and analyzes with
   Laravel Boost (`search-docs` against the installed version, schema, routes). It **changes nothing**.
4. The findings become sub-issues of the audit issue, in the **Backlog** column (`tracker.provider.sub_issue_status`):
   first sub-issues for characterization tests, then refactorings (`/refactor-safely`, with `Blocked by #N` on the
   tests), then bugs (label `bug`, no command). Plus a report comment with context, baseline and checklist. The audit
   issue moves to **In review** and so becomes the epic.
5. You review the sub-issues, drop or extend them and move the ones to implement to **Ready**. The order follows from
   the dependencies ([above](#dependencies-and-sub-issues)): a refactoring waits until the test sub-issue is merged
   and closed.
6. A refactoring sub-issue takes the normal path developer → reviewer → In review. The developer first writes the
   tests that capture today's behavior and then changes no existing assertion. The reviewer checks the test diff and
   reports every behavior change as a blocker. Bugs are fixed by the normal developer flow, with a regression test
   that is red first and then green.

Sub-issues land in the backlog on purpose: an audit can produce 20 findings, and you decide which runs (and costs)
you start. To repeat an audit, move the epic to Ready again. The skill then continues instead of starting over: a
sub-issue with the same title is not created twice.

**Requirements.** The board needs the columns `Backlog` and `In review`. The target repository should have
`laravel/boost` as a dev dependency ([Laravel Boost](#laravel-boost)); without Boost the skill works with reduced
capability and notes that in the report. The token needs write access to issues and the project (classic: `repo` and
`project`).

**Limitations.** At most `roles.auditor.max_sub_issues` sub-issues are open at the same time (default 20); further
ones are listed in the report under "Not created". An unknown `/word` without a skill is an ordinary
issue. A command further down in the description does not count.

### Custom commands

1. Create `.claude/skills/<name>/SKILL.md` in the Symphony repository ([rules](../.claude/README.md)). The
   `description` should say that the skill is only loaded when the prompt asks for it.
2. A command without its own role runs in the role of the column (developer or reviewer) and only loads the skill.
   If it needs its own permissions or tools (read-only, create sub-issues, no checks), add a role with
   `commands: [<name>]` in `WORKFLOW.md` and a branch in the prompt (`{% when "<role>" %}`).
3. Check with `npm run dry-run`: the issue shows the role and `↳ command /<name> → symphony:<name>`. If the skill is
   missing, dispatch validation reports `no skill for /<name> in claude.plugins`.

## Autopilot (`/auto-code`)

With `/auto-code` Symphony develops a repository on its own. The only brief is the project description in the
repository. From it the agent plans new features, design, quality and maintenance tasks, implements them and then
plans the next ones. This continues until you stop the epic.

The work runs in **waves**:

```
Epic "/auto-code docs/index.md" → Ready
  → autopilot (fable, read-only): reads project description, roadmap, code on develop and your comments on the epic
  → wave N: 3 sub-issues directly in Ready (labels auto-code, category, effort), report on the epic
  → the epic stays "In progress" and waits until all sub-issues of the wave are closed
       per sub-issue: developer → PR into develop → entry checks → reviewer → "In review"
                      → Symphony merges the PR into develop, closes the issue, sets it to Done
  → the autopilot starts again → wave N+1
  → after wave 5, 10, …: checkpoint report and release PR develop → main, the epic moves to "In review"
```

The autopilot's instructions are in the skill [`auto-code`](../.claude/skills/auto-code/SKILL.md). It only picks ideas
that relate to the project description and are backed by the code, follows mixing rules (at most one maintenance
issue per wave, regular quality work, no repeated redesigns of the same page) and would rather pause than deliver
busywork ([criteria](../.claude/skills/auto-code/ideation.md)).

### Setup

1. **Project description:** The target repository needs a description with a clear goal, e.g. `docs/index.md`.
   The autopilot works through a roadmap (`docs/todo.md`) first. A section "Guardrails for the autopilot"
   with non-goals, priorities and design principles is strongly recommended
   ([template](../.claude/skills/auto-code/vision-template.md)).
2. **Integration branch:** create and push `develop` from `main` (`git switch -c develop main && git push -u origin develop`).
3. **Instance env:** `SYMPHONY_BASE_BRANCH=develop` (agents clone, branch and open PRs against `develop`) and
   `SYMPHONY_AUTO_MERGE=true` (Symphony merges approved PRs into `develop`). Then restart Symphony.
4. **Labels:** `npm run repo-init` → *Standard labels* creates `auto-code`, `feature`, `design`, `quality`,
   `maintenance` and `manual-merge`, See also `concept` and `epic`.
5. **Epic:** an issue, e.g. "Autopilot", with the description `/auto-code docs/index.md` (optionally `wave=3
   checkpoint=5 issue-models=auto`), moved to **Ready**. Text below the command line counts as part of the brief (e.g. focus areas).

Check with `npm run dry-run`: the epic appears with `role=autopilot` and `↳ command /auto-code → symphony:auto-code`,
during a wave with `waiting for sub-issues …`.

### Model per sub-issue (`issue-models`)

Without this argument, sub-issues run with the model from `CLAUDE_MODEL`. With the argument `issue-models`, the
autopilot sets a [model label](#choosing-the-model-per-issue) when it creates them:

| Argument | Effect |
|---|---|
| (missing) or `issue-models=off` | no model labels, `CLAUDE_MODEL` applies |
| `issue-models=fable`, `opus`, `sonnet` or `haiku` | all sub-issues get `Model: <value>` |
| `issue-models=auto` | the autopilot picks per issue by effort and risk: `Model: haiku` for small, low-risk changes, `Model: sonnet` as the normal case, `Model: opus` for wide reach and for complex issues (high risk, major upgrades, tricky dependencies). It never picks `Model: fable`: large issues get their design from a fable architect (complexity L and XL, see [Model and effort per role](#model-and-effort-per-role)) |

The label applies to the developer of the sub-issue; the other roles keep the model the `WORKFLOW.md` gives them. The autopilot states the label and the reason per
issue in the wave report. The labels `Model: fable|opus|sonnet|haiku` must exist in the repository (`npm run repo-init` →
*Standard labels*); if one is missing, the autopilot reports it and the issue runs with `CLAUDE_MODEL`. The argument
applies to every wave of the epic; to change it, edit the command line in the description.

### Effort per sub-issue (`issue-efforts`)

Without this argument (or with `issue-efforts=off`), sub-issues get no effort label: the developer runs with the
model's default effort and the architect with `high` (see [Model and effort per role](#model-and-effort-per-role)).
With `issue-efforts=auto` every sub-issue gets `Effort: medium` (S) or `Effort: high` (M).

### Steering and stopping

| You want to | How |
|---|---|
| get something specific next | Comment on the epic, e.g. "Next: PDF export of the invoice". The autopilot gives requests priority and says in the report what it did with them. |
| reject an idea | Close the sub-issue as **not planned**. The autopilot never suggests it again, not even reworded. |
| merge a PR yourself | Label `manual-merge` on the issue or PR. Symphony leaves it in "In review". Major upgrades get it automatically. |
| continue at a checkpoint | Review and merge the release PR (or not), answer questions on the epic, move the epic back to **Ready**. |
| pause | Move the epic to **Backlog**. Running sub-issues finish. Moving it back to **Ready** continues. |
| end | Move the epic to **Done**. |

An early checkpoint comes when you reject two or more sub-issues in one wave: then the direction is off. If the
autopilot finds nothing more that meets the criteria, it writes "Auto-Code Pause" and moves to "In review".

### Auto-merge into develop

`tracker.provider.auto_merge` merges as soon as the reviewer moves an issue to `on_enter` (here "In review"), so
after a passed agent review **and** passed entry checks:

- only pull requests from the issue branch (`symphony/issue-N` or the linked branch) into `base_branch`, never into
  the default branch, no drafts, nothing with the label `manual-merge`;
- squash merge of the reviewed commit (`expectedHeadOid`), then Symphony closes the issue (GitHub does not do that
  for merges into a branch other than the default branch) and sets it to **Done**;
- on a merge conflict the issue goes back to **In progress**, with a comment for the developer;
- without a pull request nothing happens (as with the handoff of auditor, analyst and planner); drafts, `manual-merge` and a
  failure stay in "In review" and get a comment with the reason.

Auto-merge applies to all issues of the instance, not only to those of the autopilot. Your own issues are therefore
also merged into `develop`. Only what you take over in a release PR reaches `main`.

### Limits and costs

- An epic holds at most 100 sub-issues (GitHub). From 80 on the autopilot writes a handoff; then create a new epic
  and copy the section below the command line.
- The wave is only done when **all** of its sub-issues are closed. A sub-issue in "Blocked" stops the autopilot
  until you resolve or close it.
- Costs: per wave one autopilot run (`roles.autopilot.claude.max_budget_usd`, default $10) plus developer and reviewer
  runs per sub-issue. Ways to slow it down: smaller waves (`wave=2`), more frequent checkpoints, few parallel agents,
  a cheaper model for implementation (`CLAUDE_MODEL=sonnet`).
- The autopilot does not see the UI; the developer checks it with screenshots. It therefore writes design issues with concrete, testable criteria and demands screenshots for visual ones. It never plans screenshots away without a reason from the repository (file:line).

## Concept to Backlog (`/concept`)

`/concept <path>` turns a concept into a work plan on the board. You write the concept as a Markdown file in the
repository (e.g. `docs/index.md`), create an issue with the description `/concept docs/index.md` and move it to
**Ready**. The `analyst` role (`fable`, read-only, no entry checks) reads the concept, checks what the code can already
do, and creates two levels of issues:

```
#10 /concept docs/index.md                         → In review once the plan is in place
├─ #11 (E1) Epic: User management                  Backlog · labels epic, concept
│  ├─ #13 (E1-1) Feature: Sign-in                  Backlog · concept, feature
│  └─ #14 (E1-2) Feature: Roles and permissions    Backlog · concept, feature · blocked by #13
└─ #12 (E2) Epic: Billing                          Backlog
   └─ #15 (E2-1) Feature: Create invoice           Backlog · … blocked by #14
```

Every title starts with its key from the plan comment: `(E<n>)` for an epic, `(E<n>-<m>)` for an issue of that epic.
If the concept numbers its areas and requirements itself (`E2`, `E2-3`), the keys follow it. That way an epic and its
issues are easy to find on the board.

Every issue gets acceptance criteria, the reference to the concept section, tests, **dependencies** (GitHub
relationship and a `Blocked by #N` line) and a category (`feature`, `design`, `quality`, `maintenance`); `Effort: …`
and `Model: …` labels only on request (`issue-efforts`, `issue-models`). All of them land in **Backlog** (`tracker.provider.sub_issue_status`); they
only start when you move them to **Ready**. The instructions are in the skill
[`concept`](../.claude/skills/concept/SKILL.md), the breakdown rules in
[breakdown.md](../.claude/skills/concept/breakdown.md).

**Milestone.** Epics and issues of one run go into one GitHub milestone, which is created if it does not exist
(`milestone=<auto|off|<title>>`, default `auto`; the concept issue itself gets none). `auto` takes the highest of the
latest SemVer tag on the base branch (`vX.Y.Z` or `X.Y.Z`) and the open SemVer milestones and uses the next minor
version: tag `v1.4.0` and open milestone `1.5.0` give `1.6.0`, so two concepts one after the other land in `1.5.0`,
then `1.6.0`. Without any SemVer tag or milestone there is no milestone, and the report says so. `off` sets none;
`milestone=1.5.0` names one (text like "Release 1.5.0" in the brief counts the same). A closed milestone is never
reopened. The plan names the milestone: a continuation after an abort reuses it, an addendum uses it too unless it is
closed by now, then a new one is chosen like `auto`. The agent tools are `create_sub_issue` with `milestone` and the
read-only `list_milestones` ([GitHub adapter](adapters/github-project.md)).

### Setup

1. **Concept:** a Markdown file on the base branch (`SYMPHONY_BASE_BRANCH`, otherwise the default branch), because
   that is what the agent clones. It also reads relatively linked `.md` files one level deep. Goal, roles, functional
   areas, flows, non-goals and open questions make a good concept. **Mockups and screenshots** that the concept embeds
   or names (PNG, JPG, WebP or GIF, committed to the repository next to the concept) are shown as images in the epics
   and issues they belong to, see below.
2. **Labels:** `npm run repo-init` → *Standard labels* creates `concept`, `epic`, the `Model: …` and `Effort: …` labels
   and the categories. If a label is missing, the agent creates the issue without it and says so in the report; the
   name stays in the issue's `Labels:` line, and Symphony adds the label once it exists (see below).
3. **Issue:** description `/concept docs/index.md`, optionally `issue-models=auto|fable|opus|sonnet|haiku|off` (default
   `off`: no model labels, the model follows the issue's complexity, see
   [Model and effort per role](#model-and-effort-per-role)), optionally `issue-efforts=auto|off` (default `off`: no
   effort labels), optionally `milestone=auto|off|<title>` (default `auto`, see below) and below it text with focus
   areas or exclusions. Then move it to **Ready**.

Check with `npm run dry-run`: the issue shows up with `role=analyst` and `↳ command /concept → symphony:concept`.

### How a run works

1. The agent reads the concept and the state of the repository and classifies every area (present, partial, missing).
2. It cuts epics (2 to 10 issues, functionally self-contained) and issues (mergeable on their own, size S or M) and
   orders them by their dependencies. Every requirement of the concept ends up in an issue or under "Not created";
   gaps become questions, not invented issues.
3. It posts the comment **`## Concept Plan`** **before** it creates anything: tree, labels, order, a coverage list and,
   if the concept has images, which image goes into which issue.
4. It creates epics and issues, blockers first. An epic is created when its first issue is due. Issues with images get
   a section "Mockups and screenshots" with the pictures embedded (see below).
5. It posts **`## Concept Report`** with the tree including issue numbers, the reason for model and effort per issue,
   "Not created", open questions and notes. The concept issue moves to **In review**.

**Mockups and screenshots in the issues.** The agent opens every image the concept (and the Markdown files it links)
embeds or names, assigns it by what it shows, and embeds it as a picture in every epic or issue that implements it, so
you see it when you open the issue. The link is built from the repository host, owner and name and the commit of the
concept (`https://github.com/<owner>/<repo>/blob/<commit>/<path>?raw=true`, which also works in private repositories)
and stays the same even if the file changes later. The issue also names the file's path, because the developer opens it
from the checkout, and carries a criterion that ties the result to the mockup. Not embeddable are HTML mockups, PDFs,
SVGs, Figma links and images on other sites: the issue names them as text and the report asks for a PNG export. A
named file that is not on the base branch is an open question in the report. The agent never creates or converts
images. An addendum embeds new images only in the issues it creates; it cannot change existing issues, so the report
asks a human to add an image there.

**HTML mockups as images.** With `SYMPHONY_MOCKUPS_ENABLED=true` the agent has the tool `publish_mockup_images`: an
HTML mockup of the concept (`.html`, `.htm` below the concept's folder) without an image of the same name next to it is
rendered to `<name>.png` (headless Chromium, 1440 px wide, the whole page) and embedded like a PNG, marked "rendered
from `<file>.html`". A PNG next to the HTML file wins and nothing is rendered, except a PNG that Symphony rendered itself
(its commit carries the `Symphony-Mockup-Path` trailer): that one is rendered again, so a changed mockup gets a new image.
Rendering is offline: the page loads only files of the concept folder (no other host, no file outside the folder, no
symbolic link out of it), and the renderer sees no token or setting of Symphony. Per call at most 20 mockups, 20 s each
and 150 s in all by default ([settings](adapters/github-project.md#mockup-images)).

Where the PNGs land: Symphony commits each image through the GitHub API next to its HTML file
(`<concept folder>/<name>.png`) on the branch `symphony/concept-images-<issue>`, with a pull request into the base
branch, never directly to it. The issues link the image by the SHA of its commit, so the picture shows at once and
still does after the merge. The skill merges that pull request before its report when auto-merge allows it. Otherwise
it stays open for you, and the PNG reaches the base branch, and so the checkout of the developers, with that merge. A
mockup that cannot be rendered (time limit, page too tall, no browser in the image) stays text in the issue, and the
report names it with the reason. The agent itself still writes nothing.

**The `Labels:` line.** Every epic and issue ends with a line that names the labels the agent chose, e.g.
``Labels: `concept`, `feature`, `Effort: high` ``. Every tick Symphony reads that line in the descriptions of the
issues it reads anyway (the active columns, the merge-watch column and the backlog, `tracker.provider.sub_issue_status`)
and adds the labels the issue lacks and the repository has, with one label lookup per repository and tick. It never
creates a label and never removes one; `Type: …`, `Complexity: …`, `needs-human` and `awaiting-checks` in the line are
ignored. Only the description counts: the line must start at the beginning of a line, outside a code block, every name
in backticks (at most 50 characters, at most 20 names). A label the line names but the repository lacks shows as the
hint "Labels fehlen im Repository: …" on the task card and the issue page (`missing_labels` in the API); create it
(`npm run repo-init` → *Standard labels*) and the next tick adds it. Each added label is a `label_synced` event on the
timeline and in the repository history. Before the first start of an issue its labels are synced, so a `Model: …` or
`Effort: …` label of the line already applies to the first run; if the sync fails, the first start waits for up to
three ticks and then runs without the labels. Later starts of an issue that already ran never wait. A failing sync is
a warning in the issue's log (once per failure series), not a tracker error; if the changed backlog issues cannot be
read, the tick goes on without them.

To take a label off for good, remove it from the issue: once Symphony has seen a label of the line on the issue (or
added it), it never adds it again, also after a restart (remembered in `<logDir>/labels/`, one file per repository).
If you remove the label before Symphony saw it, also delete the name from the line.

The two comment headings are always English, whatever the language of the concept, because later runs search for them.
Concept issues started before the skill was translated may carry `## Konzept-Plan` and `## Konzept-Bericht`; the agent
treats them as equivalent.

By default (`issue-efforts=off`) the agent sets no effort labels: the developer runs with the model's default effort,
the architect with `high`. With `issue-efforts=auto` the labels follow size and risk
([tables](../.claude/skills/concept/breakdown.md#labels)): `Effort: low` for texts and configuration, `medium` for
small, `high` for medium-sized tasks and for data model, permissions, money or migrations. The agent never assigns
`Effort: xhigh` or `Effort: max`: a human sets them for a single issue. By default (`issue-models=off`) it sets no
model labels: the model follows the issue's complexity (see
[Model and effort per role](#model-and-effort-per-role)). With `issue-models=auto` it picks `Model: haiku`, `sonnet` or
`opus` (never `fable`); a fixed value puts the same model on all issues.

### Afterwards

| You want to | How |
|---|---|
| have an issue implemented | Move the issue from **Backlog** to **Ready**. If it has open blockers, it waits there and starts as soon as they are closed (pull request merged). |
| drop or change an issue | Close or edit it in the backlog before it goes to Ready. |
| extend the concept | Change the concept and commit it (to the base branch), put requests as a comment on the concept issue, move the issue back to **Ready**. The agent writes an **addendum** and creates only what is missing from the report. |
| recover from an abort | If a run aborts, Symphony continues it (or you move the issue back to **Ready**). The agent takes over the plan comment and creates only what is missing, without duplicates: the same title under the same epic returns the existing issue. |

**Do not move the epics to Ready**: they are containers. An epic with open sub-issues is not started anyway. Close it
by hand when all sub-issues are done.

### Limits

- At most `roles.analyst.max_sub_issues` (default 60) open issues at once; epics count, and so do the issues inside
  them. What no longer fits is listed in the report under "Not created". Once issues are done and closed, an addendum
  picks up the rest.
- Dependencies never point at an epic but at concrete issues, also across epics, never in a cycle.
- The agent changes nothing in the repository and does not see the UI; the developer checks it with screenshots. Design issues therefore get concrete criteria and, when visual, demand screenshots. The agent calls screenshots impossible only with a reason from the repository (file:line).
- Costs: one run per concept and addendum (`roles.analyst.claude.max_budget_usd`, default $20), plus later the runs of
  the issues you release.

## List to Backlog (`/plan`)

`/plan` turns a list into planned issues: **every item becomes exactly one sub-issue** with a detailed implementation
plan. Unlike [`/concept`](#concept-to-backlog-concept) it does not cut the work itself and creates no epics: the list
is the cut. The `planner` role (`fable`, read-only, no entry checks) reads the list, looks up where each item lands in
the code and files the issues directly below the plan issue:

```
#20 /plan docs/todo.md                          → In review once the issues are in place
├─ #21 Feature: Export invoices as CSV           Backlog · plan, feature
├─ #22 Design: Dark mode for the admin panel     Backlog · plan, design
└─ #23 Quality: Policy tests for invoices        Backlog · plan, quality · blocked by #21
```

The list comes from one of two places:

| Description | Source |
|---|---|
| `/plan docs/todo.md` | **File mode:** the file on the base branch (`SYMPHONY_BASE_BRANCH`, otherwise the default branch). An argument counts as a path when it contains `/` or ends in `.md` or `.txt`; if the file is missing, the issue moves to **Blocked**. Text below the command line narrows the brief ("only the section *Billing*"). |
| `/plan` followed by a list | **Description mode:** the list below the command line in the issue itself. Free text after `/plan` (`/plan Sprint 12`) is only its heading. |

An item is every top-level list entry (`-`, `*`, `1.`, `- [ ]`); indented entries and the text below an entry are its
details. Ticked entries (`- [x]`) count as done and become no issue. Example of description mode:

```
/plan

- Export invoices as CSV (filtered like the table)
- Dark mode for the admin panel
- Policy tests for invoices
  - only accountants may delete
```

Every issue carries the quoted item, the starting point in the code (`file:line`), a numbered **implementation plan**,
acceptance criteria, tests, risks and what it does not include, plus the labels: `plan`, a category (`feature`,
`design`, `quality`, `maintenance`), and only on request one `Effort: …` by size and risk (`issue-efforts=auto`) and
one `Model: …` (an `issue-models` argument other than `off`) ([tables](../.claude/skills/plan/labels.md)). If one item needs another, it gets a dependency (GitHub
relationship and a `Blocked by #N` line). The instructions are in the skill [`plan`](../.claude/skills/plan/SKILL.md).

### Setup

1. **Labels:** `npm run repo-init` → *Standard labels* creates `plan`, the categories and the `Model: …` and
   `Effort: …` labels. If a label is missing, the agent creates the issue without it and says so in the report.
2. **Issue:** description `/plan <path>` or `/plan` with the list below it, optionally
   `issue-models=auto|fable|opus|sonnet|haiku|off` (default `off`: no model labels, the model follows the issue's
   complexity) and `issue-efforts=auto|off` (default `off`: no effort labels). Then move it to **Ready**.

Check with `npm run dry-run`: the issue shows up with `role=planner` and `↳ command /plan → symphony:plan`.

### How a run works

1. The agent reads the list, numbers the items and checks per item what the code already has: **present** items
   become no issue, **partial** ones an issue for the missing rest.
2. It plans every item on its own, without splitting or merging items. An item too vague to plan becomes a question
   in the report instead of an issue; an item of size L stays one issue (with `issue-efforts=auto`: `Effort: high`) and a note that it should
   be split before **Ready**.
3. It posts **`## Plan Outline`** **before** it creates anything: items, labels, dependencies, order and coverage.
4. It creates the issues, blockers first.
5. It posts **`## Plan Report`** with the issue numbers, the reason for model and effort per issue, "Not created",
   open questions and notes. The plan issue moves to **In review**.

The two comment headings are always English, whatever the language of the list, because later runs search for them.

### Afterwards

| You want to | How |
|---|---|
| have an issue implemented | Move it from **Backlog** to **Ready**. With open blockers it waits there until they are closed. |
| drop or change an issue | Close or edit it in the backlog before it goes to Ready. |
| extend the list | Add items to the file (commit it to the base branch) or to the description, or comment on the plan issue, then move it back to **Ready**. The agent writes an **addendum** and creates only what is missing from the report. |
| recover from an abort | Symphony continues the run (or you move the issue back to **Ready**). The agent takes over the outline and creates only what is missing: the same title under the plan issue returns the existing issue. |

### Limits

- At most `roles.planner.max_sub_issues` (default 30, `SYMPHONY_PLANNER_MAX_SUB_ISSUES`) open issues at once; the rest
  is listed under "Not created" and picked up by an addendum once issues are closed. GitHub allows 100 sub-issues per
  issue.
- The agent changes nothing in the repository and does not see the UI; the developer checks it with screenshots. Design issues therefore get concrete criteria and, when visual, demand screenshots. The agent calls screenshots impossible only with a reason from the repository (file:line).
- Costs: one run per list and addendum (`roles.planner.claude.max_budget_usd`, default $20), plus later the runs of the
  issues you release.

> **Renamed role.** Up to this version the `/auto-code` role was called `planner`. It is now `autopilot`, and its
> limit is `SYMPHONY_AUTOPILOT_MAX_SUB_ISSUES`. An `.env` that still sets `SYMPHONY_PLANNER_MAX_SUB_ISSUES` now limits
> `/plan` instead.

## Release per issue (`/release`)

Instead of waiting for a set of epics and cutting the release by hand, put a release issue on the board together with
them, all in **Ready**:

```
#200 /release                                  → waits until #181–#189 are done
     Version after the epics E18–E26.
     Blocked by #181, #182, #183, #184, #185, #186, #187, #188, #189
```

1. Symphony does not start #200 while a blocker is open. An epic counts as done once all its sub-issues are closed,
   even if the epic itself stays open ([dependencies](adapters/github-project.md#dependencies)).
2. Then the `releaser` (`sonnet`, budget $5) reads what was merged into `SYMPHONY_BASE_BRANCH` since the last `vX.Y.Z`
   tag, picks the version (`/release v2.3.0` sets it; otherwise MAJOR for breaking changes, MINOR for features, PATCH
   for the rest), posts a `## Release Plan`, bumps the version files and `CHANGELOG.md` on `release/vX.Y.Z` and opens
   a pull request into the base branch.
3. `publish_release` merges that pull request when its checks pass, merges the base branch into the default branch
   (`Release vX.Y.Z`, merge commit), tags `vX.Y.Z` and creates the GitHub release with the notes. Symphony posts the
   `## Release Report`, closes #200 and moves it to Done.

Requirements: `SYMPHONY_RELEASE_ENABLED=true` ([configuration](adapters/github-project.md#releases)); a token that may
merge into the default branch. The bump may only change version files and `CHANGELOG.md`; anything else stops the
release. If checks are still running after a few attempts, or something fails (red checks, a conflict, the label
`manual-merge`), the issue goes to **Blocked** with the reason; moving it back to Ready continues where it stopped,
without a second pull request, tag or release. Releases of several stages are just several release issues, each
blocked by its epics (and by the previous release issue, so the versions keep their order).

In a repository with a [staging branch](#staging-per-issue-staging), step 3 is yours: Symphony prepares the pull request
`release/vX.Y.Z` → default branch from the staging branch, comments what to do (`## Release Prepared`) and moves the issue
to **In review**. You merge it, push the tag and merge the default branch back into the base branch.

## Staging per issue (`/staging`)

For repositories that deploy a `staging` branch: the agents merge many issues into `SYMPHONY_BASE_BRANCH`, and none of
that deploys. When you want to try the result, put one issue on the board:

```
#210 /staging                  → waits until #201–#204 are done
     Blocked by #201, #202, #203, #204
```

1. The `stager` (`sonnet`, read-only, budget $3) lists what is in the base branch but not on staging and writes an
   overview: what to test, what else is in, which migrations or new environment variables the deploy brings.
2. Symphony opens a pull request from a snapshot of the base branch into `staging` and merges it when its checks pass.
   Your repository's workflow then deploys the push.
3. Symphony posts the `## Staging Report`, closes #210 and moves it to Done. Whether the deploy worked, you see in GitHub
   Actions.

A package is always the whole base branch; leaving single issues out is not possible. The label `manual-merge` on the
issue stops it before the merge.

Set it up once: `SYMPHONY_STAGING_ENABLED=true`, and create the branch in each repository that should take part
(`git push origin origin/main:refs/heads/staging`). From then on `/release` goes through staging in these repositories.
Details: [github-project.md](adapters/github-project.md#staging).

## Continuations and pausing

If a session ends normally but the issue is still in an active column, Symphony starts a **continuation session**
after one second. The agent was not finished then, for example because `max_turns` was reached. So that an issue
does not use sessions endlessly, `SYMPHONY_MAX_CONTINUATIONS` limits these continuations. Every role change
(developer → reviewer and back) also starts a continuation session. With the value `6`, an issue gets at most seven
sessions: the first one and six continuations. If it is still active after that, it is **paused**:

- It stays reserved for Symphony, but no agent starts for it anymore. The log shows the warning `issue paused`, and
  the dashboard shows the issue card as *Paused*.
- It continues by itself as soon as something changes on the board: a comment from you (e.g. a hint for the agent),
  a changed label, an edited description or another column. Then a fresh session starts that reads your comment.
- If you move the card to a non-active column, the pause is lifted without starting anything.
- If you raise or remove the limit (`agent.max_continuations`, e.g. via `SYMPHONY_MAX_CONTINUATIONS` in the `.env`
  with a restart, or directly in the `WORKFLOW.md`), the pause is lifted as well.
- **Resume now** in the dashboard or `POST /api/v1/<identifier>/retry` (see
  [Intervening while Symphony runs](#intervening-while-symphony-runs)) resumes a paused issue right away. The
  continuation counter then starts over, and the next run is a normal attempt that `max_continuations` does not
  pause again immediately.

In detail: on every tick `#reconcile` re-reads all paused issues from the board. It lifts the pause when their column
or their `updated_at` has changed, or when `agent.max_continuations` was raised or removed. The issue is then a normal
candidate again. There is no timer: without a change, a raised limit or a click, the issue stays paused, even for
hours. A worker that waits because of a session limit is in the retry queue, not under *Paused*; see
[Session limit](#session-limit). Pressing **Pause** on such an issue turns it into an operator pause, which board
changes no longer lift (see [Intervening while Symphony runs](#intervening-while-symphony-runs)).

The pause and the count of continuation sessions are kept in the runtime state file and survive a restart of Symphony.

Failed runs do not count here. The retries with backoff described above apply to them.

### Repeated entry-check timeouts

A check that hits `checks.timeout_ms` twice on the same commit will most likely do so a third time. After the **second
`check_timeout` in a row on the same commit** Symphony therefore stops: no third check run, no further session. The
issue is **paused** in its column (`source=check_timeout`), gets the label `needs-human` (`pipeline.limit_label`) and
exactly one comment. It mentions the operator (`checks.timeout_mention` / `SYMPHONY_CHECK_TIMEOUT_MENTION`, default: the
owner of the board) and lists the column, the check, the commit and for both attempts the duration, the aborted step,
the host load and how many entry checks this instance ran at the same time. Unknown values read `unknown`.

**What counts:**

- Each run that hit the time limit, in a session (roles with and without `result`) and while Symphony completes an
  [interrupted transition](results.md#interrupted-transitions). With several named checks for a column, passing ones
  before the timed-out one do not reset the count.
- A new commit starts the count at 1 again, and so does another column. A gate that passes ends it. The merge commit of
  `checks.integrate_base` is no new commit in this sense.
- Exit 75 (the check never ran, its lock was busy) neither counts nor resets.

**How it goes on:** first remove the cause (raise `checks.timeout_ms`, or wait until the host is quieter). Then press
**Resume now**, **Retry now** or **Start now**, change the issue on the board (column, comment, label, edit), or push a new
commit to its pull request. Each of them lifts the pause and starts the count at 1. Without one, the issue stays
paused. If the label or the comment cannot be written, the pause stays and the log has a warning. A failed comment is
written again after the next restart of Symphony (the label goes out again with it); a failed label is not retried.

**Restart:** the pause and the count are kept in `<logDir>/state/<repositories>.json`. A restart neither lifts the pause
nor writes a second comment, as long as the first one was written.

**Limitations:**

- Symphony's own label and comment also change the issue. For 30 seconds after them, other changes on the board except
  a move to another column are not told apart from that and do not lift the pause.
- Commits are looked up about once a minute, in the workspace and on the open pull request. A push to a branch without
  an open pull request is not noticed: use **Resume**.
- A commit pushed from elsewhere before the first of the two checks started is taken for the known one: use **Resume**.
- `needs-human` stays on the issue after the pause until the next recorded result removes it.
- GitHub sends no notification for a mention of an organization, nor to the account whose token writes the comment. Set
  `SYMPHONY_CHECK_TIMEOUT_MENTION` to a person or team in these cases.
- After a downgrade, an older version takes these stored pauses for operator pauses: resume them by hand.

### Cost budget per issue

`agent.max_issue_cost_usd` caps the cost of one issue across all its stages (runs of every role, failed ones included).
Unset means unlimited; `claude.max_budget_usd` and `roles.<name>.claude.max_budget_usd` still cap each session.

- Before every dispatch (a new stage, a continuation, a retry) Symphony adds up the issue's `run_finished` costs in the
  repository history, plus a run that is still going. Once the sum reaches the cap, the next stage does not start. A
  stage that is running is never stopped; it may overshoot the cap.
- The issue is **paused** (`source=budget`): one comment on the issue says what was spent and how to go on, the timeline
  shows `issue_paused` with the cost, and the repository log gets an `issue_paused` line with `source=budget`.
- The figure comes from the history log, so the cap also holds after a Symphony restart. It uses the prices of
  `model-costs.yml` at the time each run was written. Without a history log, only a running run counts.
- Board changes (status, comments, labels) do **not** lift this pause. It ends when you raise or remove
  `agent.max_issue_cost_usd` (the issue resumes on the next tick), with **Resume now** or `POST /api/v1/<identifier>/retry`
  while the cost is below the cap (otherwise it pauses again, without a second comment), with **Start now** (a one-off
  override of the cap, the session runs in an extra slot), or when the issue reaches a terminal state or leaves the board.

## Model and effort per role

The shipped `WORKFLOW.md` follows "plan strong, implement cheaper": the architect designs larger changes with the
strongest model, the developer implements the design with a cheaper one, and the roles with a fixed task run with a
fixed model and effort. The design is a short, read-only session, while the implementation is the long loop of tool
calls, tests and fixes, and by far the largest share of the cost. A strong reviewer keeps the cheaper implementation safe.

| Role | Model | Effort | `Model:` label | `Effort:` label |
|---|---|---|---|---|
| issue-analyst | `sonnet` | `medium` | ignored | ignored |
| architect | `opus`, `fable` at complexity L and XL | label, else `high` | ignored | applies |
| developer | `CLAUDE_MODEL`, `opus` at complexity L and XL | label, else `CLAUDE_EFFORT`, else `medium` | applies | applies |
| test-engineer | `sonnet` | `high` | ignored | ignored |
| docs | `haiku` | `medium` | ignored | ignored |
| reviewer | `opus` | `high` | ignored | ignored |
| security-auditor | `opus` | `high` | ignored | ignored |
| auditor, autopilot, analyst, planner | `fable` | label, else `high` | applies | applies |

- The complexity comes from the issue's `Complexity:` label, which the issue analyst sets when it is missing
  (`roles.<role>.claude.model_by_complexity`, see [Roles](configuration.md#roles)).
- `model_label: ignore` and `effort_label: ignore` keep the issue's labels from changing a role. In the shipped
  `WORKFLOW.md` the labels therefore steer the developer (and the issue commands) only.
- **Escalate instead of starting expensive:** if the developer fails on an issue (review or test round limit,
  Blocked), give it `Model: fable` (or `Model: opus` below complexity L) and move it back; the next session uses it.
- Without a Complexity label the developer uses `CLAUDE_MODEL` and the architect `opus`.

## Choosing the model per issue

Every session uses the model of its role (see [Model and effort per role](#model-and-effort-per-role)), else the model
from `CLAUDE_MODEL`, unless the issue has a label `Model: …` and the role applies it (`model_label`). Then the model
from the label applies to that issue:

| Label | Model for Claude Code |
|---|---|
| `Model: fable`, `Model: claude-fable` | `fable`, always the latest Fable model |
| `Model: claude-fable-5-1` | `claude-fable-5-1` |
| `Model: opus`, `Model: claude-opus` | `opus`, always the latest Opus model (5.6) |
| `Model: opus-5-6`, `Model: claude-opus-5-6` | `claude-opus-5-6` |
| `Model: opus-5-5`, `Model: claude-opus-5-5` | `claude-opus-5-5` |
| `Model: sonnet`, `Model: claude-sonnet` | `sonnet`, always the latest Sonnet model |
| `Model: sonnet-5-6`, `Model: claude-sonnet-5-6` | `claude-sonnet-5-6` |
| `Model: sonnet-5-5`, `Model: claude-sonnet-5-5` | `claude-sonnet-5-5` |
| `Model: haiku` | `haiku`, always the latest Haiku model |

- `repo-init` only creates `Model: fable`, `Model: opus`, `Model: sonnet` and `Model: haiku`. Create the other labels from the table
  yourself in GitHub if you need them.
- Case does not matter. The `claude-` prefix is optional; Symphony adds it for values with a version. This also works
  for models without a standard label, e.g. `Model: claude-opus-4-8`.
- Without a model label, the role's model applies, else `CLAUDE_MODEL`. The same is true for an unknown value (e.g. `Model: gpt-4`) or for
  several labels with different models. Symphony then writes the warning `model label ignored` to the log and the
  dry run.
- The model applies to a whole session. If you change the label while an agent runs, the new model applies from the
  next session, i.e. the next continuation or retry. A paused issue continues after a label change, right away with
  the new model. This way you can retry a stuck issue with `Model: opus`, for example.
- Verification: `npm run dry-run` shows `↳ role …, model …` per issue (`default` without roles) and, with a label, `↳ model … (label "…")`. At start, the model is in the log line
  `dispatching issue` (`model=…`, with a label also `model_label=…`) and in the repository log at `run_started`.
  The dashboard shows the model Claude Code actually uses in the card’s *Model* field.
- In the prompt, the model labels are left out of the agent's label list. They do not matter for its work.
- You choose the thinking effort the same way, see [Choosing the effort per issue](#choosing-the-effort-per-issue).
- Do not confuse this with `claude.fallback_model` in the `WORKFLOW.md`: that is a fallback model in case the model
  is overloaded. If a label selects exactly that model, Symphony omits the fallback model for that session.

## Choosing the effort per issue

The effort controls how much Claude thinks and how thoroughly it works. It mainly affects cost, run time and quota:
`low` or `medium` are enough for small tasks (typos, docs, a config value), `xhigh` or `max` give a tricky issue more
room without changing the model. Every session uses the effort from `CLAUDE_EFFORT` (unset: `medium`), unless the issue has a label
`Effort: …`. Then the effort from the label applies to that issue:

| Label | Effort for Claude Code |
|---|---|
| `Effort: low` | `low` |
| `Effort: medium` | `medium` |
| `Effort: high` | `high` |
| `Effort: xhigh` | `xhigh` |
| `Effort: max` | `max` |

- `repo-init` creates all five labels, together with the model labels.
- Case does not matter. Other values (e.g. `Effort: hi`) are unknown.
- Precedence: `Effort:` label over the role's `effort` (`roles.<role>.claude.effort`) over `CLAUDE_EFFORT` (that is,
  `claude.effort` in the `WORKFLOW.md`). The shipped `WORKFLOW.md` ends at `medium` (`${CLAUDE_EFFORT:-medium}`); Claude Code's own default applies only if that line is changed. A role with
  `effort_label: ignore` keeps its own effort whatever the label says; in the shipped `WORKFLOW.md` these are the
  issue analyst, test engineer, docs agent, reviewer and security auditor (see
  [Model and effort per role](#model-and-effort-per-role)). The dry run then shows
  `↳ effort label on issue ignored by role policy`.
- For an unknown value or several labels with different levels, the effort without the label applies. Symphony then
  writes the warning `effort label ignored` to the log and the dry run.
- The effort applies to a whole session, just like the model: a label change takes effect from the next session.
- If a model does not support a level (e.g. Haiku), Claude Code lowers it by itself. Symphony does not check this.
- Verification: `npm run dry-run` shows `↳ role …, model …, effort …` per issue and, with a label,
  `↳ effort … (label "…")`. At start, the effort is in the log line `dispatching issue` (`effort=…`, with a label
  also `effort_label=…`) and in the repository log at `run_started` (`effort=…`, `default` without effort). The
  agent page shows it in the session start line.
- In the prompt, the effort and model labels are left out of the agent's label list (filter `without_agent_labels`).

## Setting up repositories (`repo-init`)

`repo-init` sets up the repositories from `GITHUB_REPOSITORY` interactively. There are three steps: the standard
labels (model, effort and the labels of the [autopilot](#autopilot-auto-code)), an issue that introduces Laravel
Boost, and the board columns. Further steps are added as entries in the same selection list. The installer
([`./install.sh`](install.md), menu item 7) runs it for you.

```bash
npm run repo-init                            # or ./repo-init.ts
npm run repo-init -- --env-file .env.website # different env file, as with npm start
npm run repo-init -- --task board            # one step without the menu (labels, laravel-boost, board; repeatable)
```

1. With several repositories, you choose which ones to set up. Enter means: all.
2. In the selection list you choose the step, e.g. `1) Standard labels`. `0` exits the script.
3. **Standard labels:** For each repository the script shows which labels it would create (`+`) or change (`~`),
   and asks before each change. It only updates existing labels with a different color or description, or archived
   labels, if you agree. It deletes nothing. A second run reports
   `All standard labels are up to date.`
4. **Laravel Boost:** The script looks for Laravel apps on the default branch (root or one level down). For each
   repository it reports `– no Laravel app`, `✓ Laravel Boost installed`, `= open issue #N` or
   `+ create issue "Set up Laravel Boost"`. After you confirm, it creates the issue: it describes
   `composer require laravel/boost --dev`, `boost:install`, the `.gitignore` entries and the `.ai/` folder. Drag the
   issue onto the board, and an agent introduces Boost via a pull request.
5. **Board columns:** The script reads the `Status` field of the board in `GITHUB_PROJECT_NUMBER` (and
   `GITHUB_PROJECT_OWNER`) and lists the columns `WORKFLOW.md` expects that are missing (`Design`, `Testing`, …). After
   you confirm, it adds them, each after its predecessor; existing columns keep their id, color and order, so cards stay
   where they are. This needs the `project` scope; without `GITHUB_PROJECT_NUMBER` the step is skipped.

The script uses `GITHUB_REPOSITORY` and `GITHUB_TOKEN` from the `.env`. A classic token needs the `repo` scope, which
the Symphony token already has. A fine-grained token needs *Issues: Read and write* and *Contents: Read* for the
repositories. The standard labels are in `src/repo-init/labels.ts`, the Boost step in
`src/repo-init/laravel-boost.ts`, the board columns in `src/repo-init/board.ts`; new setup steps are added in `src/repo-init/tasks.ts`.

## Testing the orchestration (E2E)

`npm run e2e` tests the orchestration on a real board. The script creates nine test issues with dependencies, all
with `Model: sonnet`. The agents only comment. It then starts its own Symphony instance and plays the reviewer: it
sets issues in `In review` to `Done` after 60 s and closes them. At the end it checks that never more than
`max_concurrent_agents` agents ran at the same time and that no issue started before its dependencies were closed.

`npm run e2e -- --scenario roles` instead tests the role flow developer → checks → reviewer → handoff: it generates a
workflow with the roles `developer` and `reviewer`, creates three test issues and checks their status history, the
lines `transition_denied`, `checks_finished` and `handed_off` in the repository log, and the limit for
`Agent review`. For this the board also needs the columns `Agent review` and `Blocked`.

`npm run e2e -- --scenario pipeline` runs the shipped bugfix pipeline (issue analyst → developer → test engineer →
reviewer) with a workflow generated from `WORKFLOW.md`, every role on Sonnet and without entry checks. Three test issues
cover a test loop (one failed test round), a review loop (one `changes_needed` round) and an analysis that ends in
`Blocked`. It checks the status paths, the stage results with their markers and rounds, the `bugfix` profile, the run
order and the cost per role. The board needs the columns `Testing`, `Agent review` and `Blocked`, and at least three
agent slots. About 14 Sonnet sessions, roughly USD 1–3 and 20–35 minutes.

```bash
npm run e2e                                  # uses WORKFLOW.md and .env, like npm start
npm run e2e -- --scenario roles              # role flow with a generated workflow
npm run e2e -- --scenario pipeline           # bugfix pipeline with a test loop, a review loop and a blocked analysis
node scripts/e2e/verify.ts logs/e2e/<time>   # check a run again later
```

Use a separate test repository with its own board: the issues are real, and every run costs Claude usage (about
USD 0.50 for the default scenario, USD 1–3 for `pipeline`). The script aborts if the board already has issues in
active columns. Scenario, options and checks are described in [docs/e2e.md](e2e.md).

## Dispatch order

One function, the **dispatch plan** (`src/orchestrator/dispatch-plan.ts`), decides what starts next. The poll, the
retry timers, `--dry-run` and the dashboard all read it, so the order shown is the order used.

1. **Continuations** (a session ended cleanly and the issue stays active). A continuation keeps the slot its session
   left: no new card takes it in the second before the continuation starts.
2. **Due retries** (failures and session limits past their backoff, and retries that already waited for a slot).
3. **New candidates** from the board.

Inside each group the order is priority (Priority field 1–4, others last), then the oldest issue, then the identifier.
With `agent.dispatch_order: column_first` the board column comes first: the rightmost column of
`tracker.active_states` (e.g. `Security review`) before the ones left of it, then priority, age and identifier inside a
column (see [`dispatch_order`](configuration.md#agent)).
With several repositories (`GITHUB_REPOSITORY=owner/a,owner/b`) the **repository rank** comes next, before priority:
issues of the first repository in `GITHUB_REPOSITORY` before those of the second, and so on; issues of an unknown
repository come last. The full order inside a group is: column (only with `column_first`), repository rank, priority,
age, identifier. The rank never moves an issue into another group: continuations and due retries still start before
new candidates. The order can be changed on the Tasks page (block *Repositories*, ↑, ↓, *Nach oben*, *Auf .env
zurücksetzen*) or with `PUT /api/v1/settings/repositories`; see
[Repository order set on the dashboard](configuration.md#repository-order-set-on-the-dashboard). With one repository
nothing changes. `npm run dry-run` prints the repository order in use when there are several repositories.
Free slots go down this list; an issue that waits for something else (a model hold, a column limit, open
sub-issues, a slot reserved for another role) takes no slot, the next one gets it. A retry in its backoff holds no slot. This puts finishing work ahead
of starting new work: while continuations run, new cards wait longer.

### Repositories on the Tasks page

The block *Repositories* on the Tasks page (`/tasks`, `/tasks#task-repos` opens it) manages the
[effective repository list](configuration.md#effective-repository-list) of the running instance. It is always there;
its summary reads *N · aus .env* or *N · im Dashboard geändert*. `.env` is never written: `GITHUB_REPOSITORY` is only the
starting value.

- **Rows:** one per repository in rank order: the rank, the name (the full name as tooltip, long names wrap), the
  source (*aus .env* or *im Dashboard hinzugefügt*), *pausiert* for a paused repository and the state of the last
  setup check: *nicht geprüft*, *geprüft · in Ordnung*, *geprüft · n Hinweise* (the hints below the row, e.g.
  *Standard-Labels fehlen*) or *kein Zugriff* with the reason. From two repositories on, **↑**, **↓** and **Nach oben**
  change the rank (see [Dispatch order](#dispatch-order)).
- **Prüfen** checks the repository again (access, board, labels) and shows the result below the form.
- **Pausieren** / **Fortsetzen:** a paused repository starts no new session; its issues wait with `repository_hold`,
  running agents keep working.
- **Entfernen** asks first (*Repository owner/name entfernen? Laufende Agenten laufen zu Ende, Workspaces und Logs
  bleiben liegen.*). The repository drains: running agents finish, nothing new starts. The last repository cannot be
  removed (the button is disabled).
- **Repository hinzufügen:** type `owner/name`; **Prüfen** only checks, **Hinzufügen** (or Enter) checks and adds. The
  result area shows access, board and the missing standard labels. Without access nothing is added; the result area reads
  *Kein Zugriff* with the reason (a listed repository whose check fails shows *kein Zugriff* in its row). **Fehlende Labels anlegen** creates the missing labels once the repository is in
  the list. Board columns and Laravel Boost are set up by `npm run repo-init`, not by the dashboard.
- **Auf .env zurücksetzen** (only after a change on the dashboard) returns to `GITHUB_REPOSITORY`: order, added,
  removed and paused repositories. When repositories drop out or pauses end it asks first and names them.

Every action answers at once, is announced to screen readers (*Repositories: …*) and keeps the focus on the same
button (after **Entfernen** on the input). An error shows for 8 seconds, then the block reloads. Without control
rights (a non-loopback address without `SYMPHONY_ALLOW_REMOTE_CONTROL`) the block only shows the list, without buttons
and form. Without `GITHUB_REPOSITORY` the instance serves every repository of the board; the block then reads
*Diese Instanz bedient alle Repositories des Boards. Setze GITHUB_REPOSITORY, um Repositories hier zu verwalten.*
The routes behind the buttons are in
[Managing repositories at runtime](configuration.md#managing-repositories-at-runtime).

![Repositories block with one repository at 1280 px](screenshots/693-tasks-repos-one-1280.png)
![Several repositories, one paused, at 1280 px](screenshots/693-tasks-repos-several-1280.png)
![Check result with hints at 1280 px](screenshots/693-tasks-repos-hints-1280.png)
![No access when adding at 1280 px](screenshots/693-tasks-repos-noaccess-1280.png)
![Several repositories at 390 px](screenshots/693-tasks-repos-several-390.png)

### Example: 3 slots with a developer and a reviewer slot

With `max_concurrent_agents: 3`, `max_concurrent_agents_by_state: { "Agent review": 1 }` and
`reserved_slots_by_role: { developer: 1, reviewer: 1 }` (see [Reserved slots](configuration.md#reserved-slots)):

1. Five issues in `Ready`, none in `Agent review`: two developers start. The third slot stays free; the other three
   issues wait with `the free slot is reserved for reviewer`. The slot bar reads
   `02 / 03 agents · developer 1/1 · reviewer 0/1 reserved · 0 free`.
2. An issue reaches `Agent review` while both developers run (moved by a human, or by a developer whose session then
   ends): its reviewer starts at the next tick in the reserved slot. Running developers are never stopped for it, and
   a slot a developer leaves goes to the next issue in `Ready`, so two developers and one reviewer run side by side.
3. A second issue reaches `Agent review` while the first is reviewed: it waits with `Agent review limit 1/1`, the column
   limit still applies.
4. A `/plan` issue in `Ready` runs as the planner, its own role: it never takes the developer's or the reviewer's
   reserved slot, only a slot that is free beyond the unused reservations.

With 2 slots instead of 3 the same reservations hold only one slot: every role can start on an idle instance, and two
developers can take both slots (see [Reserved slots](configuration.md#reserved-slots)).

Every issue in the plan carries a reason (`reason.code` and a text; times in the text are UTC):

| Code | Meaning | Example text |
|---|---|---|
| `ready` | starts now or at the next poll | `starts at the next poll`, `continues its session`, `retry 2 starts now` |
| `no_free_slot` | all `agent.max_concurrent_agents` slots are busy | `waiting for a free slot (3/3 busy)` |
| `column_limit` | `agent.max_concurrent_agents_by_state` of its column is reached | `Agent review limit 1/1` |
| `reserved_for_role` | the free slots are kept for other roles by `agent.reserved_slots_by_role` | `the free slot is reserved for reviewer`, `the 2 free slots are reserved for developer, reviewer` |
| `model_hold` | its model is on hold after a model limit | `model fable on hold until 2026-10-03 18:00 UTC` |
| `repository_hold` | its repository is paused in the [effective repository list](configuration.md#effective-repository-list); also continuations and retries, it takes no slot | `repository owner/repo paused by the operator` |
| `waiting_for_sub_issues` | its role has `wait_for_sub_issues` and sub-issues are open | `waiting for sub-issues owner/repo#7` |
| `session_limit` | a session-limit retry, or new sessions held back by the dispatch gate | `session limit (five hour): retry after the reset at …`, `new sessions paused until …` |
| `backoff` | a failure retry before its due time | `retry 2 after a failure at …` |
| `inactive` | a claimed issue left the active columns; its claim is released at the next check | `left the active columns ("In review"); released at …` |
| `paused` | paused after `agent.max_continuations`, after two [entry-check timeouts](#repeated-entry-check-timeouts), or at `agent.max_issue_cost_usd` | `paused after 3 continuation sessions; change the issue on the board to resume`, `paused: cost budget used up ($5.00 of $4.00); raise agent.max_issue_cost_usd or press Resume` |
| `blocked` | not dispatchable (assignee, open *blocked by*) | the adapter's note, e.g. `blocked by owner/repo#9` |
| `missing_label` | lacks a label of `tracker.required_labels` | `missing required label ai` |

## Dashboard and API

The dashboard only runs if `SYMPHONY_PORT` is set or you call `npm start -- --port 4000`. It listens on the address
from `SYMPHONY_HOST`, by default only on `127.0.0.1`. The header shows system status, workflow version, poll interval
and last poll. *Repositories* are chips in the status row of the head: the repositories from
`tracker.provider.repositories` (`GITHUB_REPOSITORY` in the shipped `WORKFLOW.md`) as links to GitHub (up to four
individually; from five on one button chip *N Repositories*); without the setting it shows *alle Repositories*. The
button opens the dialog *Repositories · N* (Esc, the close button or a click on the backdrop close it, the focus returns
to the chip): one row per repository in rank order with the rank, the repository as a GitHub link and the number of open
issues (*N offen*), below it the source of the order (*aus .env* or *im Dashboard festgelegt*) and the link
*Reihenfolge ändern*, which opens the block *Repositories* on the Tasks page (`/tasks#task-repos`). The dialog never
opens by itself and updates with the 2-second poll while it is open.

![Head with the chip 5 Repositories](screenshots/681-overview-repos-chip-1920.png)
![Dialog Repositories · 5 at 1920 px](screenshots/681-overview-repos-dialog-1920.png)
![Dialog Repositories · 5 at 360 px](screenshots/681-overview-repos-dialog-360.png)

The overview is a masonry grid of equally wide columns across the full page width: 1, 3, 4 and 6 columns at 390, 1440, 1920 and 2560 px. From 1220 px *Teams live* and *Agent-Aktivität* are two columns wide. The cards come in this order: *Teams live*, *Context-Budget*, *System*, *Kennzahlen · seit Start*, *Agent-Aktivität · letzte 30 min*, *Brain-Vitals*, *Brain-Zugriffe* (the last two only with a brain) and the stream *Agent activity*. There is no *Running* section and no alerts card: a running issue appears only as a row in *Teams live*, and alerts sit behind the bell (below).

*Teams live* shows one row per running issue: the avatars of its pipeline stations, role, action, context bar, run time and subagents, under the heading *Modell · Phase* (for example the model and the phase of the session). The row links to the team view of the issue. Without a running issue it reads *Kein Team spielt gerade · n Slots belegt · m in der Queue*. The *System* card shows tiles for CPU, RAM, disk, load, slots and GitHub API budget (with a GPU tile when `system.gpu` is enabled), coloured green below 80 %, amber from 80 % and red from 95 % utilisation; they reload every 10 seconds on their own, and an unknown value, or a failed request, shows "—".

The header of every page shows the chip **Board ↗**. It opens the GitHub project board Symphony polls in a new tab (`target="_blank"`, `rel="noopener noreferrer"`; title *<board title> auf GitHub öffnen*). The server fills it in on every page request from the project's URL and title (`ProjectMeta`), so a reload shows the current value. Without a known `https://` URL (not loaded yet, a fetch error, a tracker without a URL) the chip is missing and the page is otherwise unchanged.

The overview opens with a title block: the heading *Übersicht*, a subtitle (*n Teams spielen · m warten auf einen Slot · letzter Poll vor s s*, *noch kein Poll* without a poll; it turns amber when the poll is overdue) and status chips *Tracker ok* / *Tracker Fehler*, *Workflow gültig* / *Workflow ungültig* and, only with open write clashes, *n Write-Clashes* (amber), next to **Logs** and **Jetzt pollen**.

The bell in the header (on every page, between the board chip and the version) shows the number of active alerts as a badge: red as soon as one red alert (*Fehler*, *Write-Clash*) is among them, otherwise amber; without active alerts there is no badge. Its `aria-label` names the count and the errors (*Alerts: 3 aktiv, davon 1 Fehler*). A click opens a native dialog (Esc, the close button or a click on the backdrop close it, the focus returns to the bell; a new alert never opens it by itself) with *Aktiv · N*, newest first: workflow, tracker, dispatch, pricing and slot problems (*Fehler*, red), issues with the label `needs-human` (*Nach n Review-Runden an dich übergeben.*, from `review_rounds` of `/api/v1/state`), model holds (*Model-Hold*), the Brain alerts (*Write-Clash*, red; *Kandidaten-Rückstau*) and write clashes from the optional field `brain_clashes`. Each entry is a card with a coloured border, the kind as label, the relative time, a title and a text; the whole card links to its target (`/issue?id=…`, `/brain`, `/stats`). Without entries the dialog reads *Alles ruhig. Kein aktiver Alert.* Limit forecasts are no alerts any more: they appear as a hint in the *Context-Budget* card. The overview feeds badge and list from its 2 s poll; every other page does it from the shell, every 30 s and once on load: `/api/v1/budget`, then `/api/v1/state` and, when the state reports `health.brain_enabled`, the open clashes and the vitals of the brain, one request after the other. The same `localStorage` state (seen, history) is used everywhere, so every page shows the same number; a click on the bell marks the active alerts as seen. In a hidden tab the other pages pause and catch up as soon as the tab is visible again; a failing request keeps the last number (until the first answer the dialog says *Noch keine Daten*).

The card *Context-Budget · heute* shows two bars for the 5 h window and the week (percent in the window colour, red from 85 %; the percentage is the utilisation the SDK reports, the text says *laut SDK · Stand HH:MM*, or *geschätzt aus Tokens* when it is calibrated from the used tokens, or *—* with *Noch kein Event seit dem Reset* / *Noch kein Rate-Limit-Event* without any value; above 100 % the bar is full and the number stays real, e.g. *101 %*), hatched from the current use up to the limit only when a forecast (ETA) exists, with burn rate, expected limit time and reset (the week names the weekday: *Reset Mi 10:00*). While dispatch is paused for a window (`health.dispatch_gate` of `/api/v1/state`, `until` in the future) that window shows 100 % (or the higher SDK value) in red, without hatching, and the text *Limit erreicht · pausiert bis HH:MM*; it disappears with the next state without the gate. Between the 5 h bar and the week sits the foldable section *Verlauf* (open by default, closed at 640 px width or less; the choice is remembered per browser in `localStorage` under `budget.graph.open`) with the chart *Auslastung 5-h-Fenster* (pure SVG, from `GET /api/v1/budget/five-hour`, reloaded with every budget poll): the 5 h utilisation over time as an amber line with area, a red dashed 100 % line *5-h-Limit* that is always visible, the part above 100 % in red with *+n %* at the peak (in *7 Tage* only the dot), and pauses hatched: from the first rejected event of a window until its reset, and while the dispatch gate of `/api/v1/state` holds for `five_hour`, the running window's pause from its overrun (else from its last point; without a running window from now) until the gate ends. The text line of *24 h* / *7 Tage* counts the gate pause as well. The switch *Fenster / 24 h / 7 Tage* picks the range: *Fenster* shows the current window from reset − 5 h to the reset with the line *jetzt*, the dashed forecast to the reset and the marker *Limit ca. HH:MM*, which is the ETA of the bar (`forecast.eta` of `/api/v1/budget`; no marker without an ETA or once the window is over the limit or paused); *24 h* and *7 Tage* show one tooth per window with dotted reset lines. Below it a legend and a text line: *Fenster 09:00–14:00 · bei aktuellem Tempo Limit ca. 13:00, 60 min vor dem Reset* (or *reicht bei aktuellem Tempo bis zum Reset*), *Limit überschritten um HH:MM (Spitze n %) · pausiert bis HH:MM* (*Limit erreicht · pausiert bis HH:MM* for a pause without an overrun; *Reset HH:MM* without a forecast), or for 24 h / 7 Tage *21 Fenster · 7× über Limit · 516 min pausiert* (*nie über Limit*). Hovering (or tapping) a point shows its time (in *7 Tage* with the weekday) and percent, *(über Limit)* above 100 %. Without points it reads *Noch keine Auslastung im Zeitraum*. The list *Tokens je Rolle* (5 h window) lives on the statistics page (`/stats`, card *Tokens je Rolle · 5-h-Fenster*, descending by tokens, from `by_role` of `/api/v1/budget`). Below the chart sit one amber card per running session from 70 % context. Without any usage it reads *Noch kein Verbrauch heute*. The header chip *5h n %* shows the 5 h window (amber from 50 %, red from 85 %; *5h —* without a value) and links to `/#budget`. Its tooltip names the source (*72 % laut SDK (Stand 12:57) · Reset 17:50*, *… geschätzt aus Tokens …*, *Auslastung unbekannt*); during a `five_hour` pause the chip shows *5h 100 %* in red (on the overview, which polls the state, and, with the shell poll of the bell, on every other page).

With a brain (`brain.enabled`) the overview shows two more cards. *Brain-Vitals* has four tiles (*Notizen*, *Kandidaten warten*, *Links*, *Waisen ohne Links*; numbers in `de-DE`), a footer (*n Writes heute · n Reads · n Konflikte · letzter Commit vor …*; conflicts only when there are open ones) and, only with `brain.obsidian_url`, the button *In Obsidian öffnen ↗*. *Brain-Zugriffe* shows the 8 most recent brain accesses, one line each (time · role #issue · operation · note); the title reads *Brain-Zugriffe 8 von N* (N = the loaded accesses, at most 50) and the link *Alle auf der Brain-Seite →* leads to `/brain#zugriffe`, where the role filter and the search over path and purpose live. Without a brain, or when `/api/v1/brain/vitals` answers 404, both panels are hidden.

The queue itself (what runs, what starts next, what waits, is paused or blocked) is not part of the overview. It lives on the tasks page (`/tasks`) in the columns *Läuft*, *Als Nächstes*, *Wartet*, *Pausiert*, *Blockiert* and *Kürzlich erledigt*; see [Dispatch order](#dispatch-order) for the order and the reasons. *Up next* is numbered in the order Symphony starts the issues (`#1` takes the next free slot); *Waiting* holds retries before their due time (backoff, session limits, model holds), *Paused* issues held after `agent.max_continuations` or at `agent.max_issue_cost_usd` ([cost budget](#cost-budget-per-issue)). Controls such as **Pause**, **Start now**, **Retry now** and **Resume now** (*Pausieren*, *Jetzt starten*, *Jetzt erneut*, *Fortsetzen*) are on the cards of the Tasks page and on the issue page. If the agent works on a Laravel project, the issue page shows the **Laravel Boost** integration: whether Boost was ready for the session and how many Boost calls (MCP tools and skills) the agent made.

The panel **Agent-Aktivität · letzte 30 min** draws one bar per tool call of the last 30 minutes, positioned by time and coloured by role (height 20 px, or 8–42 px from `duration_ms` when the API delivers it), with the legend of all roles of the profile, a time axis (−30 min … jetzt), a text alternative (`aria-label`) and a reload every 30 s; more than 400 calls are thinned evenly to 400 bars, and without calls the strip reads *Keine Tool-Aufrufe in den letzten 30 Minuten*. The stream **Agent activity** below lists changes between polls, the agents' latest events and entries from the repository logs. Problems such as configuration or GitHub errors appear as alerts behind the bell. The **Logs** button opens the log entries in a sidebar with filters by repository, severity and text; from there (or by middle-clicking the button) a link leads to the full [logs page](#logs-and-statistics).

### Duration forecast (Dauer-Prognose)

For every released issue (an active column such as `Ready`, `In progress`, `Testing`, `Agent review`) Symphony
estimates when it is likely done, and when everything open is done. Issues in `Backlog` (or any other column that is
not active) get no forecast. The forecast has nothing to do with the [limit forecast](agent-claude.md#limit-forecast) of the token limits;
`/api/v1/budget` does not change.

**What is measured.** The lead time of finished issues of the same repository log
([repository logs](#logs-and-statistics)): from the first `run_started` to the regular handoff, i.e. the last result
that moved the issue to a column outside the active ones and not to a blocked column (usually `In review`), or the
automatic merge (`auto_merge`, `merge_retried`). Only such handoffs count: an issue that was stopped, or whose last
result sent it to `Blocked`, is no comparison. Waits for a human are left out of the time: `Blocked` (also after a
missing result, `missing_result`), `In review` until the issue comes back, and an operator pause (`issue_paused` until
`issue_resumed`). Waits for a slot, for checks and review rounds count, because they also happen to the next issue.
Only handoffs of the last **90 days** count.

**Comparison issues.** The forecast is the **median** of the comparison values, the range the **25th to 75th
percentile** (linear interpolation). The fallback chain needs at least **5** values per tier: same complexity and type
(the `Complexity:` and `Type:` labels; `stage_result` lines carry `complexity` and `type`), else the same complexity,
else all finished issues. With fewer than 5 issues there is no forecast and the reason *zu wenig Vergleichsdaten*. Log
lines from before the `type` field are read as issues without a type.

**Running and waiting issues.** A running issue counts from the column it is in: usual time from entering that column
to the handoff, minus the time it has already spent there (waits left out). The rest is never negative: an issue past
its usual time is shown as *länger als üblich* without an end time. Waiting issues are placed on the agent slots
(`agent.max_concurrent_agents`, including a dashboard override) in the order of the [dispatch plan](#dispatch-order):
running sessions keep their slot until their rest is over, a retry starts no earlier than its due time, and an issue
with open blockers (`Blocked by`) starts after its blockers end. The total (*Alles Offene fertig ca. …*) is the latest
end of all issues with a time.

**Reasons instead of a time.** Paused issues (*pausiert*), held models (*Modell pausiert*) and a dispatch pause after a
session limit (*Dispatch pausiert*) get a reason, not a time; the total leaves them out and names them (*ohne 2
pausierte Issues*). The same holds for *wartet auf Sub-Issues*, *nicht startbar* (missing label, not dispatchable), a
blocker that is not open in an active column or has no time itself (*Blocker ohne Prognose*) and blockers that block
each other (*Blocker im Kreis*); none of them stops the total of the others.

**Where it shows.** The cards of the tasks page (*fertig ca. 14:30 (noch ≈ 1 h 20 min)*), the issue page (rows
*Prognose* and *Grundlage*, e.g. *aus 12 Issues mit Complexity M und Typ feature, üblich 50 min – 2 h 10 min (ab
Spalte In progress)*) and the overview subtitle (the total). The API carries the same values as `duration_forecast`:
per issue in `issues[]` and `blocked[]` of `GET /api/v1/state` and in `GET /api/v1/<identifier>`
(`{ eta, start_at, remaining_seconds, overdue, usual_seconds, range: { p25_seconds, p75_seconds }, basis: { tier,
issues, complexity, type, from_state }, reason }`, `null` for an issue that is not open), and the total at the top of
`GET /api/v1/state` (`{ generated_at, eta, remaining_seconds, issues, overdue, without }`, `without` counts the issues
per reason). Symphony reads the log once per change of it (and once a day for the window); the 2-second poll only
reruns the cheap slot simulation.

**Limits.** It is an estimate from past issues of this installation, not a promise: human review time after the
handoff, a changed team size or unusual issues are not in it.

### Agent detail view (execution trace)

Clicking an issue card opens `/issue?id=<identifier>`, the issue's run as an execution trace; the breadcrumb reads
**Übersicht › #<number> <short title>**. At the top is the head card: chips with the issue number, the board column
with a dot (green and pulsing while a session runs, grey otherwise; outside a session the state such as Retrying or
Paused follows the column), **Runde <n> von <max>** (amber from round 2: 1 plus the review, test and security rounds
sent back so far, of `max_review_rounds`), **Profil <profile>** and **Komplexität <S|M|L|XL>** (from the
`Complexity:` label); the title; the meta line `<repo> · <branch> · HEAD <sha> · PR #<n>` (missing parts left out;
the pull request number is known once Symphony recorded a commit or merge of the branch); the key figures Laufzeit (all
sessions), Tokens, Kosten and Sessions; and the buttons **Pausieren** / **Fortsetzen** / **Jetzt starten** (only where
the [control routes](configuration.md#server) are allowed) and **GitHub ↗**. Below it, the **Bühne** (stage) shows one
seat per role in pipeline order plus **Du** last (In review · Merge, Done after the merge): done with a check mark and a
dark role ground ("<verdict> · <duration> · <model>"), returned with a red cross ("R1 failed · wartet auf R2"), waiting
dashed (docs and security say when they run), skipped greyed out. The stage edge takes the colours of the finished seats
up to the playing one. The playing seat has a spotlight, a pulse ring, a large equalizer and a context ring (amber from
70 %). The fields **Jetzt** (the newest tool call with its argument, a short form of its result, and the last four tool
calls), **Session** (context bar with the Auto-Compact mark at the role's [`claude.auto_compact_window`](configuration.md#claude) against the model window, else at [`budget.compact_threshold`](configuration.md#budget),
turn of max, duration, model and effort, tokens and cost) and **Subagents** (two-letter avatars, the running ones with a
pulse ring) show the live session, or "Keine Session aktiv" when none runs; then **Jetzt** still lists the last session's
tool calls. **Subagents** has one section per stage with at least one run: the running stage first with its live board, then the finished runs of each stage (newest first) with their persisted subagents (type, description, status with the reason of an error, duration, context and billed tokens, model), so a review from an earlier run stays visible. Empty texts: "Diese Session hat (noch) keinen Subagent gestartet" (running run) and "Keine Subagents in diesem Lauf" (finished run). Without any run the card is hidden. Up to 900 px the stage has four columns (two rows of seats on a phone) and no edge. Under the stage the **Partitur** (score, "Partitur · Ablauf seit HH:MM" with the start of the first session) has a lane column with one 44 px row per role in pipeline order (role dot and name) next to a shared time axis from the first session to now (or the last end, at least one minute); five marks show the start, 25, 50 and 75 % and the end, the last one in green as "jetzt HH:MM" while a session runs. Each session is a block in the role colour (a failed one in red) labelled with its verdict, or "Runde n · spielt" while it runs and glows; blocks narrower than 60 px drop their text. The stripes inside show the tool calls per minute: the more calls, the denser (period between 4 and 14 px, none without calls). A vertical arrow between lanes is a handoff with its verdict as label, in the sender's role colour or red for failing verdicts (`failed`, `request_changes`, `changes_needed`, `issues_found`, `blocked`, …); a dashed amber line marks each new round ("Runde n"), and a green line at the right edge shows while a session runs. Hovering or focusing a block shows role, round, duration, model and verdict; the score is at least 760 px wide and scrolls horizontally in its own frame. It loads
`GET /api/v1/<identifier>/team` with the page poll. The **Pipeline** section shows the same topology as the dashboard card in full size, plus
one row per agent station with its runs (count, last outcome, model, effort, times). Errors and retries appear as a
banner with the reason, the failed tool and the next attempt; *View details* jumps to the spot in the timeline.
The **Entry checks** section lists the newest entry gate (the `checks.on_enter` checks of a move) with every check of the column: pending, running (elapsed time against its timeout), passed, skipped, failed, timed out or broken, with a *from cache* label for reused results and the end of the output of a failed check as the agent got it. The commit statuses `symphony/<name>` link here. The section stays until the next gate or run starts.

Below the head card the page has two columns: the main column with Bühne, Partitur, Pipeline and Entry checks, and a
sidebar on the right (below the main column on narrow screens such as a 390 px phone). Under both columns a row of four
panels follows (they wrap below each other on narrow screens):

- **Ergebnisse**: one card per recorded stage result with the role dot, role and round (“Developer R1”), a verdict pill
  (green for ready, done, approved; red for failed and changes needed; amber for needs human or blocked), the summary
  cut to one line, **Kommentar ↗** to the result comment; findings and blockers fold out. Without results it says
  “Noch keine Stage abgeschlossen”.
- **Context-Verlauf · <role>** for the role with the most sessions (usually the developer): one line per round in the
  role colour (later rounds lighter), drawn from the context tokens of each model call in the session transcripts,
  a red dot with “compact” at each Auto-Compact, an amber dot at the current value of the running round, and a dashed
  red line at the Auto-Compact threshold of the team view (the role's `auto_compact_window` against the model window, else `budget.compact_threshold`). Rounds without a transcript are drawn from the context peak
  of their `run_finished` line in the [repository logs](#logs-and-statistics) (`GET /api/v1/history/entries`). The
  caption reads e.g. “R1: 1 Auto-Compact bei 84 % · R2 jetzt 48 %, Trend +0.8 %/min”; without any data it says
  “Kein Context-Verlauf verfügbar”.
- **Brain-Zugriffe · #<nr>** (hidden without `brain.enabled`): the six newest brain tool calls of the issue with time,
  operation in its colour, the note or search term and below it the purpose (“Zweck fehlt” without one); a rejected
  write is red with its reason and links to `/brain#clashes`. With more accesses “alle <n> →” opens
  `/brain?issue=<identifier>`; without any it says “Keine Brain-Zugriffe in diesem Issue”. **Brain →** opens the brain.
- **Changes · #<nr>**: up to eight files changed by the issue's commits (newest first, lines added and deleted summed
  per path), **Alle →** opens `/changes?issue=<identifier>`, and a card with the pull request (“PR #n · offen” or
  “gemerged”) and its checks (“Checks laufen”, “Checks grün”, “Checks rot”), or “noch keine PR”.

Panels and the sidebar reload with the page's poll. Below the panels the **Details** section holds three tabs
**Execution-Trace**, **Sessions (n)** and **Transkript**; they switch without a reload and follow the URL hash
(`#trace`, `#sessions`, `#transcript`; older `#transkript` links still open the transcript; without or with an unknown
hash the trace shows). **Sessions** lists every session with role, column, model, times and a link to its JSONL
transcript; **Transkript** reads the prompts, responses, thinking, model and tool calls of one session chosen in a list.

The **Execution-Trace** tab shows all sessions of the issue since the claim in chronological order, one row per entry
with time, kind and text: TOOL (“Edit src/http/ui/tokens.ts”), BRAIN (“brain_read Decisions/Glass-Tokens · Zweck:
Rollenfarben prüfen”), SUBAGENT (“Explore gestartet: liest test/http.test.ts”), MODEL (“opus · 18.2k in / 1.4k out ·
$0.09”, prompts, responses and thinking), RESULT (finished runs such as “Tester R1: failed → Developer”, errors) and
PHASE (phase changes and lifecycle: session started, retry scheduled, paused). Filters
(lifecycle, phases, model, tools, errors) and a search narrow it down. Prompts, responses and tool data are collapsed
and only rendered when expanded; errors are always visible in the entry. In the sidebar, Lebenszyklus, Token
(with a small chart per model call), Kosten per model and Run-Kontext (workspace, branch, commit, last entry
check) summarize the state. For Laravel projects the **Laravel Boost** section sits above them: whether the agent used
Boost (e.g. *The agent used Laravel Boost in this session: 3 MCP tool calls and 1 skill loaded*), which Boost tools
and skills how often, and what Boost provided: versions, guidelines (from which file, and whether Claude Code loads
them itself or they are in the system prompt), the skills and how many of them Claude Code actually loaded, the MCP
server with its allowed tools, and warnings if `boost:install` did not write guidelines or skills. Boost calls carry the Boost icon in the timeline. *Raw-Logs anzeigen* opens all events as a terminal log with
a severity filter. The page reloads on change events (`GET /api/v1/events`) and polls every 2 s as the fallback, and appends new entries without losing the scroll position.

Where the data comes from and where the limits are:

- Prompts, full responses, tool arguments and results, and tokens per model call come from the
  [session transcript](#logs-transcripts-and-workspaces). Without a log directory the timeline only shows the agent
  events (shortened texts).
- Claude Code reports the session's tokens and cost at the end of each turn; Symphony prices the values per model call
  with the same `model-costs.yml`.
- Symphony keeps at most the last 2,000 events of a claim. When the issue is released (moved to `Done` or out of
  the active columns, or at shutdown) the details are archived: timeline, sessions with their transcripts, the
  trace of the last run and the last entry check. The page then shows them with the state *Finished* and a note;
  the **Detail** button on the [logs page](#logs-and-statistics) leads there too. The archive is kept in memory
  (the last 200 issues) and, with a log directory, as one JSON file per issue under
  `~/.local/state/symphony/issues/`, so it survives a restart; a snapshot is written whenever a run ends. A new
  claim of the same issue starts a fresh timeline. The figures of every finished run are also in the
  [repository logs](#logs-and-statistics).

| Endpoint | Content |
|---|---|
| `GET /` | Dashboard |
| `GET /tasks` | Tasks page: the dispatcher queue in six columns (Läuft, Als Nächstes, Wartet, Pausiert, Blockiert, Kürzlich erledigt) with a reason chip per card, the glass pill with the slot controller (1 to 8) and the model-hold chips, and the actions Pausieren, Jetzt starten (place 1 only), Jetzt erneut (waiting for a retry), Fortsetzen (the existing control routes; no buttons without `controls.retry`), and the block *Repositories* (see [Repositories on the Tasks page](#repositories-on-the-tasks-page)); polls `/api/v1/state` every 2 s |
| `GET /changes` | Feed of the recorded code changes (commits and merges) and brain writes. Title block with a segment Alle/Code/Brain (with counts) and a Repository select; filters in the URL: `?type=code\|brain`, `&repo=owner/name`, `&issue=<identifier>` (exact). The feed is grouped by day (Heute · …, Gestern · …) and made of cards: icon tile, time, role, issue, kind chip (Commit, Merge, Notiz neu, Notiz geändert, Befördert, Verworfen, Schreiben abgewiesen), title, a meta line (repo · branch · hash, or folder · status), the files with two-colour bars (first 8, then "+k weitere") or a diff box of at most 5 lines, and a status chip (PR checks, gemerged, Kandidat · wartet auf dich, approved, Konflikt offen/gelöst, verworfen). A rejected write has a red border. Candidates have the buttons Befördern, In Obsidian öffnen ↗ (only with `brain.obsidian_url`) and Verwerfen (same POST as on `/brain`, only with remote control allowed); the chip changes without a reload. "Ältere laden" loads the next page. Right: "Heute in Zahlen" (code commits, brain changes, merged PRs, open conflicts) and "Hotspots · 7 Tage" (files and notes, with the clashes of a note). Without `brain.enabled` the Brain segment, note cards and note hotspots are missing |
| `GET /brain` | Brain page: title block (*Vault* path, number of commits, *In Obsidian öffnen ↗* only with `brain.obsidian_url`), the vitals (notes with a stacked status bar, links per note, orphans, broken links, writes / reads today with the share of the top folder), the candidate review oldest first (type as *Lesson*, *Repo-Wissen*, *Entscheidung*, *Agent-Notiz* or *Sonstiges*, the target folder, the first 200 characters), the graph around a repository index (folder colours, at most 24 nodes), the structure with seven entries and the write clashes with the week's balance. "Befördern", "In Obsidian bearbeiten ↗", "Verwerfen", "Rückgängig" and "Als gelöst markieren" show only when control is allowed (`controls.retry` of `/api/v1/state`); after a decision the card keeps a chip and "Rückgängig" until the page is reloaded. Reloads every 15 s. Without `brain.enabled` it shows only the title and a notice with a link to `docs/brain.md` |
| `GET /api/v1/changes` | One page of the change feed as JSON: `?type=code\|brain&repo=owner/name&issue=<identifier>&limit=50&tz=<IANA zone>&before=<id>`. `before` is the `id` of the last entry of the previous page (not a timestamp: commits of one second would be ambiguous); `limit` is 1 to 199. Answers `{ generated_at, entries, next_before, counts: { all, code, brain }, stats }`: `next_before` is the id for the next page or `null`; `counts` count all matches of `repo` and `issue` whatever `type` is; `stats` (`today`: commits, merges, files, added, deleted, brain (brain writes without conflicts) of the calendar day in `tz`; `hotspots`: the 10 most often committed files of the last 7 days) is `null` when `before` is set |
| `GET /issue?id=<identifier>` | Issue detail view (execution trace) |
| `GET /agent?id=<identifier>`, `GET /logs` | Permanent redirect (`301`) to `/issue?id=<identifier>` and `/stats`; the query string is kept |
| `GET /stats` | Statistics and analytics page; filters in the URL: `?period=7d` (default without `period`; segment Heute / 7 Tage / 30 Tage; `today`, `yesterday`, `7d`, `14d`, `30d`, `90d`, `month`, `last_month`, `all` or `custom&from=YYYY-MM-DD&to=YYYY-MM-DD`), `&repo=owner/name`, `&model=<id>`, `&effort=<level>`, `&role=<role>`, `&complexity=<S|M|L|XL|unknown>` (subagent evaluation section) |
| `GET /api/v1/history` | Overall statistics as JSON (no time range), optionally with `?repo=owner/name`; feeds the logs drawer in the dashboard |
| `GET /api/v1/history/analytics?from=&to=&repo=&model=&effort=&role=&complexity=&tz=` | server-side aggregated analytics for a time range (`from` inclusive, `to` exclusive, ISO timestamps, both optional): metrics with previous period, time series, models, efforts, roles (`by_role`: runs, tokens, cost, agent time and outcomes per role), stage results from the `stage_result` history lines (`by_profile`: results, issues, verdicts as `<kind>:<verdict>` counts, complexities, highest round and the runs and cost of the profile's issues; `verdicts_by_role`: the verdict distribution per role; `stage_results`: their number), repositories, issues (with the cost per role, i.e. the pipeline cost across all stages), results, run times, tools and integrations (`tools`), heatmap, top runs and most expensive issue pipelines (`top.pipelines`), anomalies. `tz` (IANA zone) determines buckets, weekdays and hours ; `budget`: `days` (per day: `peak_5h_tokens` = highest token use of a rolling 5-hour window ending that day, `limit_hits` = `rejected` rate-limit events of the account, `peak_5h_percent` = highest `unifiedWindows.five_hour.utilization` × 100 of the day's rate-limit events (else `utilization` × 100 for `rateLimitType: five_hour`; `rejected` counts as at least 100; can exceed 100; `null` without such an event; account-wide like `limit_hits`, the repository filter does not apply)), `compacts_by_role` and `avg_context_by_role` (percent) from the context fields of `run_finished`, roles without data are missing, `compact_windows_by_role` (newest logged `auto_compact_window` per role: tokens or `auto`; the stats card "Auto-Compacts je Rolle" shows it as the hint "Kein Run hat verdichtet – Auto-Compact-Fenster: …" when no role compacted); `budget_insights`: `limit_5h_tokens` (5-hour limit calibrated like the forecast, null without a hit), `limit_hits` (time, model and role of the rate-limit hits of the period) and `top_compact` (role and round with the most auto-compacts) and `peak_source` (`sdk` if at least one day has `peak_5h_percent`, else `tokens`); `roles_available`, `complexities_available`; `subagent_evaluation` (`note`, `rules`, `rows` per role × model: runs, `runs_with_subagent`, `delegation_rate`, `agents` calls per subagent type, `main_bash` total/avg/p50/p90, `subagent_token_share`, `finished_issues`, `cost_per_finished_issue` (all stages), `own_cost_per_finished_issue`, `returns` (review `changes_needed`, test `failed`, per issue), `findings` confirmed/refuted, null without verified review/security results) |
| `GET /api/v1/history/entries?from=&to=&repo=&issue=&event=&result=&order=desc&limit=200` | Log entries of a time range, filtered and sorted (at most 1,000) |
| `GET /api/v1/history/raw?repo=owner/name` | a repository's `.log` file as text |
| `GET /api/v1/state` | Overall state as JSON (`health.brain_enabled` tells the shell whether the brain is on): issues in flight (`issues[]` with `status` running/retrying/paused/queued, the dashboard `section` running/next/waiting/paused, `position`, `reason`, the pipeline `stages[]` and `review_rounds`, the review rounds since the last reset, `null` without a record), the dispatch plan (`queue[]`, see below), blocked issues (`blocked[]` with the reason, `reason_code` `column`/`blocked`/`missing_label`, `blocked_by`, `labels`, `updated_at` and `review_rounds`; `issues[]` and `blocked[]` carry `missing_labels`, the names of the issue's `Labels:` line its repository lacks, empty otherwise), `pipeline_config` (board columns, roles, blocked columns), running agents (`running[]` with `role`, `context` (`{ tokens, window, percent, compacts }`, the context fill of the session, `percent` `null` for an unknown window) and `subagents`: `running[]` and the last ten `finished[]` subagents with `tool_use_id`, `subagent_type`, `description`, `status`, `started_at`, `ended_at` and `tokens`), queue (`retrying[]` with `kind` and, for session limits, `limit`), agent slots (`limits`, see below), totals, health (`health.max_concurrent_agents` is the effective total; `health.tracker_api` is the tracker API budget from the rate-limit headers of the last GitHub response, `{ remaining, limit, reset_at, observed_at }`, `null` while unknown or for other trackers; `health.repositories` lists the configured repositories as `owner/name`, deduplicated, in configuration order, `null` = every repository on the board; `health.watchdog` is the [Blocked watchdog](watchdog.md#status-on-the-dashboard)'s heartbeat, `{ running, mode, started_at, updated_at, last_tick_at, stopped_at }`, `null` when it is not set up or never ran), `controls.retry` (whether restarting is allowed); `tracker.board` is `{ title, url }` of the polled board for the header chip *Board ↗*, `null` while unknown (before the first successful load, after a failed load that is retried on the next tick), for a tracker without a URL or without `https`; `duration_forecast` is the total [duration forecast](#duration-forecast-dauer-prognose) (`generated_at`, `eta`, `remaining_seconds`, `issues`, `overdue`, `without` per reason), and each entry of `issues[]` and `blocked[]` carries its own `duration_forecast` (`null` without one) |
| `GET /api/v1/events` | Server-Sent Events: `event: change` with `{ "at": <iso> }` on every orchestrator change (at most one per 500 ms, a change inside the window follows after it), `: ping` every 25 s. The pages reload on it and slow their polling to 30 s while connected; without the stream they poll as before |
| `GET /api/v1/system` | Host metrics as JSON: `current` (latest sample with `at`, `cpu_percent`, `memory`, `load`, `disks[]`, `gpu`), `history` (up to 360 samples, one hour, oldest first), `gpu` (`null` unless `system.gpu` is enabled) `cpu_count` (logical CPUs, the scale of the load; `null` without the collector), `host` (`hostname`, `container` from `SYMPHONY_CONTAINER` or `HOSTNAME`, `uptime_seconds` of the process) and `usage` (`workspaces_bytes`, `transcripts_bytes`, refreshed with `du -sk` every 10 minutes). Every entry of `disks[]` also carries `device` (st_dev). Unreadable values are `null`. |
| `GET /api/v1/budget` | Budget per window (`five_hour`, `seven_day`) plus `generated_at`: `used_tokens`, `burn_rate_per_min`, `utilization_rate_per_min` (slope of the SDK utilisation per minute, `null` without one), `resets_at`, `forecast` (`eta` from that slope with an SDK utilisation, else from tokens; `limit_tokens` may be `null`), `alert`, `by_role` and the SDK utilisation `sdk` (`utilization`, `resets_at`, `event_at`, `status`), `percent` (may exceed 100) and `percent_source` (`sdk`, `calibrated`, `none`). The SDK value comes from the latest rate-limit event of any type; once its reset has passed it is unknown (`sdk: null`), not 0 %. Details: [agent-claude.md](agent-claude.md#limit-forecast). |
| `GET /api/v1/budget/five-hour?range=window\|day\|week` | The 5 h utilisation over time for the budget chart (default `window`; any other value answers 400 `bad_request`). Fields: `range`, `now`, `from`, `to` (`window`: reset − 5 h to the reset; `day`/`week`: the last 24 h / 7 days up to now), `percent_source` (`sdk`, `calibrated`, `mixed` when both occur, `none` without points), `windows` (one per 5 h window: `start`, `resets_at`, `points` with `at`, `percent` (may exceed 100) and `rejected`, `peak`, `over_limit`, `over_limit_at`, `pause` (`from`/`to` or `null`), `current`), `forecast` (only for `window`: `from`, `to`, `eta`, `rate_pct_per_min`, else `null`) and `summary` (`windows`, `over_limit`, `paused_min`). The points come from the rate-limit events, the source per event: its SDK utilisation when it carries one (also for past windows, so values above 100 % stay), else tokens of the 5 h before it / the calibrated limit (rejected at least 100), else a rejected event counts as 100 %. A new window starts at a changed or reached reset, after 5 h without a point, or when the SDK utilisation falls; a falling calibrated value alone does not split. With an ETA the forecast line meets 100 % exactly at `eta`. `/api/v1/budget` stays unchanged. |
| `GET /api/v1/brain/vitals` | Brain index (E7-6a, E7-8): `notes_by_status` (`candidate`, `approved`, `deprecated`, `none`), `notes` (the same with `total`), `links` (`total`: distinct resolved note pairs, `per_note`: links / notes with one decimal, `0` without notes), `orphans`, `broken_links`, `candidates`, `writes_today` (successful write and append calls of the UTC day from the access log), `reads_today` (`total`: successful read, search, list and vitals calls of the UTC day; `by_folder`: `[{ folder, reads, pct }]` of the `read` calls per first-level folder, most first, `pct` of `total`), `clashes.week` (`total`, `resolved`: clashes of the last 7 days), `commits.total` (vault commits, `0` without git), `clash_window_min` (`brain.clash_window_ms` in minutes), `path` (`brain.path`) and `last_commit` (`sha`, `at`, `author` of the vault git, `null` without a commit), `obsidian_url` (`brain.obsidian_url`, `null` when empty) and `folders` (per vault folder with notes: `path`, recursive `notes_by_status` and `total`). The index reads every `.md` of the vault (not below folders starting with `.`) at startup and updates after each vault commit. `[[Link]]`, `[[Link\|Alias]]` and `[[Link#Section]]` count as one link; a link resolves by path, or by a unique file name; attachments are ignored. Orphans are notes without incoming link, except `Repos/*/index.md` and `README.md`. `404 brain_disabled` without `brain.enabled`. |
| `GET /api/v1/brain/candidates` | `{ candidates }`: the `status: candidate` notes with `path`, `title`, `type`, `repo`, `issue`, `role`, `created` and `target` plus `preview` (the first 10 lines of the body) (`target` is the frontmatter `target`, else the folder by `type`: `Decisions/`, `Lessons/`, `Issues/`, `Agents/`, `Repos/<repo>/`, `Inbox/`), oldest `created` first. `404 brain_disabled` without `brain.enabled`. |
| `GET /api/v1/brain/access` | One page of the brain access log, newest first: `?role=<role>&issue=<identifier>&q=<text>&limit=100&before=<cursor>`. `role` matches exactly (case-insensitive), `issue` matches the identifier exactly, `q` searches `path_or_query` and `purpose`; `limit` is 1 to 500 (default 100). Answers `{ access, next_before }`; every line has `purpose` as a string (`""` when the call gave none); pass `next_before` as `before` for the next page (`null` on the last). `404 brain_disabled` without `brain.enabled`. |
| `GET /api/v1/brain/clashes` | `{ clashes }` of the last 7 days, newest first, `?status=open\|resolved` (else `400`): `id`, `path`, `runs`, `roles` and `issues` (the roles and issue identifiers of the two runs, in the order of `runs`; `null` when unknown), `at`, `reason`, `status`, plus `base` (`content`, `hash` of the note when the write was rejected; from git when not stored), `attempted` (`content` the run tried to write; `null` when unknown) and `current` (the note now; `null` when missing). `404 brain_disabled` without `brain.enabled`. |
| `GET /api/v1/brain/graph?root=<path>&depth=2` | The notes around `root` (E7-7b), up to `depth` links away (outgoing links and backlinks; `1` to `3`, default `2`): `root` (the resolved index path), `depth`, `truncated` (true when the limit cut the graph), `nodes` (`path`, `title`, `status`, `type`, `missing`, `depth` = distance to the root; root first, then breadth-first, at most 150) and `edges` (`from`, `to`, `broken`; only between nodes of the graph). A broken link is a node with `missing: true` and the link target as `path`. `root` is matched against the index with or without `.md`, case-insensitive. `400 bad_request` without `root` or with another `depth`, `404 root_not_found` for a note that is not in the index, `404 brain_disabled` without `brain.enabled`. |
| `POST /api/v1/brain/clashes/<id>/resolve` | Marks a clash resolved: `200 { id, status: "resolved" }`, `404 clash_not_found`, `409 already_resolved`. Control route (same guard as retry). |
| `POST /api/v1/brain/candidates/<path>/approve` | Promotes a candidate (`<path>` URL-encoded, e.g. `Inbox%2Fx.md`, checked like the brain tools: no `..`, nothing under `.obsidian/`, only `.md`, else `400`): `status: approved`, `updated`, moved to `target` (else the folder by `type`; `-2`, `-3`, … on a collision), committed as `human` with `approve: <path>`. Answers `{ path, previous_path, hash, sha }`; `404 note_not_found`, `409 not_candidate`, `409 name_not_unique` (the file name exists elsewhere, links by name would break; nothing changes), `409 invalid_target`, `500 vault_git_failed`. Control route. |
| `POST /api/v1/brain/candidates/<path>/reject` | Discards a candidate: `status: deprecated`, `updated`, the file stays; commit `reject: <path>` as `human`. Same answers as approve. Control route. |
| `POST /api/v1/brain/candidates/<path>/revert` | Takes back the last approve (`<path>` is the new path; the candidate is back at its old path) or reject of the note with `git revert` (as `human`, a new commit); the note is a candidate again. Answers `{ path, previous_path, hash, sha }` with `path` the old path; `404 note_not_found`, `409 no_approve_commit`, `409 revert_conflict` (the note changed since; the revert is aborted). Control route. |
| `GET /api/v1/activity?minutes=30` | Tool calls of the last `minutes` minutes (default 30, maximum 120) as `{ generated_at, minutes, since, events: [{ at, role, issue }] }`, oldest first. Covers claimed issues and finished issues still held in memory. The overview draws them as one bar per call, coloured by role. |
| `GET /api/v1/<identifier>` | Details of an issue: title, role, board fields (`issue`: column, labels, `missing_labels`, priority, parent, sub-issues, `blocked_by`, `dispatch_note`, `branch_name`), the workflow `profile` (null without one), `rounds` (`current`: 1 plus the review, test and security rounds sent back, `max`: the review round limit; null in archives from before), `pull_request` (number from the newest recorded change of the issue that knows one, else null), the pipeline stations (`pipeline`: per stage `status` `done`/`active`/`pending`/`skipped`, the `verdict` and `round` of the role's newest result, and per session the `verdict` and `round` it reported; `skipped` marks a stage the workflow profile or a `skipped` result leaves out, or one behind the issue's current stage that a result's target jumped over without a session there, such as the developer of an issue [split into work packages](#work-packages-for-very-large-changes) while it waits; a stage the issue came back before lies ahead again and is `pending`), the stage results (`results[]`: role, run, kind, verdict, summary, round, target, `head_sha`, `created_at`, `changed_files` (the files of an implementation result, empty for other kinds); empty for roles without `result`, and until a result-driven session has loaded them), workspace, attempts, sessions (`sessions`, each with `model` and `effort`), tokens and cost per model (`usage_by_model`), latest events, last error, last entry check (`last_check`), the newest entry gate (`gate`: `target`, `sha`, `started_at`, `finished_at` (`null` while it runs) and `checks[]` with every check of the column: `name`, `status` `pending`/`running`/`passed`/`skipped`/`check_failed`/`check_timeout`/`check_error`, `started_at`, `duration_ms` (of a running check the time so far), `timeout_ms`, `cached` (reused from an earlier run on the same commit), `exit_code`, `output` (of a failed, timed out or broken check the end of its output as the agent receives it, at most 6,000 characters); a finished gate stays until the next gate or run starts; `null` without a gate and for archived issues), `controls.retry`. For an issue the orchestrator released, the archived details with `status: "finished"` and `archived` (`archived_at`, `released`); `404` only when nothing is known about the issue `sessions[].subagents` and `run_trace.subagents` list the subagents per run, also after it ended (`run_trace.subagent_stats` is the undocumented `subagent_stats` of Claude Code). `duration_forecast` is the issue's [duration forecast](#duration-forecast-dauer-prognose) (`eta`, `start_at`, `remaining_seconds`, `overdue`, `usual_seconds`, `range`, `basis`, `reason`), `null` when the issue is not open. |
| `GET /api/v1/<identifier>/timeline?after=<seq>` | Timeline of the issue (live or archived): lifecycle, phase changes and agent events with a running `seq`; `after` returns only newer ones |
| `GET /api/v1/<identifier>/team` | Team view of the issue (live or archived): `seats` per agent role plus `you` (each with `status`, `verdict`, `duration_ms`, `model`, `round` of the newest result and `kind`, the result kind of the role, `human` for `you`), `active` session (null when none runs) with its last four tool calls, `turn` and `max_turns`, `model` and `effort`, `subagents`, score `blocks` per session (each with `subagents`, the persisted subagents of that run in the shape of `sessions[].subagents`; empty for an open run, whose live board is `subagents`, and in archives from before), `handoffs` between roles, `trace` (the last four tool calls of the newest session, also after it ended) and `compact_threshold` ([`budget.compact_threshold`](configuration.md#budget), the fallback mark), `compact_window` (global effective `auto_compact_window` in tokens or null) and `compact_windows` (per configured role). `tool_calls` counts only events still in the capped timeline |
| `GET /api/v1/<identifier>/transcript?run=<run>&from=<offset>` | Transcript of a session (without `run` the latest; live or archived), prepared as prompts, model calls, tool results; from byte offset `from`, continue with `next_offset`. With `&format=raw` the JSONL file |
| `POST /api/v1/refresh` | poll and reconcile now |
| `POST /api/v1/<identifier>/pause` | pause an issue (running, retrying, queued on the board, or paused after its continuations); a running agent stops at once, its workspace stays. Response `202` with `paused`, `issue_identifier` and `previous` (`running`, `retrying`, `queued`, `paused`). Errors: `404` (issue unknown), `409` (`already_paused`; `stopping`: its agent is already stopping or Symphony is shutting down), `403` as for retry |
| `POST /api/v1/<identifier>/resume` | lift a pause and start the issue right away (counters reset, attempt kept). Response `202` with `queued` and `issue_identifier`. Errors: `404`, `409` (`not_paused`; `stopping`: the agent is still stopping), `403` as for retry |
| `POST /api/v1/models/<model>/hold` | pause a model family (`fable`, `opus`, `sonnet`, `haiku`): its running agents stop, its issues wait. Response `202` with `model`, `paused` and `stopped`. Errors: `400 unknown_model`, `409` (`already_paused`, `stopping`), `403` as for retry |
| `POST /api/v1/models/<model>/release` | resume a model family; its waiting issues retry at once as slots allow. Response `202` with `model`, `paused` and `requeued`. Errors: `400 unknown_model`, `409` (`not_paused`, `stopping`), `403` as for retry |
| `PUT /api/v1/settings/agents` | change the agent slots (dashboard override). Requires `Content-Type: application/json` (else `415`), body at most 16 KiB (else `413`), e.g. `{ "max_concurrent_agents": 3, "max_concurrent_agents_by_state": { "Agent review": 1 }, "reserved_slots_by_role": { "reviewer": 1 } }`. Fields left out keep their value; `null` removes an override (the total, one column or one role). Total: integer `0`–`50`; per column: integer `1`–`50`, only active columns; per role: integer `0`–`50`, only configured roles. A total or reservation that leaves fewer slots than reserved is refused (a total of `0` is always allowed). Response `200` with `changed` and `limits`. Errors: `400 invalid_settings` with a message, `400 bad_request` (invalid JSON), `409 stopping`, `403` as for retry |
| `DELETE /api/v1/settings/agents` | remove the override: `WORKFLOW.md` applies again. Requires `Content-Type: application/json` like `PUT`; no body needed. Response `200` with `changed` and `limits`; `403` as for retry |
| `PUT /api/v1/settings/repositories` | change the repository order (dashboard override), e.g. `{ "order": ["owner/b", "owner/a"] }`: every configured repository exactly once, best first (case ignored). Requires `Content-Type: application/json` (else `415`), body at most 16 KiB (else `413`). Response `200` with `changed` (`false` when the order is the one in force), `source`, `repositories` and `requested_at`. Errors: `400 invalid_settings` (unknown, duplicate or missing repository, another field, fewer than two configured repositories), `400 bad_request` (invalid JSON), `409 stopping`, `403` as for retry |
| `DELETE /api/v1/settings/repositories` | return to `GITHUB_REPOSITORY`: the order, the added, removed and paused repositories set on the dashboard go (agents of a repository that leaves the list run to their end). Requires `Content-Type: application/json` like `PUT`; no body needed. Response `200` as for `PUT`; `403` as for retry |
| `POST /api/v1/settings/repositories` | add a repository, `{ "name": "owner/name" }` (exactly this field): the tracker checks access, board and labels first. Response `200` as for `PUT` plus `check` (the setup check: `access`, `board`, `labels.missing`, `hints` such as `labels_missing`, `board_empty`). Errors: `400 invalid_settings` (not `owner/name`, already in the list in any case, an instance without `GITHUB_REPOSITORY`, another field), `422 repository_no_access` (`{ error: { code, message }, check }`, nothing stored), `502 tracker_error` (GitHub unreachable, rate limit), `409 stopping`, `415` and `413` as for `PUT`, `403` as for retry |
| `DELETE /api/v1/settings/repositories/<owner>/<name>` | remove a repository from the list; `owner%2Fname` works too. Errors: `404 repository_not_found`, `400 invalid_settings` (the last repository), `400 bad_request` (a path that does not decode), `409`, `403` |
| `POST /api/v1/settings/repositories/<owner>/<name>/pause` and `/resume` | pause or resume a repository of the list (`changed: false` when it is already so). Errors as for remove |
| `POST /api/v1/settings/repositories/<owner>/<name>/check` | run the setup check for any valid name (also one not in the list); stores only the check. Response with `check`; `400 invalid_settings` for a bad name, `502 tracker_error` |
| `POST /api/v1/settings/repositories/<owner>/<name>/labels` | create the missing standard labels of a repository of the list (existing ones stay), then check again. Response with `labels` (`created`, `failures`) and `check`; `404 repository_not_found` outside the list, `502 tracker_error` |
| `POST /api/v1/<identifier>/force` | start an issue in *Up next*, *Waiting* or *Paused* now, in an extra slot beyond the limits, for one session. Response `202` with `started`, `issue_identifier`, `previous` and `slots` (`running`, `forced`, `limit`). Errors: `404`, `409` (`running`, `blocked`, `not_eligible`, `model_held`, `repository_held`, `invalid_workflow`, `stopping`), `502 tracker_error`, `403` as for retry; see [Retry now or Start now](#retry-now-or-start-now) |
| `POST /api/v1/<identifier>/retry` | restart a waiting (retry queue, including session limit) or paused worker right away. Response `202` with `queued`, `issue_identifier` and `previous` (`retrying` or `paused`). Errors: `404` (issue unknown), `409` (`running`: currently running; `not_waiting`: not waiting for anything; `stopping`: Symphony is shutting down), `403` (`control_disabled` on a non-loopback address without `SYMPHONY_ALLOW_REMOTE_CONTROL=true`; `forbidden_origin` for cross-origin requests and, on a non-loopback address, also without an `Origin` header) |

`queue[]` lists the [dispatch plan](#dispatch-order) without running and blocked issues, in order: Up next, then
Waiting (soonest first), then Paused. Each entry:

| Field | Content |
|---|---|
| `position` | place in the start order (1 = next free slot); `null` outside Up next |
| `issue_id`, `issue_identifier`, `state`, `priority` | the issue |
| `status` | `next`, `waiting` or `paused` |
| `kind` | `continuation`, `failure`, `session_limit` (retries), `new` (board candidate) or `paused` |
| `decision` | `start` (gets a slot) or `wait` |
| `reason` | `{ code, text }`, see the table in [Dispatch order](#dispatch-order) |
| `due_at` | when a retry is due; `null` for new and paused issues |
| `model` | the model the next session would run with; `null` = Claude Code default |

`counts` stays as before (`queued` = new candidates in Up next).

`limits` holds the agent slots: `max_concurrent_agents` and, per active column, `by_state["<column>"]`, each as
`{ effective, workflow, override }` (`override: null` = none set on the dashboard; a column with `effective: null` has
no limit of its own, only the total applies), per configured role `reserved_slots_by_role["<role>"]` as
`{ effective, workflow, override, running }` (`0` = no reservation; `running` = sessions of that role now),
`reservation_problem` (why the reservations are ignored, else `null`), `slot_problems` (always `[]`, kept for clients:
no reservation keeps a role from starting), plus `override_active` and `max` (the highest value the dashboard accepts, 50).

`repository_order` is the repository rank of the [dispatch order](#dispatch-order):
`{ source, customized, repositories: [{ name, rank, paused, source, open_issues, check }] }`, `source` `env` (the order of
`GITHUB_REPOSITORY`) or `dashboard` (set on the Tasks page or with `PUT /api/v1/settings/repositories`), `rank` from 1.
The list is the [effective repository list](configuration.md#effective-repository-list): `customized` is `true` when the
stored state changes anything (an order, an added or removed repository, a pause), per entry `paused` is `true` for a
paused repository (its issues wait with `repository_hold`) and `source` says where it comes from (`env` from
`GITHUB_REPOSITORY`, `dashboard` added on the dashboard). `check` is the last [setup check](configuration.md#managing-repositories-at-runtime) of the repository (from adding, checking or creating labels; kept in memory) or `null`. `health.repositories` holds the effective names. `open_issues` counts
the active issues of the repository: the rows of `issues` (running, waiting, retrying, paused) and of `blocked` (also
issues in a Blocked column). Backlog and terminal columns do not count. The repository is matched by the name in the
issue identifier, case-insensitively, and each issue counts once. `open_issues` is only in the state: the answer of
the repository routes carries `{ name, rank, paused, source, check }` and `customized` beside `source` (no `open_issues`). Without configured repositories the list
is empty; the Tasks page always shows the block (see [Repositories on the Tasks page](#repositories-on-the-tasks-page)).

```bash
curl -s http://127.0.0.1:4000/api/v1/state
curl -s http://127.0.0.1:4000/api/v1/owner%2Frepository%2312   # / as %2F, # as %23
curl -s -X POST http://127.0.0.1:4000/api/v1/refresh
curl -s -X POST http://127.0.0.1:4000/api/v1/owner%2Frepository%2312/retry
curl -s -X POST http://127.0.0.1:4000/api/v1/owner%2Frepository%2312/force
curl -s -X POST http://127.0.0.1:4000/api/v1/owner%2Frepository%2312/pause
curl -s -X POST http://127.0.0.1:4000/api/v1/models/fable/hold
curl -s -X PUT -H 'Content-Type: application/json' -d '{"max_concurrent_agents": 3}' http://127.0.0.1:4000/api/v1/settings/agents
curl -s -X DELETE -H 'Content-Type: application/json' http://127.0.0.1:4000/api/v1/settings/agents
curl -s -X PUT -H 'Content-Type: application/json' -d '{"order": ["owner/b", "owner/a"]}' http://127.0.0.1:4000/api/v1/settings/repositories
curl -s -X DELETE -H 'Content-Type: application/json' http://127.0.0.1:4000/api/v1/settings/repositories
curl -s -X POST -H 'Content-Type: application/json' -d '{"name": "owner/c"}' http://127.0.0.1:4000/api/v1/settings/repositories
curl -s -X POST -H 'Content-Type: application/json' http://127.0.0.1:4000/api/v1/settings/repositories/owner/c/pause
curl -s -X POST -H 'Content-Type: application/json' http://127.0.0.1:4000/api/v1/settings/repositories/owner/c/labels
curl -s -X DELETE -H 'Content-Type: application/json' http://127.0.0.1:4000/api/v1/settings/repositories/owner/c
```

The restart endpoint and the **Retry now** and **Resume now** buttons always work as long as the server listens on a
loopback address (`127.0.0.1`, `::1`, `localhost`). On another address (`SYMPHONY_HOST=0.0.0.0`, e.g. in a container
behind Traefik) the API responds with `control_disabled`, and the dashboard and agent page show a notice instead of
the buttons. With `SYMPHONY_ALLOW_REMOTE_CONTROL=true` restarting is possible there too, but only with an `Origin`
header that matches the `Host` (protection against CSRF, because the browser sends the proxy credentials with every
request). The browser sets it itself; with `curl` through the proxy you pass it:

```bash
curl -s -X POST -u <user> -H 'Origin: https://<domain>' https://<domain>/api/v1/owner%2Frepository%2312/retry
```

Whether restarting is allowed is shown in `GET /api/v1/state` and `GET /api/v1/<identifier>` under `controls.retry`.
The restart only skips the wait: Symphony checks again, as for every retry, whether the issue really starts (active
column, configuration, free slot).

### Retry now or Start now

**Start now** starts an issue in the same moment, even when every slot is taken: Symphony runs it in an extra slot
(limit + 1) for one session. When that session ends, its continuation, the hand-off to the next role or a retry waits
in the queue like any other work and starts only when a slot is free. Each click adds one agent to the shared
subscription; the dashboard asks first when no slot is free ("All 3 slots are busy. Start #123 in an extra slot?"),
and the slot bar counts forced sessions separately ("04 / 03 agents, 1 forced"). A forced session holds none of the
slots, so the regular slots keep filling from the queue.

| | **Retry now** / **Resume now** | **Start now** |
|---|---|---|
| Works on | *Waiting* and *Paused* | *Up next*, *Waiting* and *Paused* |
| Retry backoff, session-limit wait | skipped | skipped |
| Account-wide dispatch gate (session limit) | holds back new issues only | skipped |
| Free slot, column limits, reserved slots | respected: waits for a free slot | skipped: starts in an extra slot |
| Operator pause of the issue | lifted (Resume now) | lifted |
| Counters (continuations, session-limit hits) | reset | reset |
| Blockers, open sub-issues (`wait_for_sub_issues`), required labels, active column | respected | respected: `409` |
| Model on hold (limit or operator) | respected: waits | respected: `409 model_held`; release the model first |
| Repository paused | respected: waits (`repository_hold`) | respected: `409 repository_held`; resume the repository first |
| When it starts | at the next retry pass, if a slot is free | in the same request |

`POST /api/v1/<identifier>/force` answers `202` with `started`, `issue_identifier`, `previous` (`queued`, `retrying`,
`paused`) and `slots` (`running` including the forced sessions, `forced`, `limit`). Errors: `404 issue_not_found`
(not in *Up next*, *Waiting* or *Paused*), `409` with `running` (already running), `blocked` (open blockers or
sub-issues), `not_eligible` (missing required label, not in an active column), `model_held`, `repository_held` (the issue's
repository is paused), `invalid_workflow`
(dispatch validation fails) or `stopping` (Symphony is shutting down), `502 tracker_error` (the issue could not be
refreshed), `403` as for retry. The running entry in `GET /api/v1/state` has `forced: true`, `counts.forced` counts
them, and the issue's timeline and the repository log get a `worker_forced` line with the slot counts.

## Logs, transcripts and workspaces

| What | Where |
|---|---|
| Running logs (`key=value`) | Terminal (stderr). Also to a file with `--log-file <path>`, more detailed with `--log-level debug`. |
| Log per repository: what was worked on when, with tokens, model, cost and agent time | `~/.local/state/symphony/repositories/<owner>_<repo>.log`, see [Logs and statistics](#logs-and-statistics) |
| Transcript of every session (all agent messages as JSON lines `{ at, message }`, plus the prompt of each turn as `{ at, prompt: { turn, text } }`) | `~/.local/state/symphony/sessions/<workspace>/<time>.jsonl`. Choose another location with `--log-dir <folder>`. The [agent detail view](#agent-detail-view-execution-trace) shows it in a prepared form. |
| Archived details of finished issues (timeline, sessions, last run and check) for the agent detail view | `~/.local/state/symphony/issues/<owner>_<repo>_<number>.json`, written when a run ends and when the issue is released. |
| Change log: one `ChangeEntry` per commit of an agent session (subject, files with lines added and deleted, a diff excerpt of at most 5 lines per file, the role, the branch's pull request with its check state) and per merge by `auto_merge` (the branch's files against its base) | `~/.local/state/symphony/changes/<owner>_<repo>.jsonl`, one JSON object per line, appended after each session and merge; the newest 500 per repository are loaded at startup. |
| View a Claude Code session | in the workspace, `claude --resume <thread-id>`. The ID is in the log as `thread_id` and in the API (`/api/v1/<identifier>`). |
| Workspaces | `~/symphony-workspaces/`. They are deleted on `Done`; you can safely delete others by hand if no agent is running in them. |

## Logs and statistics

Symphony writes a running log for each repository, e.g.
`~/.local/state/symphony/repositories/owner_repository.log`. Change the folder with
`SYMPHONY_LOG_DIR` in the `.env` or with `--log-dir`. Each line is one event in `key=value` format:

```
ts=2026-10-04T09:16:19.000Z event=run_started repo=owner/repository issue=owner/repository#5 run=8f3c2a1b9d0e title="Feature: …" state=Ready attempt=null model=opus effort=high role=developer
ts=2026-10-04T09:17:00.000Z event=run_finished repo=owner/repository issue=owner/repository#5 run=8f3c2a1b9d0e … outcome=handed_off state="In review" turns=1 model=claude-opus-5-5 model_requested=opus effort=high total_tokens=153200 cost_usd=0.1491 agent_seconds=41 repo_runs=4 repo_tokens=556200 repo_cost_usd=0.5262 repo_agent_seconds=246
ts=2026-10-04T09:17:00.000Z event=model_usage repo=owner/repository issue=owner/repository#5 run=8f3c2a1b9d0e model=claude-opus-5-5 price=opus effort=high input_tokens=2800 output_tokens=1680 cache_read_tokens=123200 cache_write_tokens=12320 total_tokens=140000 cost_usd=0.1361
```

| Event | Meaning |
|---|---|
| `run_started` | An agent starts on an issue: time, issue, title, column, attempt, requested model (from the label `Model: …`, else `CLAUDE_MODEL`) and requested effort (from the label `Effort: …`, else `CLAUDE_EFFORT`). |
| `run_finished` | A run ends. It records the result (`handed_off` = handed off, `continuing` = still active, `failed`, `session_limit`, `stopped`, `stalled`, `shutdown`) and the column afterwards. Plus turns, the most used model (`model`, as Claude Code reports it, e.g. `claude-fable-5-1`), the requested model and effort (`model_requested`, `effort`, like `run_started`), tokens (input, output, cache), estimated cost and agent time. The `repo_*` fields are the repository's running totals. |
| `model_usage` | Tokens and cost of a run per model, with the run's `effort`. One line per model Claude Code reported for the session (a second model used internally gets a second line); a new model needs no change, it is logged under its own id. The tokens are counted from every model call as it happens, so a run that is stopped, stalls or hits a session limit before its turn ends still has its usage. |
| `issue_paused` | An issue was paused: after its continuation sessions, by the operator, or because its [cost budget](#cost-budget-per-issue) is used up (`source=budget`, with `cost_usd` and `max_issue_cost_usd`), or because its entry check [timed out twice](#repeated-entry-check-timeouts) (`source=check_timeout`, with `timeouts`, `target` and `check`). |
| `session_limit_wait` | The session-limit retries are used up: the worker waits for the limit to reset (`retry_at` = reset + 1 minute) and then continues. Fields include `window`, `resets_at`, `retry_at`, `hits`, `max_retries`, `source`. |
| `worker_restarted` | A waiting or paused worker was restarted via **Retry now** / **Resume now** or the API (`previous` = `retrying` or `paused`). |
| `worker_forced` | An issue was started with **Start now** or `POST /api/v1/<identifier>/force` in an extra slot (`previous` = `queued`, `retrying` or `paused`; `running`, `forced`, `limit` = the slot counts after the start). |
| `stage_skipped` | A stage was passed without a session ([skipping stages](configuration.md#skipping-stages-without-a-session)): `issue`, `title`, `role`, `from` and `to` (the columns) and `reason`. The issue's timeline has the same event with the comment URL. |
| `transition_recovered` | An [interrupted transition](results.md#interrupted-transitions) was completed without a session: `issue`, `title`, `role`, `from` and `to` (the columns) and `comment_url` (the result it completes). |
| `label_synced` | Symphony added a label from the issue's [`Labels:` line](#concept-to-backlog-concept) (`issue`, `title`, `label`, `state`); the issue's timeline has the same event. |
| `workspace_removed` | The workspace of an issue in `Done` was deleted. |
| `repository_order_changed` | The repository order of the [dispatch order](#dispatch-order) was changed on the Tasks page or reset to `.env` (`source` = `dashboard` or `reset`, `old`, `new`). |
| `repository_added`, `repository_removed`, `repository_paused`, `repository_resumed` | The repository was added, removed, paused or resumed [at runtime](configuration.md#managing-repositories-at-runtime) (`source` = `dashboard` or `reset`, `repositories` = the list after the change). |

The **statistics page** (`/stats`, button *Logs* in the dashboard) evaluates these files. At the top is a global
filter: **period** (today, yesterday, last 7/14/30/90 days, this/last month, all or a custom date range),
**repository**, **model** and **effort**. It applies to all sections and is kept in the URL. Clicking a model,
effort or repository in the bar charts sets this filter; clicking a bar in the activity chart zooms into that
period. The page shows:

- **Metrics**: runs, issues, tokens, estimated cost, agent time, average run time, cost and tokens per run,
  successful and failed runs, retry rate, paused issues. Plus a comparison with the previous period of the same
  length, but only if the logs fully cover that previous period.
- **Time series** for runs, tokens, cost and agent time. The granularity adapts: hourly up to 2 days, daily up to
  ~3 months, weekly up to 2 years, monthly otherwise. Plus cost per bucket or cumulative, and tokens stacked by
  input, output and cache.
- **Budget history**: one column per day with the peak of the 5-hour window. Days with a `peak_5h_percent` show the utilization reported by the SDK ("Spitze 101 %", the bar is capped at 100 %); days without one fall back to the token estimate, drawn dashed and marked as estimated in the tooltip. Days with a limit hit are red. A source line names the basis (SDK or tokens) and, with SDK data, the text names the highest peak of the period.
- **Auto-Compacts je Rolle**: the automatic context compactions per role (`context_compacts` of the `run_finished` lines).
  When no run of the period compacted, the card shows the hint "Kein Run hat verdichtet – Auto-Compact-Fenster: …" with
  the newest logged `auto_compact_window` of each role (tokens, or `auto`) instead of empty bars. Old lines without the
  field show as `auto`. With `auto` Claude Code compacts only near the model window; set a window with
  [`claude.auto_compact_window`](configuration.md#claude) to compact earlier.
- **Models**: comparison by cost, runs, tokens, cost/run, tokens/run or agent time, plus an efficiency table (cost
  per 1M tokens, output/input ratio). Every model id that appears in the logs is listed; a run that ended before any
  usage was logged counts under the model it was started with, with 0 tokens (an alias such as `opus` under the
  reported id of that family, e.g. `claude-opus-5-5`; `fable` itself until a Fable run has reported usage). With a
  model filter, tokens and cost count only that model.
- **Effort**: runs, successful and failed runs, tokens, cost, agent time and the averages per run by the effort
  requested for the run (`Effort:` label, else the role's effort or `CLAUDE_EFFORT`; `default` = Claude Code's own
  default), with the main models that ran at that effort. Runs logged before the effort was recorded count as
  `unknown`.
- **Repositories**: comparison, activity over time (the three most active plus "Other") and a table with the last
  activity.
- **Results** of the runs as logged (`handed_off`/`continuing` = successful, `failed`/`stalled` = failed,
  `stopped`/`shutdown` = stopped). A run counts as a *retry* if the previous run of the same issue failed.
- **Run times**: average, median (from 3 runs), p90/p95 (from 20 runs), shortest and longest run, distribution; a
  **heatmap** of start times by weekday and hour.
- **Tools**: tool calls in the period, runs with calls, calls per run, the most used tools (built-in ones like
  `Bash` or `Edit` and MCP tools as `server · tool`) and the loaded skills. Main-thread calls are shown as the total minus the calls made inside subagents (`subagent_tool_calls`).
- **Laravel Boost & integrations**: per integration, the runs on projects that use it, how often it was available
  and how often the agent actually used it (share of the runs where it was available), the calls and the most used
  Boost tools and skills. Guidelines belong to every session where Boost is available and do not count as a call.
  Tool calls are only in the logs since Symphony records them; older runs count as runs without calls.
- **Top runs** by cost, tokens and duration, the most retried issues and **Needs attention**: runs with at least 3
  times the period average (from 5 runs) and issues with at least 3 failed or retried runs.
- **Issues**, sortable (most expensive, most tokens, longest run time, most runs, newest, last finished, failed),
  and the **log** of the period with filters by issue, event and result. The log loads separately: if it fails, the
  statistics stay visible and the log can be reloaded on its own. For a single repository there is a link to the raw
  `.log` file.

All numbers come from the logs; the page computes costs with the current `model-costs.yml`.

## Estimating costs with `model-costs.yml`

Symphony computes costs from the tokens using the prices in `model-costs.yml` in the Symphony folder. Prices are in
USD per million tokens. Changes apply without a restart. The logs page also recomputes older entries with the
current prices.

```yaml
default:            # applies to every model without a matching entry
  input: 5.00
  output: 25.00

opus:               # applies to every model ID that contains "opus", e.g. claude-opus-5-5
  input: 4.00
  output: 20.00
  cache_read: 0.20  # optional; default: 10 % of the input price (cache_write: 125 %)

claude-opus-4-8:    # an exact model ID takes precedence over "opus"
  input: 5.00
  output: 25.00
```

The logs page shows which entry applies to a model in the *Price entry* column. If the file is invalid, Symphony
keeps computing with the last valid prices and shows the error in the dashboard. If it is missing entirely, a
built-in default of $5 / $25 applies to all models. Claude Code's own estimate is in the log as
`claude_estimate_usd` for comparison.

## Multiple repositories

- **One board for several repositories:** List them all in the `.env`, e.g.
  `GITHUB_REPOSITORY=owner/repository1,owner/repository2`. Each issue is worked on in a clone of its
  own repository. The hook uses `$SYMPHONY_ISSUE_REPOSITORY` for this. The order of the list is the repository rank:
  issues of `repository1` get free slots before those of `repository2` (after the column with `column_first`, before
  priority and age). Change it, add, pause or remove repositories without a restart in the block *Repositories* on
  the Tasks page; see [Repositories on the Tasks page](#repositories-on-the-tasks-page) and
  [Dispatch order](#dispatch-order).
- **One board per repository:** Create a separate env file per board and start one instance per board with its own
  port:

  ```bash
  cp .env .env.website                   # then adjust GITHUB_PROJECT_NUMBER, GITHUB_REPOSITORY and SYMPHONY_PORT
  npm start                              # instance 1 with .env
  npm start -- --env-file .env.website   # instance 2, e.g. in a second terminal
  ```

  The instances share `~/symphony-workspaces`. Their folder names do not collide because they contain the
  repository.

- **One instance per board:** Two instances on the same board would work on the same issue in the same folder
  (parallel git commands, `composer install`, two agents on one branch). So before each run Symphony creates the file
  `~/symphony-workspaces/<folder name>.lock`, next to the clone, so that `git status` stays clean. If another instance
  holds the lock (running process or another machine), Symphony starts neither hooks nor agent, logs a warning with
  the holder's pid and host, and tries again on the next poll. Symphony takes over the lock of a finished process on
  the same machine itself. Deleting the workspace also removes the lock. Across machines this lock is all there is;
  there is no distributed coordination.

## Adjusting the configuration

The most common settings in the `WORKFLOW.md`. All options are described in
[configuration.md](configuration.md).

| Setting | Effect |
|---|---|
| `agent.max_concurrent_agents` | how many agents run at the same time (default here: 3) |
| `agent.max_concurrent_agents_by_state` | limit per column, e.g. `{ "In progress": 1 }` |
| `agent.max_turns` | turns per session before Symphony reassesses the state |
| `agent.max_continuations` | continuation sessions per issue (including role changes), then pause |
| `agent.max_issue_cost_usd` | cost cap per issue across all stages; the next stage does not start once it is reached ([details](#cost-budget-per-issue)) |
| `roles` | roles per column: columns, allowed target columns (`may_move_to`), `read_only`, `max_turns`, model |
| `checks` | scripts that must pass before a card may enter a column (`on_enter`), and their timeout |
| `workspace.cleanup_terminal` | delete workspaces on `Done` (default) or keep them |
| `claude.max_budget_usd` | cost cap per session |
| `claude.auto_compact_window` | tokens at which Claude Code compacts (`auto` or 100000–1000000), also per role |
| `claude.effort` | thinking effort: `low` … `max`. Comes from `CLAUDE_EFFORT` (unset: `medium`); a label `Effort: …` on the issue takes precedence, see [Choosing the effort per issue](#choosing-the-effort-per-issue) |
| `claude.allowed_tools` | actions that are always allowed, e.g. `"Bash(npm test:*)"` |
| `claude.plugins`, `claude.skills` | plugin folders for all sessions (default: `./.claude`) and which skills are active (`all`) |
| `laravel.*` | Laravel Boost: `boost: auto` or `off`, PHP and Composer command, environment for Boost (`env`, default `APP_ENV: local`) and agent (`agent_env`), tool restrictions (`allow_tinker`, `deny_tools`) |
| `tracker.required_labels` | only work on issues with these labels, e.g. `[symphony]` |
| `hooks.*` | shell scripts around each run, e.g. installing dependencies |
| Text below the front matter | the prompt, a Liquid template with `issue`, `attempt` and `role` |

## Security

- **Permissions:** Claude Code runs in `auto` mode. A classifier allows normal development work and blocks risky
  actions. If Claude Code still asks, Symphony answers *no* (`on_permission_request: deny`), because nobody is
  watching. `git push` is explicitly allowed.
- **Token:** The GitHub token is removed from the environment of the agent and the hooks. Status, comments and pull
  requests go through tools that Symphony runs itself.
- **Limits:** The agent runs as your Linux user. In principle it could read files that you can read, such as the
  `.env`, unless the classifier or sandbox prevents it. Issue texts are untrusted input. Only work on boards whose
  issues you trust. For more isolation: enable `claude.sandbox`, or run Symphony as a separate user, in a container
  ([docker.md](docker.md)) or in a VM. Details: [agent-claude.md](agent-claude.md).
- **Dashboard:** The dashboard has no login of its own. Only use a non-loopback address (`SYMPHONY_HOST`, e.g.
  `0.0.0.0`) behind a reverse proxy with authentication (BasicAuth, forward auth); Symphony warns about this at
  startup. `SYMPHONY_ALLOW_REMOTE_CONTROL=true` allows restarting workers there, with a required origin check against
  CSRF.

## Costs

Every session starts with about 30,000 tokens of context (Claude Code's system prompt and tool descriptions). A
minimal test turn with `opus` cost about $0.15. Real issues cost considerably more, depending on their size. The
dashboard shows the estimated cost per agent and since startup. The logs page shows it per repository, model, issue
and day. Estimates use the [`model-costs.yml`](#estimating-costs-with-model-costsyml). Ways to limit costs:

- `claude.max_budget_usd` per session,
- a cheaper model for simple issues via label, e.g. `Model: sonnet` or `Model: haiku`,
- few parallel agents,
- `tracker.required_labels`, so that only explicitly marked issues are worked on.

## Laravel Boost

[Laravel Boost](https://laravel.com/docs/boost) gives AI agents Laravel knowledge that matches the installed
packages: **guidelines** (always loaded), **skills** (loaded on demand, e.g. `laravel-best-practices`,
`testing-best-practices`, `filament-development`) and an **MCP server** with docs search, database schema, logs and
errors. Symphony uses Boost automatically:

1. After the `before_run` hook, Symphony looks for Laravel apps in the workspace: in the root or one level down, e.g.
   `laravel/` in a typical Laravel repository structure.
2. If `laravel/boost` is in the `composer.json`, Symphony installs the dependencies if needed (`composer install`)
   and generates Boost's guidelines and skills for Claude Code (`boost:install`). It then checks whether the
   guidelines and all skills that Boost reports in `boost.json` were actually written: `boost:install` exits with
   code 0 even when writing fails. If something is missing, Symphony warns and regenerates on the next attempt.
3. Symphony adds the generated files to `.git/info/exclude`. It resets versioned files that Boost changed. So none
   of it ends up in the pull request.
4. The session gets the MCP server `laravel-boost`, the Boost skills and Boost's guidelines in the system prompt.
   The prompt lists the skills that were actually generated and the allowed and blocked tools.
5. Files are only regenerated when `composer.lock`, `.ai/` or the Boost version change.
6. Whether and how the agent used Boost is shown on the dashboard card, the agent page and the statistics page (see
   [Dashboard and API](#dashboard-and-api) and [Logs and statistics](#logs-and-statistics)).

So that Artisan and Boost never reach a foreign database, `hooks/laravel-env.sh` in the `after_create` hook creates a
separate `.env` with its own SQLite database for each Laravel app (`database/symphony.sqlite`, `CACHE_STORE=file`,
`BOOST_BROWSER_LOGS_WATCHER=false` and others). An existing `.env` is left untouched; `.env` and the database go into
`.git/info/exclude` if the app does not ignore them itself:

```yaml
after_create: |
  set -e
  git clone --quiet "git@github.com:${SYMPHONY_ISSUE_REPOSITORY}.git" .
  bash "$SYMPHONY_WORKFLOW_DIR/hooks/laravel-env.sh"
```

Optionally MySQL instead of SQLite: with `SYMPHONY_LARAVEL_DB=mysql` in Symphony's environment,
`hooks/laravel-env.sh` creates the databases `symphony_<key>` and `symphony_<key>_test` per workspace (`<key>` = the
first 12 hex characters of the sha256 of `SYMPHONY_WORKSPACE_KEY`), sets `DB_*` in `.env` and writes `.env.testing`.
In the `before_remove` hook, `bash "$SYMPHONY_WORKFLOW_DIR/hooks/laravel-db-drop.sh"` drops both again. Variables:
`SYMPHONY_MYSQL_HOST` (default `127.0.0.1`), `SYMPHONY_MYSQL_PORT` (`3306`), `SYMPHONY_MYSQL_USER` (required) and
`SYMPHONY_MYSQL_PASSWORD` (never printed). The MySQL user is restricted to `symphony\_%`, which also covers
`php artisan test --parallel`:

```sql
GRANT ALL PRIVILEGES ON `symphony\_%`.* TO 'symphony'@'localhost';
```

Requirement: `phpunit.xml` must not hard-code `DB_DATABASE`, otherwise its value wins over `.env.testing` and
parallel workspaces share one test database. Details in [configuration.md](configuration.md).

If Boost is missing in a Laravel repository, `npm run repo-init` → *Laravel Boost* creates an issue that introduces
Boost via a pull request. If something does not work (no PHP, `composer install` fails), the session continues
without Boost. The warning is in the log. `npm run dry-run` shows whether `php` and `composer` work.

Requirements and limitations:

- **PHP and Composer on the host**, in the versions the projects require. Custom paths:
  `SYMPHONY_PHP=/usr/bin/php8.4` in the `.env`. If PHP is to run in a container later, `laravel.php` points to a
  wrapper script. It gets the absolute `artisan` path as its first argument and `SYMPHONY_WORKSPACE` in the
  environment.
- **`APP_ENV=local`:** Boost only runs locally. Symphony sets `laravel.env` (default `APP_ENV: local`) for its
  Composer and `artisan` steps and the MCP server, because a fresh clone has no `.env`, but not for the agent's
  shell: there `APP_ENV=local` would override PHPUnit's `APP_ENV=testing`. Variables for the agent belong in
  `laravel.agent_env` (empty by default). Database settings belong in the app's `.env` (see above), not in
  `laravel.env`.
- **Boost tools:** Only the read-only tools are allowed (`application-info`, `browser-logs`,
  `database-connections`, `database-query` (read-only), `database-schema`, `get-absolute-url`, `last-error`,
  `read-log-entries`) and `search-docs` (sends queries and the package list to boost.laravel.com). `tinker` runs
  arbitrary PHP and is blocked, unless `laravel.allow_tinker: true`. `laravel.deny_tools` (default
  `[record-rule]`, which writes `.ai/rules`) blocks further tools, e.g. `[search-docs, record-rule]`. New tools in
  later Boost versions are not allowed in advance.
- **Committed Boost files:** If `boost.json` is in the repository, the repository manages Boost itself. Symphony then
  generates nothing and uses the committed files.
- **Sail:** If Boost detects Laravel Sail, its guidelines refer to `vendor/bin/sail`. Symphony then warns, because it
  runs PHP on the host.

## Skills: where do they belong?

Rule of thumb: knowledge belongs where it is versioned and where it applies.

| Knowledge | Location | Why |
|---|---|---|
| Framework knowledge (Laravel, Livewire, Pest, Inertia …) | **Laravel Boost** in the respective repository, generated by Symphony | matches the versions in `composer.lock`; copies in Symphony would go stale |
| Domain and project ("create invoices", tenant scoping) | **Repository:** `.ai/skills/` and `.ai/guidelines/` (Laravel), else `.claude/skills/` | versioned with the code and reviewed in the pull request; also helps you locally |
| Project rules and pitfalls | **Repository:** `.ai/rules/`, via Boost's `record-rule` tool or the `infer-conventions` skill | loaded by file path and applies to everyone |
| Working style across all repositories (PR style, commits, checking without a UI, handoff to the board) | **Symphony:** `.claude/skills/` | applies only to Symphony agents, the same in every repository |
| Tasks started by a command in the issue (`/refactoring`, `/refactor-safely`, `/auto-code`) | **Symphony:** `.claude/skills/`, see [Commands in the issue](#commands-in-the-issue-refactoring) | maintained once instead of in every repository; only run under Symphony |
| Personal preferences | `~/.claude/` | deliberately not loaded by Symphony |

Putting everything into the Symphony repository would be convenient, but has drawbacks. Only Symphony agents would
see these skills, not you locally. They would not be tied to the repository's code version. And Boost skills can only
be overridden in the repository: a skill with the same name in `.ai/skills/` replaces Boost's.

In Laravel repositories, your own skills go into `.ai/skills/<name>/SKILL.md`, not into `.claude/skills/`. Boost
overwrites `.claude/skills` when it generates, and `.ai/` also works with other agents (Cursor, Codex …).

Symphony's `.claude/` has the folders `skills/`, `agents/`, `commands/` and `hooks/` and is loaded via
`claude.plugins: [./.claude]`. Its skills are called `symphony:<name>` in the agent. Rules for good skills are in
[.claude/README.md](../.claude/README.md).

## Repositories with a Docker setup (e.g. a Laravel portal)

In a Docker-based application, PHP and Artisan commands run via `docker exec … container`, according to `AGENTS.md`. But this container
mounts your main checkout (e.g. `~/projects/repo/laravel`), not the agent's workspace. Tests there would
check the wrong code, and migrations would change your development database. The prompt therefore tells the agent not
to use foreign containers and to list checks it could not run in its result.

For the agent to run PHP tests itself, each workspace needs its own Docker stack. This can be set up with the hooks:

- `after_create` creates a `.env` in the clone with its own `APP_CONTAINER_NAME` and its own ports and starts
  `docker compose -p <workspace-key> up -d`.
- `before_remove` cleans up with `docker compose … down -v`.

This is deliberately not preconfigured yet, because it costs resources and ports per issue. Best start with
`max_concurrent_agents: 1`. Until then Laravel Boost runs with PHP on the host (see [Laravel Boost](#laravel-boost)).
With one stack per workspace, `laravel.php` can point to a wrapper script that runs PHP in that container.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `GitHub token lacks a required scope` | The token lacks `project`. Fix: `gh auth refresh -s project`, or create a classic token with `repo` and `project`. |
| `GitHub rejected the token (HTTP 401)` | Token wrong or expired. Check `GITHUB_TOKEN` in the `.env`. |
| `Candidates in active states: 0` | The board is empty, no issue is in `Ready`, `In progress` or `Agent review`, the issues come from a repository other than `GITHUB_REPOSITORY`, or the column names do not match `active_states`. |
| `↳ blocked by …` or `↳ waiting for sub-issues …` in the dry run | The issue waits for a dependency or a sub-issue. It starts by itself once these are closed, usually after their pull request is merged. |
| `↳ issue is closed` | Closed issues are not worked on. |
| `project field "Status" is missing` | The board has no single-select field `Status`. Enter the field's name under `tracker.provider.status_field`. |
| `after_create hook exited with code 128 … Permission denied (publickey)` | SSH access to GitHub is missing. Check `ssh -T git@github.com`. |
| `after_create hook exited with code 128 … Remote branch develop not found` | `SYMPHONY_BASE_BRANCH` applies to **all** repositories on the board. Create the branch in every repository or remove the repository from `GITHUB_REPOSITORY`. |
| `before_run hook exited with code 128 … not a git repository` | The workspace contains no clone, because `after_create` skipped over a failed `git clone` (without `set -e` only the last line of the hook counts). Symphony prepares empty workspaces again on the next attempt by itself. If the workspace is not empty but broken, delete the directory. |
| An agent keeps starting over | The issue never leaves the active columns, for example because the handoff column is missing or `set_status` fails (warning `agent tracker_tool` with `set_status failed` in the log). First pause (`max_concurrent_agents: 0`), then fix the columns or the prompt. |
| Warning `agent agent_error` (e.g. `authentication_failed`) or `startup_failed` | Claude Code is not logged in, or the account has a problem. Start `claude` once and run `/login`, or set `ANTHROPIC_API_KEY`. |
| Every run fails after about 2 seconds with `worker_error: Native CLI binary for linux-x64 not found` | The SDK starts Claude Code from the optional package `@anthropic-ai/claude-agent-sdk-<platform>-<arch>`, and it is missing from `node_modules` (a manual `npm ci --omit=optional`, or an install outside the image whose download failed). The Docker build checks for the binary and stops if it is missing. Locally, run `npm ci` again; in Docker, rebuild the image (`docker compose build symphony`). Check: `ls node_modules/@anthropic-ai/`. |
| `env file values ignored because the shell environment already sets them` | The variable is also set in the shell, and the shell wins. `unset GITHUB_TOKEN` or adjust the value there. |
| `unknown board column "…" (valid: …)` | The `WORKFLOW.md` names a column that does not exist on the board (typo in `active_states`, `terminal_states`, `roles.*.states`, `roles.*.may_move_to` or `checks.on_enter`). Fix the name; the check is case-insensitive and the error disappears after the automatic reload. The dry run shows it as well. |
| `dispatch validation failed` | An error in the `WORKFLOW.md` or `.env`. The exact message is in the log or the dashboard. |
| Warning `issue paused: still active after its continuation sessions` | The agent did not finish the issue after `SYMPHONY_MAX_CONTINUATIONS` continuations. Read the last comment and the transcript, then write a hint in the issue (that resumes it) or move the card. |
| Message `You've hit your session limit` (dashboard: *Session limit*) | Your Claude subscription has reached its usage limit. Symphony retries up to `SYMPHONY_MAX_SESSION_LIMIT_RETRIES` times and then waits for the reset, see [Session limit](#session-limit). If you have topped up credits, **Retry now** helps. An `ANTHROPIC_API_KEY` has no session limit. |
| A worker waits longer than expected | In the dashboard under *Retrying*, look at `retry at` and `resets`. For a session limit this is the reset plus 1 minute; for an unknown reset the normal backoff applies (up to 10 minutes). A paused issue (*Paused*) has no scheduled time: it only continues on a change to the issue, a higher `max_continuations` or via **Resume now**. After a Symphony restart a wait is forgotten. To start right away: **Retry now**. |
| Warning `model label ignored` | A model label is unknown (typo), or the issue has several model labels with different models. Symphony then uses the role's model or `CLAUDE_MODEL`. Fix the label; `npm run dry-run` shows the result. |
| Warning `effort label ignored` | An effort label is unknown (typo; allowed are `low`, `medium`, `high`, `xhigh`, `max`), or the issue has several effort labels with different levels. Symphony then uses the role's effort or `CLAUDE_EFFORT`. Fix the label; `npm run dry-run` shows the result. |
| Session fails right at the start with a model error | The label names a version that does not exist, e.g. `Model: claude-opus-9-9`. Symphony retries the run with backoff. Fix the label. |
| `repo-init` reports `HTTP 404` or `HTTP 403` | The repository in `GITHUB_REPOSITORY` is misspelled, or the token may not create labels or issues, or may not read files. Classic token: scope `repo`; fine-grained token: *Issues: Read and write* and *Contents: Read*. |
| Warning `Laravel Boost skipped: composer install failed` | The PHP or extension version does not match `composer.lock`, or Composer cannot reach Packagist. The output is in the log. Install a matching PHP and set `SYMPHONY_PHP`. |
| Warning `Laravel Boost skipped: boost:install failed` with `Command "boost:install" is not defined` | Boost is not active, usually because `APP_ENV` is not `local`. Check `laravel.env`; `BOOST_ENABLED=false` in a committed configuration turns Boost off completely. |
| Warning `an MCP server Symphony added is not connected` | `php artisan boost:mcp` does not start. Run `APP_ENV=local php artisan boost:mcp` by hand in the workspace and read the error message. |
| Dry run: `php (not found)` | PHP is not installed or not in the `PATH`. Laravel workspaces then run without Boost. Set `SYMPHONY_PHP` to the path. |
| `candidate fetch failed … timed out` or `HTTP 503` | GitHub's GraphQL API is briefly disrupted. Symphony retries read queries automatically; otherwise just wait for the next tick. Running agents are not affected. |

## Laravel repositories

For Symphony agents and Laravel Boost to work well in a Laravel repository, the repository must follow a few
conventions: `AGENTS.md` and `.ai/`, the Composer scripts `test`, `lint` and `analyse`, a complete `.env.example`, a
suitable `phpunit.xml`, Boost in `require-dev` and the repository settings on GitHub. The guide is in
[laravel-repositories.md](laravel-repositories.md).

← [Documentation](index.md) · Back: [Getting Started](getting-started.md)
