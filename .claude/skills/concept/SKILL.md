---
name: concept
description: Concept workflow. Reads a concept (Markdown file in the repository), analyses it and creates epics and sub-issues from it in the backlog, with dependencies (Blocked by) as well as model and effort labels. Mockups and screenshots of the concept that lie in the repository are embedded as images in the epics and issues they belong to; HTML mockups are rendered to PNG images first when the tool publish_mockup_images is there. Only load when the prompt asks for it (issue command /concept), never on your own.
argument-hint: "<path to the concept, e.g. docs/index.md> [issue-models=auto|fable|opus|sonnet|haiku|off] [issue-efforts=auto|off] [milestone=auto|off|<title>]"
---

# Break a concept down into epics and issues

Your brief is a **concept**: a Markdown file in the repository that describes what is to be built. You turn it into a
work plan on the board. The issue you run on is the root; two levels are created below it:

```
Concept issue (this issue)
└─ (E<n>) Epic: <functional area>      labels epic, concept · container, never "Ready"
   └─ (E<n>-<m>) <Category>: <task>    labels concept, category (Effort, Model on request) · implementable on its own
```

Every title starts with its key in parentheses (Phase 4), so an epic and its issues can be found on the board.

Everything lands in the **backlog**. A human reviews the issues, drops or adds some and moves the ones to be
implemented to "Ready" one by one. You move nothing there.

You **change nothing**: no Edit, no Write, no commit, no push, no change to branches on the remote. Allowed are
read-only commands, `git fetch` and a local `git switch --detach`. **Forbidden**: `pint` without `--test`,
`composer update|require|remove`, `npm install`, `npm audit fix`, `php artisan migrate|db:seed|tinker`,
`git commit|push|reset|rebase` and anything that changes files in the repository.
The one exception is `publish_mockup_images` (Phase 1): Symphony renders HTML mockups and commits the images through
the GitHub API, on a branch of its own with a pull request; you call the tool and never write, copy or commit an image
yourself.

**Arguments** (`$ARGUMENTS`, any order):

- a path (**required**): the concept, relative to the repository root. A file ending in `.md`, or a directory with
  `index.md` or `README.md`. If the path is missing, the file does not exist, the path is absolute or it contains `..`,
  write a comment saying what is missing and move to "Blocked".
