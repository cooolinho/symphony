# Conventions for Laravel repositories

What a Laravel repository needs so that Symphony agents and [Laravel Boost](https://laravel.com/docs/boost) work well
with it. Symphony only provides the process and the workspace; the rest lives in the repository.

| Kind of knowledge | Where it lives |
|---|---|
| Framework knowledge | Laravel Boost (matches the installed package versions) |
| Project rules | The repository: `AGENTS.md` and `.ai/` |
| Process | Symphony's `WORKFLOW.md` |
| Workspace population | `hooks/laravel-env.sh` |
| Deterministic checks | `checks/laravel.sh`, which calls the repository's composer scripts |

Symphony finds Laravel apps in the repository root or one level deep (for example `laravel/`): a directory with
`artisan` and a `composer.json` requiring `laravel/framework`. The conventions below apply per app.

## Agent instructions

`AGENTS.md` is the single source of agent-neutral project rules (architecture, commands, naming, pitfalls). `CLAUDE.md`
only imports it and adds what is specific to Claude Code:

```markdown
@AGENTS.md

## Claude Code

- Use plan mode for changes touching more than three files.
```

Boost appends its own guideline block to `CLAUDE.md` (or to `AGENTS.md` when the app has no `CLAUDE.md`). Symphony
generates that block in every workspace and keeps it out of commits: new files are excluded through
`.git/info/exclude`, and a tracked file that Boost changed is restored with `git checkout`. Do not commit Boost's
block, and do not edit it by hand; project rules go into the part of `AGENTS.md` you own, or into `.ai/`.

## `.ai/` folders

Boost reads three folders in the repository and merges them with its built-ins when it generates guidelines and
skills:

| Folder | Content | Example |
|---|---|---|
| `.ai/guidelines/` | Always-loaded project guidance, one Markdown file per topic | `.ai/guidelines/tenancy.md` |
| `.ai/skills/<name>/SKILL.md` | Domain knowledge loaded on demand | `.ai/skills/invoicing/SKILL.md` |
| `.ai/rules/` | Short rules and pitfalls, loaded by file path | `.ai/rules/migrations.md` |

A file with the same name as a Boost built-in overrides it, so `.ai/skills/laravel-best-practices/SKILL.md` replaces
Boost's skill of that name. Put project skills in `.ai/skills/`, not `.claude/skills/`: Boost overwrites
`.claude/skills/` when it generates, and `.ai/` also works for other agents.

`.ai/` is committed, including `.ai/rules`. Symphony does not pass `record-rule` to agents by default (see
[Boost](#boost)); rules are added through pull requests like any other change.

## Composer scripts

`checks/laravel.sh` runs the repository's own scripts when they exist. Define them in `composer.json`:

```json
{
  "scripts": {
    "test": ["@php artisan config:clear --ansi", "@php artisan test"],
    "lint": "vendor/bin/pint --test",
    "analyse": "vendor/bin/phpstan analyse --no-progress"
  }
}
```

The script runs these steps in order and stops at the first failure. Without `--full` it is the fast gate before
`Testing` and `Agent review`; with `--full` it is the CI before the merge:

1. A clean working tree and everything pushed (the branch needs an upstream).
2. `php -l` on the PHP files changed against the base branch (`SYMPHONY_BASE_BRANCH`, else the default branch).
3. `composer run-script lint`. Without that script: `vendor/bin/pint --test` on the changed files (`--full`: on every
   file), if Pint is installed.
4. `composer run-script analyse`. Without that script: `vendor/bin/phpstan analyse --no-progress` when `phpstan.neon`
   or `phpstan.neon.dist` exists.
5. The tests. The fast gate runs only the new and changed test files of the suites in `phpunit.xml`, or the repository's
   [`.symphony/checks/quick.sh`](#the-fast-gate-symphonychecksquicksh); it does not use the `test` script. `--full` runs
   `composer run-script test`, or `php artisan test` without that script. With
   `SYMPHONY_CI_PARALLEL` set and paratest installed, it tests in that many processes: a script that ends in
   `@php artisan test` gets the arguments (the example above runs its steps one by one), other scripts run unchanged and
   the output says why ([details](configuration.md#check-scripts-checkslaravelsh)).

Exit code 1 means the code must be fixed (the output goes to the agent); anything else, such as a missing `vendor/` or
`php`, is an environment problem. Enable the script for a column in `WORKFLOW.md`
([`checks`](configuration.md#checks)). An app in a single first-level subdirectory is found automatically;
`SYMPHONY_LARAVEL_APP_PATH` picks the app when a repository holds several.

## `.env.example`

`hooks/laravel-env.sh` builds the workspace's `.env` from `.env.example`, so keep that file complete: every variable
the app reads, with a harmless value and no secrets.

```dotenv
APP_NAME=Portal
APP_ENV=local
APP_KEY=
APP_DEBUG=true

DB_CONNECTION=mysql
DB_HOST=127.0.0.1
DB_PORT=3306
DB_DATABASE=portal
DB_USERNAME=root
DB_PASSWORD=
```

The hook copies the file and sets `APP_ENV=local`, `APP_DEBUG=true`, a fresh `APP_KEY`, `DB_CONNECTION=sqlite`,
`DB_DATABASE=<app>/database/symphony.sqlite`, `CACHE_STORE=file`, `QUEUE_CONNECTION=sync`, `MAIL_MAILER=log` and
`BOOST_BROWSER_LOGS_WATCHER=false`. It comments out `DB_HOST`, `DB_PORT`, `DB_USERNAME` and `DB_PASSWORD`, creates the
SQLite file and keeps `.env` and the file out of commits. A variable that is missing from `.env.example` stays
missing; an existing `.env` is never touched, and without `.env.example` the app gets no `.env`.

The agent therefore never reaches a developer's or a shared database. See
[Recipe: Laravel apps](configuration.md#recipe-laravel-apps) for the hook setup.

## `phpunit.xml`

Laravel's default works as is: tests run on in-memory SQLite.

```xml
<env name="APP_ENV" value="testing"/>
<env name="DB_CONNECTION" value="sqlite"/>
<env name="DB_DATABASE" value=":memory:"/>
```

If your tests need MySQL, do not hard-code `DB_DATABASE` (or the host and credentials) in `phpunit.xml`. Take them from
the environment, so that a workspace never points at a database you did not intend:

```xml
<env name="DB_CONNECTION" value="mysql"/>
<!-- no DB_DATABASE here: the environment provides it -->
```

PHPUnit sets an `<env>` entry only when the variable is not already in the environment, unless it has `force="true"`.
So a variable exported in the agent's environment wins over every non-forced `<env>` entry. Symphony passes nothing
database-related there: `laravel.env` (`APP_ENV=local`) applies only to Symphony's own Composer and `artisan` steps and
the Boost MCP server, and `laravel.agent_env` is empty by default. Setting `APP_ENV` or `DB_*` in `laravel.agent_env`
would override `APP_ENV=testing` and send tests to that database. Use `force="true"` only for values that must never be
overridden.

## Boost

- **Dependency:** `laravel/boost` belongs in `require-dev`:

  ```bash
  composer require laravel/boost --dev
  ```

  Symphony only prepares Boost for apps that require it. `npm run repo-init` → *Laravel Boost* creates an issue that
  adds it to a repository.
- **Generated files are not committed.** Symphony runs `php artisan boost:install --no-interaction --guidelines
  --skills` in each workspace and writes a `boost.json` that names Claude Code. Add the generated paths to
  `.gitignore` so humans do not commit them either: `boost.json`, `.claude/skills/`, `.mcp.json` and Boost's blocks in
  `CLAUDE.md`/`AGENTS.md` (keep the files themselves).
- **A committed `boost.json` means self-managed mode.** Symphony then generates nothing and uses the committed Boost
  files as they are. Commit it only when you want to maintain the generated output yourself.
- **Package skills are installed automatically.** Packages that ship Boost resources
  (`vendor/<vendor>/<name>/resources/boost/skills` or `guidelines`) are added to the `packages` list of `boost.json`.
  Example: `filament/filament` brings the `filament-development` skill. Entries you already have in `packages` stay.
- **Tools:** the agent may use Boost's read-only tools (`application-info`, `browser-logs`, `database-connections`,
  `database-query`, `database-schema`, `get-absolute-url`, `last-error`, `read-log-entries`) and `search-docs`.
  `tinker` and `record-rule` are off by default. To change that, edit the `laravel` section of `WORKFLOW.md`:

  ```yaml
  laravel:
    allow_tinker: false          # true allows tinker (runs arbitrary PHP)
    deny_tools: [record-rule]    # [] allows record-rule, which writes .ai/rules
  ```

  Details: [`laravel`](configuration.md#laravel) and
  [agent-claude.md](agent-claude.md#workspace-extensions-laravel-boost).

## UI screenshots

If pull requests need screenshots of UI changes, say so in `AGENTS.md`. The developer agent then serves the app from
its workspace (`php -S` from `public/` with its own SQLite file and seed data), takes the screenshots with the image's
headless Chromium (`symphony-screenshot` or a Playwright script), commits them on the pull request's branch and embeds
them in the pull request body by commit SHA (`https://github.com/<owner>/<repo>/blob/<sha>/<path>?raw=true`, which
also works for private repositories). The browser lives under `/opt/ms-playwright`, not on the `PATH`;
`symphony-screenshot --check` tests it. A fresh workspace has no `node_modules` or `public/build`, so the developer
installs the dependencies and runs the `build` script first when the app uses Vite (for example a Filament
`viteTheme`). The architect, the analyst (`/concept`), the planner (`/plan`), the autopilot (`/auto-code`) and the
reviewer are told the same, so a design or a plan does not skip screenshots (visual issues name them, with pages,
viewports, demo login and location; "impossible" needs a reason from the repository with file:line) and a review
counts missing ones as `major`. Help the developer with a short section in `AGENTS.md`:

- How to get a demo login: the seeder that creates it and the variables it reads (for example `DEMO_ADMIN_EMAIL`).
- The login URL of each panel and the variables routing depends on (for example a panel domain), with values that work
  on `127.0.0.1`.
- How to build the frontend assets, if the pages need a build (theme, Vite).
- Where screenshots go (default `docs/screenshots/`) and whether they stay in the repository.

## `.mcp.json`

A repository's `.mcp.json` is for humans (your editor and your own Claude Code). Symphony sessions ignore it: with
`claude.strict_mcp_config` (default `true`) only the `tracker` server and the Boost server that Symphony adds are loaded.
Do not rely on a server in `.mcp.json` being available to an agent.

## The fast gate (`.symphony/checks/quick.sh`)

Before `Testing` and `Agent review`, `checks/laravel.sh` runs style, static analysis and the changed test files, each
with `php artisan test <file>` (see [check scripts](configuration.md#check-scripts-checkslaravelsh)). Without a changed
test file no test runs. A change to `composer.lock`, `phpunit.xml`, `tests/TestCase.php` or `tests/Pest.php` adds only a
note to the output; the full suite runs in `ci` before the merge. A repository
whose tests start differently, that keeps tests outside the suites of `phpunit.xml`, or that wants its own choice
(a group of smoke tests, the tests of the touched module) adds `.symphony/checks/quick.sh`. It replaces the test step
only, and is read from the **base branch**: it takes effect once it is merged.

| | |
|---|---|
| Directory | the repository root |
| `SYMPHONY_BASE_BRANCH` | the base branch the gate compares with |
| `SYMPHONY_LARAVEL_APP_PATH` | absolute path of the app |
| `SYMPHONY_QUICK_CHECK` | `1` |
| `SYMPHONY_TEST_PARALLEL` | a process count, if the host sets one |
| Exit code | `0` pass, `78` nothing to test (pass), `2` environment problem, `75` busy, anything else: the tests failed |

```bash
# .symphony/checks/quick.sh: the smoke group, plus the tests of a touched module
cd "$SYMPHONY_LARAVEL_APP_PATH" || exit 2
php artisan test --group=smoke || exit 1
if ! git diff --quiet "origin/$SYMPHONY_BASE_BRANCH...HEAD" -- modules/shop; then
  php artisan test modules/shop/tests || exit 1
fi
```

End test commands with `|| exit 1`: PHPUnit exits 2 when a test errors, and 2 means an environment problem here. The
script may call `checks/laravel.sh` only with `--full`. One fast gate runs at a time; `SYMPHONY_CHECK_LOCK_SCOPE`
decides whether per repository or per host ([repository checks](configuration.md#repository-checks-checksreposh)). The
time limit `SYMPHONY_CHECKS_TIMEOUT_MS` starts anew once the gate holds the lock. Keep the script short all the same:
style and static analysis share that limit with it, and other fast gates wait for the lock meanwhile. The full suite
runs in `ci`.

## CI in Symphony (`.symphony/checks`)

Before an approved pull request is merged, Symphony runs the named checks `ci` and `prod-smoke` (the final gate of
`In review`, see [named checks](configuration.md#named-checks)). A repository decides what they do with scripts in
`.symphony/checks/`, read from the **base branch**, so a pull request cannot weaken the check of its own merge:

| Script | Without it |
|---|---|
| `.symphony/checks/ci.sh` | `checks/laravel.sh --full`: Pint on every file, static analysis, all tests (on the app's test database) |
| `.symphony/checks/prod-smoke.sh` | skipped |

Exit codes as for every check: `0` pass, `1` the code must be fixed, `2` an environment problem, `78` not applicable.
The scripts run from the repository root with `SYMPHONY_WORKFLOW_DIR` (Symphony's `checks/` live there) and, with the
compose profile `ci` ([docker.md](docker.md)), a Docker daemon (`DOCKER_HOST`, `SYMPHONY_DOCKER_HOST_IP` for
published ports) and MySQL (`SYMPHONY_MYSQL_*`). For example:

```bash
# .symphony/checks/ci.sh: the tests on MySQL like GitHub CI, in 4 processes (needs brianium/paratest)
export SYMPHONY_CI_DB=mysql SYMPHONY_CI_PARALLEL=4
exec bash "$SYMPHONY_WORKFLOW_DIR/checks/laravel.sh" --full
```

```bash
# .symphony/checks/prod-smoke.sh: builds the production image and probes the running stack
docker info >/dev/null 2>&1 || { echo "environment: no Docker daemon"; exit 2; }
SMOKE_TARGET_IP="${SYMPHONY_DOCKER_HOST_IP:-127.0.0.1}" exec docker/prod/smoke-test.sh
```

With `checks.report_status` they appear on the pull request as `symphony/ci` and `symphony/prod-smoke`. To let them
stand in for GitHub Actions (for example when the Actions minutes run out), skip the workflow jobs with
`if: vars.CI_RUNNER != 'symphony'` and set the repository variable `CI_RUNNER=symphony`; see
[the merge gate](adapters/github-project.md#merge-gate). Treat `.symphony/checks/` like CI configuration: the reviewer
does.

## Repository settings

On GitHub, under *Settings*:

- **Branch protection on the default branch** (`main`): require pull requests and passing status checks, so agent work
  always goes through review.
- **Automatically delete head branches** (*General → Pull Requests*): the `symphony/issue-<n>` branches disappear
  after the merge.
