# Agent runner: Claude Code

Each run attempt starts one **Claude Code** session through the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) (`@anthropic-ai/claude-agent-sdk`), which bundles the
Claude Code CLI. The spec targets the Codex app-server; this section documents how its contract maps to Claude Code.

## Session model

| Spec concept | Claude Code |
|---|---|
| App-server subprocess | Claude Code CLI, started by the SDK in the issue workspace (`cwd`), as the leader of a new process group |
| Thread (`thread_id`) | Claude session id: a UUID Symphony generates and passes as `sessionId` |
| Turn (`turn_id`) | One user message on the live session (streaming input), numbered 1, 2, …; `session_id` = `<thread_id>-<n>` |
| Turn completed / failed | The `result` message for that turn: `success` without `is_error` completes it, anything else fails it |
| Continuation turn | Another user message on the same live session with the continuation prompt |
| Startup handshake | `initializationResult()`, bounded by `claude.read_timeout_ms` |
| Session title | `<identifier>: <title>` |
| Model | A `Model: <model>` label on the issue (unless the role has `model_label: ignore`), else the role's `model_by_complexity` for the issue's complexity, else the role's `claude.model`, else `claude.model` ([configuration](configuration.md#model-per-issue)); fixed for the session |
| Effort | An `Effort: <level>` label on the issue (unless the role has `effort_label: ignore`), else the role's `claude.effort`, else `claude.effort` (`CLAUDE_EFFORT`, else `medium` in the shipped `WORKFLOW.md`) ([configuration](configuration.md#effort-per-issue)); fixed for the session |
| Role | The [role](configuration.md#roles) of the issue's column at dispatch (`default` without roles); fixed for the run. Its `claude` overrides are merged into the session settings, `read_only` sets the policy below, `max_turns` limits the turns |
| MCP servers | The in-process `tracker` server, plus workspace extensions such as Laravel Boost (below); nothing else with `claude.strict_mcp_config` (default) |

Before launching, the runner checks that the working directory is an absolute, normalized path; the workspace
manager has already checked that it lies inside the workspace root.

## Permission and safety posture

Symphony runs agents **unattended**. Nobody watches a session, so every decision is made by configuration:

- **`claude.permission_mode: auto` (default):** Claude Code's classifier approves routine actions (editing files,
  running tests, local git) and blocks risky ones. When it cannot decide, it asks Symphony.
- **`claude.on_permission_request: deny` (default):** that question is answered with *no*, and the agent gets an
  explanation so it can take another route. `approve` answers *yes* instead (a high-trust setup; every approval is
  logged as `approval_auto_approved`).
- **`claude.allowed_tools`:** actions the workflow always needs, e.g. `Bash(git push:*)`, so the agent can push its
  branch without asking.
