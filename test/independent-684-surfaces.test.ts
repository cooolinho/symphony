import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueDetail, issueRow } from './helpers/page-fixtures.ts';

// Independent tests for #684: the hint "Labels fehlen im Repository: …" on the task card and the issue page, the
// `Labels:` line in the /concept skill templates, and the documentation in docs/usage.md.

type Obj = Record<string, any>;
const HINT = 'Labels fehlen im Repository: ';
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

const row = (n: number, over: Obj = {}): Obj => issueRow({ issue_id: String(n), issue_identifier: `acme/app#${n}`, title: `Titel ${n}`, ...over });
const queued = (n: number, over: Obj = {}): Obj => row(n, { section: 'next', status: 'queued', position: 1, running: null, stages: [], reason: { code: 'ready', text: 'ready' }, ...over });
const blockedRow = (n: number, over: Obj = {}): Obj => ({ issue_id: String(n), issue_identifier: `acme/app#${n}`, title: `Blockiert ${n}`, repo: 'acme/app', state: 'Todo', reason: 'x', reason_code: 'blocked', blocked_by: [], ...over });

async function tasks(over: Obj) {
  const state = dashboardState(over);
  const p = renderPage(TASKS_HTML, state, { fetch: (url: string) => (url.includes('/history/') ? { entries: [] } : state) });
  await settle();
  p.render(state);
  return p;
}

function issuePage(missing?: unknown) {
  const base = issueDetail();
  const issue = { ...base.issue, ...(missing === undefined ? {} : { missing_labels: missing }) };
  return renderPage(AGENT_HTML, { detail: { ...base, issue } }, { url: 'http://127.0.0.1/issue?id=acme%2Fapp%231' });
}

describe('missing labels hint on the task card (#684)', () => {
  it('names the labels missing in the repository on a running card', async () => {
    const p = await tasks({ issues: [row(1, { missing_labels: ['Type: feature', 'Effort: high'] })] });
    const column = p.$('col-running').textContent;
    assert.ok(column.includes(`${HINT}Type: feature`), column);
    assert.ok(column.indexOf('Type: feature') < column.indexOf('Effort: high'), 'names appear in the given order');
  });

  it('names the labels on a card of the next column', async () => {
    const p = await tasks({ issues: [queued(7, { missing_labels: ['Model: opus'] })] });
    assert.ok(p.$('col-next').textContent.includes(`${HINT}Model: opus`), p.$('col-next').textContent);
  });

  it('names the labels on a blocked card (blocked[] of the state)', async () => {
    const p = await tasks({ blocked: [blockedRow(20, { missing_labels: ['concept', 'epic'] })] });
    const column = p.$('col-blocked').textContent;
    assert.ok(column.includes(`${HINT}concept`), column);
    assert.ok(column.includes('epic'));
  });

  it('shows no hint without the field or with an empty list, on any column', async () => {
    const without = await tasks({ issues: [row(1), queued(7)], blocked: [blockedRow(20)] });
    assert.equal(without.root.textContent.includes('Labels fehlen im Repository'), false);
    const empty = await tasks({ issues: [row(1, { missing_labels: [] }), queued(7, { missing_labels: [] })], blocked: [blockedRow(20, { missing_labels: [] })] });
    assert.equal(empty.root.textContent.includes('Labels fehlen im Repository'), false);
  });

  it('shows the hint only on the card whose issue lacks labels', async () => {
    const p = await tasks({ issues: [row(1), queued(7, { missing_labels: ['ghost'] })] });
    assert.equal(p.$('col-running').textContent.includes('Labels fehlen im Repository'), false);
    assert.ok(p.$('col-next').textContent.includes(`${HINT}ghost`));
  });

  it('inserts the names as text, not as markup', async () => {
    const p = await tasks({ issues: [row(1, { missing_labels: ['<img src=x onerror=alert(1)>'] })] });
    const column = p.$('col-running');
    assert.ok(column.textContent.includes(`${HINT}<img src=x onerror=alert(1)>`), column.textContent);
    assert.equal(p.query('#col-running img').length, 0);
  });

  it('only displays: the card stays in its column with the same cards, whether or not labels are missing', async () => {
    const plain = await tasks({ issues: [row(1), queued(7)], blocked: [blockedRow(20)] });
    const flagged = await tasks({ issues: [row(1, { missing_labels: ['a'] }), queued(7, { missing_labels: ['b'] })], blocked: [blockedRow(20, { missing_labels: ['c'] })] });
    for (const key of ['running', 'next', 'blocked']) {
      assert.equal(flagged.query(`#col-${key} .task-card`).length, plain.query(`#col-${key} .task-card`).length, key);
      assert.equal(flagged.query(`#col-${key} .task-card`).length, 1, key);
    }
    const buttons = (p: typeof plain) => p.query('#col-next button').filter((b) => b.disabled).length;
    assert.equal(buttons(flagged), buttons(plain), 'no control is disabled by the hint');
  });

  it('ships the hint text and the field name in the served page', () => {
    assert.ok(TASKS_HTML.includes('Labels fehlen im Repository'));
    assert.ok(TASKS_HTML.includes('missing_labels'));
  });
});

