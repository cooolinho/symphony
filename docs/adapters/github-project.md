# Adapter profile: `github_project`

Reads work from a **GitHub Projects (v2)** board. The board's single-select status field (default `Status`) is the
issue state, so the board columns drive the workflow.

## Configuration (`tracker.provider`)

Every key accepts a whole-value `$NAME` reference; an unset or empty variable counts as omitted.

| Key | Default | Description |
|---|---|---|
| `project_number` | (required) | The board number from `https://github.com/users/<owner>/projects/<number>`, or that full URL (`/orgs/<org>/…` works too). A URL also sets `owner`. |
| `owner` | owner from the URL, else the owner of the first entry in `repositories` | User or organization that owns the board. |
| `repositories` | all repositories on the board | `owner/name` entries, as a list or a comma/space separated string. Issues from other repositories are invisible to Symphony. The order of the entries is the repository rank of the [dispatch order](../usage.md#dispatch-order) (first = best); it can be changed on the Tasks page. |
| `token` | `$GITHUB_TOKEN`, then `$GH_TOKEN` | **Secret.** Classic token with the `repo` and `project` scopes (`read:project` is enough for read-only use, but the agent tools need `project`). A literal value works but is discouraged. |
| `status_field` | `Status` | Name of the single-select field used as state. |
| `priority_field` | none | Single-select field (first option = priority 1) or number field used for dispatch order. |
| `assignee` | none | Only issues assigned to this login are dispatchable. |
| `respect_blockers` | `true` | Issues with an unresolved dependency are not dispatchable: a GitHub "blocked by" relationship, or a reference in the issue text such as `blocked by #12` (see Dependencies). |
| `respect_sub_issues` | `true` | Parent issues wait until all their sub-issues are closed. Exception: an issue whose description starts with a `/command` (see [issue commands](../configuration.md#issue-commands)) never waits for its sub-issues, because they are the result of its run. |
| `sub_issue_status` | `Backlog` | Board column for sub-issues created by the `create_sub_issue` tool. Must not be an active or terminal state (`invalid_tracker_config`), so a human decides what gets worked on. A [role](../configuration.md#roles) can override it with its own `sub_issue_status`, which may be active. |
| `base_branch` | none (the repository's default branch) | Branch agents branch from and open pull requests against, e.g. `develop`. Hooks get it as `SYMPHONY_BASE_BRANCH` (the shipped `after_create` clones it), the prompt as `issue.native_ref.base_branch`, and `open_pull_request` uses it when the agent names no `base`. |
| `auto_merge` | off | Map; Symphony merges an issue's pull request when the issue enters a column. See [Auto-merge](#auto-merge). |
| `release` | off | Map; lets a role with `publishes_releases` merge into the default branch and publish a release. See [Releases](#releases). |
| `staging` | off | Map; lets a role with `publishes_staging` merge the base branch into the staging branch, and makes releases of repositories with that branch go through it. See [Staging](#staging). |
| `mockups` | off | Map; lets a role with `publishes_mockups` render the HTML mockups of a concept as PNG images and commit them through a pull request. See [Mockup images](#mockup-images). |
| `endpoint` | `https://api.github.com/graphql` | GraphQL endpoint (GitHub Enterprise Server). |
| `request_timeout_ms` | `30000` | Per-request timeout. |
| `request_retries` | `2` | Extra attempts for read queries after network errors, timeouts and HTTP 502/503/504 (waiting 1 s, 2 s, …). Mutations (status, comments, pull requests) are never retried automatically, so nothing is created twice; the agent gets the error and can retry. |

Defaults when the workflow omits them: `active_states: [Todo, In Progress]`, `terminal_states: [Done]`.

**Secret handling:** `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GH_ENTERPRISE_TOKEN` and the variable
named in `token` are removed from the environment of agents and hooks. The agent changes the issue only through the
tools below, which run inside Symphony. Pushing branches uses your normal git credentials (SSH).

**Validation errors:** missing `project_number` or `owner`, malformed `repositories`, non-URL `endpoint`, an invalid
`auto_merge` → `invalid_tracker_config`; no token → `missing_tracker_secret`. On first use the adapter also checks that the board
exists and that the status field is a single-select field (`invalid_tracker_config` otherwise).

## Reading the board

- **Candidates** (`fetch_issues_by_states`): one cheap pass over the board, 100 items per page, archived items
  excluded server-side. Matching items are then loaded in detail, 50 per request. Board order is preserved.
- **Refresh** (`fetch_issues_by_ids`): items are loaded in detail by id, 50 per request.
- **Scope:** only items whose content is an **issue** (no draft issues, no pull requests), from a repository in
  `repositories`, on this board, not archived, and readable with the token. Everything else is treated as invisible:
  skipped while polling, omitted from refresh results.
- **Malformed records** (an issue without number or title): skipped with a warning while polling; a refresh that
  asked for one fails, because omission would mean "no longer visible".
- **Limits:** at most 500 pages (50,000 items) per poll. Each poll costs a few GraphQL rate-limit points.

## Status options

`statusOptions()` returns the names of the board's `Status` single-select options (from the cached project
metadata, no extra request). The orchestrator uses it to check that every configured column exists on the board;
see the board preflight in [configuration.md](../configuration.md#tracker).

## Board link

`board()` returns `{ title, url }` of the polled project from the same cached metadata (`ProjectMeta`, no extra
request), for the *Board ↗* chip in the dashboard header. It returns `null` when the project has no URL or the URL is
not `https://`, so only https links reach the page. The orchestrator fetches it once per workflow version and exposes
it as `tracker.board` in `GET /api/v1/state` (see [Dashboard and API](../usage.md#dashboard-and-api)).

## Normalization

| Issue field | Source |
|---|---|
| `id` | Project item node id (`PVTI_…`): the dispatch identity |
| `identifier` | `owner/repo#number` |
| `title`, `description`, `url` | Issue title, body (`null` if empty), URL |
| `state` | Status option name as written on the board; `No Status` when unset |
| `priority` | From `priority_field` (option position + 1, or an integer number value), else `null` |
| `labels` | Lowercased, trimmed, de-duplicated |
| `assignee_id` | Login of the first assignee |
| `blocked_by` | Dependencies: "blocked by" relationships plus references in the issue text, as `{id, identifier, state}` (`OPEN`, `CLOSED`, or `MERGED` for pull requests) |
| `branch_name` | First branch linked to the issue ("Create a branch" in the issue sidebar), else `null` |
| `dispatchable` | Issue is open, matches `assignee` (if set), has no unresolved dependency (if `respect_blockers`) and no open sub-issue (if `respect_sub_issues`) |
| `created_at`, `updated_at` | Issue timestamps |
| `native_ref` | `{provider, project_id, item_id, issue_id, repository, number, issue_state, status_option_id, parent, sub_issues, base_branch, dispatch_note, held_by_sub_issues}`: `parent` and each sub-issue are `{identifier, title, state, state_reason}`, where `state_reason` says why a closed issue was closed (`COMPLETED`, `NOT_PLANNED`, `DUPLICATE`) and is `null` for an open one; all sub-issues are read (GitHub allows 100); `base_branch` is the configured `base_branch` or `null`; `dispatch_note` says why an issue is not dispatchable (shown by `--dry-run`); `held_by_sub_issues` is `true` when open sub-issues are the only reason |

### Dependencies

An issue waits while any of these is unresolved:

1. **Relationships:** issues set under *Relationships → Blocked by* in the GitHub issue sidebar.
2. **Text references** in the issue description: `blocked by #12`, `blocked #12`, `Blocked by: #12, #13 and owner/repo#7`,
   also with Markdown emphasis (`**blocked by** #12`). Matching is case-insensitive; `#N` means the issue's own
   repository; references may point to issues or pull requests. Words like `unblocked` do not match, and negations
   (`not blocked by #12`) are not understood.
3. **Sub-issues** of a parent issue: the parent waits until every sub-issue is closed (not for an issue that starts
   with a `/command`, see `respect_sub_issues`).

A blocker that is an **epic** (an open issue with sub-issues) counts as resolved once all its sub-issues are closed,
even if nobody closes the epic: GitHub never closes a parent issue on its own. Its state then reads
`SUB_ISSUES_CLOSED` in `blocked_by`. So an issue can wait for whole epics, e.g. a [`/release`](../configuration.md#releases-per-issue-release)
that is *blocked by* the epics it releases.

Text references are resolved with one extra request per poll (`issueOrPullRequest`, 50 per request). A dependency
is resolved when the issue is closed or the pull request is closed or merged. References that do not exist or are not
readable are ignored, so a typo does not block an issue forever. In the Symphony workflow agents never close issues:
a dependency resolves when its pull request with `Closes #N` is merged.

A **closed** issue whose status is still active is reported as not dispatchable: a running agent is stopped, but
the workspace is only deleted once the issue reaches a terminal status.

Hooks additionally receive `SYMPHONY_ISSUE_REPOSITORY` and `SYMPHONY_ISSUE_NUMBER`, and `SYMPHONY_BASE_BRANCH` when
`base_branch` is set. For roles with `wait_for_sub_issues`, the adapter reports the open sub-issues
(`openSubIssues`); see [Waves](../configuration.md#waves-wait_for_sub_issues). `heldBySubIssues` reports an issue that
only its open sub-issues hold back (`held_by_sub_issues`): a running session of a role with `max_sub_issues` goes on
with it, so an architect that files [work packages](../configuration.md#work-packages-split) is not stopped by them
before it reports. A new session still waits until they are closed.

## Agent tools

Exposed to Claude Code as `mcp__tracker__<name>`. They act on the session's own issue and repository (`add_comment` may also reach its ancestors); the only issues
they create are sub-issues of that issue (`create_sub_issue`).

| Tool | Input | Mutates | Result |
|---|---|---|---|
| `get_issue` | `max_comment_chars?` | no | JSON `{issue, status_options: string[], comments: [{author, created_at, url, body}], total_comments, linked_pull_requests: [{number, url, state, title, head}], branch_pull_request}` (the list may be empty): issue fields, valid status names, the latest 20 comments, linked pull requests, and the open pull request from the issue branch (`{number, url, base, head_sha, body, comments: [{kind: comment|review|review_comment, author, created_at, url, body, path?, state?}], checks: {state, failing, pending}}`, or null): its description, the latest 10 conversation comments, 10 reviews with a text and 10 review threads (up to 5 comments each) oldest first, and the state of its checks: `failing` lists `{name, state, url}`, and for up to 3 failing GitHub Actions jobs also `log_tail` (the end of the job log: timestamps and ANSI codes removed, cut before `Post job cleanup`, the last ~80 lines up to the last `##[error]`, at most ~6000 characters, a cut is noted in the first line) or `log_tail: null` with `log_error` (the short reason, e.g. `HTTP 403`). A status context or a check without a job id in its URL gets no log. Stage-result markers in comment bodies are shown as `<!-- symphony:result -->` without the base64 payload (the comments on GitHub and `readResults` are unchanged). `max_comment_chars` cuts each body, the pull request description and its comments and notes the number of cut characters. |
| `get_issue_by_number` | `number`, `max_comment_chars?` | no | JSON `{issue: {number, title, url, state, status, labels, description}, comments: [{author, created_at, url, body}], total_comments, sub_issues: [{number, title, state}]}`: another issue of the session's repository (siblings, related issues), read-only; the latest 20 comments. `status` is the column on the configured project board (null if the issue is not on that board). An unknown number, or the number of a pull request, returns `not_found`. The tool has no repository parameter, so issues of other repositories cannot be read. |
| `set_status` | `status` | yes | Moves the board item; the name is matched case-insensitively. An unknown name returns the valid options. Guarded: see below. Entering `auto_merge.on_enter` triggers the [auto-merge](#auto-merge); the result then carries `auto_merge` and the final `status`. Not offered to [roles](../configuration.md#roles) with `result`: they hand off with Symphony's [`report_result`](../results.md#the-report_result-tool), which moves the issue through the same adapter operation. |
| `add_comment` | `body`, `issue?` | yes | Posts a comment on the issue; returns its URL. With `issue` (a number) the comment goes to an ancestor of the session's issue instead: its parent, that issue's parent and so on, at most 5 levels, same repository (e.g. epic or concept issue). The chain is read fresh on each call; any other number (sibling, sub-issue, pull request, unknown, other repository) is rejected with `invalid_argument` naming the allowed numbers, and nothing is posted. A comment on an ancestor ends with `<sub>aus owner/repo#N</sub>` naming the session's issue, and must not use the headings `Concept Plan` or `Concept Report` (used by /concept). Text containing `<!-- symphony:` is rejected (`invalid_argument`), see [Stage-result markers](#stage-result-markers-and-the-bot-account). |
| `open_pull_request` | `head`, `title`, `body?`, `base?`, `draft?` | yes | Opens a PR from an already pushed branch (base defaults to `base_branch`, else the default branch). An open PR for the same branch is returned instead of a duplicate (`created: false`). |
| `create_sub_issue` | `title`, `body?`, `labels?`, `parent?`, `blocked_by?`, `milestone?` | yes | Creates a sub-issue of the session's issue (or, with `parent`, of one of its open sub-issues) in the same repository, adds it to the board in the `sub_issue_status` column (the role's, else the provider's) and returns `{created, number, identifier, url, status, on_board, unknown_labels, remaining, warnings?}`; with `parent` it also returns `parent`, with `blocked_by` also `blocked_by` and `unknown_blockers`. Only offered to [roles](../configuration.md#roles) with `max_sub_issues`. Title and body with `<!-- symphony:` are rejected like in `add_comment`. See below. |
| `list_milestones` | `state?` (`open` default, `closed`, `all`) | no | JSON `{milestones: [{title, number, state, url}]}`: milestones of the session's repository, newest first, at most 100. Offered to every role. |
| `publish_release` | `version`, `pull_request`, `notes`, `files` | yes | Publishes a release from a version-bump pull request into the base branch and returns `{status: published\|prepared\|pending\|failed, step, reason, tag, release_url, merged: {bump, release}, next, issue_status?, warnings?}`. Only offered to [roles](../configuration.md#roles) with `publishes_releases`, and refuses (`not_allowed`) without [`release.enabled`](#releases). See [Releases](#releases). |
| `publish_staging` | `title`, `notes` | yes | Merges a snapshot of the base branch into the staging branch through a pull request and returns `{status: published\|pending\|failed, reason, pull_request, pull_request_url, commit, next, issue_status?, warnings?}`. Only offered to [roles](../configuration.md#roles) with `publishes_staging`, and refuses (`not_allowed`) without [`staging.enabled`](#staging). |
| `publish_mockup_images` | `concept_dir`, `paths` (at most 50), `merge` | yes | Renders HTML mockups below `concept_dir` to `<name>.png` next to each file and commits each image to `symphony/concept-images-<issue>`, with a pull request into the base branch. Returns `{files: [{html, path, status: rendered\|unchanged\|existing\|failed, commit, local_path, reason?}], pull_request: {number, url, state, note}\|null, branch, base, warnings?}`; `merge: true` merges that pull request instead. Only offered with [`mockups.enabled`](#mockup-images), and only to [roles](../configuration.md#roles) with `publishes_mockups`. |

`set_status` declares its target column (`transitionTarget`), so Symphony's
[transition guard](../configuration.md#transition-guard) checks every call before the mutation is sent: terminal
columns and columns outside the role's `may_move_to` are denied (`transition_denied`), and a gated column is entered
only after its entry check passes (`check_failed` / `check_error` otherwise). A denied call sends no request to GitHub.

**`create_sub_issue`.** One `createIssue` mutation creates the issue and links it to its parent (`parentIssueId`); then
the issue is added to the board and its status is set to `sub_issue_status`. The tool is built to survive retries:

- Calls of one session run one after the other. An **open sub-issue with the same title** (compared without case and
  with collapsed whitespace) is returned with `created: false` instead of a duplicate; if it is not on the board
  (a previous call failed half-way), it is added. A sub-issue that is already on the board keeps its column.
- The limit comes from GitHub, not from a counter: with `max_sub_issues` open sub-issues the call fails with
  `limit_reached`. Closed sub-issues do not count, so the limit holds across retries and continuation sessions. The
  count covers the whole tree (see `parent`), so the limit cannot be got around by nesting. Independent of it, GitHub
  allows 100 sub-issues (open or closed) per issue; a call for the 101st under one parent also fails with
  `limit_reached`.
- **`parent`** is the number of an **open sub-issue of the session's issue** (an epic created earlier); the new issue is
  created under it, so the tree has two levels and never more. The duplicate check then compares titles among that
  parent's open sub-issues. A parent that is not an open direct sub-issue fails with `invalid_argument` before any
  mutation. `remaining` and the limit count the open sub-issues of the session's issue plus the open sub-issues of those.
- **`blocked_by`** (up to 20 numbers of issues in the same repository) sets GitHub's *blocked by* relationship
  (`addBlockedBy`) after the issue exists. It also runs when the call finds an existing issue with the same title, so a
  retry sets what a failed call missed; relationships that already exist, the issue itself and duplicates are skipped.
  Numbers that are no issue (a typo, a pull request) come back in `unknown_blockers`; a failing mutation becomes a
  `warnings` entry. The relationship is additional to a "Blocked by #N" line in the body, which Symphony reads too
  (see [Dependencies](#dependencies)); both count as one dependency.
- **`milestone`** (a title such as `1.5.0`) puts the issue into an open milestone of the repository. The open milestone
  with that title is looked up first (`repository.milestones`, open and closed, titles compared without case); a
  **closed** milestone with that title fails the call with `invalid_argument` before anything is created, since closed
  milestones are never reopened. If no milestone exists it is created (REST `POST /repos/{repo}/milestones`); when that
  answers 422 `already_exists` (created meanwhile by someone else) the lookup runs again. The milestone is set after the
  issue exists, with its own `updateIssue` mutation, so a failure never loses the issue: it becomes a `warnings` entry
  and the call still succeeds. An existing sub-issue (`created: false`) without a milestone gets it; one with another
  milestone keeps it and gets a warning. The result then carries `milestone: {title, number, url, created}`
  (`null` if the milestone could not be resolved); `created` is true only in the call that created the milestone. A
  call without `milestone` sends none of these requests and returns no `milestone` field. Creating a milestone needs
  the token scope of the repository (classic `repo`, fine-grained *Issues: write*).
- `labels` must already exist in the repository. Unknown ones are skipped and reported in `unknown_labels`; labels are
  never created.
- Once the issue exists, failures of the board steps (no access to the project, the column is missing on the board)
  are returned as `warnings` and the call still succeeds. Without a status the board item is inactive. Call the tool
  again with the same title to retry.
- A project workflow such as "Item added to project" can set its own status after the tool did; configure it to match
  `sub_issue_status` or turn it off.
- Errors: `not_allowed` (the role has no `max_sub_issues`), `limit_reached`, `invalid_argument` (`parent` is no open
  sub-issue of the session's issue, or `milestone` names a closed milestone), `github_error` (GitHub rejected the mutation, e.g. missing permission), `not_found`.

Failures come back to the agent as structured tool errors (`{error: {category, message}}`), so it can correct its
input. Keep GitHub's secondary rate limits in mind: content-creating calls such as comments are limited to roughly
80 per minute per token.

## Orchestrator operations

Besides the agent tools, the adapter offers operations the orchestrator calls itself, so it can persist and hand over
stage results without an agent. All of them are optional parts of the `TrackerAdapter` interface (`src/tracker/types.ts`)
and take the issue as normalized by the adapter. Queries are retried like all queries; mutations never are.

| Method | GitHub API | Result |
|---|---|---|
| `readComments(issue)` | `comments(first: 100, after: …)`, one request per page, 1 rate-limit point each | Every comment, oldest first: `{author, createdAt, body, url}`. `author` is `null` for a deleted account. Fails with `tracker_pagination` when GitHub reports another page without a new cursor. |
| `readResults(issue)` | the `readComments` pages, plus `viewerLogin()` | The stage results decoded from the markers in the comments, oldest first, each with the comment's `createdAt` and `url`. Only comments written by the token's account count; a marker in a comment of any other author is ignored and logged (`ignoring a result marker from another author`), a damaged marker of the token's account counts as no result and is logged. See [Stage-result markers and the bot account](#stage-result-markers-and-the-bot-account). |
| `viewerLogin()` | `viewer { login }` | The login of the account behind the token; fetched once per adapter instance. |
| `postComment(issue, body)` | `addComment` | `{url}` of the new comment. The `add_comment` tool and `commentOnIssue` use it. |
| `updateIssueBody(issue, body)` | `updateIssue` | Replaces the issue's description. `report_result` uses it for the [acceptance criteria](../results.md#acceptance-criteria): it reads the body again right before, and a failure is only a warning. Needs the same Issues write access as labels. |
| `setStatus(issue, column, {checkedSha?})` | `updateProjectV2ItemFieldValue`, then [auto-merge](#auto-merge) | `{previous, status, autoMerge?}`; `checkedSha` is the commit the entry checks ran on, and auto-merge merges no other head. The one function behind the `set_status` tool, so both behave identically; `previous` is the column in the `issue` passed in. An unknown column fails with `invalid_argument` and names the valid ones. It does not run the transition guard: the caller does. |
| `reportCheckStatus(issue, status)` | REST `POST /repos/{repo}/statuses/{sha}` | Commit status `symphony/<name>` for a named entry check (`checks.report_status`); GraphQL has no mutation for it. The REST base is `api.github.com`, or `<host>/api/v3` on GitHub Enterprise Server. Throws on a refusal; the guard only logs that. |
| `mergeWatch()` | — | `{column, awaiting(issue), retry(issue)}` for issues waiting in `auto_merge.on_enter` with the label `awaiting-checks`; null without `auto_merge` or with `checks.wait: false`. The orchestrator fetches `column` with the board and calls `retry` once per poll for each waiting issue. |
| `addLabels(issue, names, {create})` | label lookup, `createLabel`, `addLabelsToLabelable` | `{added, created, unknown}`. Names are matched case-insensitively. A label the repository does not have is reported in `unknown`, except with `create` for the families `Type: <value>`, `Complexity: <value>` and `needs-human`: those are created (with the colors and descriptions of the standard labels from `repo-init`, else grey) and added. Any other name is never created. |
| `removeLabels(issue, names)` | label lookup, `removeLabelsFromLabelable` | `{removed, unknown}`. A label the issue does not carry is a no-op on GitHub. |
| `addExistingLabels(requests)` | one label lookup per repository, one `addLabelsToLabelable` per issue | Per request `{issue, added, unknown, error}`: adds the names the repository has (`added`, spelled as on GitHub), reports the others in `unknown` and never creates a label. A failed lookup or write is the `error` of the issues it concerns; the method never throws. The orchestrator uses it for the [`Labels:` line](../usage.md#concept-to-backlog-concept). |
| `backlogColumns()` | — | `[sub_issue_status]`: the column the orchestrator also reads for the `Labels:` line, with `fetchIssuesByStates(states, {quietStates})`. An issue of a quiet column whose `updatedAt` (project item and issue, read with the board pass) has not changed since the last pass is answered from memory instead of being fetched again, so the backlog costs one detail request only when something changed. |

### Stage-result markers and the bot account

The [stage results](../results.md) of the multi-agent pipeline live in the issue's comments as hidden
`<!-- symphony:result:v1 … -->` markers, written by `postComment` through `report_result` (`commentOnIssue` for plain
notices posts no marker). Two rules keep them from being forged
([SECURITY.md](../../SECURITY.md#stage-result-markers)):

- **Marker protection.** The agent tools `add_comment` and `create_sub_issue` reject any text containing
  `<!-- symphony:` with `invalid_argument` (the match ignores case and the whitespace after `<!--`), so an agent cannot
  write a marker. The text in a result's Markdown cannot open a comment either: `<!--` is escaped
  ([Comment and marker](../results.md#comment-and-marker)).
- **Author filter.** `readResults` trusts only comments whose author is `viewerLogin()`, the account behind the token.
  A marker pasted into a comment by someone else does not count and cannot move the round counters.

**Use a separate account for Symphony** (a machine user, or a GitHub App token), not your personal token. With a
personal token Symphony comments as you, so a comment you write by hand with a marker in it would be trusted, and the
author filter only protects against agents and other accounts. The account needs the same access as before (the `repo` and
`project` scopes, see `token` above). A separate account also keeps the timeline readable: GitHub reports the token's
owner as the actor of every move, so with a personal token nothing tells Symphony's moves from yours.

The calls need the token scopes the adapter already documents (`repo`, `project`); see the spike results in
[the multi-agent concept](../concepts/multi-agent.md#spike-results).

## Auto-merge

```yaml
tracker:
  provider:
    base_branch: develop
    auto_merge:
      enabled: true            # or $SYMPHONY_AUTO_MERGE; anything but true (or unset) turns it off
      on_enter: In review      # required: the column whose successful set_status triggers the merge
      done_state: Done         # default: the first terminal state
      on_conflict: In progress # default: none (stay in on_enter)
      on_checks_failed: In progress # default: on_conflict
      method: squash           # squash | merge | rebase
      opt_out_label: manual-merge
      checks:                  # the merge gate; all keys optional
        wait: true             # wait for pending checks (label awaiting-checks); false: a human takes over
        timeout_ms: 3600000    # how long an issue waits in on_enter for pending checks
        ignore: []             # check names or "owner/repo:name" globs (case-insensitive) the gate disregards
        max_send_backs: 2      # send-backs for failing checks per issue; the next failure adds needs-human
```

When an agent's `set_status` moves an issue into `on_enter`, after the [transition guard](../configuration.md#transition-guard)
let it through (so its entry checks passed), Symphony:

1. looks up the open pull request from the issue's branch (the linked branch, else `symphony/issue-<number>`) into
   `base_branch`;
2. does nothing when there is no such pull request (for example when the auditor, the analyst or the planner hands off
   its issue), and refuses, leaving the issue in `on_enter` with a comment, when `base_branch` is the repository's default
   branch, the pull request is a draft, or the pull request or the issue has the `opt_out_label`;
3. refuses as well when the pull request's head is not the commit the entry checks ran on (a push after the checks);
4. reads the checks of the head commit and applies the [merge gate](#merge-gate);
5. merges it with `mergePullRequest` and `expectedHeadOid` (only the head it read, never a newer push);
6. closes the issue (`closeIssue`, reason `COMPLETED`): GitHub ignores `Closes #N` for merges into a branch other than
   the default branch;
7. moves the issue to `done_state`, so the orchestrator stops tracking it and deletes its workspace, and comments with
   the pull request link.

A pull request that conflicts with `base_branch` (reported as `CONFLICTING`, or refused by GitHub as not mergeable)
moves the issue to `on_conflict` with a comment asking to integrate the base branch; without `on_conflict` it stays
for a human. Once the pull request is merged, a failure to close, move or comment is only reported as a warning.

### Merge gate

Before merging, Symphony reads `statusCheckRollup` of the pull request's head commit: check runs (GitHub Actions and
other apps) and commit statuses (for example `symphony/ci`) alike. Names in `checks.ignore` are left out.

| Checks | What happens |
|---|---|
| none, or all `SUCCESS`, `NEUTRAL` or `SKIPPED` | merge |
| one fails (any other conclusion; status `FAILURE` or `ERROR`) | the issue moves to `on_checks_failed` (default `on_conflict`) with a comment that links the failing checks. After `max_send_backs` such send-backs it stays in `on_enter` with `needs-human` instead |
| every failing one is a GitHub Actions job GitHub never started (annotation "The job was not started …", e.g. Actions minutes or the spending limit used up) | the issue stays in `on_enter` with a comment for a human; it is never sent back, the developer cannot fix it |
| one is still running (also `EXPECTED`, more than 100 checks, or a mergeability GitHub has not computed yet) | the issue waits in `on_enter` with the label `awaiting-checks` and one comment. Every poll Symphony tries again, quietly; once the checks pass it merges, once one fails it sends the issue back. After `checks.timeout_ms` (since the issue entered `on_enter`) it stops waiting, comments and removes the label. With `checks.wait: false` a human takes over right away |

GitHub refusing the merge because of branch protection or rulesets ("Required status check …") leaves the issue in
`on_enter` with a comment; a head that moved while merging makes it wait like pending checks. Only the remaining
"not mergeable" refusals count as conflicts.

**Running the checks without GitHub Actions.** When the Actions minutes run out, GitHub reports every job as failed
without starting it, and the gate leaves each approved issue for a human. To let Symphony's own entry checks stand in
for the workflows, skip the jobs with a repository variable, so they report `SKIPPED` and use no minutes:

```yaml
jobs:
  ci:
    if: vars.CI_RUNNER != 'symphony'   # Settings → Secrets and variables → Actions → Variables: CI_RUNNER=symphony
```

Without the variable (or with any other value) the jobs run again and the gate waits for them. Symphony's own checks
`ci` and `prod-smoke` (the final gate of `In review`, see [named checks](../configuration.md#named-checks)) are
reported as commit statuses `symphony/ci` and `symphony/prod-smoke` with `checks.report_status`, so the gate and branch
rules see them like any other check. `get_issue` shows the developer and the reviewer the checks of the branch's pull
request (`branch_pull_request`), with its description and latest discussion; agents have no `gh` and no GitHub token, so
this is how they read the pull request. Only `get_issue` loads job logs (`GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs`, with `request_timeout_ms`); the merge gate and the poll loop make no extra calls. The token needs "Actions: read" (fine-grained) or `repo` (classic, already required); without it `log_tail` is null and `log_error` says `HTTP 403`. A failed log request never fails `get_issue`. Symphony reads the same pull request after each session with new commits for its change log
(`changes/<owner>_<repo>.jsonl`, see [usage](../usage.md#logs-transcripts-and-workspaces)).

Validation: `auto_merge` needs `base_branch` and `on_enter`; `on_enter` must not be an active or terminal state (it
is entered after the agents are done), `done_state` must be terminal and neither `on_conflict` nor `on_checks_failed`
may be.
`auto_merge` never merges into the default branch: what reaches it stays a human decision, e.g. through a release
pull request from `base_branch`.

## Releases

`release` is the separate opt-in for releases into the default branch, used by the tool `publish_release` of a role
with `publishes_releases` (the shipped `releaser`, issue command [`/release`](../configuration.md#releases-per-issue-release)).

```yaml
tracker:
  provider:
    base_branch: develop
    release:
      enabled: ${SYMPHONY_RELEASE_ENABLED:-false}
      method: merge          # squash, merge or rebase; gitflow keeps the history: merge
      done_state: Done       # column of the release issue once the release is published
      review_state: In review  # column of a release that is only prepared, see Staging
      opt_out_label: manual-merge
      checks:
        wait_ms: 240000      # per publish_release call; while checks are pending the agent calls again
        poll_ms: 20000
        ignore: []           # check names or "owner/repo:name" globs, like auto_merge.checks.ignore
```

`publish_release` (`version`, `pull_request`, `notes`, `files`) runs these steps; each one is skipped when it is
already done, so a second call with the same arguments continues where the first stopped:

1. **Preconditions.** `version` is `X.Y.Z` (or `vX.Y.Z`) and higher than the highest `v*` tag; the tag does not exist;
   the notes are not empty; the release issue has no `opt_out_label`. If the GitHub release exists already, the call
   reports `published` and does nothing else.
2. **Version bump.** The pull request `pull_request` targets `base_branch` (the default branch without one) and changes
   only `files` and `CHANGELOG.md`, so no code reaches the default branch past the review; it is not a draft and has
   no `opt_out_label`. Symphony waits for its checks (the same evaluation as the [merge gate](#merge-gate)) and merges
   it with `method`.
3. **Release pull request.** With a `base_branch` other than the default branch: a pull request `base_branch` →
   default branch titled `Release vX.Y.Z` with the notes as body (an open one is reused, a merged one with that title
   counts as done), checks awaited, merged with `method`.
4. **Tag and release.** REST `POST /repos/{owner}/{repo}/releases` with `tag_name: vX.Y.Z` on the merge commit and the
   notes as body. Then Symphony posts the `## Release Report` on the release issue, closes it and moves it to
   `done_state`; failures there are `warnings`, the release stays published.

Pending checks are read again every `poll_ms` until `wait_ms` is used up for the call; then it returns `pending`.
Failing checks, a conflict, a refused merge or any precondition return `failed` with the `step` and the `reason`;
nothing after that step happened. The token needs the `repo` scope (contents and pull requests: write). Branch
protection of the default branch applies: a rule the token cannot satisfy makes the merge fail with GitHub's message.

## Staging

`staging` puts a staging branch between the base branch and the default branch, for repositories that deploy every push
to that branch to a staging environment. The agents keep merging into the base branch without a deploy; a package goes to
staging when someone asks for it with a [`/staging`](../usage.md#staging-per-issue-staging) issue.

```yaml
tracker:
  provider:
    base_branch: develop
    staging:
      enabled: ${SYMPHONY_STAGING_ENABLED:-false}
      branch: staging
      done_state: Done       # column of the staging issue once the package is merged
      opt_out_label: manual-merge
      checks:                # like release.checks, per publish_staging call
        wait_ms: 240000
        poll_ms: 20000
        ignore: []
```

It needs `base_branch`. **A repository takes part by having the branch.** One board can mix both kinds: without the
branch, `/staging` fails with a reason and `/release` works as described [above](#releases).

`publish_staging` (`title`, `notes`) runs these steps; a second call continues where the first stopped:

1. **Snapshot.** The branch `symphony/staging-<issue>` on the current head of `base_branch`. What the agents merge while
   the checks run is left for the next package. GitHub's "Automatically delete head branches" deletes the snapshot, never
   `base_branch`.
2. **Pull request** from the snapshot into `branch`, with `notes` as body. A snapshot with commits that are not in
   `base_branch` is refused.
3. **Merge** once every check passed, always with a merge commit (after a squash the next package would conflict). At
   least one check must really have run: without any, or with all of them skipped, the call fails two minutes after the
   pull request was opened. A repository that leaves its tests to Symphony (`CI_RUNNER=symphony`) therefore needs a CI
   that still runs for pull requests into `branch` and the default branch.
4. Symphony posts the `## Staging Report`, closes the issue and moves it to `done_state`. It does not wait for the deploy.

After failing checks or a conflict, moving the issue back to Ready renews the package as soon as `base_branch` has moved
on, in the same pull request.

### Releases from the staging branch

In a repository with the branch, `publish_release` merges nothing and tags nothing. It prepares the release for a human:

1. The pull request comes from `release/vX.Y.Z` and targets the default branch.
2. `release/vX.Y.Z` is the staging branch plus the bump: compared with `branch`, only `files` and `CHANGELOG.md` may
   differ. So a release carries nothing that was not on staging.
3. Symphony sets the title `Release vX.Y.Z` and the notes with `Closes #<release issue>` as body, and waits for the
   checks. Without a check that ran it fails, like a package.
4. The call returns `prepared`. Symphony posts `## Release Prepared` with the steps for the human (merge commit, tag,
   merge the default branch back into `base_branch`) and moves the open issue to `release.review_state`. The merge closes
   it.

`release.enabled` is needed here too. The token needs no right to create tags, so a tag ruleset can keep them to admins.

## Mockup images

`mockups` lets `/concept` show HTML mockups in the epics and issues it creates: an issue can only show a picture, and the
developer can only open a picture, not a page. Off by default:

```yaml
tracker:
  provider:
    mockups:
      enabled: ${SYMPHONY_MOCKUPS_ENABLED:-false}
      max_files: 20          # mockups rendered per call (at most 50)
      timeout_ms: 20000      # per mockup
      budget_ms: 150000      # per call, all mockups together (at most 240000)
      checks:                # like release.checks, for the merge with merge: true
        wait_ms: 240000
        ignore: []
```

A [role](../configuration.md#roles) with `publishes_mockups` (the shipped `analyst` of `/concept`) gets the tool
`publish_mockup_images`. Per HTML file (`.html`, `.htm`) below `concept_dir`:

1. **An image is already there.** `checkout.png` (or `.jpg`, `.jpeg`, `.webp`) next to `checkout.html`: status
   `existing`, nothing is rendered; the skill embeds that image from the concept's commit. An image whose last
   commit carries the `Symphony-Mockup-Path` trailer was rendered by Symphony itself (a merged images pull request) and
   is rendered again, so a changed mockup gets a new image.
2. **Render.** Headless Chromium in a child process, 1440 px wide, the whole page (at most 20000 px high, 4 MiB). The
   page loads from a virtual origin that serves only regular files of the concept folder; anything else (other hosts,
   `file:`, WebSockets, a symbolic link out of the folder, hidden files) is refused, Chromium resolves no host name and
   reaches no proxy. The child gets no environment of Symphony (no token, no settings; only `PATH`,
   `PLAYWRIGHT_BROWSERS_PATH`, a new empty temporary `HOME` and `TZ=UTC`); it stops after `timeout_ms`, and the parent kills
   it at the latest 5 s later. A mockup that fails
   returns `failed` with a `reason` (`timeout`, `too_tall`, `too_large`, `no_browser`, `invalid_path`, `limit`,
   `budget`, `github`, `error`); the other files go on. The image lands in `.issue-assets/mockups/<path>` of the
   workspace (kept out of git) for the agent to look at; nothing in the checkout changes.
3. **Commit.** One commit per image through the GraphQL API (`createCommitOnBranch`, no git, no push from the
   workspace) on `symphony/concept-images-<issue>`, the PNG at `<name>.png` next to the HTML file. The commit carries
   the image path and a hash of everything the page loaded (`Symphony-Mockup-Path`, `Symphony-Mockup-Source`): a
   second call with unchanged sources commits nothing and returns the same commit (`unchanged`).
4. **Pull request.** The branch has one pull request `Mockup images for concept #<issue>` into the base branch (without
   `Closes`). After it is merged, the next changed mockup starts the branch again from the base branch. Once a pull
   request is merged or closed, a call with unchanged mockups opens no new one. When a changed mockup starts a new
   pull request after one was closed without merge, the unchanged images of the closed one are committed again, so the
   new pull request holds all of them. Only pull requests from this repository into the base branch count: one from a
   fork with a branch of the same name is never used, never merged, and its commits are never embedded.

**Why a pull request, and why the commit SHA.** The issues need a link that works at once, keeps working, and needs
nobody to act first. The skill embeds each image as `blob/<commit>/<path>?raw=true` with the SHA of its own commit.
GitHub keeps the commits of a pull request under `refs/pull/<n>/head` for good, so the link works before the merge,
after a squash merge and after the branch is deleted. Nothing is pushed to the base branch directly: like any change, the
images reach it only through a pull request with its checks. And no step waits for a human: the issues are created with
working images in the same run; the merge only puts the PNG next to its HTML file in the base branch, for the checkout
of the developers.

**Merge.** `publish_mockup_images(merge: true)`, which the skill calls before its report, merges that pull request with
the [auto-merge](#auto-merge) method once its checks pass (waiting at most `checks.wait_ms` per call; a pull request
without any check after two minutes counts as green). It stays open, with the reason in `pull_request.note`, when
`auto_merge` is off, when the base branch is the default branch, when the pull request or the concept issue has the
opt-out label, when its head is not the head of `symphony/concept-images-<issue>`, or when the checks fail or are
still running. A human merges it then; the links work either way. The merge message lists one
`Symphony-Mockup-Path` line per image, whatever the squash message setting of the repository, so a later run knows
that Symphony rendered the PNG.

The image needs a browser (`WITH_BROWSER=true`, the default); without one every mockup returns `no_browser` and stays
text in the issues.

## Errors

| Category | Cause |
|---|---|
| `tracker_request` | Network failure or timeout (after the configured retries for queries) |
| `tracker_status` | HTTP error status (401: bad token), or a token without the needed scopes (`gh auth refresh -s project`) |
| `tracker_rate_limited` | HTTP 429, 403 with exhausted rate limit, or GraphQL `RATE_LIMITED`; carries `retryAfterMs` when GitHub sends one |
| `tracker_response` | Non-JSON body, GraphQL errors, unexpected payload, malformed requested item |
| `tracker_pagination` | GitHub reported more pages without a new cursor, or more than 500 pages |
| `invalid_argument` | A caller passed something the board does not have, e.g. `setStatus` with an unknown column (the agent tools report the same category) |
| `invalid_tracker_config` / `missing_tracker_secret` | See Configuration |

Errors are `TrackerError` instances: `category` (also `code`), a human-readable `message`, optional `retryAfterMs`
and HTTP `status`. The orchestrator only distinguishes success from failure: a failed poll skips that tick, a failed
refresh keeps running agents.