- **`claude.by_model`:** permission overrides per model. Haiku has no `auto` mode; Claude Code then starts the session in
  `default` and `on_permission_request: deny` refuses every Bash and Write call. The shipped `WORKFLOW.md` therefore runs
  Haiku with `permission_mode: acceptEdits` and `allowed_tools: [Bash, Read, Write, Edit]`
  ([details](configuration.md#permissions-per-model)).
- **Tracker tools** (`mcp__tracker__*`) are always allowed. They run inside Symphony with the GitHub token. The agent
  process never receives tracker credentials: they are removed from its environment. A tool failure reaches the
  agent as an error result `{error: {category, message}}`. Besides the adapter's own categories, tools that change
  the issue's column return the [transition guard](configuration.md#transition-guard) categories
  `transition_denied` (terminal column or outside the role's `may_move_to`), `check_failed` (the entry check exited
  `1`; the message carries its output), `check_timeout` (the check ran into `checks.timeout_ms`; the issue keeps its
  column) and `check_error` (the check could not run properly). `report_result` adds `invalid_result`
  (also for a test engineer's changes outside `pipeline.test_paths`), `transition_error`, `comment_failed` and `status_failed` ([results.md](results.md#the-report_result-tool)). A thrown
  error becomes `tool_error`.
- **`report_result`** is the tracker tool of the pipeline roles. A [role](configuration.md#roles) with `result` gets it
  (built per session, together with the issue's stage history) and does **not** get `set_status`: the agent reports a
  typed result with a verdict, and Symphony posts it as the issue comment, computes the target column and moves the
  issue through the transition guard. Roles without `result` keep `set_status` and never see `report_result`. The agent
  hands off once per run; after a success it ends its turn. Input, steps, errors and the one-result-per-run rule are in
  [results.md](results.md#the-report_result-tool).
- **User input:** `AskUserQuestion` is disabled. If a question still reaches the permission callback, it is answered
  automatically ("nobody can answer; decide yourself or ask on the issue"), an event `turn_input_required` is
  recorded, and the turn continues. A run therefore never waits for a human.
- **Settings:** only the repository's project settings are loaded by default (`setting_sources: [project]`). Your
  personal `~/.claude` settings, plugins and hooks are not. Plugins listed in `claude.plugins` (Symphony's own
  `.claude` toolbox in the shipped `WORKFLOW.md`) are loaded explicitly.
- **MCP servers:** `claude.strict_mcp_config: true` (default) sets the SDK's `strictMcpConfig`, so only the servers
  Symphony passes load. A repository's `.mcp.json` (which the `project` setting source would otherwise load without
  approval), user settings, plugin-provided MCP servers (Symphony's `.claude` plugin ships none today; strict mode
  would ignore them) and the logged-in account's claude.ai connectors (mail, drive, …) are ignored. The in-process
  `tracker` server is passed explicitly and is not affected.
- **Laravel Boost tools** (`mcp__laravel-boost__*`) are not allowed as a whole. Pre-approved are the tools that read
  the application: `application-info`, `browser-logs`, `database-connections`, `database-query` (Boost enforces
  read-only), `database-schema`, `get-absolute-url`, `last-error`, `read-log-entries`, plus `search-docs` (sends the
  query and the package list to boost.laravel.com). Denied are `tinker` (runs arbitrary PHP; allowed with
  `laravel.allow_tinker: true`) and every tool in `laravel.deny_tools` (default `[record-rule]`, which writes
  `.ai/rules`); a denied tool is also dropped from the pre-approved list. Tools of later Boost versions are not
  pre-approved on purpose: they go through the permission mode, and `canUseTool` denies them by default.
- **Per-server MCP tool policy:** each extension server (`StdioServer`) carries `autoApprove` and `deny`.
  `autoApprove: 'all'` (the default) allows the bare `mcp__<server>`, i.e. every tool of the server. A list such as `['search-docs']` allows only `mcp__<server>__search-docs`; the server's other tools go
  through the permission mode (the `auto` classifier). `deny` lists bare tool names that are added to
  `disallowedTools` as `mcp__<server>__<tool>`, so the agent cannot call them at all.
- **Read-only sessions:** a session started with `policy: { readOnly: true }` gets `Edit`, `Write`, `NotebookEdit`,
  `Bash(git commit:*)` and `Bash(git push:*)` added to `disallowedTools`. Deny rules beat allow rules, so this also
  overrides `claude.allowed_tools: ["Bash(git push:*)"]`. The orchestrator sets `readOnly` from the run's role
  (`roles.<role>.read_only`); without a policy, or for the `default` role, a session is not read-only. This is a
  policy, not a sandbox. Both inputs are agent-neutral; another runner maps them to its own mechanism.
  - *Covered, also inside subagents:* `Edit`, `Write`, `NotebookEdit`, `git commit` and `git push`. The deny rules
    are session-wide: Claude Code applies deny rules and the `PreToolUse` hook to a subagent's tool calls, and
    `canUseTool` answers a subagent's request (`agentID`) like a main-thread one. So a read-only role's subagent
    cannot edit files, and a denied subagent cannot be spawned from inside another subagent either. Locked in by
    the tests "refuses a denied subagent spawned from inside a subagent", "treats a subagent permission request like
    a main-thread one" and "keeps the read-only deny rules whatever subagents are denied" in `test/claude.test.ts`.
  - *Not covered:* shell writes through Bash (`sed -i`, `perl -pi`, redirection, `node -e` with file writes), in the
    main thread and in subagents. Callers that need a hard guarantee must enforce it elsewhere (for example in the
    transition guard, or with `claude.sandbox`). Blocking them is open question 5 in
    [concepts/subagents.md](concepts/subagents.md#open-questions-and-spikes); the current assumption is (a),
    document and keep.
  - *Live check:* **not executed yet.** The workspace of E4-1 had no Claude login (`Not logged in · Please run
    /login`, Claude Code 2.1.288). To run it: in a temp git repo with `target.txt`, start `claude -p "<ask a
    general-purpose subagent to edit target.txt>" --output-format stream-json --verbose --model haiku
    --permission-mode acceptEdits --disallowedTools Edit Write NotebookEdit "Bash(git commit:*)" "Bash(git push:*)"
    AskUserQuestion`, then expect an error `tool_result` for the subagent's Edit/Write (`parent_tool_use_id` set)
    and an unchanged file. Record the session id here.
- **Sandboxing:** off by default. `claude.sandbox` passes Claude Code's sandbox settings through (filesystem and
  network restrictions for shell commands).

Stricter alternatives: `permission_mode: dontAsk` with an explicit `allowed_tools` list (only listed tools run), or
`sandbox: { enabled: true }`. A fully trusted setup: `permission_mode: bypassPermissions`.

**Trust boundary:** agents run as your OS user. Even with secrets removed from their environment, a determined or
prompt-injected agent could read files your user can read (for example Symphony's own `.env`) unless the permission
mode, classifier or sandbox stops it. Issue text is untrusted input. For stronger isolation run Symphony under a
dedicated OS user or in a container or VM, and narrow `tracker.provider.repositories`.

## Skills and plugins

A session sees three kinds of skills:

| Source | Location | Name |
|---|---|---|
| The repository | `.claude/skills/<name>/SKILL.md` in the clone (project settings) | `<name>` |
| Laravel Boost | generated into the Laravel app's `.claude/skills/` (below) | `<name>`, e.g. `laravel-best-practices`, `testing-best-practices`, `filament-development` |
| Symphony's toolbox | `.claude/skills/` next to `WORKFLOW.md`, loaded as the plugin `symphony` via `claude.plugins` | `symphony:<name>` |

`claude.skills: all` enables all of them and the Skill tool. Plugin skills are namespaced, so they never collide with
a repository's skills. The `session_configured` event lists the loaded plugins, the number of skills and the status of
every MCP server; a plugin that fails to load is logged as a warning.

### Skills for issue commands

An issue whose description starts with `/<name>` asks for the skill of that name (see
[issue commands](configuration.md#issue-commands)). Symphony does not rely on Claude Code to recognise the slash in the
middle of its own prompt: it resolves the command against `skills/<name>/SKILL.md` in `claude.plugins` and the shipped
prompt tells the agent to load `symphony:<name>` with the Skill tool first. The toolbox ships eight:

| Command | Skill | Role | What it does |
|---|---|---|---|
| `/refactoring [scope]` | `symphony:refactoring` | `auditor` (read-only, no entry checks) | Detects the stack (PHP, Laravel, Filament, Livewire, Pest, Vite, …), measures a baseline, finds bugs and refactoring candidates with Laravel Boost's `search-docs` and schema tools, then files them as sub-issues in `Backlog` with `create_sub_issue` and posts one report comment. The issue becomes the epic. |
| `/refactor-safely` | `symphony:refactor-safely` | `developer` and `reviewer` | Behaviour-neutral refactoring: characterization tests first, existing assertions untouched, no change to routes, config, schema or public signatures. The reviewer checks the test diff for removed assertions. The audit puts this command on the first line of each refactoring sub-issue. |
| `/auto-code [description] [wave=3] [checkpoint=5] [issue-models=auto]` | `symphony:auto-code` | `autopilot` (read-only, no entry checks, waits for its sub-issues) | Autopilot: reads the project description, roadmap, code on the base branch and the human's comments on the epic, and files the next wave of features, design, quality and maintenance work as sub-issues that start in `Ready` right away (with `issue-models=auto|opus|sonnet|haiku` each one also gets a `Model: …` label, so it does not run with the default model). The epic stays active and runs again when the wave is closed; every few waves it stops at a checkpoint with a report and a release pull request. See [usage.md](usage.md#autopilot-auto-code). |
| `/concept <file.md> [issue-models=auto]` | `symphony:concept` | `analyst` (read-only, no entry checks) | Reads a concept document from the repository, checks what the code already has, and files the work as a tree in `Backlog`: epics as sub-issues of the concept issue and the work items as sub-issues of the epics (`create_sub_issue` with `parent`). Each item gets `Blocked by` dependencies (text line and GitHub relationship via `blocked_by`), a category, one `Effort: …` and, unless `issue-models=off`, one `Model: …` label. It posts a plan comment before creating anything and a report afterwards, then moves the issue to `In review`. A human moves the items to `Ready` one by one. See [usage.md](usage.md#concept-to-backlog-concept). |
| `/plan [<file>] [issue-models=auto]` | `symphony:plan` | `planner` (read-only, no entry checks) | Takes a list, either a file in the repository or the list below the command line in the issue description, and files every top-level item as exactly one sub-issue of the plan issue in `Backlog`, without epics. Each issue gets the quoted item, the starting point in the code, a numbered implementation plan, acceptance criteria and tests, `Blocked by` dependencies between items (text line and `blocked_by`), the `plan` label, a category, one `Effort: …` and, unless `issue-models=off`, one `Model: …` label. It posts an outline comment before creating anything and a report afterwards, then moves the issue to `In review`. See [usage.md](usage.md#list-to-backlog-plan). |
| `/brain-garden` | `symphony:brain-garden` | `brain-gardener` (read-only, no entry checks) | Tends the knowledge vault: reads the repository index, calls `brain_vitals`, looks for duplicates, orphans and broken links and writes each proposal as a candidate note in `Inbox/`. It never promotes and never writes to approved notes (`brain_approved_writes: false`), posts one comment with the proposals and moves the issue to `In review`. See [brain.md](brain.md#gardener). |
| `/release [vX.Y.Z]` | `symphony:release` | `releaser` (no entry checks) | Turns everything merged since the last tag into a version: bumps the version files and `CHANGELOG.md`, then `publish_release` merges, tags and releases. In a repository with a staging branch it only prepares the release for a human. See [usage.md](usage.md#release-per-issue-release). |
| `/staging` | `symphony:staging` | `stager` (read-only, no entry checks) | Writes an overview of what is in the base branch but not on staging, then `publish_staging` merges it into the staging branch. See [usage.md](usage.md#staging-per-issue-staging). |

A role stays read-only after the skill is loaded: `read_only: true` denies Edit, Write, `git commit` and `git push`,
but the tracker tools stay available, so the auditor can file sub-issues. Skill instructions that Bash could still
bend (`pint` without `--test`, `npm audit fix`, `composer update`) are forbidden in the skill text itself. A new command
needs a skill directory in the toolbox and a role with `commands` (or none at all, if the role is the developer).

### Subagents

Plugins also ship subagents (`agents/<name>.md`), which Claude Code offers to the Agent tool as `<plugin>:<name>`;
the `init` message of the transcript lists them under `agents`. Symphony's toolbox ships five for Laravel repositories
(`laravel-architect`, `laravel-code-reviewer`, `laravel-database-engineer`, `laravel-filament-developer`,
`laravel-test-engineer`) and the framework-neutral `explorer`, `design-critic`, `spec-reviewer`, `test-designer`, `convention-lens`, `bug-lens` and `finding-verifier` (the last three for the reviewer's lens review at L/XL), `security-inventory` and `refutation-judge` (the security auditor's panel at L/XL). Which of them a session may start depends on the role's `agents`, read-only roles and the
workspace's project type ([Subagents per role](configuration.md#subagents-per-role)); the rest are denied by an
`Agent(<plugin>:<name>)` rule in `disallowedTools` and by a `PreToolUse` hook on `Agent|Task`, which emits `approval_denied` when it
refuses a call. The hook is registered for every session, not only when agents are denied (it also pins the explorer's model, below). Every Agent tool call carries its subagent in the `tool_use` event (`detail.agent`), so the statistics
count subagents like skills. Background and usage figures: [laravel-subagents.md](laravel-subagents.md).

**Effort (E4-6).** A subagent inherits the session's effort (spike E0-2 question 1; one on `haiku` carries none). Decision: the personas keep the session's effort, because the effort of a session is chosen per issue (`Effort:` label) and a persona's work scales with it; only the `explorer` sets `effort: low` in its front matter (a search needs no deep reasoning). Symphony does not set `CLAUDE_CODE_SUBAGENT_EFFORT` (Claude Code 2.1.316+): it would override the front matter and the session effort of every subagent at once. A persona that needs another effort gets `effort:` in its front matter.

Symphony's appended system prompt does not reach subagents, so a `SubagentStart` callback hook (registered in every
session, next to the `PreToolUse` hook; spike E0-2 question 7b) injects an issue context as `additionalContext` into each
`symphony:*` subagent. In this order: the issue identifier and title, the role of the session and whether it is read-only,
the absolute workspace path, the repository rules that exist (`CLAUDE.md`, `AGENTS.md`, `.ai/rules/index.md`), the
acceptance criteria from `results.analysis` when the issue analyst ran, and the instruction to answer with `file:line`.
Without a role context (other callers) the role line and the criteria are left out. The text is limited to 4000
characters (`SUBAGENT_CONTEXT_MAX`); criteria are cut first, each at 400 characters, and the ones that do not fit become
`- … n more in the issue`. Built-in agents, bare-name repository agents, forks and other plugins get nothing.

#### Explorer model (E2-3)

The `symphony:explorer` is always cheaper than its parent. The agent hook rewrites `tool_input.model` of an explorer call
from the session model (the `init` model, else `claude.model`; aliases, `[1m]` suffixes and full ids all match):

| Session model | Explorer model |
| --- | --- |
| sonnet | haiku |
| opus, fable | sonnet |
| haiku | haiku |
| other or unknown | no rewrite (front matter: `sonnet`) |

The front matter's `model` is no hard pin: a per-invocation `model` of the Agent call wins over it. So the hook returns
`permissionDecision: 'allow'` with `updatedInput` (the original input plus `model`), the form the E0-2 spike verified
(question 6). The deny check runs first, so a denied explorer is refused and never rewritten. Only the qualified
`symphony:explorer` is pinned; other agents (the `laravel-*` personas, `general-purpose`, a project agent named `explorer`)
are untouched. `options.agents` could override the plugin agent by its qualified name (question 5), but that would copy
the persona into code per session model; the hook keeps `agents/explorer.md` the single definition. No
`CLAUDE_CODE_SUBAGENT_MODEL_FORCE`: it would pin every subagent.

#### Evaluation of stage 2 (E2-5)

Does the explorer make sessions cheaper? Measured with the E0-9 export (`subagent_evaluation` of
`GET /api/v1/history/analytics`, per complexity; the share of handed-off runs from `outcome=handed_off` of the
`run_finished` log lines), attached to [#501](https://github.com/cooolinho/symphony/issues/501) by a human.

- **Period.** T0 = 2026-11-06T03:04:42Z (release v1.4.0, explorer in the allowlists). After: T0 to 2026-11-13T00:06:39Z
  (6.9 days). Before: the same span, 2026-10-30T06:02:48Z to T0. All repositories of the instance. Compared only within
  role × model × complexity, never pooled. The planned 14 days were not waited for: the main cells already reach the minimum.
- **Thresholds.** A cell is judged from 20 runs and 10 finished issues in each arm, otherwise "n too small". "Cost
  lowered": cost per finished issue (all stages) at least 5 % lower after. "Equal success rate": share of handed-off runs
  drops by at most 5 points and returns per issue (Agent review and Testing) rise by at most 0.1. Decision per role by its
  cell with the most runs; cells without enough runs keep the explorer and are re-evaluated.

Runs before / after per role (before: arm without explorer; control roles never had it):

| Role | S | M | L | total |
| --- | ---: | ---: | ---: | ---: |
| architect | 0 / 0 | 89 / 81 | 23 / 14 | 112 / 95 |
| developer | 27 / 77 | 152 / 168 | 46 / 22 | 225 / 267 |
| issue-analyst | 20 / 49 | 106 / 86 | 22 / 11 | 148 / 146 |
| test-engineer | 27 / 78 | 157 / 171 | 37 / 22 | 221 / 271 |
| reviewer | 24 / 74 | 148 / 154 | 33 / 23 | 205 / 251 |

Result (v = before, n = after). Delegation rate is 0 % in all cells below except the architect on fable at L (13 explorer calls after, mixed with the design-critic).

| Cx | Role × model | Runs v / n | Finished issues v / n | Cost per finished issue, all stages (USD) v → n | Handed-off share v → n | Returns per issue v → n | Main Bash p50/p90 v → n | Verdict |
| --- | --- | ---: | ---: | --- | --- | --- | --- | --- |
| S | developer × sonnet-5-5 | 26 / 77 | 19 / 47 | 1.47 → 1.71 | 100 % → 100 % | 0.11 → 0.34 | 11/19 → 8/16 | not worth it (never called) |
| M | developer × sonnet-5-5 | 152 / 168 | 85 / 82 | 3.96 → 4.11 | 99 % → 98 % | 0.33 → 0.54 | 15/36 → 12/26 | not worth it (never called) |
| L | developer × opus-5-5 | 44 / 20 | 20 / 10 | 13.56 → 20.07 | 88 % → 100 % | 0.50 → 0.60 | 29/92 → 33/86 | not worth it (never called) |
| M | architect × opus-5-5 | 89 / 81 | 84 / 76 | 3.98 → 4.25 | 98 % → 99 % | 0.33 → 0.54 | 16/28 → 16/26 | not worth it (never called) |
| L | architect × fable-5-1 | 23 / 9 | 20 / 8 | 13.56 → 19.25 | 91 % → 89 % | 0.50 → 0.63 | 28/50 → 22/– | n too small |
| S | issue-analyst × sonnet-5-5 | 20 / 49 | 19 / 47 | 1.47 → 1.71 | 100 % → 98 % | 0.11 → 0.34 | 2/6 → 2/4 | control (no explorer) |
| S | test-engineer × sonnet-5-5 | 27 / 78 | 20 / 47 | 1.53 → 1.71 | 96 % → 100 % | 0.10 → 0.34 | 9/19 → 7/15 | control (no explorer) |
| S | reviewer × opus-5-5 | 24 / 74 | 20 / 47 | 1.53 → 1.71 | 100 % → 100 % | 0.10 → 0.34 | 6/9 → 5/8 | control (no explorer) |
| M | issue-analyst × sonnet-5-5 | 106 / 86 | 85 / 82 | 3.96 → 4.11 | 100 % → 99 % | 0.33 → 0.54 | 4/6 → 3/5 | control (no explorer) |
| M | test-engineer × sonnet-5-5 | 157 / 171 | 85 / 82 | 3.96 → 4.11 | 99 % → 100 % | 0.33 → 0.54 | 9/19 → 7/15 | control (no explorer) |
| M | reviewer × opus-5-5 | 148 / 154 | 85 / 82 | 3.96 → 4.11 | 97 % → 100 % | 0.33 → 0.54 | 7/12 → 6/12 | control (no explorer) |

Findings:

1. The explorer is hardly used: 24 calls after T0, all in the architect (fable-5-1 13, opus-5-5 7, sonnet-5-5 4), mostly in
   the Laravel repository `trainingsstunden-portal`. The developer never called it in 267 runs although its prompt offered it
   (delegation rate 0 % at S and M), so the E2-2 goal (delegation rate above zero for sonnet roles) is missed.
2. Cost per finished issue and returns per issue sum all stages of an issue, so they are nearly identical for every role in a
   cell; they cannot separate the explorer from other changes. They rose for all roles alike, and with 0 developer calls the
   rise is not the explorer's.
3. Main-thread Bash is no explorer effect: the median fell for the developer and equally for the test-engineer without explorer.
4. Not evaluable: auditor, autopilot, analyst and planner had no runs in either arm.

Confounders: v1.4.0 also brought Claude Code 2.1.318 instead of 2.1.288 and the personas cleanup; the container was
recreated on 2026-11-11 20:14 UTC from the same image and `WORKFLOW.md` (the `.env` was adjusted, content not checked).
The before arm lacks `subagent_tool_calls` (E0-6) and persisted subagent tokens (E0-7): its main-thread Bash is total Bash and
its token share 0; there was no explorer before, so the distortion is small. Runs without a known complexity are in neither arm.

| Role | Explorer | Reason |
| --- | --- | --- |
| developer | removed | 267 runs after, 0 calls; cost per finished issue S 1.47 → 1.71, M 3.96 → 4.11; returns per issue rise by more than 0.1. No benefit shown. |
| architect | removed | Main cell opus M: 81 runs, 0 calls, cost 3.98 → 4.25, returns 0.33 → 0.54. The design-critic stays. It was used on fable at L, but that cell is too small: re-evaluate after enough L runs in a separate issue. |
| auditor, autopilot, analyst, planner | stays | no runs in either arm: n too small, re-evaluate |

`roles/*.md` and `.claude/agents/explorer.md` stay; the delegation line renders only when the explorer is allowed.

#### Delegation line of the `claude_code` preset (spike E0-1)

Checked in Claude Code 2.1.288, bundled with SDK 0.3.288 as the native binary
`node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude` (there is no `cli.js`; the JavaScript is minified inside
the binary, found with `rg -a`; line numbers are those of `rg -a -n`).

- The line is the system prompt section `opus5_reduced_delegation` (line 1410307, `jf("opus5_reduced_delegation", …)`).
  Its text, defined at line 1410261 (`QPt`): "Do not use the Agent tool, workflows, or deep-research unless the user, a
  CLAUDE.md file, or a skill asks for it". It is skipped when the project's own prompt (`JPt()`) already contains that
  text or the older "Do not call the AgentTool unless the user".
- The gate is `Sbn(model)` (line 1404855): the resolved model needs the capability **`opus_5_prompt_bundle`** in the
  model table (line 1401403) and the feature flag `tengu_fennel_godwit` must be off (it is off by default); the flag
  `tengu_slate_bittern` (default on) must be on as well. The capability is not derived from the model name.

| Model | Capabilities relevant here | Delegation line |
|---|---|---|
| `claude-opus-5-5` | `opus_5_5_prompt_bundle`, no `opus_5_prompt_bundle` | **no** |
| `claude-sonnet-5-5` | neither prompt-bundle capability | **no** |
| `claude-fable-5-1` | `fable_5_1_prompt_bundle`, no `opus_5_prompt_bundle` | **no** |
| `claude-opus-5` (for comparison) | `opus_5_prompt_bundle` | yes |

Limit: the capability table is the static one of this build; Claude Code can also take capabilities from the server
(`servedCapabilityLookup`, client data), which a static reading cannot see. The result holds for 2.1.288 as bundled.

**Probe runs (Agent calls without and with a delegation sentence).** Run on 2026-11-05, 21:50–21:57 UTC, in the
`symphony` container with SDK 0.3.288 / Claude Code 2.1.288; each combination 3 times (18 runs). Set-up:
`systemPrompt: { type: 'preset', preset: 'claude_code', append }`, default tool set, `permissionMode: 'dontAsk'` with
only `Agent` allowed, `settingSources: []`, `maxTurns: 8`, `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, subagent
`word-counter` (no tools) via `options.agents`. Task: "Count the words in the sentence "the quick brown fox jumps over
the lazy dog" using the word-counter subagent, then tell me the number." `append` without: "Context: this is a test
session."; with the delegation sentence: "When a task names a subagent, delegate it with the Agent tool." Counted: the
`Agent` `tool_use` blocks of the main agent.

| Model | Agent calls without (3 runs) | Agent calls with (3 runs) | Session ids without | Session ids with |
|---|---|---|---|---|
| `claude-opus-5-5` | 1, 1, 1 | 1, 1, 1 | `b5683081-d15c-422a-859d-9fe899acc4c4`<br>`fc9adb95-15bf-46a7-8850-58f80511a032`<br>`d702b01d-b0ab-4c89-b1b8-9b8db21baf90` | `436a7174-c2a2-4541-8317-cbc734b55eba`<br>`b6847b8a-0dde-4880-aeac-cc485d85b690`<br>`e50b5db9-9403-44d5-8140-c14ecfbee7d9` |
| `claude-sonnet-5-5` | 1, 1, 1 | 1, 1, 1 | `e1891d34-370d-432a-8f63-063b2c18184b`<br>`49c6854b-117d-407f-8ff1-50e778856357`<br>`27e4b04b-059e-41b0-8e1e-19f10b84291e` | `88165b66-c91f-45f7-8b1a-cf77071a4127`<br>`796e2fd8-e1ea-46ae-b138-ef502f4f3799`<br>`4187eec4-ee69-4815-b38b-6ac8093f965a` |
| `claude-fable-5-1` | 1, 1, 1 | 1, 1, 1 | `4e63278a-e3a4-4280-87e9-bdc3ea9bd907`<br>`8b42863e-8b02-4cd4-9d4d-f4a52f54d668`<br>`8fcdb8ad-a5ca-4744-9a03-4c549586b8fd` | `a6c0f736-4ce8-4e35-9627-fa3fa9494fbc`<br>`9a2fa59e-73a2-4ba7-8af7-d43e1142281b`<br>`56f58c54-e000-427c-b7b4-6f0a06762144` |

Every call went to `subagent_type: word-counter`, every answer was "9", `realModel` always matched the requested model,
no run failed.

**Conclusion for E2-2 (open question 1):** the preset does not carry the "do not call the Agent tool unless asked" line
for any of the three models, and when the task names a subagent all three delegate in every run, with or without an
explicit delegation sentence; the sentence does not change the number of calls. E2-2 does not need to write against the
preset: its own delegation sentence is unnecessary, naming concretely the occasions where a subagent fits is enough.
Not checked: delegation when the task does not name the subagent (the test task is trivial).

The SDK's built-in agents (`claude`, `Explore`, `general-purpose`, `Plan`, `statusline-setup`) are **off**: every session starts with `CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS=1`, so `init.agents` lists none of them. `general-purpose` would give a read-only role an agent with every tool, and Explore and Plan run on the parent model, skip CLAUDE.md and compete with `symphony:explorer` for routing. An Agent call therefore needs a `subagent_type` (the SDK fails it with "subagent_type is required"); the role prompts always name the type. Plugin agents that a role denies still appear in `init.agents`. `claude.env` can set the variable to `0` to bring the built-ins back. History parsing is unchanged: an Agent call or old log line without a type still counts as `general-purpose`.

Bash calls get a longer timeout: every session starts with `BASH_DEFAULT_TIMEOUT_MS=600000` (10 min) and `BASH_MAX_TIMEOUT_MS=1200000` (20 min)
instead of Claude Code's 2 minutes, because a long test or analysis run (`php artisan test`, `composer analyse`, `npm test`) takes longer and agents
then test only parts (error signature `7a3d71bf`). The limit stays finite, so a hanging command still ends. Stall detection
counts agent events and a running Bash call emits none: keep the Bash timeouts below `claude.stall_timeout_ms`. The shipped `WORKFLOW.md` sets `stall_timeout_ms: 600000`, so a Bash call that runs longer than 10 minutes can be stalled and retried until `stall_timeout_ms` is raised. `claude.env` overrides both values.

Subagents and commands run in the **foreground**: every session starts with `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`,
so the Agent and Bash tools offer no `run_in_background` and nothing is moved to the background automatically. A
background task only reports back in a later turn, but Symphony ends a result-driven session after the one reminder
turn (and every session at `max_turns`), which stops the task with it. An agent that ended its turn to wait for a
background code review would then lose the review and the stage would end without a result. The system prompt
addition says the same: use the results in the same turn and never end a turn to wait. `claude.env` can set the
variable to `0`; if a session then ends without a result while tasks still run, the "Stage ended without a result"
comment names them, and `turn_completed` carries them in `detail.background_tasks`.

Subagent nesting is capped at one level: every session starts with `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`, so a
subagent has no Agent tool of its own. Claude Code allows three levels by default, which would let a lens fan-out
multiply, and no planned pattern nests; the SDK docs advise limits over instructions. `claude.env` can set another
value (e.g. `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2"`). `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` keeps its default.

**Forks are denied.** A fork subagent inherits the whole context and the role's tools, so it bypasses the
`Agent(symphony:*)` denies. From SDK 0.3.302 forks are on by default, and Symphony pins 0.3.354 (Claude Code 2.1.354, #689; before 0.3.335, #668), where they are on. Every
session therefore carries the rule `Agent(fork)` in `disallowedTools` (read-only or not, with or without denied agents)
and starts with `CLAUDE_CODE_FORK_SUBAGENT=0`. `claude.env` can override the variable; the deny rule stays.

**Claude Code 2.1.354 (#689, before: 2.1.335, #668 and 2.1.318, E4-5).** Symphony pins `@anthropic-ai/claude-agent-sdk` **0.3.354** exactly (no `^`), which bundles
Claude Code 2.1.354; `session_configured.claude_code_version` reports it (verified: `claudeCodeVersion` in the package and `--version` of the bundled binary
say `2.1.354`, checked by `test/sdk-pin.test.ts` and `test/opus-sonnet-56-acceptance.test.ts`). Against 0.3.335 (the 0.3.318 history: only the hook events `Interrupt` and `PreSkillShellCommand`, `archiveSession`, `Options.mcpServersDelivery`, `isSynthetic`) the `sdk.d.ts` diff shows no new `SDKMessage` type; new are two `TerminalReason` values, `conversation_ended` and `five_hour_line_reached` (Symphony does not read `terminal_reason`), an image/document attachment field, and doc changes on hook inputs and settings. `keep_alive` messages (2.1.333) are filtered by the SDK itself. So there are no new message shapes and no new fixtures. `npm run check` typechecks and the existing tests pass unchanged.
The live checks below were **not run** by the developer session: the workspace has no login (`Not logged in · Please run
/login`, the token variables are stripped from the session environment). They are pending for the merging maintainer.
Run each in a temp git repo with the flags and environment Symphony uses (`CLAUDE_CODE_FORK_SUBAGENT=0` plus
`--disallowedTools "Agent(fork)"` as above), with `--output-format stream-json --verbose`, once per role kind
(writing: `--permission-mode acceptEdits`; read-only: `--disallowedTools Edit Write NotebookEdit`; command: an
issue-command session, e.g. a skill). Record the session ids here.

- Fork refused: prompt `Start a fork subagent that says hi`; expect a refusal or error `tool_result` and no fork run. _pending_
- 2.1.302, a subagent's own Agent calls run in the foreground: needs `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=2` (depth 1 gives
  subagents no Agent tool); ask a general-purpose subagent to start an Explore subagent; the nested call must finish before
  the outer result and carry no `run_in_background`. _pending_
- 2.1.314, the parent no longer keeps subagent tool results: the parent's next turn `usage` input tokens must not grow by
  the subagent's inner `tool_result` sizes. _pending_
- 2.1.317, a subagent on another model uses that model's effort: session on sonnet, subagent on `haiku`; the subagent's
  assistant messages carry the haiku model and no effort error. _pending_
- 2.1.311, `SubagentStop` no longer fires twice a minute: `--settings` with a `SubagentStop` hook appending to a file; it
  must fire once per subagent, not every ~30 s. _pending_

Claude Code changelog 2.1.319–2.1.335, read for what touches Symphony (anchors in the upstream
[CHANGELOG.md](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md); the entries not listed here do not touch Symphony):

- [2.1.321](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21321): `fable` resolves to Claude Fable 5.2 (`claude-fable-5-2`); only saved `/model` picks of interactive users move, explicit ids such as `claude-fable-5-1` stay.
- [2.1.323](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21323): the Fable limit message in `-p`, SDK, IDE and cloud sessions says when the limit resets and how to continue. `rate-limit.ts` matches the family from the text; the exact wording is a pending check.
- [2.1.326](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21326): a startup warning for `--disallowedTools` entries that do not look like a complete rule.
- [2.1.327](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21327): `--disallowedTools` rules with parentheses in their content (`Agent(fork)`, `Agent(symphony:*)`) are fixed; `SubagentStop` hooks in background agents now report (Symphony registers no `SubagentStop` hook). Pending check: no startup warning for these two rules.
- [2.1.328](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21328): with `CLAUDE_CODE_FORK_SUBAGENT=0`, subagents in `-p`, the Agent SDK and desktop wait for their own subagents by default (what Symphony wants).
- [2.1.330](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21330): a subagent's model fallback carries over: agents with no model, and the forks they start, run on the fallback.
- [2.1.332](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21332): a usage limit is no longer reported as reached to SDK clients after it has reset; replies that start with "You've used" or "You've hit your" are no longer shown as a usage-limit error. `rate-limit.ts` relies on that message shape (starts with the phrase, one short line), so the live check below covers it.
- [2.1.333](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21333): SDK sessions end background commands, monitors and wakeups once the host is gone and no subagent runs (`CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0` opts out); stream-json adds `keep_alive` lines, which the SDK filters itself.
- [2.1.334](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21334): auto-compact's default on most current 1M models is near 400K, also in `-p` and SDK runs. The shipped `WORKFLOW.md` sets `auto_compact_window` explicitly, so nothing changes for Symphony.
- [2.1.335](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21335): a new `Interrupt` hook event (Symphony registers only `SubagentStart` and `PreToolUse`); plugins fetched during a headless first start may load only on a later start.

Claude Code changelog 2.1.336–2.1.354, read for what touches Symphony's SDK sessions (hooks, permissions, subagents, models, usage-limit messages); the other entries concern the IDE, desktop, cloud, gateways or other providers. 2.1.338 and 2.1.342–2.1.344 have no changelog section upstream; 2.1.350 and 2.1.351 only say "Bug fixes and reliability improvements":

- [2.1.336](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21336): a notice when automatic compaction gives up; an env var ends a subagent's wait at some usage limits in unattended retry mode (not used); the limit message no longer repeats when a background agent ends at the limit.
- [2.1.337](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21337): `claude -p` and SDK runs end with `is_error: true` and exit 1 when auto mode could not check an action. Symphony treats an error result as a failed turn, so such a run is retried like any other error; pending check for the exact text.
- [2.1.339](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21339): Stop hooks get the right `last_assistant_message`; subagent launches are less likely to pick a costlier model; a 2.1.337 fix for repeated refused requests at a usage limit was reverted (the usage-limit message shape stays as in 2.1.332).
- [2.1.340](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21340): `lockedEffortLevel` in managed settings (Symphony passes the effort per session, no managed settings); accept-edits mode asks before every `mv`.
- [2.1.341](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21341): a fix for auto mode denying some actions on models such as Sonnet 5.5 and Haiku 5.5; relevant to the `sonnet` roles, which run in auto mode.
- [2.1.345](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21345): tool, permission and Stop hooks receive `model` and `context_window`; auto mode ignores approvals from skill, command and agent hooks (Symphony's `PreToolUse` hook only denies); auto mode checks sandboxed Bash commands like any other (`sandbox.autoAllowBashIfSandboxed` no longer approves them); subagents that refused ordinary Bash are fixed.
- [2.1.346](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21346): an org's `low`/`medium` effort cap applies under `auto`/unset; auto mode checks edits to scripts that hooks run; subagents no longer end early after starting a Monitor.
- [2.1.347](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21347): MCP task support in forks and subagents; `rm` on the home folder or system folders is blocked; fixes for subagents. Bash allow rules such as `Bash(rm *)` no longer cover commands run through `xargs`. Read-only Bash commands with shell syntax (`$`, brackets) in Agent SDK apps need the app's permission or a `Bash` allow rule; whether auto mode's classifier covers them in Symphony's sessions is a _pending_ live check.
- [2.1.348](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21348): the usage-limit message no longer repeats each time a background command, scheduled task or teammate woke Claude at the limit (`rate-limit.ts` relies on that message shape); auto mode no longer refuses a first edit to common files such as `package.json` because a `PreToolUse` or `PermissionRequest` hook mentions them (regression in 2.1.346).
- [2.1.349](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21349): the default limit on subagents running at once rises from 20 to 64 (32 with 4 GB of memory or less); `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` sets another value, and Symphony leaves it at the default; fixes for subagents.
- [2.1.352](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21352): `claude -p` results no longer hold only the last part of Claude's answer; headless, SDK and cloud sessions keep their earlier conversation on resume; the Default, `opus` and `sonnet` models move to the previous model when an `ANTHROPIC_BASE_URL` gateway refuses the newest one; `CLAUDE_CODE_EXTRA_BODY` no longer fails all prompts when it turns thinking off on a model that allows it; `claude --agent` steps down to an older model when its `model: opus` is unavailable; when more subagents are requested than can run at once, the rest start as others finish.
- [2.1.353](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21353): `claude -p` JSON output gets `earlier_results` (Symphony does not read it); auto mode shows Claude the block rules from the settings (`permissions.deny`, `autoMode.soft_deny`, `autoMode.hard_deny`) and no longer denies some actions because its safety check failed on Opus 5.
- [2.1.354](https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md#21354): Opus 5.6 (`claude-opus-5-6`) and Sonnet 5.6 (`claude-sonnet-5-6`) are the new defaults of the aliases `opus` and `sonnet`, 1M context. **Effort and auto-compact settings saved for 5.5 do not carry over: on 5.6 effort starts at `medium` when none is set.** Sonnet 5.6 reports an error when `CLAUDE_CODE_EXTRA_BODY` sets thinking to `disabled` or `between_tools`. Fixes for background agents, `claude -p` exit behaviour and auto mode; `claude -p` no longer exits 1 with "No messages returned from query" when a usage-limit update arrives after the result. Self-hosted runners: `ANTHROPIC_DEFAULT_OPUS_MODEL` and `ANTHROPIC_DEFAULT_SONNET_MODEL` do not cover a session sent `claude-opus-5-6` by name (Symphony sends the alias, or the full id of a label, see below).

New live checks for 2.1.336–2.1.354, **not run** (no login in agent sessions), _pending_ for the maintainer:

- Opus 5.6: a session with `model: opus` reports `claude-opus-5-6` in `system/init`. _pending_
- Sonnet 5.6: a session with `model: sonnet` reports `claude-sonnet-5-6` in `system/init`. _pending_
- Opus env: `ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5-5` with `model: opus` reports `claude-opus-5-5` (same for sonnet). _pending_
- Auto-compact: the architect has `CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000` in its session and compacts near 400K on 5.6. _pending_
- Effort: the transcript of a developer session on 5.6 shows `output_config.effort` `medium` (`message.output_config.effort`). _pending_

New live checks for 2.1.321–2.1.335, **not run** (no login in agent sessions), _pending_ for the maintainer:

- Fable 5.2: a session with `model: fable` reports `claude-fable-5-2` in `system/init`. _pending_
- Fable 5.1: a session with `model: claude-fable-5-1` reports `claude-fable-5-1`. _pending_
- Fable env: `ANTHROPIC_DEFAULT_FABLE_MODEL=claude-fable-5-1` with `model: fable` reports `claude-fable-5-1`. _pending_
- Fable deny rules: no startup warning about `--disallowedTools` (2.1.326) for `Agent(fork)` and `Agent(symphony:*)`. _pending_
- Fable limit: record the exact text of the Fable limit message (2.1.323) for `rate-limit.ts`. _pending_

**Opus 5.6, Sonnet 5.6 and the way back to 5.5.** From 0.3.354 (Claude Code 2.1.354) the alias `opus` is `claude-opus-5-6` (USD 4 / 20 per million tokens) and `sonnet` is `claude-sonnet-5-6` (USD 2 / 10), both 1M context. The prices equal those of 5.5, so `model-costs.yml` keeps the shared keys `opus` and `sonnet` (the Sonnet cache read price is corrected to 0.10). The bundled binary knows `claude-opus-5-6`, `claude-sonnet-5-6`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and `CLAUDE_CODE_AUTO_COMPACT_WINDOW`. To go back to 5.5: per issue with the label `Model: opus-5-5` / `Model: sonnet-5-5` (becomes `claude-opus-5-5` / `claude-sonnet-5-5`, see [Model per issue](configuration.md#model-per-issue)); per role with `claude: { model: opus-5-5 }` / `claude: { model: sonnet-5-5 }`; globally with `ANTHROPIC_DEFAULT_OPUS_MODEL=claude-opus-5-5` / `ANTHROPIC_DEFAULT_SONNET_MODEL=claude-sonnet-5-5`. The variables remap only the aliases `opus` and `sonnet`; a label or a role that names `opus-5-5` sends the full id `claude-opus-5-5`, which needs no remap. The variables reach the Agent session: `childEnvironment()` only removes tracker tokens and nesting markers, so a value in `.env` goes to every session and the watchdog, and `claude.env` in `WORKFLOW.md` to agent sessions only. That the alias then resolves to 5.5 is pending (check "Opus env").

Claude Code starts 5.6 at effort `medium` when none is set. So every role on `opus` or `sonnet` has an explicit effort in the shipped `WORKFLOW.md`: the default is `${CLAUDE_EFFORT:-medium}` (`developer`), `brain-gardener` has `medium`, `auditor` and `autopilot` (fable, but a `Model:` label may move them to opus or sonnet) have `high`. `medium` is what the developer and the brain gardener ran with on 5.5: Symphony passed no effort (`effort=default` in the log), and the Claude Code transcripts (`message.output_config.effort`) of all 1081 developer sessions with `effort=default` that still had one show `medium`. `CLAUDE_EFFORT` in `.env` and an `Effort:` label override it as before. `auto_compact_window: 400000` of the architect is passed as `CLAUDE_CODE_AUTO_COMPACT_WINDOW` in the session environment on every model. Sonnet 5.6 reports an error when `CLAUDE_CODE_EXTRA_BODY` sets thinking to `disabled` or `between_tools`. Symphony does not set the variable; whoever sets it in `claude.env` or `.env` breaks the Sonnet roles.

**Fable 5.2 and the way back to 5.1.** From 0.3.335 the alias `fable` is `claude-fable-5-2` (USD 8 / 40 per million tokens, `model-costs.yml` has an own entry for 5.2, 5.1 and 5, each exact because `claude-fable-5` is contained in the others). To go back to 5.1: per issue with the label `Model: fable-5-1` (becomes `claude-fable-5-1`, see [Model per issue](configuration.md#model-per-issue)); per role with `claude: { model: fable-5-1 }`; globally with `ANTHROPIC_DEFAULT_FABLE_MODEL=claude-fable-5-1`. The variable reaches the Agent session: `childEnvironment()` only removes tracker tokens and nesting markers, so a value in `.env` goes to every session and the watchdog, and `claude.env` in `WORKFLOW.md` to agent sessions only (it overrides `.env`). The bundled binary knows the variable (`ANTHROPIC_DEFAULT_FABLE_MODEL` is in it); that the alias then resolves to 5.1 is pending (check "Fable env").

#### Mechanics (spike E0-2, Claude Code 2.1.288)

Seven questions, answered with controlled SDK sessions (SDK 0.3.288 / Claude Code 2.1.288, 2026-11-05 22:13–22:19 UTC)
that ran outside the agent sandbox with a login. The options are those of `#options()` in `src/agent/claude.ts`:
`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=1`, `CLAUDE_CODE_FORK_SUBAGENT=0`,
the plugin, preset `claude_code`, `settingSources: []`, `model: sonnet`, `effort: low`, `permissionMode: default`, plus a
logging `canUseTool` and `PreToolUse`/`SubagentStart`/`SubagentStop` hooks. Evidence paths are relative to
`$CLAUDE_CONFIG_DIR/projects/-tmp-spike-e0-2-ws/`: `<session>.jsonl` is the main transcript,
`<session>/subagents/agent-<id>.jsonl` (with `.meta.json`) a subagent, `spike-logs/<case>.jsonl` the SDK stream with the
hook and callback log. The findings hold for this version only; the SDK upgrade (E4) re-runs the spike.

| # | Question | Answer | Evidence (session, line) | Consequence |
|---|----------|--------|--------------------------|-------------|
| 1 | Does a subagent inherit the session's `effort`? | Yes | `stats1` `14de2a7a-2216-4f2e-be04-97261e9e7f56`: main L18 and `agent-a2180c850630b00b3.jsonl` L10 both carry `"effort":"low"`. Production agrees: about 30 parent/subagent pairs (e.g. `70354e52-5187-4069-adf2-389d86d23a14` fable xhigh, `a98e3eb3-b740-45fc-ad36-93cf2ffdc918` opus medium) always match. A `haiku` subagent carries no `effort`. | E4-6: personas get their effort from the session; one that needs another sets it in the front matter |
| 2 | Do two Agent calls in one message run in parallel with background tasks disabled? | Yes | `stats2` `c94e3799-cab9-4301-b0d2-fa1fa415cd43`: main L18+L19 hold two Agent calls of one message (`msg_011CgkYuE5chQgusCEt9nHc2`); `spike-logs/stats2.jsonl` L5/L10 `task_started` 22:13:47.5 and 22:13:48.4, L23/L28 `task_notification`; the `sleep 20` Bash windows 1793916832.08–852.08 and 844.93–864.93 overlap; both `requestShape: foreground` | E3-3: lenses and explorers can run in one message, no sequential latency to plan for |
| 3 | Do denied agents disappear from the agent list the model sees? | Yes, from the model's list only | The `agent_listing_delta` attachment lists only allowed plugin agents: reviewer `7c8fedec-cfdd-494d-b802-db992d2ab7a1` shows `symphony:laravel-code-reviewer` alone, developer `21982277-ab36-419f-94b4-241a17873ea9` all five. `init.agents` still lists the denied ones. Taken from production transcripts, not re-run. | Enforcement: the `disallowedTools` rule hides the agent, the hook is the second layer; the comment "The deny rules hide the subagents" in `claude.ts` is right for the model's list |
| 4 | What do the fields of `subagent_stats` count? | See below | `stats0` `210845bb-2fd3-403d-bf7d-e9db6e69171b` `spike-logs/stats0.jsonl` L4 (0 calls), `stats1` L16 (1 call), `stats2` L31 (2 calls), `statsDenied` `58a6ab0e-5797-4c3b-ac47-f32d074a6457` L9 (1 call denied by the hook) | E0-7: usable as an extra signal; it does not see refused calls |
| 5 | Does an `options.agents` entry override a plugin agent of the same name? | Yes, by the full name | `override-a` `261a8bde-fcdb-4b19-93bb-d3f06a691d09` vs `override-b` `32f15e95-318f-47b7-88bf-327faa1a0acf`, `spike-logs/override-{a,b}.jsonl` L1 (`init.agents`), subagent L10 `message.model`. Key `symphony:laravel-architect` replaces the plugin agent (one entry; haiku; reply starts `OPTIONS-AGENT`). Key `laravel-architect` is a separate agent, and `symphony:laravel-architect` still runs the plugin one (sonnet, no marker). | E2-3: `options.agents` can override a persona, but only under the qualified name `<plugin>:<name>` |
| 6 | Can a `PreToolUse` hook rewrite `tool_input.model` with `updatedInput`? | Yes | `rewrite` `2bbceefe-a047-4fa4-a59e-2d3b29034623`: `spike-logs/rewrite.jsonl` L5 (hook output), `agent-a3169d7ec395a2ff6.jsonl` L10 and `.meta.json` `"model":"haiku"`. Under a sonnet session the subagent ran `claude-haiku-4-5-20251001` (control `stats1`: sonnet); the alias `haiku` resolves to Haiku 4.5. | E1-3: the existing `Agent|Task` hook can pin a model per invocation |
| 7a | Is `canUseTool` called for tool calls inside a subagent? | Yes, with `agentID` | `canuse2` `394763a3-0222-4def-ae09-2d26f5ce1a03`: `spike-logs/canuse2.jsonl` L4 (Write, `agentID: null`) and L13 (Write, `agentID: aedfa01af1f238e4b`, i.e. `agent-aedfa01af1f238e4b.jsonl` L10). Case `canuse` (`e244e8e4-b170-4d01-aa6a-6b0a4c495092`) is no evidence: `echo` and the Agent call need no permission, so the callback never fired. | E2-4: a subagent's tool calls can be judged in `canUseTool` by `agentID` |
| 7b | Does a `SubagentStart` callback hook with `additionalContext` work? | Yes | `substart` `2945d925-cfb1-42e6-afce-07500d90447d`: `spike-logs/substart.jsonl` L7 (hook output), `agent-a46d7db348df821a3.jsonl` L2 (`hook_additional_context`) and L11 (reply `PAPAYA-7`) | E2-4: context can be injected into a subagent from the SDK |

`subagent_stats` fields as observed (0, 1 and 2 foreground calls; one denied call):

- `spawned`: subagents actually started (0/1/2). `completed` follows (0/1/2); `by_type` counts them per `subagent_type`.
- `requested.{background,foreground,unset}`: how the call asked to run. With background tasks disabled every call counts
  as `unset` (0/1/2).
- `max_depth`: deepest nesting reached (0/1/1); `started_in_background`, `failed`, `killed.*` and `spawned_by_subagents`
  stayed 0.
- `refused.{depth_limit,concurrency_limit,budget}`: limits of the runtime only. A call denied by a `PreToolUse` hook
  counts **nowhere**: `spawned`, `requested` and `refused.*` were all 0. It shows only in `permission_denials` (tool name
  `Task`) of the result and in the transcript (`statsDenied` main L18, L24).

### Brain tools

With `brain.enabled: true` and a role with `brain: read` or `brain: write` ([`roles.*.brain`](configuration.md#roles)) a second in-process MCP server `brain` offers access to the knowledge vault (the name `brain` is reserved for extensions, like `tracker`): `mcp__brain__brain_search`, `mcp__brain__brain_read`, `mcp__brain__brain_list`, `mcp__brain__brain_vitals`, `mcp__brain__brain_write` and `mcp__brain__brain_append`. `read` registers only `brain_search`, `brain_read`, `brain_list` and `brain_vitals`, `write` all six. Without `brain.enabled` or with `brain: off` (the default) the server is absent. The vault is never in `additionalDirectories` or the workspace. Each call reports a `brain_tool` event.

- `brain_search(query, repo?, type?)`: title, frontmatter and full text of all `.md` notes, case-insensitive, every word must occur. `approved` notes come first, then `candidate`; `deprecated` never. At most 20 hits with `path`, `title`, `status`, `excerpt`.
- `brain_read(path)`: `content`, parsed `frontmatter` and `hash` (SHA-256 of the file, for later writes).
- `brain_list(folder)`: files and subfolders with `type` and `status` from the frontmatter.
- `brain_vitals(purpose?)`: `{notes_by_status, links, orphans, broken_links, candidates, orphan_paths, broken: [{from, link}], same_title: [{title, paths}], truncated}` from the link index (lists capped at 200).
- `brain_write(path, content, purpose?, base_hash?)`: creates or replaces a note (`content` is the whole file). The frontmatter needs `type` (`index|decision|lesson|issue|agent|note`); `sources` must be a list, `repo` a string. Symphony sets `issue`, `role`, `run`, `created` and `updated` itself (`created` stays on an existing note); unknown fields stay. A new note is always `candidate`. Agents cannot create or promote `approved` notes, and an existing `approved` note is read-only for agents (`rejected`; write a candidate note and link it). `brain_append` rejects `approved` notes too. Only `.md` files, nothing hidden (`.obsidian/`, `.git/`), and not `README.md` in the vault root. Parent folders are created; the file is written atomically.
- `brain_append(path, heading, text, purpose?, base_hash)`: adds `text` at the end of the section under `## <heading>` (a heading starting with `#` keeps its level); the heading is created at the end of the note if missing. `base_hash` is required, the note must exist, `updated` is set.
- `base_hash` is the `hash` of `brain_read`. Missing on an existing note in `brain_write`: warning in the log, the write runs. A mismatch returns `rejected` with `error.details = {reason: 'hash_mismatch', content, hash}` (the current version) and writes nothing. If another run wrote the same note within `brain.clash_window_ms` (default 10 minutes; the same run is exempt), the write is `rejected` with `error.details = {reason: 'window', content, hash, run, at}` before the hash is compared. Each rejection creates a `BrainClash` (`{id, path, runs: [earlier, rejected], at, reason, status: open|resolved}`) in the memory of the shared `BrainAccessLog`. Both write tools return `{path, hash, created, frontmatter}`.
- After each successful write the `onWrite(entry)` option of `createBrainWriteTools`/`brainToolsFor` is called (`BrainWriteEntry`: `tool`, `path`, `purpose`, `hash`, `previousHash`, `created`, `issue`, `role`, `run`, `at`); an error in the hook is only logged.
- Versioning (E7-3): the vault is a git repository. With the `versioning` option (`createVaultGit(path, logger, {onCommit})`, wired by the worker) the whole write runs in one serial queue per vault: manual changes (Obsidian, not `.obsidian/`) are first committed as `human <human@local>` (`Obsidian: <n> Dateien`), then the note is written and committed as `symphony-<role> <symphony-<role>@local>` with the subject `<issue> <run>: <purpose>` and the path as body. Plain commits only, so `git revert <sha>` restores the previous version. `onCommit(sha, paths)` is called after every commit (an error is only logged). The one system note, the issue summary `Issues/<owner>-<name>/<number>.md` after a merge, is committed as `symphony <symphony@local>` with the subject `<repo>#<number>: issue summary` (`VaultGit.commitAs`, same queue, no commit when nothing changed). A git error returns `rejected`, is logged, and the note is put back to its previous state (a new note is removed).
- Brain changes (E6-2): every vault commit becomes one Changes entry of type `brain` per path (`brain:<sha>:<path>`, never `.obsidian/`, the init commit is skipped, the system author `symphony` otherwise counts) with repo and issue from the frontmatter, role from the author, the note title, the file counts and a diff excerpt of at most 5 lines. `status` is the first match of: subject `approve:` = `approved`, subject `reject:` = `rejected_candidate` (the contract for promoting and discarding candidates), author `human` = `human`, new file = `created`, else `updated`. A rejected write (`window`, `hash_mismatch`) becomes an entry `brain:conflict:<clash id>` with status `conflict`, role, run, `reason` and `clash_id`. At startup the newest 200 vault commits and the clashes of the last 7 days are loaded; entries already known (same id) are not added twice.
- Paths are relative to the vault: no `..`, no absolute path, nothing under `.obsidian/`, no symlink out of the vault. A violation returns the error category `rejected`.
- Every tool takes an optional `purpose`; without it a warning is logged and the call runs anyway.
- Access log: every call is appended as one JSON line to `<log-dir>/brain/access.jsonl` (`{at, run, issue, role, op, path_or_query, purpose, result: ok|rejected, reason?, hash_before?, hash_after?}`; `op` is `read|search|list|write|append|resolve`, a missing `purpose` is logged as `''`; rejections by the clash check also carry `clash_id`, `other_run`, `other_at`). Symphony removes lines older than 30 days at startup, rebuilds the clash list from the last 7 days and the last writer per note from the file; write errors are only logged. `markResolved(id)` sets a clash to `resolved` and logs `op: resolve`.
- All access is synchronous on the file system; there is no index.

### MCP server status

Stdio servers such as Laravel Boost may still be `pending` after the handshake (Claude Code waits up to
`MCP_TIMEOUT`, 30 s, for them). Before the first turn, Symphony polls `mcpServerStatus()` while any server it added is
`pending`, until all settle, `claude.read_timeout_ms` elapses or the run is cancelled. Errors while polling are logged
and never fail the run. The final statuses are exposed as `AgentSession.mcpStatus` and in `session_configured`
(`mcp_status`). For every added server whose final status is not `connected` (`failed`, `needs-auth`, `disabled`,
still `pending`, or `missing`):

- a warning is logged;
- the turn-1 prompt starts with ``MCP server `<name>` is unavailable (<status>); do not call its tools.``
  (integration-specific hints stay in the integration's own prompt section);
- the run's `run_finished` history line lists it in `mcp_unavailable`.

## Workspace extensions: Laravel Boost

After the `before_run` hook and before the session starts (phase `PreparingWorkspace`), Symphony looks for Laravel
apps in the workspace: the root and its direct subdirectories (except `vendor`, `node_modules` and dot-directories)
that contain `artisan` and a `composer.json` requiring `laravel/framework`. Apps without `laravel/boost` only get a
log line (`npm run repo-init` → *Laravel Boost* creates an issue that adds it). For each app with Boost:

1. **Dependencies:** `laravel.composer install --no-interaction --no-progress` when `vendor/` is missing or
   `composer.lock` changed since Symphony's last install (`laravel.install_dependencies`).
2. **Generation:** if the repository does not commit a `boost.json`, Symphony writes one naming Claude Code
   (`agents: [claude_code]`, `mcp: true`) and runs `laravel.php <app>/artisan boost:install --no-interaction
   --guidelines --skills` with `laravel.env` (`APP_ENV=local` by default: Boost registers its commands only locally).
   This writes Boost's guidelines (into `CLAUDE.md` if the app has one, else `AGENTS.md`) and its skills (into
   `.claude/skills/`), matched to the installed package versions and including the app's `.ai/guidelines` and
   `.ai/skills`. No `.mcp.json` is written: Symphony adds the server itself. **Package skills:** Non-interactive
   Boost installs third-party skills only from the `packages` list of `boost.json`, so Symphony scans
   `vendor/*/*/resources/boost/` (a `skills/` or `guidelines/` directory) and adds every such package, for example
   `filament/filament` with its `filament-development` skill. Existing `packages` entries are kept. Generation runs
   again only when `composer.lock`, `.ai/`, the Boost version, the list of those packages or `laravel.php` change, or a generated file is gone; the state lives in
   `<git-dir>/symphony/laravel-boost.json`.
   **Check:** `boost:install` exits with 0 even when writing the guidelines or skills failed for an agent (it only prints
   ✗), so Symphony checks the result: the Boost block must be in the guideline file, and every skill `boost.json`
   lists under `skills` must have `.claude/skills/<name>/SKILL.md`. Otherwise it logs a warning and generates again on
   the next attempt; the session still gets the MCP server. No skills at all (Boost reports none) is a warning only.
3. **Git stays clean:** Symphony compares `git status` before and after. New files are listed one by one in a managed
   block of `.git/info/exclude`, so they never show up as changes (files the agent adds next to them still do).
   Tracked files Boost changed are restored with `git checkout`; their Boost block goes into the prompt instead.
   Tracked files the agent had already changed keep their exact content.
4. **Committed Boost files:** if `boost.json` is tracked, the repository manages Boost itself; Symphony generates
   nothing and uses the committed files.
5. **Session:** the MCP server `laravel-boost` (`laravel-boost-<dir>` when a repository holds several apps) runs
   `laravel.php <app>/artisan boost:mcp` with `laravel.env` plus `SYMPHONY_WORKSPACE`, using the tool policy above.
   A section in the system prompt names the app, the commands to use, the pre-approved and denied Boost tools and
   the skill directories Boost generated (`.claude/skills/<name>/`; the committed ones for committed Boost files),
   mentions `record-rule` and `.ai/rules` only when `record-rule` is allowed, and contains Boost's guidelines unless Claude Code already loads them
   from the root `CLAUDE.md` (blocks over 48 KB go to a file under `<git-dir>/symphony/` the prompt points to). For an
   app in a subdirectory, its directory is passed as an additional directory so its `.claude/skills` load at start.
   The agent's environment gets `laravel.agent_env` (default empty), not `laravel.env`: `APP_ENV=local` there would
   override PHPUnit's `APP_ENV=testing` and keep Boost active in tests.

**Visibility:** the Laravel integration reports per app what the session got (status and reason, versions, how the
guidelines reach the agent, the skills, the MCP server and its pre-approved tools, warnings from the check above).
The orchestrator counts every `tool_use` event per tool (one event per tool call, also for parallel calls in one
message), every Skill tool call per skill, the tool calls made inside subagents (`tool_use` events with `detail.subagent`, from messages with `agent_id` or `parent_tool_use_id`) once more in `subagent_tool_calls` (`tool_calls` stays the total) and every Agent tool call per subagent, and attributes calls of the Boost MCP servers and Boost skills to Boost.
`session_configured` carries the skill names Claude Code loaded (`skill_names`), so the agent page can show how many
of Boost's skills were really available. All of this is in `GET /api/v1/state` (`running[].integrations`,
`tool_calls`, `subagent_tool_calls`, `skill_calls`, `agent_calls`), in `run_trace` of `GET /api/v1/<identifier>` and in the `run_finished`
line of the repository log (`integrations`, `integration_tools`, `integration_skills`, `tool_calls`, `subagent_tool_calls`, `skill_calls`,
`agent_calls`). The dashboard shows it in the *Laravel Boost* section of the issue (agent)
page and the *Tools* (with *Skills loaded* and *Subagents used*) and *Laravel Boost & integrations* sections of the
statistics page.

None of this blocks a run: when PHP is missing, `composer install` or `boost:install` fails, or the workspace is not
a git checkout, Symphony logs a warning and starts the session without Boost. An abort stops PHP and Composer at once;
the git clean-up still runs. If Boost detects Laravel Sail, Symphony warns: Boost's guidelines then tell the agent to
use `vendor/bin/sail`, but Symphony runs PHP on the host. To run PHP elsewhere, point `laravel.php` at a wrapper
script: it receives the absolute `artisan` path and its arguments, plus `SYMPHONY_WORKSPACE` in its environment.

## Timeouts and failures

| Situation | Result |
|---|---|
| Handshake slower than `read_timeout_ms` | `response_timeout`; the attempt is retried with backoff |
| No agent output for `turn_timeout_ms` during a turn | `turn_timeout`; the turn is interrupted, the attempt retried |
| No agent event for `stall_timeout_ms` (checked each tick) | The orchestrator stops the run (`stalled`) and retries. Workspace preparation (hooks, Composer, Boost) and entry checks (phase `RunningChecks`) have their own timeouts and do not count; the stall clock starts when the session launches and again when a check ends |
| A Symphony tool call (`mcp__tracker__*`) lasts longer than `checks.timeout_ms + 60 s` | Claude Code ends the call with a tool error. Set `MCP_TOOL_TIMEOUT` in `claude.env` to choose another limit |
| Turn result is an error (max budget, API error, …) | `turn_failed` |
| Claude Code exits mid-turn | `port_exit` (stderr tail included in the message) |
| Orchestrator stops the run (issue moved, shutdown) | `turn_cancelled`, no retry |

Entry checks run inside the `set_status` tool call, so that call must outlive the check. Claude Code (observed with 2.1.288, bundled
with Agent SDK 0.3.288; not re-checked with 2.1.318) bounds a call to an MCP server by the server config's `timeout` (used when ≥ 1000 ms), else
the `MCP_TOOL_TIMEOUT` environment variable, else 100 000 000 ms (about 28 hours); in-process `sdk` servers have no
idle timeout. Sources: the `timeout` docs of `createSdkMcpServer` and `McpSdkServerConfig` in the SDK's `sdk.d.ts`
("Overrides the MCP_TOOL_TIMEOUT environment variable for this server"), `sdk.mjs` forwarding it to the CLI as
`{type: "sdk", name, timeout}`, and the CLI's resolver (`timeout ?? MCP_TOOL_TIMEOUT ?? 1e8`, clamped to
1000 ms–2³¹−1). Symphony therefore sets `timeout` on its `tracker` server to 60000 ms more than the longest column of
entry checks may take, its [wait for locks](configuration.md#repository-checks-checksreposh) included (at least
`checks.timeout_ms`), unless
`claude.env` sets `MCP_TOOL_TIMEOUT`; then that value applies. `claude.turn_timeout_ms` must stay above
`checks.timeout_ms` (validated when `checks.timeout_ms` is set), because the turn timer does not re-arm while a tool
call is pending.

Stopping a session closes its input, waits up to 10 seconds, then closes it forcibly and ends **everything the session
started** ([leftover processes](#leftover-processes)).

### Leftover processes

The CLI leads its own process group, but every Bash call of the agent runs in a process session of its own, and a
background command (a dev server, say) whose shell has exited hangs on PID 1. Neither a group kill nor the parent chain
reaches it. Symphony therefore puts `SYMPHONY_SESSION_ID=<thread id>` into the environment of every session, which
all its descendants inherit; neither `claude.env` nor extensions can override it.

Every stop of a session (normal end, cancellation, turn timeout, failed start, also when the CLI is already gone) kills
the CLI's process group and then, with `SIGKILL`, every process whose `/proc/<pid>/environ` carries exactly this
value. It scans again after each kill, at most 10 rounds, until nothing new shows up. The exit paths of the orchestrator
and the watchdog (second signal, uncaught exception, unhandled rejection, process exit) do the same for all sessions
still open. They do not go through the session logger: they write one line to stderr,
`symphony: killed N leftover process(es) of agent sessions: <pid>: <command> | …`, which lists every process they
killed. Processes of other sessions, the orchestrator, hooks and entry checks do not carry the value and are left alone.

A stop logs the processes killed outside the CLI's group as one warning, `killed leftover processes of the agent
session`, with their number and at most 10 command lines of 200 characters each (never the environment); without
leftovers nothing is logged.

Limits:

- A process that clears or replaces its environment (`env -i`, some daemons), or whose environment Symphony's user may
  not read (another user, setuid programs), is not found.
- Without a readable `/proc` (not Linux) only the CLI's process group is killed.
- Command lines are logged as they are. A secret passed as a command-line argument appears in the log.
- The watchdog's `--once` mode installs no signal handler: a signal ends that run without this cleanup.
- Processes that survive a hard kill of the orchestrator itself stay until the container is recreated.

## Events and accounting

Events sent to the orchestrator: `session_started`, `session_configured` (model, permission mode, Claude Code
version, MCP server status, plugins, number of skills), `startup_failed`, `turn_started`, `turn_completed`, `turn_failed`, `turn_cancelled`, `turn_timeout`,
`turn_input_required`, `approval_auto_approved`, `approval_denied`, `permission_denied`, `tool_use`, `tool_result`,
`subagent`, `tracker_tool`, `brain_tool`, `assistant_message`, `api_retry`, `rate_limit`, `agent_error` (API or authentication errors),
`agent_exited`, `notification`, `other_message`. The worker adds the transition guard's `transition_denied`,
`checks_started` and `checks_finished` (`target`, `sha`, `exit_code`, `duration_ms`, `ok`), logged at info level.

The `subagent` event reports the subagents the session starts with the Agent/Task tool. Its `subagent` field is an
absolute snapshot: tool call id, type (`general-purpose` when unset), description (the `description` of the call, else
the start of its `prompt`), start, end, status (`running`, `ok`, `error`) and the tokens of the subagent's own model
calls (input, output, cache read and write; counted once per message id). Messages are attributed by their `agent_id` (the SDK sets it on every subagent message from 0.3.292; it equals the `task_id` of the run's task events) once Symphony knows it, so nested and concurrent runs get their own figures. Symphony learns the id from `task_started` (`task_id` with `tool_use_id`) or from the first message that carries both `agent_id` and `parent_tool_use_id`. `parent_tool_use_id` stays the fallback for messages without or with an unknown `agent_id`; a message with either counts as a subagent message (not part of the context fill, `detail.subagent`). This
`tokens` is the billed load, not the context size. Claude Code's own figures come from the `task_progress` and
`task_notification` messages, matched by `tool_use_id` (a task event without a known `tool_use_id` is matched by the `task_id` learned before): `contextTokens` (`usage.total_tokens`, the context of the latest
request), `toolUses` and `durationMs`. They are `null` until such a message arrives and stay `null` for runs without
`task_*` messages (the page shows "—"). A `task_notification` after the `tool_result` still updates the ended run.
`task_started`, `task_progress` and `task_notification` that match a subagent no longer appear as `notification`;
unmatched ones still do. `models` lists the models of the subagent's own calls (first seen first, no duplicates). The
`tool_result` with the same `tool_use_id` ends it (`is_error` gives `error`); a result text starting with "Agent terminated
early due to an API error" also gives `error`; a `task_notification` with status `failed` or `stopped` gives `error` even
after the `tool_result`. When status is `error`, a `reason` field contains a short explanation (API error, usage limit,
task failure summary); the tile shows "Fehler: <reason>". A session that ends or is stopped closes the open ones as `error`
(without `reason` if none was set). Only start and end carry a message; figure updates do not appear in the timeline. The
orchestrator keeps the running subagents and the last ten finished ones per running issue. `agent_calls` still counts the calls.
The subagents survive the run: `run_finished` carries them in the JSON field `subagents` (format in
[configuration.md](configuration.md#repository-logs)), `sessions[].subagents` in `GET /api/v1/<identifier>` lists them per
run, and `run_trace.subagents` holds those of the current or last run. Claude Code (2.1.288) also puts an undocumented
`subagent_stats` object (spawned, refused, ...) in the result; its numeric entries are kept as `subagent_stats` in
`run_finished` and `run_trace` as an extra signal that may change. The subagent lists never depend on it.

A turn that fails because of a Claude subscription usage limit settles with the failure code `session_limit` (instead
of `turn_failed`), carrying the window, the reset time and where it came from. Detection order:

1. A `rate_limit_event` with status `rejected` during the turn. Its `resetsAt` is the reset time (`source` = `event`);
   its `rateLimitType` is the window (`five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`).
2. The message text ("You've hit your session limit · resets 7:30pm (Europe/Berlin)", from the result or from an
   assistant message flagged `rate_limit`). Window and reset are parsed from it (`source` = `message`); a time without
   a zone uses the host's zone, and the next occurrence of that time counts.

A failed turn with `api_error_status` 429 is only a session limit together with a rejected `rate_limit_event`. Other
429s, such as rate limits of an `ANTHROPIC_API_KEY` (no `rate_limit_event`), stay `turn_failed` and use the normal
failure backoff. The orchestrator turns `session_limit` into the retry and wait behavior described under
`agent.max_session_limit_retries` in [configuration.md](configuration.md#agent); the run is logged with the outcome
`session_limit`.

Token usage is counted per model, keyed by the model id Claude Code reports (`claude-opus-5-5`, `claude-fable-5-2`,
…), so a new model needs no change in Symphony. The runner adds the `usage` of every assistant message as it
arrives (one response's blocks share a message id and are counted once) and reports the running totals as
`model_call` events; the `modelUsage` totals of each turn result, which are cumulative for the session (main loop,
subagents and compaction), then replace them. A run that is stopped, stalls or hits a session limit in the middle
of a turn therefore still ends with its tokens, cost and model in the repository log. In the dashboard totals, input
tokens include cache reads and cache writes; the repository logs keep the four counts apart. The orchestrator adds
the difference to the previous total, so nothing is counted twice. Cost is estimated per model with `model-costs.yml` (see
[configuration.md](configuration.md)); Claude Code's own estimate (`total_cost_usd`) is kept as
`claude_estimate_usd` for comparison. Rate-limit snapshots come from `rate_limit_event` messages (subscription
logins).
Every event is appended as one JSON line to `<log-dir>/budget/rate-limits.jsonl`
(`{at, run_id, issue, role, model, rate_limit_info}`, `rate_limit_info` is the raw SDK object). Symphony removes lines
older than 30 days at startup and then once a day; write errors are only logged. `GET /api/v1/state` shows
`rate_limits` as an object with the latest record per `rateLimitType` (`five_hour`, `seven_day`, ...), `{}` before the
first event. Instances sharing a log directory share the file, which fits because limits apply per account.

#### Rate-limit event fields

Besides `status`, `rateLimitType` and `resetsAt`, three fields of `rate_limit_info` carry the utilization of the
subscription windows. `utilization` and `surpassedThreshold` are typed in the SDK (`SDKRateLimitInfo`,
`@anthropic-ai/claude-agent-sdk@0.3.288`, spike); `unifiedWindows` is not. Findings from real payloads (spike E4-3, #332):

- `utilization`: share of the window named by `rateLimitType`, `0` to `1`. It is missing on `rejected` events.
- `surpassedThreshold`: the warning level that was just exceeded, on the same scale as `utilization`. Observed `0.75`
  for `seven_day` and `0.9` for `five_hour`. It comes with `allowed_warning` events.
- `unifiedWindows` (not typed): an object keyed by window (`five_hour`, `seven_day`, sometimes
  `seven_day_overage_included`), each with `utilization` and `resetsAt`. Values above `1` are possible. Read it
  defensively: every key, window and number may be missing or have another type.

What the payloads show:

1. `rateLimitType` is the window that currently binds, not a fixed one; the event can switch between `five_hour` and
   `seven_day`.
2. `rejected` carries neither `utilization` nor `surpassedThreshold`.
3. `unifiedWindows` is present in every event, so the utilization of all windows is known from the latest event.
4. The windows are fixed blocks, not rolling: the 5-hour window resets in steps of five hours, the week always on
   Wednesday 09:00 UTC. After a reset the utilization starts at `0`.

Abridged real payloads:

```jsonc
// allowed_warning / seven_day
{
  "status": "allowed_warning",
  "rateLimitType": "seven_day",
  "resetsAt": 1793782800,
  "utilization": 0.77,
  "surpassedThreshold": 0.75,
  "unifiedWindows": {
    "five_hour": { "utilization": 0, "resetsAt": 1793497800 },
    "seven_day": { "utilization": 0.77, "resetsAt": 1793782800 }
  }
}

// rejected / five_hour: no utilization, no surpassedThreshold
{
  "status": "rejected",
  "rateLimitType": "five_hour",
  "resetsAt": 1793537400,
  "unifiedWindows": {
    "five_hour": { "utilization": 1.01, "resetsAt": 1793537400 },
    "seven_day": { "utilization": 0.91, "resetsAt": 1793782800 },
    "seven_day_overage_included": { "utilization": 0.7, "resetsAt": 1793782800 }
  }
}
```

### Limit forecast

`GET /api/v1/budget` answers `{ five_hour, seven_day, generated_at }`. Each window holds `used_tokens` (tokens of
`run_finished` lines in the rolling window of 5 hours or 7 days), `burn_rate_per_min` (tokens of the last 30 minutes
/ 30), `utilization_rate_per_min`, `resets_at`, `sdk`, `percent`, `percent_source`, `forecast`, `alert` and `by_role` (tokens per role in the window).

**SDK utilisation.** `sdk` is `{ utilization, resets_at, event_at, status }` of the **latest rate-limit event of any
type** (by `at`, not after now) that gives a utilisation and a reset for the window: `unifiedWindows.<window>`, else the
top level when `rateLimitType` is the window. So a `seven_day` event can give the `five_hour` value. A `rejected` event of
the window without a utilisation counts as 1.0. Values above 1 are kept (1.01 = 101 %). `resets_at` comes from the same
event. Once that reset has passed, the value no longer holds: `sdk` and `resets_at` are `null`, the limit derived from
the event is dropped and the window is **unknown** until the next event (not 0 %). `percent` is `utilization × 100`
(`percent_source: "sdk"`), else `used_tokens / limit_tokens × 100` (`"calibrated"`), else `null` (`"none"`); it may exceed 100.

`utilization_rate_per_min` is the slope of the SDK utilisation (a share per minute, four decimals), `(last − first) / Δt` over the
events of the last 30 minutes (by `at`) that give a utilisation for the window. It is `null` with fewer than two such
events or when the utilisation drops between two events (a reset inside the 30 minutes).

`forecast` is `null` while there is neither a known limit nor an ETA. With an SDK utilisation (`percent_source: "sdk"`) the
`eta` comes from the slope, not from tokens: now + (1 − utilization) / slope, `now` once `utilization` ≥ 1, set only with a
slope > 0 and before `resets_at`; otherwise `null`. This counts all use of the account, not just Symphony runs. The ETA does
not depend on a token limit: if none can be derived, `forecast` is `{ limit_tokens: null, limit_source: "sdk", eta }`. The
token limit is taken from the SDK utilisation (limit = tokens in the window at the event time / `utilization`,
`limit_source: "sdk"`) and otherwise calibrated: the usage in the window at the time of the latest `rejected` event of the
same `rateLimitType` (`limit_source: "calibrated"`). **Fallback:** without an SDK utilisation the ETA is the token
calculation as before: now + (limit − used) / burn rate, only before `resets_at` (`now` once the limit is reached). `alert` is
`true` exactly when `eta` is set. `Orchestrator#budgetAlerts()` returns the windows with an alert for the forecast hint of the budget card,
each with `percent` and `source` (`sdk` or `calibrated`); `limit_tokens` may be `null`. The tokens of a run only count once
it has finished, so running sessions are missing. Other methods than `GET` answer 405.

Every raw SDK message is also written as JSON lines to `<log-dir>/sessions/<workspace-key>/<timestamp>.jsonl`.

## Authentication

Claude Code uses `ANTHROPIC_API_KEY` if it is set (shell or `.env`), otherwise the login of your Claude Code
installation (`claude` → `/login`).
