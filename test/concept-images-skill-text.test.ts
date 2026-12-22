import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flat = (text: string): string => text.replace(/\s+/g, ' ');

const SKILL = '.claude/skills/concept/SKILL.md';
const BREAKDOWN = '.claude/skills/concept/breakdown.md';
const TEMPLATES = '.claude/skills/concept/templates.md';
const USAGE = 'docs/usage.md';

/** Text of one "## Phase n: ..." section of the skill, up to the next phase heading. */
function phase(skill: string, n: number): string {
  const start = skill.indexOf(`## Phase ${n}:`);
  assert.ok(start >= 0, `Phase ${n} heading missing`);
  const next = skill.indexOf(`## Phase ${n + 1}:`, start);
  return skill.slice(start, next < 0 ? undefined : next);
}

/** GitHub anchor slug of a heading. */
const slug = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');

const anchors = (text: string): Set<string> =>
  new Set([...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => slug(m[1] ?? "")));

describe('concept skill: images are embedded in epics and issues (#606)', () => {
  const skill = read(SKILL);
  const flatSkill = flat(skill);

  it('Phase 1 step 5 collects images, checks them on the base commit, opens them with Read and notes hash and host/owner/repo', () => {
    const p1 = flat(phase(skill, 1));
    assert.match(p1, /5\. \*\*Mockups and screenshots\.\*\*/);
    assert.match(p1, /git cat-file -e HEAD:<path>/);
    assert.match(p1, /Open it with the Read tool/);
    assert.match(p1, /full commit hash/);
    assert.match(p1, /git rev-parse HEAD/);
    assert.match(p1, /host, owner and repository/);
  });

  it('Phase 1 limits embedding to PNG, JPG, JPEG, WebP and GIF and names the non-embeddable formats', () => {
    const p1 = flat(phase(skill, 1));
    assert.match(p1, /PNG, JPG, JPEG, WebP and GIF/);
    for (const kind of ['HTML mockup', 'PDF', 'SVG', 'Figma link', 'image on another site']) {
      assert.ok(p1.includes(kind), `Phase 1 does not name: ${kind}`);
    }
  });

  it('Phase 3 assigns every image to issues (and epic) and treats an unassigned image as plan error or reported with a reason', () => {
    const p3 = flat(phase(skill, 3));
    assert.match(p3, /4\. The \*\*images\*\*/);
    assert.match(p3, /assigned to the issues that implement what it shows/);
    assert.match(p3, /its epic/);
    assert.match(p3, /An image without a place is an error in the plan/);
    assert.match(p3, /goes into the report with a reason/);
  });

  it('Phase 6 embeds the images in the same create_sub_issue call as Markdown images of the form blob/<hash>/<path>?raw=true', () => {
    const p6 = flat(phase(skill, 6));
    assert.match(p6, /\*\*Show the images\.\*\*/);
    assert.match(p6, /section "Mockups and screenshots" with them embedded as images/);
    assert.match(p6, /in the same call, in its body/);
    assert.match(
      p6,
      /`https:\/\/<host>\/<owner>\/<repo>\/blob\/<full commit hash>\/<url-encoded path>\?raw=true`/,
    );
    assert.match(p6, /no relative path/);
    assert.match(p6, /no branch name/);
    assert.match(p6, /no `raw\.githubusercontent\.com`/);
    assert.match(p6, /An image that two issues need is embedded in both/);
  });

  it('the description of the skill mentions the embedded images', () => {
    assert.match(skill.split("---")[1] ?? "", /embedded as images/);
  });
});