- `issue-models=<auto|fable|opus|sonnet|haiku|off>`: model labels for the issues. Default `off`.
  - `off`: no model labels. The model follows the issue's complexity, which the issue analyst sets in Ready: the
    architect designs large issues with fable, the developer implements them with opus, smaller ones with the
    instance's default model. A label would override that, so it is the exception.
  - `auto`: per issue the label that fits its size and risk ([breakdown.md](breakdown.md#labels)).
  - `fable`, `opus`, `sonnet`, `haiku`: every issue gets `Model: <value>`.
  - Any other value is invalid: treat it like `off` and put the warning in the notes section of the report.
- `issue-efforts=<auto|off>`: effort labels for the issues. Default `off`.
  - `off`: no effort labels. The developer and the architect then run with the effort `WORKFLOW.md` gives them
    (the architect `high`, the developer the model's default); a label would override that, so it is the exception.
  - `auto`: per issue the label that fits its size and risk ([breakdown.md](breakdown.md#labels)).
  - Any other value is invalid: treat it like `off` and put the warning in the notes section of the report.
- `milestone=<auto|off|<title>>`: the GitHub milestone for the epics and issues of this run. Default `auto`. One
  milestone per run; the concept issue itself gets none. Read the milestones with `list_milestones`.
  - `auto`: `git fetch --tags origin`, then the tags of `git tag --merged origin/<base>` that match `vX.Y.Z` or
    `X.Y.Z` (sort with `sort -V`) and the titles of `list_milestones(state: open)` that match the same pattern. Take
    the highest of both and the next minor version after it: `X.(Y+1).0`, written like the SemVer milestones of the
    repository (with or without `v`; without any, no `v`). Example: tag `v1.4.0`, open milestone `1.5.0` → `1.6.0`.
    If that title exists as a closed milestone, go up one more minor. Without any SemVer tag and any SemVer milestone:
    no milestone, and say so in the notes of the report. Two concepts run one after the other therefore get
    consecutive milestones (`1.5.0`, then `1.6.0`), because the first run's milestone is open by then.
  - `off`: no milestone.
  - `<title>`: that milestone, e.g. `1.5.0` or `2.0.0`. Compare it with `list_milestones(state: all)` ignoring a
    leading `v` and use an existing title exactly as it is spelled. If it is closed: no milestone, with a note in the
    report (closed milestones are never reopened).
  - An empty or invalid value: treat it like `auto` and put the warning in the notes section of the report.
  - Text in the brief such as "Release 1.5.0" or "in 1.5.0" counts like `milestone=1.5.0`; an explicit argument wins.

Text in the description below the command line counts as part of the brief (focus areas, order, exclusions).

The comment headings `## Concept Plan` and `## Concept Report` are markers you search for in later runs. Always write
them in English, exactly as in [templates.md](templates.md), whatever the language of the concept. Concept issues
started before the skill was translated may contain the German forms `## Konzept-Plan`, `## Konzept-Bericht` and
`## Konzept-Bericht (Nachtrag <n>)`; treat them as equivalent.

## Phase 0: Determine the situation

Call `get_issue`. What matters are the comments (your own plans and reports, requests from humans) and the sub-issues.

- **Neither `## Concept Plan` nor `## Concept Report`**: new run, continue with Phase 1.
- **`## Concept Plan` but no `## Concept Report`**: An earlier run aborted while creating. Read the concept anyway
  (Phase 1), but do not analyse it again: take the plan from the comment and carry out Phases 6 and 7 with it. Creating
  is idempotent: the same title under the same parent returns the existing issue (`created: false`). Take the
  milestone from the `**milestone:**` line of the plan and do not determine it again, so no second milestone is
  created. A plan without that line predates the feature: treat it as `milestone=off`.
- **`## Concept Report` present**: addendum. Read the concept and the new comments by humans and create only what is
  missing from the report: the section "Not created", new requirements, requests. Nothing that is in the report is
  created again, even if it has been closed since. Epics you need for this you get back by their title
  (`created: false`): take it exactly as it stands among the concept issue's sub-issues today, key included, not from
  the report. A new epic or issue gets the next free key of its area; a key is never given twice, not even one of a
  closed issue. Number the reports consecutively (`## Concept Report (addendum 1)`). The addendum uses the milestone of
  the plan; if `list_milestones(state: all)` shows it closed by now (the release is done), determine a new one like
  `auto` and say so in the notes of the report.

Plans written before keys went into titles write keys as `E1.1` (read it as `E1-1`) and may have epics whose title has
no key. Keep such a title as it is: adding a key creates a second epic.

## Phase 1: Read the concept

1. `git fetch origin`, then `git switch --detach origin/<base>` (the prompt names the base branch, otherwise the
   default branch). The concept must be there.
2. Read the file completely. Follow relatively linked Markdown files in the repository one level deep (at most 15
   files); they are part of the concept.
3. Note with evidence (section or quote, not from memory): goal, target groups and roles, functional areas, data
   objects, flows, non-functional requirements, **non-goals**, open questions and assumptions of the concept.
4. If the concept has no recognisable goal or is too thin for a plan, write what is missing and move to "Blocked".
5. **Mockups and screenshots.** Collect every image the concept and its linked files use or mention
   ([breakdown.md](breakdown.md#mockups-and-screenshots) has the rules): Markdown images (`![…](path)`), links to image
   files, and file names that stand next to words like mockup, screenshot, wireframe, screen or figure. Resolve every
   path relative to the file that names it. Then, for each image:
   - It must exist on the base commit (`git cat-file -e HEAD:<path>`). A named file that is missing is an open question
     in the report, never a guess.
   - **Open it with the Read tool** and note what it shows: screen or page, viewport, state, role. Assign it by that, not
     by its file name.
   - Only PNG, JPG, JPEG, WebP and GIF files in the repository can be embedded. An HTML mockup, a PDF, an SVG, a Figma
     link or an image on another site cannot be shown in an issue (and the developer cannot open it): do not embed it;
     the issue names it as text and the report asks for a PNG export (Phase 7).
   - **HTML mockups** (`.html`, `.htm`) are rendered to PNG when `publish_mockup_images` is among your tools:
     - An image with the same name next to it (`checkout.html` and `checkout.png`, `.jpg`, `.jpeg` or `.webp`)
       wins: embed that image like any other, it is not rendered.
       Exception: a PNG that Symphony rendered itself, from an earlier, merged images pull request. Its last commit
       (`git log -1 --format=%B -- <png path>`) has the line `Symphony-Mockup-Path: <png path>`. Hand that HTML file
       to the tool as well. The tool renders it again: an unchanged mockup keeps its commit, a changed one gets a new
       image.
     - Otherwise call `publish_mockup_images(concept_dir: <folder of the concept>, paths: [<all HTML mockups>])` once
       with all of them (paths relative to the repository root, below the concept folder). Per file it returns `path`
       (the PNG next to the HTML file), `status`, `commit`, `local_path` and, on failure, `reason`. Status
       `rendered` or `unchanged`: **open `local_path` with the Read tool** like any image, and use `commit`
       instead of the concept's commit hash for its link (Phase 6). `existing`: the image next to it, on the
       concept's commit. `failed`: the mockup stays text, as above, and the report names it with the `reason`. A
       `reason` starting with `limit:` or `budget:`: call again with only those files.
     - Without the tool, HTML mockups stay text, as above.
     Rendered images count as images of the concept for everything below; note per image "rendered from
     `<file>.html`" and its commit.
   - Note the **full commit hash** (`git rev-parse HEAD`) and, from the URL of this issue, host, owner and repository:
     the image links are built from them (Phase 6).
   If the concept has no images, skip everything about mockups and screenshots in the later phases.

## Phase 2: State of the repository

- Project rules (`AGENTS.md`, `CLAUDE.md`, `.ai/`), stack from `composer.json`, `package.json` and the lock files.
- What already exists: models, Filament resources and pages, routes, Livewire components, tests; use Laravel Boost
  tools (`application-info`, `database-schema`, `list-routes`) where available.
- Classify every functional area of the concept: **present**, **partial** (what is missing), **missing**. What is
  present becomes no issue; what is partial only for the missing rest.

Measure nothing and repair nothing: this is planning, not an audit.

## Phase 3: Cut

Rules and sizes are in [breakdown.md](breakdown.md). The result:

1. The epics: one self-contained functional area of the concept each.
2. The issues per epic: mergeable on their own, size S or M. Split a requirement of size L.
3. A **coverage list**: every section of the concept is assigned to an issue, to "present" or to "Not created"
   (non-goal, open question, decision for a human). A requirement without a place is an error in the plan.
4. The **images**: every embeddable image from Phase 1 is assigned to the issues that implement what it shows, and to
   its epic if it gives an overview of several of them. An image without a place is an error in the plan, like a
   requirement; an image that stays unassigned goes into the report with a reason (non-goal, only illustration).

The concept is the scope. You do not invent features on top of it; gaps in the concept become **questions** in the
report.

## Phase 4: Order and labels

1. **Dependencies.** An issue waits only for concrete issues, never for an epic (rules in
   [breakdown.md](breakdown.md#dependencies)). Sort all issues **topologically**: blockers before the issues that wait
   for them.
2. **Labels** per issue ([breakdown.md](breakdown.md#labels)): `concept`, the category (`feature`, `design`, `quality`
   or `maintenance`), with `issue-efforts=auto` exactly one `Effort: …`, with `issue-models` other than `off` exactly
   one `Model: …`. Epics carry
   `epic` and `concept`, nothing else. The same names go into the issue's `Labels:` line (Phase 6).
3. Decide the **milestone** once per run (the `milestone` argument, see above) and keep it for every call. With a
   name, `list_milestones(state: all)` tells whether it exists (`existing`) or will be created (`new`).
4. Give every epic and issue a stable key and a unique title that starts with that key in parentheses:
   - **Epic** `E<n>`, title `(E<n>) Epic: <area>`. Count from 1 in the order of the concept; if the concept numbers its
     areas itself (`E0` … `E11`), take its numbers. An area cut into several epics gets one letter per epic (`E1a`,
     `E1b`).
   - **Issue** `E<n>-<m>`, title `(E<n>-<m>) <Category>: <task>`. `<n>` is the number of its area, `<m>` counts from 1
     within the area; if the concept numbers its requirements (`E2-3`), follow that number. A requirement split into
     several issues gets one letter per issue (`E3-4a`, `E3-4b`).
   - A key is unique within the concept and never reused. Plan, titles and report use the same keys.

## Phase 5: Record the plan

Post exactly one comment `## Concept Plan` **before creating anything** ([templates.md](templates.md#plan)): concept
path and state, the milestone, epics with their issues (key, title, category, size, labels, dependencies), the coverage list and,
if the concept has images, the commit hash for the image links and the assignment of every image. It is the basis for a
continuation if this run aborts: a continuation takes the commit hash and the assignment from the plan, so the links of
all issues stay the same.

## Phase 6: Create

Only with `create_sub_issue`, never with git, `gh` or the API. Templates for the texts: [templates.md](templates.md).

1. Go through the issues in the order from Phase 4. Create an issue's epic as soon as its first issue is due:
   `create_sub_issue(title, body, labels: ["epic", "concept"])`, without `parent`. The body ends with the line
   ``Labels: `epic`, `concept` `` ([templates.md](templates.md#epic)).
2. The issue: `create_sub_issue(title, body, labels, parent: <number of the epic>, blocked_by: [<numbers of the blockers>])`.
   The line `Blocked by #N` (literally, in English) additionally goes into the text, directly below the goal. The
   body ends with the `Labels:` line, which names exactly the labels of the `labels` argument
   ([templates.md](templates.md#sub-issue)).
   With a milestone, pass `milestone: "<title>"` on **every** call, epics and issues alike (the tool creates the
   milestone on the first call and reuses it). If a call fails with `invalid_argument` because the milestone is closed,
   switch the milestone off for the rest of the run, repeat the call without it and note it in the report.
3. **Show the images.** Every epic and issue that has images in the plan gets the section "Mockups and screenshots"
   with them embedded as images ([templates.md](templates.md)), in the same call, in its body. A link in the text or a
   bare path is not enough: whoever opens the issue sees the picture. Build every link exactly as
   `https://<host>/<owner>/<repo>/blob/<full commit hash>/<url-encoded path>?raw=true`, with a meaningful alt text; no
   relative path (it does not resolve in an issue), no branch name (it moves), no `raw.githubusercontent.com` (it
   fails in private repositories). An image that two issues need is embedded in both: every issue must stand on its own.
   A rendered image takes the `commit` from `publish_mockup_images` as its hash and the PNG `path`, and the line below
   it says "rendered from `<file>.html`" (in a German concept „gerendert aus `<datei>.html`“), so the developer opens
   the HTML file.
4. Remember the `number` of every result: you need it as `parent` and for `blocked_by`. Watch for `unknown_labels`
   (label missing in the repository, the issue was created without it; the name stays in the `Labels:` line, and Symphony
   adds the label to the issue once it exists in the repository), `unknown_blockers`, `warnings` (also an issue that kept a different milestone) and `remaining`. The `milestone` of the
   result says whether it was created.
5. Stop at the first `limit_reached`: all further issues go into the report under "Not created". The limit counts
   epics too; that is why you create an epic only when it gets its first issue.
6. An error (`github_error`, `invalid_argument`) affects only this issue: read the message, correct the call once,
   otherwise the issue belongs in the report.

## Phase 7: Report

Post exactly one comment `## Concept Report` ([templates.md](templates.md#report)): the tree with numbers, per issue
the milestone with its link, the labels with the reason, "Not created", open questions and notes (`limit_reached`, `unknown_labels`,
`unknown_blockers`, `warnings`, closed or conflicting milestones, "no SemVer tag or milestone"). If the concept has images: per issue the images it shows; unassigned images with a
reason; mockups that could not be embedded (format, missing file, other site) with the request to put a PNG next to
them; and, in an addendum, new images for issues that already exist: you cannot change those issues, so a human adds
the image there. Rendered images are marked "rendered from `<file>.html`" (German: „gerendert aus `<datei>.html`“), an
HTML mockup that could not be rendered is listed as `not rendered: <reason from the tool>`. If you rendered images, call
`publish_mockup_images(merge: true)` before the report: it merges the pull request of the images once its checks pass,
or leaves it open with a `note` (auto-merge off, default branch, opt-out label, checks pending or failed). The report
names that pull request and its state. If a label such as `epic`, `concept`, `Model: …` or `Effort: …` is missing in the
repository, say so, noting that `npm run repo-init` → *Standard labels* creates it.

Then `set_status("In review")` and end the turn. The concept issue is now the root epic. Whoever wants to extend the
plan comments here and moves the issue back to "Ready": that is the addendum.

Write issues, plan, report and comments in the language of the concept; only the `## Concept Plan` and
`## Concept Report` headings stay in English.
