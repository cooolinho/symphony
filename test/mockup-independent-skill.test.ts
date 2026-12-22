import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// Independent text tests for the /concept skill and its docs: HTML mockups are rendered to PNG with the tool
// publish_mockup_images and embedded like any image (#685). They pin the meaning of the prompt texts (several
// accepted wordings), not one fixed sentence.

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flat = (text: string): string => text.replace(/\s+/g, ' ');

const SKILL = '.claude/skills/concept/SKILL.md';
const BREAKDOWN = '.claude/skills/concept/breakdown.md';
const TEMPLATES = '.claude/skills/concept/templates.md';
const USAGE = 'docs/usage.md';
const ADAPTER = 'docs/adapters/github-project.md';

const TOOL = /publish_mockup_images/;

/** Text of one "## Phase n: ..." section of the skill, up to the next phase heading. */
function phase(skill: string, n: number): string {
  const start = skill.indexOf(`## Phase ${n}:`);
  assert.ok(start >= 0, `Phase ${n} heading missing`);
  const next = skill.indexOf(`## Phase ${n + 1}:`, start);
  return skill.slice(start, next < 0 ? undefined : next);
}

/** Text of a "## <heading>" section up to the next level-2 heading. */
function section(text: string, heading: string): string {
  const m = new RegExp(`^## ${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*$`, 'm').exec(text);
  assert.ok(m, `section "${heading}" missing`);
  const start = m.index;
  const rest = text.slice(start + m[0].length);
  const next = /^## /m.exec(rest);
  return text.slice(start, next ? start + m[0].length + next.index : undefined);
}