describe('concept skill: plan comment holds image table and commit hash, continuation reuses them (#606)', () => {
  const skill = read(SKILL);
  const templates = read(TEMPLATES);

  it('Phase 5 puts commit hash and the assignment of every image into the plan, before creating anything', () => {
    const p5 = flat(phase(skill, 5));
    assert.match(p5, /\*\*before creating anything\*\*/);
    assert.match(p5, /the commit hash for the image links and the assignment of every image/);
    assert.match(p5, /a continuation takes the commit hash and the assignment from the plan/);
    assert.match(p5, /links of all issues stay the same/);
  });

  it('the plan template has the image table with commit hash, host/repository and the three columns', () => {
    const t = flat(templates);
    assert.match(t, /### Mockups and screenshots Only if the concept has images\. \*\*Image commit:\*\* `<full commit hash>`/);
    assert.match(t, /host\/repository: `<host>\/<owner>\/<repo>`/);
    assert.match(t, /\| Image \| Shows \| Embedded in \|/);
    assert.match(t, /not embedded: <reason: format, missing, non-goal>/);
  });

  it('Phase 0 continuation still carries out Phases 6 and 7 from the plan comment', () => {
    const p0 = flat(phase(skill, 0));
    assert.match(p0, /take the plan from the comment and carry out Phases 6 and 7 with it/);
  });
});

describe('concept skill: images that are not embedded or missing are reported with a reason (#606)', () => {
  const skill = read(SKILL);
  const templates = flat(read(TEMPLATES));

  it('Phase 1: a missing file is an open question, never a guess', () => {
    const p1 = flat(phase(skill, 1));
    assert.match(p1, /A named file that is missing is an open question in the report, never a guess/);
  });

  it('Phase 7 lists images per issue, unassigned with reason, non-embeddable with PNG request, missing files, addendum note', () => {
    const p7 = flat(phase(skill, 7));
    assert.match(p7, /per issue the images it shows/);
    assert.match(p7, /unassigned images with a reason/);
    assert.match(p7, /could not be embedded \(format, missing file, other site\) with the request to put a PNG/);
    assert.match(p7, /new images for issues that already exist/);
    assert.match(p7, /a human adds the image there/);
  });

  it('the report template has an image list with embedded issues and a reason for each non-embedded image', () => {
    assert.match(templates, /`<path>`: embedded in #<n>, #<m>/);
    assert.match(templates, /`<path>`: not embedded: <reason, e\.g\. HTML mockup: please add a PNG export; file missing on the base commit; non-goal>/);
  });

  it('breakdown.md covers not embeddable and missing images', () => {
    const b = flat(read(BREAKDOWN));
    assert.match(b, /\*\*Not embeddable:\*\* HTML mockups, PDFs, SVGs, Figma links and images on other sites/);
    assert.match(b, /the report asks for a PNG export/);
    assert.match(b, /\*\*Missing:\*\* a file the concept names that is not on the base commit is an open question/);
  });
});

describe('concept skill: breakdown and templates rules for images (#606)', () => {
  const breakdown = flat(read(BREAKDOWN));
  const templates = read(TEMPLATES);

  it('breakdown.md has the section "Mockups and screenshots" with which/where/how/criteria', () => {
    assert.match(breakdown, /## Mockups and screenshots/);
    for (const key of ['Which images', 'Where', 'How', 'Acceptance criteria', 'Not embeddable', 'Missing']) {
      assert.ok(breakdown.includes(`**${key}:**`), `breakdown.md lacks **${key}:**`);
    }
    assert.match(breakdown, /never create, copy, move or convert images/i);
    assert.match(breakdown, /Symphony downloads only files uploaded to the issue, not repository files/);
  });

  it('an issue with an image gets an acceptance criterion tying the result to the mockup', () => {
    assert.match(breakdown, /an issue with an image has at least one criterion that ties the result to it/);
    assert.match(flat(templates), /- \[ \] <only with an image: the result matches the mockup above/);
  });

  it('epic and issue templates have the section "Mockups and screenshots" with the Markdown image form', () => {
    const sections = templates.match(/^## Mockups and screenshots$/gm) ?? [];
    assert.equal(sections.length, 2, 'epic and sub-issue template each need the section');
    const imgs = templates.match(/!\[<what it shows: screen, viewport, state>\]\(https:\/\/<host>\/<owner>\/<repo>\/blob\/<full commit hash>\/<path>\?raw=true\)/g) ?? [];
    assert.equal(imgs.length, 2);
    assert.match(flat(templates), /Open the file with the Read tool/);
  });
});

describe('concept skill: concepts without images behave as before (#606)', () => {
  it('everything about images is conditional on the concept having images', () => {
    const skill = flat(read(SKILL));
    assert.match(skill, /If the concept has no images, skip everything about mockups and screenshots in the later phases/);
    assert.match(skill, /If the concept has images: per issue the images it shows/);
    assert.match(skill, /if the concept has images, the commit hash for the image links/);
    const templates = flat(read(TEMPLATES));
    assert.match(templates, /Only for issues with images; remove the section otherwise/);
    assert.match(templates, /only there if the plan assigns images to the issue/);
    assert.match(templates, /Only if the concept has images/);
  });

  it('the read-only rules of the skill are unchanged: no Edit, Write, commit or push', () => {
    const skill = flat(read(SKILL));
    assert.match(skill, /You \*\*change nothing\*\*: no Edit, no Write, no commit, no push/);
    assert.match(skill, /Only with `create_sub_issue`, never with git, `gh` or the API/);
  });
});

describe('concept skill: merge with the milestone steps (#642) is consistent (#606)', () => {
  const skill = read(SKILL);

  it('no conflict markers in any of the four files', () => {
    for (const f of [SKILL, BREAKDOWN, TEMPLATES, USAGE]) {
      assert.doesNotMatch(read(f), /^(<{7}|={7}|>{7})( |$)/m, `${f} has conflict markers`);
    }
  });

  it('phases 0 to 7 appear exactly once, in order', () => {
    const found = [...skill.matchAll(/^## Phase (\d+):/gm)].map((m) => Number(m[1]));
    assert.deepEqual(found, [0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('numbered steps in Phases 1, 3, 4 and 6 are consecutive', () => {
    const expected: Record<number, number> = { 1: 5, 3: 4, 4: 4, 6: 6 };
    for (const [n, count] of Object.entries(expected)) {
      const steps = [...phase(skill, Number(n)).matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
      assert.deepEqual(
        steps,
        Array.from({ length: count }, (_, i) => i + 1),
        `Phase ${n} steps`,
      );
    }
  });

  it('Phase 4 keeps the milestone step (step 3) and Phase 5 plan names milestone and image data', () => {
    const p4 = flat(phase(skill, 4));
    assert.match(p4, /3\. Decide the \*\*milestone\*\* once per run/);
    const p5 = flat(phase(skill, 5));
    assert.match(p5, /concept path and state, the milestone, epics with their issues/);
  });

  it('Phase 6 keeps the create_sub_issue calls with parent, blocked_by and the milestone argument on every call', () => {
    const p6 = flat(phase(skill, 6));
    assert.match(p6, /create_sub_issue\(title, body, labels: \["epic", "concept"\]\)/);
    assert.match(p6, /create_sub_issue\(title, body, labels, parent: <number of the epic>, blocked_by: \[<numbers of the blockers>\]\)/);
    assert.match(p6, /pass `milestone: "<title>"` on \*\*every\*\* call, epics and issues alike/);
    assert.match(p6, /`invalid_argument` because the milestone is closed/);
    assert.match(p6, /Stop at the first `limit_reached`/);
    // milestone step comes before the image step, which comes before remembering the numbers
    const iMilestone = p6.indexOf('pass `milestone:');
    const iImages = p6.indexOf('**Show the images.**');
    const iRemember = p6.indexOf('Remember the `number`');
    assert.ok(iMilestone > 0 && iMilestone < iImages && iImages < iRemember);
  });

  it('Phase 7 report names milestone and notes next to the image list', () => {
    const p7 = flat(phase(skill, 7));
    assert.match(p7, /per issue the milestone with its link/);
    assert.match(p7, /closed or conflicting milestones, "no SemVer tag or milestone"/);
    assert.match(p7, /npm run repo-init/);
  });

  it('the plan template keeps the milestone line next to the image table', () => {
    const t = read(TEMPLATES);
    assert.match(t, /\*\*milestone:\*\* <title> \(new\|existing\|off\)/);
    assert.match(t, /\*\*Milestone:\*\* \[<title>\]\(<url>\)/);
  });

  it('internal links to headings in SKILL.md, breakdown.md and templates.md resolve', () => {
    const files: Record<string, string> = {
      'SKILL.md': read(SKILL),
      'breakdown.md': read(BREAKDOWN),
      'templates.md': read(TEMPLATES),
    };
    const anchorsOf: Record<string, Set<string>> = {};
    for (const [name, text] of Object.entries(files)) anchorsOf[name] = anchors(text);
    for (const [name, text] of Object.entries(files)) {
      for (const m of text.matchAll(/\]\(((?:SKILL|breakdown|templates)\.md)?#([^)\s]+)\)/g)) {
        const target = m[1] ?? name;
        assert.ok(anchorsOf[target]?.has(m[2] ?? ""), `${name} links to ${target}#${m[2]}, which has no heading`);
      }
    }
  });

  it('usage.md documents images, milestone and the unchanged two-heading rule', () => {
    const usage = flat(read(USAGE));
    assert.match(usage, /\*\*Mockups and screenshots\*\* that the concept embeds or names \(PNG, JPG, WebP or GIF/);
    assert.match(usage, /\*\*Mockups and screenshots in the issues\.\*\*/);
    assert.match(usage, /blob\/<commit>\/<path>\?raw=true/);
    assert.match(usage, /works in private repositories|also works in private repositories/);
    assert.match(usage, /HTML mockups, PDFs, SVGs, Figma links and images on other sites/);
    assert.match(usage, /An addendum embeds new images only in the issues it creates/);
    assert.match(usage, /milestone=<auto\|off\|<title>>/);
  });
});
