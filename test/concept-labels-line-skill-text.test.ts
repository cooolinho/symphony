import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parseLabelsLine } from '../src/workflow/labels-line.ts';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flat = (text: string): string => text.replace(/\s+/g, ' ');

/** The first ```markdown block below a "## <heading>" of the templates, without its fence. */
function templateBody(templates: string, heading: string): string {
  const start = templates.indexOf(`## ${heading}\n`);
  assert.ok(start >= 0, `heading ${heading} missing`);
  const open = templates.indexOf('```markdown\n', start);
  const close = templates.indexOf('\n```', open + 12);
  return templates.slice(open + '```markdown\n'.length, close);
}

function phase(skill: string, n: number): string {
  const start = skill.indexOf(`## Phase ${n}:`);
  assert.ok(start >= 0, `Phase ${n} heading missing`);
  const next = skill.indexOf(`## Phase ${n + 1}:`, start);
  return skill.slice(start, next < 0 ? undefined : next);
}

describe('concept skill: the Labels: line (#684)', () => {
  const templates = read('.claude/skills/concept/templates.md');
  const skill = read('.claude/skills/concept/SKILL.md');

  it('the epic template ends with a Labels: line Symphony parses as epic, concept', () => {
    const body = templateBody(templates, 'Epic');
    assert.match(body, /\n\nLabels: `epic`, `concept`$/);
    assert.deepEqual(parseLabelsLine(body), ['epic', 'concept']);
  });

  it('the sub-issue template ends with a Labels: line with concept, category, effort, model and manual-merge', () => {
    const body = templateBody(templates, 'Sub-issue');
    const last = body.split('\n').at(-1) ?? '';
    assert.match(last, /^Labels: /);
    const names = parseLabelsLine(body);
    assert.equal(names[0], 'concept');
    assert.ok(names.includes('<category>'));
    assert.ok(names.some((name) => name.startsWith('Effort: ')));
    assert.ok(names.some((name) => name.startsWith('Model: ')));
    assert.ok(names.includes('manual-merge'));
  });

  it('the templates state the format rules: exactly the labels argument, drop what does not apply, keep missing names', () => {
    const text = flat(templates);
    assert.match(text, /names exactly the labels you pass in the `labels` argument/);
    assert.match(text, /Drop the names that do not apply/);
    assert.match(text, /Keep a name in the line even if the repository lacks the label/);
    assert.match(text, /never creates one itself/);
  });

  it('Phase 4 and Phase 6 put the labels into the line; a name of unknown_labels stays and the report keeps unknown_labels', () => {
    assert.match(flat(phase(skill, 4)), /`Labels:` line/);
    const p6 = flat(phase(skill, 6));
    assert.match(p6, /Labels: `epic`, `concept`/);
    assert.match(p6, /names exactly the labels of the `labels` argument/);
    assert.match(p6, /`unknown_labels` \(label missing in the repository, the issue was created without it; the name stays in the `Labels:` line/);
    assert.match(flat(phase(skill, 7)), /`unknown_labels`/);
  });

  it('breakdown.md points to the line', () => {
    assert.match(flat(read('.claude/skills/concept/breakdown.md')), /`Labels:` line at its end \(\[templates\.md\]/);
  });
});