/** "rendered from `<file>.html`" in English or „gerendert aus `<datei>.html`“ in German. */
const RENDERED_FROM_EN = /rendered from `[^`]*\.html`/i;
const RENDERED_FROM_DE = /gerendert aus `[^`]*\.html`/i;

describe('skill: HTML mockup with a PNG of the same name next to it (#685)', () => {
  const p1 = flat(phase(read(SKILL), 1));

  it('Phase 1 takes a same-named PNG, JPG or WebP next to the HTML file first and does not render it', () => {
    assert.match(p1, TOOL, 'Phase 1 does not know the tool');
    assert.match(p1, /\.html/);
    assert.match(p1, /(same name|same file name|same stem|named alike|same basename)/i);
    assert.match(p1, /\.png/i);
    assert.match(p1, /\.jpe?g/i);
    assert.match(p1, /\.webp/i);
    assert.match(p1, /(wins|takes precedence|is preferred|first|instead of rendering|is used)/i);
    assert.match(p1, /(not rendered|do not render|don't render|never render|nothing is rendered|no rendering|without rendering)/i);
  });

  it('the existing-image check comes before the tool call in Phase 1', () => {
    const iSame = p1.search(/same name|same file name|same stem|named alike|same basename/i);
    const iCall = p1.search(/publish_mockup_images\(/);
    assert.ok(iSame >= 0, 'no same-name rule');
    assert.ok(iCall >= 0, 'no tool call with arguments');
    assert.ok(iSame < iCall, 'the same-name rule must stand before the tool call');
  });

  it('the existing image is embedded like any other image, from the concept commit (status existing)', () => {
    assert.match(p1, /existing/);
    assert.match(p1, /(embed that image|embed it|embed the image)[^.]*(like any|as any|as usual)|like any (other )?image/i);
    assert.match(p1, /existing[^.]*concept'?s? commit|concept'?s? commit[^.]*existing/i);
  });

  it('breakdown.md: an image next to the HTML file wins and is not rendered', () => {
    const b = flat(read(BREAKDOWN));
    assert.match(b, TOOL);
    assert.match(b, /image (with|of) the same name next to the HTML file|same name next to (it|the HTML)/i);
    assert.match(b, /(wins|takes precedence|is preferred)[^.]*(not rendered|no rendering)|(not rendered|no rendering)[^.]*(wins|takes precedence)/i);
  });

  it('usage.md: a PNG next to the HTML file always wins and nothing is rendered', () => {
    const u = flat(section(read(USAGE), 'Concept to Backlog'));
    assert.match(u, /(PNG|image)[^.]*next to the HTML[^.]*(always )?wins|next to the HTML file always wins/i);
    assert.match(u, /nothing is rendered|not rendered|never rendered/i);
  });
});

describe('skill: HTML mockup without an image is rendered with the tool and embedded as Markdown image (#685)', () => {
  const skill = read(SKILL);
  const p1 = flat(phase(skill, 1));
  const p6 = flat(phase(skill, 6));

  it('Phase 1 calls the tool once with concept_dir and all HTML mockups as paths', () => {
    assert.match(p1, /publish_mockup_images\(\s*concept_dir:/);
    assert.match(p1, /paths:\s*\[/);
    assert.match(p1, /\b(once|a single call|one call)\b/i);
    assert.match(p1, /(\.html|HTML mockups?)[^.]*(\.htm)?/);
    assert.match(p1, /(rendered|unchanged)/);
  });

  it('Phase 1 reads the rendered image with the Read tool through local_path before assigning it', () => {
    assert.match(p1, /local_path/);
    assert.match(p1, /(open|view|look at)[^.]*`?local_path`?[^.]*Read tool|Read tool[^.]*`?local_path`?/i);
  });

  it('Phase 1 uses the commit of the tool result instead of the concept commit for the link', () => {
    assert.match(p1, /`?commit`?[^.]*instead of[^.]*(concept'?s? )?commit/i);
  });

  it('Phase 6 embeds the rendered PNG as Markdown image with the commit and path returned by the tool', () => {
    assert.match(p6, TOOL);
    assert.match(p6, /rendered image[^.]*`?commit`?[^.]*(hash|link)/i);
    assert.match(p6, /PNG `?path`?|`path`/);
    assert.match(p6, /blob\/<full commit hash>\/<url-encoded path>\?raw=true/);
  });

  it('templates.md: the issue section takes the image\'s own commit from the tool and keeps the Markdown image form', () => {
    const t = flat(read(TEMPLATES));
    assert.match(t, TOOL);
    assert.match(t, /rendered image[^.]*`?commit`?[^.]*(instead of|not)[^.]*(concept'?s? )?(hash|commit)|own commit/i);
    assert.match(t, /!\[<[^>]+>\]\(https:\/\/<host>\/<owner>\/<repo>\/blob\/<full commit hash>\/<path>\?raw=true\)/);
  });

  it('the plan template and the plan phase carry the commit of a rendered image (so a continuation reuses it)', () => {
    const t = flat(read(TEMPLATES));
    assert.match(t, /rendered from `[^`]*\.html`[^|]*commit `<commit>`|commit `<commit>`[^|]*rendered from/i);
    const p5 = flat(phase(skill, 5));
    assert.match(p5, /commit/i);
  });

  it('SKILL.md description announces HTML mockups rendered to PNG by the tool', () => {
    const head = skill.split('---')[1] ?? '';
    assert.match(head, /HTML mockups/);
    assert.match(head, /PNG/);
    assert.match(head, TOOL);
  });
});

describe('skill: concepts without renderable HTML behave as after #606 (#685)', () => {
  const skill = flat(read(SKILL));
  const p1 = flat(phase(read(SKILL), 1));

  it('without the tool, an HTML mockup is only named as text and the report asks for a PNG export', () => {
    assert.match(p1, /(without|if (there is|you have) no|when .{0,40} is not)[^.]*(tool|publish_mockup_images)[^.]*HTML[^.]*text|(without|no) (the )?tool[^.]*(stay|remain|is named|are named|named)[^.]*text/i);
    assert.match(p1, /(request|asks?|ask) for a PNG/i);
  });

  it('breakdown.md still lists HTML mockups as not embeddable (named as text, PNG export asked for)', () => {
    const b = flat(read(BREAKDOWN));
    assert.match(b, /\*\*Not embeddable:\*\* HTML mockups, PDFs, SVGs, Figma links and images on other sites/);
    assert.match(b, /the report asks for a PNG export/);
    assert.match(b, TOOL, 'the exception for the tool must be named next to it');
  });

  it('everything about images stays conditional on the concept having images', () => {
    assert.match(skill, /If the concept has no images, skip everything about mockups and screenshots in the later phases/);
    assert.match(skill, /If the concept has images: per issue the images it shows/);
  });

  it('HTML mockups not rendered are still reported as not embedded with the PNG request in the report template', () => {
    const t = flat(read(TEMPLATES));
    assert.match(t, /not embedded: <reason, e\.g\. HTML mockup: please add a PNG export/);
    assert.match(t, TOOL);
  });
});

describe('skill: the tool exists only with the setting and the role flag (#685)', () => {
  const p1 = flat(phase(read(SKILL), 1));

  it('the skill renders only when the tool is among its tools and never assumes it', () => {
    assert.match(p1, /(when|if|only if|only when)[^.]*(`?publish_mockup_images`?)[^.]*(among your tools|available|offered|there|present)/i);
  });

  it('without the tool the skill names HTML mockups as text and does not call anything', () => {
    assert.match(p1, /(without|no) (the )?tool[^.]*(HTML mockups?[^.]*text|text)/i);
  });

  it('usage.md names the setting SYMPHONY_MOCKUPS_ENABLED=true as the switch for the tool', () => {
    const u = flat(section(read(USAGE), 'Concept to Backlog'));
    assert.match(u, /SYMPHONY_MOCKUPS_ENABLED=true/);
    assert.match(u, TOOL);
  });

  it('github-project.md ties the tool to mockups.enabled and the role flag publishes_mockups, off by default', () => {
    const a = flat(read(ADAPTER));
    assert.match(a, /publishes_mockups/);
    assert.match(a, /mockups\.enabled/);
    assert.match(a, /`mockups`[^|]*\| off \|/);
    assert.match(a, /\| `publish_mockup_images` \|/);
    assert.match(a, /Only offered with[^|]*mockups\.enabled[^|]*(only to|and only to)[^|]*publishes_mockups/i);
  });

  it('github-project.md says that without a browser the mockups stay text in the issues', () => {
    const a = flat(section(read(ADAPTER), 'Mockup images'));
    assert.match(a, /no_browser/);
    assert.match(a, /stays? text in the issues/i);
  });
});

describe('skill: limits and unrenderable mockups stay text, are reported with the reason and do not abort the run (#685)', () => {
  const skill = read(SKILL);
  const p1 = flat(phase(skill, 1));
  const p7 = flat(phase(skill, 7));

  it('Phase 1: status failed leaves the mockup as text and the report names the reason', () => {
    assert.match(p1, /`?failed`?[^.]*(stays|remains|is kept as|is named as) text/i);
    assert.match(p1, /`?failed`?[^.]*(report names it|reported|report)[^.]*`?reason`?/i);
  });

  it('Phase 1: a failed file does not stop the run (no Blocked, no abort for it)', () => {
    const failed = p1.match(/`?failed`?:[^.]*\.(?:[^.]*\.)?/i)?.[0] ?? '';
    assert.ok(failed.length > 0, 'no sentence about failed');
    assert.doesNotMatch(failed, /Blocked|abort|stop the run|end the turn/i);
  });

  it('Phase 1: reasons limit and budget lead to a second call with only the remaining files', () => {
    assert.match(p1, /reason`? starting with `?limit:?`? or `?budget:?`?[^.]*(again|second|retry)[^.]*only those files/i);
  });

  it('Phase 7: a mockup that could not be rendered is listed as not rendered with the tool reason', () => {
    assert.match(p7, /not rendered: <reason[^>]*>/i);
    assert.match(p7, /HTML mockup that could not be rendered/i);
  });

  it('report template: not rendered entry with reason and PNG export request', () => {
    const t = flat(read(TEMPLATES));
    assert.match(t, /`<file>\.html`: not rendered: <reason[^>]*>[^`]*please add a PNG export/i);
  });

  it('breakdown.md: a mockup that fails stays text and the report names the reason', () => {
    const b = flat(read(BREAKDOWN));
    assert.match(b, /A mockup that fails stays text, and the report names the reason|fails? (stays|remains) text[^.]*report[^.]*reason/i);
  });

  it('usage.md and github-project.md: time limit, caps and the other files going on', () => {
    const u = flat(section(read(USAGE), 'Concept to Backlog'));
    assert.match(u, /at most \d+ mockups/i);
    assert.match(u, /\d+ ?s each|time ?limit|timeout/i);
    assert.match(u, /(stays|remains) text in the issue[^.]*report names it with the reason/i);
    const a = flat(section(read(ADAPTER), 'Mockup images'));
    assert.match(a, /timeout_ms/);
    assert.match(a, /budget_ms/);
    assert.match(a, /max_files/);
    assert.match(a, /the other files go on/i);
  });
});

describe('skill: the analyst stays read-only, the tool does the rendering and committing (#685)', () => {
  const skill = read(SKILL);
  const flatSkill = flat(skill);

  it('the no-write rule stays and the only exception is the tool', () => {
    assert.match(flatSkill, /You \*\*change nothing\*\*: no Edit, no Write, no commit, no push/);
    assert.match(flatSkill, /`git commit\|push\|reset\|rebase`/);
    assert.match(flatSkill, /(one|only|sole) exception[^.]*`?publish_mockup_images`?/i);
  });

  it('the skill says the analyst never renders, writes, copies or commits an image itself', () => {
    assert.match(flatSkill, /(never|do not|don't)[^.]*(write|copy|commit)[^.]*image[^.]*yourself|you call the tool and never/i);
    assert.match(flatSkill, /through the GitHub API/i);
  });

  it('no instruction to use git add, git commit or git push for the images, and no own rendering command', () => {
    for (const f of [SKILL, BREAKDOWN, TEMPLATES]) {
      const t = flat(read(f));
      assert.doesNotMatch(t, /(run|use|call|execute|then|and)\s+`?git (add|commit|push)\b/i, `${f} tells the analyst to change git`);
      assert.doesNotMatch(t, /\b(playwright|chromium|puppeteer|wkhtmltoimage|chrome --headless|npx playwright)\b/i, `${f} tells the analyst to render itself`);
    }
  });

  it('breakdown.md keeps "never create, copy, move or convert images" for the analyst', () => {
    const b = flat(read(BREAKDOWN));
    assert.match(b, /never create, copy, move or convert images/i);
    assert.match(b, TOOL);
  });

  it('usage.md says the agent itself still writes nothing and the tool commits through the GitHub API', () => {
    const u = flat(section(read(USAGE), 'Concept to Backlog'));
    assert.match(u, /(agent|analyst)[^.]*(itself )?(still )?writes nothing/i);
    assert.match(u, /through the GitHub API/i);
  });

  it('the tool call and the merge are the only calls that touch the repository: no direct use of gh or the API', () => {
    assert.match(flatSkill, /Only with `create_sub_issue`, never with git, `gh` or the API/);
  });
});

describe('skill: rendered images are marked "rendered from <file>.html" everywhere (#685)', () => {
  const skill = read(SKILL);
  const templates = read(TEMPLATES);

  it('Phase 1 notes per image "rendered from <file>.html" and its commit', () => {
    const p1 = flat(phase(skill, 1));
    assert.match(p1, RENDERED_FROM_EN);
  });

  it('Phase 6: the line below the image in the issue says rendered from, in German gerendert aus', () => {
    const p6 = flat(phase(skill, 6));
    assert.match(p6, RENDERED_FROM_EN);
    assert.match(p6, RENDERED_FROM_DE);
    assert.match(p6, /(line|text|note)[^.]*(below|under|beneath)[^.]*(image|it)|(below|under|beneath)[^.]*image/i);
  });

  it('Phase 7: the report marks rendered images in English and German', () => {
    const p7 = flat(phase(skill, 7));
    assert.match(p7, RENDERED_FROM_EN);
    assert.match(p7, RENDERED_FROM_DE);
  });

  it('plan comment template (Phase 5 text and plan table) marks rendered images', () => {
    const plan = flat(templates.slice(templates.search(/^## Plan/m)));
    assert.match(plan, RENDERED_FROM_EN);
    assert.match(plan, RENDERED_FROM_DE);
  });

  it('report template marks rendered images', () => {
    const report = flat(templates.slice(templates.search(/^## Report/m)));
    assert.match(report, RENDERED_FROM_EN);
  });

  it('the sub-issue template puts "rendered from <file>.html" below the image in the issue section', () => {
    const sections = [...templates.matchAll(/^## Mockups and screenshots$[\s\S]*?(?=^## |^```)/gm)].map((m) => flat(m[0]));
    assert.ok(sections.length >= 2, 'epic and issue template each have the section');
    const issue = sections[1] ?? '';
    assert.match(issue, RENDERED_FROM_EN);
    const iImage = issue.indexOf('?raw=true)');
    const iRendered = issue.search(RENDERED_FROM_EN);
    assert.ok(iImage >= 0 && iRendered > iImage, 'the marker belongs below the image');
  });

  it('breakdown.md: plan, issue and report mark a rendered image', () => {
    const b = flat(read(BREAKDOWN));
    assert.match(b, RENDERED_FROM_EN);
    assert.match(b, /plan, issue and report/i);
  });

  it('usage.md: rendered images are marked "rendered from <file>.html"', () => {
    const u = flat(section(read(USAGE), 'Concept to Backlog'));
    assert.match(u, RENDERED_FROM_EN);
  });
});

describe('skill texts cover HTML with a PNG, HTML without a PNG and the failure case in the report (#685)', () => {
  const skill = read(SKILL);
  const templates = flat(read(TEMPLATES));
  const breakdown = flat(read(BREAKDOWN));

  it('SKILL.md covers all three cases', () => {
    const s = flat(skill);
    assert.match(s, /same name[\s\S]{0,200}(wins|first|not rendered)/i, 'HTML with PNG');
    assert.match(s, /Otherwise call `publish_mockup_images\(/i, 'HTML without PNG');
    assert.match(s, /not rendered: <reason/i, 'failure in the report');
  });

  it('templates.md covers HTML without PNG (rendered entry) and the failure entry of the report', () => {
    assert.match(templates, /rendered from `<file>\.html`, embedded in #<n>/i);
    assert.match(templates, /not rendered: <reason/i);
  });

  it('templates.md covers HTML with an existing PNG: plan row with the concept commit, not marked as rendered', () => {
    // an existing image is an ordinary image: the plain image row of the plan table and the plain report line exist next to the rendered ones
    assert.match(templates, /`<path>`: embedded in #<n>, #<m>/);
    assert.match(templates, /\| `<path>\.png` \(rendered from `<file>\.html`, commit `<commit>`\)/i);
  });

  it('breakdown.md covers HTML with an existing PNG, HTML without PNG and the failure', () => {
    assert.match(breakdown, /same name next to[^.]*(wins|not rendered)|image next to the HTML file wins|next to the HTML file wins and is not rendered/i);
    assert.match(breakdown, /rendered to `<name>\.png`/);
    assert.match(breakdown, /fails stays text, and the report names the reason|fails? (stays|remains) text/i);
  });
});

describe('docs: the choice of the commit target is justified and satisfied (#685)', () => {
  const adapter = flat(section(read(ADAPTER), 'Mockup images'));
  const usage = flat(section(read(USAGE), 'Concept to Backlog'));

  it('github-project.md names the three properties and justifies the pull request with the commit SHA', () => {
    assert.match(adapter, /Why a pull request/i);
    assert.match(adapter, /commit SHA|SHA of its (own )?commit/i);
  });

  it('property 1: the link is permanent (after squash merge and after the branch is deleted)', () => {
    assert.match(adapter, /squash/i);
    assert.match(adapter, /(branch is deleted|branch deletion|deleted branch|deleting the branch|after the branch)/i);
    assert.match(adapter, /(works|keeps working|stays)[^.]*(after|before)/i);
    assert.match(adapter, /refs\/pull\/<n>\/head|pull request[^.]*(for good|permanently|keeps)/i);
  });

  it('property 2: nothing is pushed to the base branch directly, only through a pull request', () => {
    assert.match(adapter, /(nothing is pushed|never pushed|no direct push|not pushed|never directly|nothing is committed)[^.]*(base|default) branch|(base|default) branch[^.]*(only|never)[^.]*pull request/i);
  });

  it('property 3: no step waits for a human', () => {
    assert.match(adapter, /(no step waits|nobody|no one|without waiting|does not wait|needs? nobody)[^.]*(human|person|someone|act|merge)/i);
    assert.match(adapter, /(same run|at once|immediately|works at once)/i);
  });

  it('usage.md "Concept to Backlog" states the pull request, no direct commit to the base branch and the lasting link', () => {
    assert.match(usage, /pull request into the base branch/i);
    assert.match(usage, /(never|not) directly|never directly to it/i);
    assert.match(usage, /SHA of its commit/i);
    assert.match(usage, /(shows|works) at once|after the merge|still does after/i);
  });

  it('usage.md "Concept to Backlog" names the limits and safety rules: offline, only concept-folder files, time limit, caps', () => {
    assert.match(usage, /offline|no network|loads only files of the concept folder/i);
    assert.match(usage, /(no other host|no network|offline)/i);
    assert.match(usage, /no file outside the (concept )?folder/i);
    assert.match(usage, /no symbolic link out of it|symlink|symbolic link/i);
    assert.match(usage, /(no token|no secret|no setting)[^.]*Symphony|Symphony[^.]*(no token|no secret)/i);
    assert.match(usage, /at most \d+ mockups/i);
    assert.match(usage, /\d+ ?s each|time limit/i);
    assert.match(usage, /\d+ ?s in all|in all|budget/i);
  });

  it('github-project.md names the offline and folder-only rules for the renderer', () => {
    assert.match(adapter, /(other hosts|network|offline)/i);
    assert.match(adapter, /(only regular files of the concept folder|only files of the concept folder)/i);
    assert.match(adapter, /symbolic link out of the folder/i);
    assert.match(adapter, /no (token|environment of Symphony)|no environment of Symphony/i);
  });
});
