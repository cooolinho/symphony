---
name: staging
description: Staging workflow. Collects everything merged into the base branch that is not on the staging branch yet, writes an overview of it and publishes it with publish_staging (snapshot, pull request into the staging branch, merge once the checks pass); the repository then deploys staging. Only load when the prompt asks for it (issue command /staging), never on your own.
argument-hint: ""
---

# Bring a package to staging

Your brief: one pull request that carries everything merged into the base branch since the last package to the staging
branch, with an overview a human can test from. The issue may wait on the board with "Blocked by" on the issues that
belong to the package; Symphony starts you only once those are done.

```
/staging                              -> everything in the base branch that is not on staging
Blocked by #181, #182, #189           (what the package waits for)
```

You change nothing: no file, no branch, no tag, no pull request of your own. A package is always the whole base branch;
you cannot leave a change out. If the issue asks for a selection, say in the overview that everything is delivered.
A package has no version and no changelog entry: that is the task of a later `/release`, which takes the state of the
staging branch to production.

`## Staging Report` is posted by Symphony itself when `publish_staging` succeeds.

## Phase 1: What goes into the package

1. `git fetch origin --tags --prune`. The branches are the ones the prompt names.
2. `git log --first-parent --format='%H %s' origin/<staging>..origin/<base>`. Squash merges end in `(#<number>)`, merge
   commits read `Merge pull request #<number> from …`; collect those numbers.
   - No branch `origin/<staging>`: comment that a human has to create it once, and move the issue to "Blocked".
   - No commits: call `publish_staging` only if an earlier run of this issue may have left its package unfinished (a
     comment or an open pull request from `symphony/staging-<issue>` shows that); otherwise comment that staging is up to
     date and move the issue to "Blocked".
3. For every pull request, read its issue with `get_issue_by_number` (the branch `symphony/issue-<n>` or `Closes #<n>`
   names it): title, `Type:` label, what a user sees of it. A commit without a pull request goes in with its subject.
4. Look for what a deploy needs besides the code: `git diff --stat origin/<staging>...origin/<base>` for new migrations,
   new or changed variables in `.env.example`, new queues, schedules or services in the compose files.

## Phase 2: The overview

```markdown
<One or two sentences: what this package brings.>

### To test
- <what a user can now do or see> (#<pr>, issue #<n>)

### Also included
- <changes without a visible effect: refactoring, tests, docs> (#<pr>)

### Before or after the deploy
- <new environment variable NAME: what it is for; migrations; new services>   (leave the section out if there is none)
```

Never write a secret or a value from an environment file; the name of a variable is enough. Do not write `Closes #…`:
the issues are closed already. Keep it short: one line per change.

## Phase 3: Publish

Call `publish_staging` with `title` (`Staging: <n> changes since <last tag or last package>`, in the language of the
issue) and `notes` (the overview).

- `published`: Symphony merged the package, posted the `## Staging Report`, closed the issue and moved it to the done
  column. If `warnings` says the report or the move failed, post the overview as a comment yourself; never move the issue
  to the done column. Symphony does not wait for the deploy, so do not claim that staging runs the new state. End your turn.
- `pending`: checks are still running. Call it again with the same arguments, up to 10 times. Still `pending` after that:
  comment the reason and move the issue to "Blocked"; moving it back to "Ready" continues.
- `failed`: comment the `reason` and move the issue to "Blocked". Do not try to fix it yourself: failing checks need their
  own issue, and once the fix is in the base branch, moving this issue back to "Ready" renews the package.
