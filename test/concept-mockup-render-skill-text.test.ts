import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flat = (text: string): string => text.replace(/\s+/g, ' ');

function phase(skill: string, n: number): string {
  const start = skill.indexOf(`## Phase ${n}:`);
  assert.ok(start >= 0, `Phase ${n} heading missing`);
  const next = skill.indexOf(`## Phase ${n + 1}:`, start);
  return flat(skill.slice(start, next < 0 ? undefined : next));
}

const skill = read('.claude/skills/concept/SKILL.md');
const templates = flat(read('.claude/skills/concept/templates.md'));
const breakdown = flat(read('.claude/skills/concept/breakdown.md'));

describe('concept skill: HTML mockups rendered as PNG (#685)', () => {
  it('HTML with a PNG of the same name next to it: that image is embedded, nothing is rendered', () => {
    const p1 = phase(skill, 1);
    assert.match(p1, /An image with the same name next to it \(`checkout\.html` and `checkout\.png`, `\.jpg`, `\.jpeg` or `\.webp`\) wins: embed that image like any other, it is not rendered/);
    assert.match(p1, /`existing`: the image next to it, on the concept's commit/);
    assert.match(breakdown, /An image next to the HTML file wins and is not rendered/);
  });

  it('HTML without a PNG: one tool call, Read of local_path, link with the commit of the image', () => {
    const p1 = phase(skill, 1);
    assert.match(p1, /call `publish_mockup_images\(concept_dir: <folder of the concept>, paths: \[<all HTML mockups>\]\)` once/);
    assert.match(p1, /\*\*open `local_path` with the Read tool\*\*/);
    assert.match(p1, /use `commit` instead of the concept's commit hash for its link/);
    const p6 = phase(skill, 6);
    assert.match(p6, /A rendered image takes the `commit` from `publish_mockup_images` as its hash and the PNG `path`/);
    assert.match(templates, /A rendered image takes the `commit` that `publish_mockup_images` returned for it instead of the concept's hash/);
  });

  it('a mockup that fails stays text and appears in the report with the reason from the tool', () => {
    const p1 = phase(skill, 1);
    assert.match(p1, /`failed`: the mockup stays text, as above, and the report names it with the `reason`/);
    assert.match(phase(skill, 7), /an HTML mockup that could not be rendered is listed as `not rendered: <reason from the tool>`/);
    assert.match(templates, /- `<file>\.html`: not rendered: <reason from the tool, e\.g\. timeout: …>/);
    assert.match(templates, /\| `<file>\.html` \| <…> \| not rendered: <reason from the tool> \|/);
  });

  it('plan, issue and report mark rendered images "rendered from" / „gerendert aus"', () => {
    assert.match(templates, /\| `<path>\.png` \(rendered from `<file>\.html`, commit `<commit>`\) \|/);
    assert.match(templates, /- `<path>\.png`: rendered from `<file>\.html`, embedded in #<n>/);
    assert.match(templates, /`<path>\.png` – rendered from `<file>\.html` \(<concept section>\)/);
    assert.match(templates, /„gerendert aus `<datei>\.html`“/);
    assert.match(phase(skill, 7), /Rendered images are marked "rendered from `<file>\.html`" \(German: „gerendert aus `<datei>\.html`“\)/);
  });

  it('the report calls merge: true and names the pull request of the images', () => {
    const p7 = phase(skill, 7);
    assert.match(p7, /call `publish_mockup_images\(merge: true\)` before the report/);
    assert.match(templates, /\*\*Mockup images pull request:\*\* #<n> \(<merged \| open: note from the tool>\)/);
  });

  it('without the tool HTML mockups stay text, and the analyst still writes nothing itself', () => {
    const p1 = phase(skill, 1);
    assert.match(p1, /Without the tool, HTML mockups stay text, as above/);
    assert.match(p1, /\*\*HTML mockups\*\* \(`\.html`, `\.htm`\) are rendered to PNG when `publish_mockup_images` is among your tools/);
    assert.match(flat(skill), /you call the tool and never write, copy or commit an image yourself/);
    assert.match(flat(skill), /You \*\*change nothing\*\*: no Edit, no Write, no commit, no push/);
  });
});

describe('docs: commit target of the mockup images (#685)', () => {
  const adapter = flat(read('docs/adapters/github-project.md'));

  it('justifies the pull request and the commit SHA: durable link, no direct push to base, no waiting on a human', () => {
    assert.match(adapter, /## Mockup images/);
    assert.match(adapter, /\*\*Why a pull request, and why the commit SHA\.\*\*/);
    assert.match(adapter, /`refs\/pull\/<n>\/head` for good, so the link works before the merge, after a squash merge and after the branch is deleted/);
    assert.match(adapter, /Nothing is pushed to the base branch directly/);
    assert.match(adapter, /no step waits for a human/);
    assert.match(adapter, /`symphony\/concept-images-<issue>`/);
  });

  it('documents the switch, the role key, the tool and the limits', () => {
    assert.match(read('docs/environment.md'), /\| `SYMPHONY_MOCKUPS_ENABLED` \| `false` \|/);
    assert.match(read('docs/configuration.md'), /\| `publishes_mockups` \| `false` \|/);
    assert.match(adapter, /\| `publish_mockup_images` \| `concept_dir`, `paths` \(at most 50\), `merge` \| yes \|/);
    const usage = flat(read('docs/usage.md'));
    assert.match(usage, /\*\*HTML mockups as images\.\*\*/);
    assert.match(usage, /1440 px wide/);
    assert.match(usage, /at most 20 mockups, 20 s each and 150 s in all/);
  });
});