describe('missing labels hint on the issue page (#684)', () => {
  it('names the labels missing in the repository', () => {
    const p = issuePage(['Type: feature', 'Effort: high']);
    const text = p.root.textContent;
    assert.ok(text.includes(`${HINT}Type: feature`), 'hint with the first name');
    assert.ok(text.indexOf('Type: feature') < text.indexOf('Effort: high'));
  });

  it('shows no hint without the field or with an empty list', () => {
    assert.equal(issuePage().root.textContent.includes('Labels fehlen im Repository'), false);
    assert.equal(issuePage([]).root.textContent.includes('Labels fehlen im Repository'), false);
  });

  it('inserts the names as text, not as markup', () => {
    const p = issuePage(['<b id="evil">x</b>']);
    assert.ok(p.root.textContent.includes(`${HINT}<b id="evil">x</b>`));
    assert.equal(p.query('#evil').length, 0);
  });

  it('does not stop the page from rendering the issue', () => {
    const p = issuePage(['ghost']);
    assert.ok(p.$('hero-title').textContent.includes('Issue one'));
  });

  it('ships the hint text and the field name in the served page', () => {
    assert.ok(AGENT_HTML.includes('Labels fehlen im Repository'));
    assert.ok(AGENT_HTML.includes('missing_labels'));
  });
});

describe('concept skill: the Labels: line (#684)', () => {
  const templates = read('.claude/skills/concept/templates.md');
  // The first fenced markdown block after the heading and before the next one (the blocks contain "## " lines themselves).
  const block = (heading: string, next: string): string => {
    const start = templates.indexOf(`\n## ${heading}\n`);
    const end = templates.indexOf(`\n## ${next}\n`);
    assert.ok(start >= 0 && end > start, `templates.md has the sections "${heading}" and "${next}"`);
    const open = templates.indexOf('```markdown\n', start);
    assert.ok(open > start && open < end, `the "${heading}" section has a markdown template block`);
    const close = templates.indexOf('\n```', open + 12);
    assert.ok(close > open, 'the template block is closed');
    return templates.slice(open + 12, close);
  };
  const NEXT: Record<string, string> = { Epic: 'Sub-issue', 'Sub-issue': 'Concept Plan' };

  for (const heading of ['Epic', 'Sub-issue']) {
    it(`the ${heading} template ends with a Labels: line at the start of a line`, () => {
      const lines = block(heading, NEXT[heading]!).split('\n');
      const index = lines.findIndex((l) => /^Labels: `[^`]+`/.test(l));
      assert.ok(index >= 0, 'a line starting with Labels: and a backticked name');
      assert.equal(lines.filter((l) => l.startsWith('Labels:')).length, 1, 'exactly one Labels: line');
      assert.equal(lines.slice(index + 1).filter((l) => l.trim() !== '').length, 0, 'nothing follows the Labels: line');
      assert.equal(lines[index - 1], '', 'a blank line precedes it');
    });
  }

  it('the Epic template names epic and concept, the Sub-issue template names concept and the category', () => {
    const epic = block('Epic', 'Sub-issue').split('\n').find((l) => l.startsWith('Labels:')) ?? '';
    assert.match(epic, /`epic`/);
    assert.match(epic, /`concept`/);
    const sub = block('Sub-issue', 'Concept Plan').split('\n').find((l) => l.startsWith('Labels:')) ?? '';
    assert.match(sub, /`concept`/);
    assert.match(sub, /categor/i);
  });

  it('SKILL.md and breakdown.md mention the Labels: line', () => {
    assert.ok(read('.claude/skills/concept/SKILL.md').includes('Labels:'));
    assert.ok(read('.claude/skills/concept/breakdown.md').includes('Labels:'));
  });

  it('SKILL.md tells to write the line in Phase 6 when creating epics and issues', () => {
    const skill = read('.claude/skills/concept/SKILL.md');
    const phase6 = skill.slice(skill.indexOf('## Phase 6'), skill.indexOf('## Phase 7'));
    assert.ok(phase6.includes('Labels:'), 'Phase 6 mentions the Labels: line');
  });

  it('the report still names skipped labels', () => {
    const skill = read('.claude/skills/concept/SKILL.md');
    assert.ok(skill.includes('unknown_labels'));
    const phase7 = skill.slice(skill.indexOf('## Phase 7'));
    assert.ok(phase7.includes('unknown_labels'), 'the report phase still lists unknown_labels');
    assert.ok(templates.includes('unknown_labels'), 'the report template still lists unknown_labels');
  });
});

describe('docs/usage.md: Concept to Backlog (#684)', () => {
  const usage = read('docs/usage.md');
  const start = usage.indexOf('## Concept to Backlog');
  assert.ok(start >= 0, 'the section exists');
  const rest = usage.slice(start + 3);
  const next = rest.search(/\n## /);
  const section = next < 0 ? rest : rest.slice(0, next);

  it('describes the Labels: line', () => {
    assert.match(section, /`Labels:` line/);
  });

  it('describes that Symphony adds the missing labels once they exist in the repository', () => {
    assert.match(section, /\badds?\b[^.]*label/i);
    assert.match(section, /(once|as soon as|when)[^.]*(exists?|created|available)/i);
  });

  it('says that Symphony never creates a label and never removes one', () => {
    assert.match(section, /never creates/i);
    assert.match(section, /never removes/i);
  });

  it('describes how to take a label off for good (remove it from the issue; it is not added again)', () => {
    assert.match(section, /remov\w+[^.]*(label|issue)/i);
    assert.match(section, /never adds? it again|not (be )?added again|never (re-?)?adds?/i);
  });

  it('mentions the hint about labels missing in the repository', () => {
    assert.ok(section.includes('Labels fehlen im Repository'));
  });
});
