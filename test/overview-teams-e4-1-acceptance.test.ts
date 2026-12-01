import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { TEAMS_CSS, TEAMS_JS } from '../src/http/overview-teams.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { FakeElement, scriptContext, run } from './helpers/fake-dom.ts';

// E4-1 (#629): third head line "model · phase", whole row is a link, empty state with slots and queue.

const NOW = 2_000_000;
const stages = () => [
  { id: 'developer', label: 'developer', kind: 'agent', columns: ['In progress'], status: 'active', sessions: [], verdict: null, round: 1 },
];
const running = (over: Record<string, unknown> = {}) => ({
  role: 'developer', session_id: 's1', last_event: 'tool_use', last_message: 'Editing', seconds_running: 10,
  context: { tokens: 1, window: 2, percent: 10, compacts: 0 }, subagents: { running: [], finished: [] }, ...over,
});
const issue = (n: number, run_: unknown) => ({
  issue_id: 'id' + n, issue_identifier: 'acme/app#' + n, title: 'T' + n, repo: 'acme/app', state: 'In progress',
  section: run_ ? 'running' : 'next', stages: stages(), running: run_,
});
const setup = () => {
  const ctx = scriptContext(BASE_JS, TEAMS_JS);
  const host: FakeElement = run(ctx, 'document.createElement("div")');
  ctx.host = host;
  return { host, render: (state: unknown, now = NOW) => { ctx.state = state; ctx.now = now; return run(ctx, 'renderTeams(host, state, now)'); } };
};
const rule = (sel: string) => {
  const m = new RegExp(sel.replace(/[.\\^$*+?()[\]{}|]/g, '\\$&') + '\\s*\\{([^}]*)\\}').exec(TEAMS_CSS);
  assert.ok(m, 'CSS rule ' + sel);
  return m[1]!;
};
const EMPTY = (n: number | string, q: number | string) => `Kein Team spielt gerade · ${n} Slots belegt · ${q} in der Queue`;

describe('E4-1 Teams live: third head line model · phase', () => {
  it('shows "<model> · <phase>" from running.model and running.phase, in the head after title and meta', () => {
    const { host, render } = setup();
    render({ issues: [issue(1, running({ model: 'opus', phase: 'StreamingTurn' }))] });
    const row = host.byClass('team-row')[0]!;
    const lines = row.byClass('team-model');
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.textContent, 'opus · StreamingTurn');
    const head = row.byClass('team-head')[0]!;
    assert.ok(head.contains(lines[0]!));
    const kids = head.childNodes;
    assert.ok(kids.indexOf(lines[0]!) > kids.indexOf(head.byClass('team-line')[0]!));
    assert.ok(kids.indexOf(lines[0]!) > kids.indexOf(head.byClass('team-meta')[0]!));
  });

  it('puts one line on every row, each with its own values', () => {
    const { host, render } = setup();
    render({ issues: [
      issue(1, running({ model: 'opus', phase: 'ToolUse' })),
      issue(2, running({ model: 'sonnet', phase: 'Init' })),
      issue(3, running({ model: 'haiku', phase: 'Done' })),
    ] });
    assert.deepEqual(host.byClass('team-row').map((r) => r.byClass('team-model')[0]!.textContent),
      ['opus · ToolUse', 'sonnet · Init', 'haiku · Done']);
  });

  it('uses "—" for a missing model, a missing phase, or both (undefined, null, empty string)', () => {
    const { host, render } = setup();
    render({ issues: [
      issue(1, running({ phase: 'ToolUse' })),
      issue(2, running({ model: 'opus', phase: null })),
      issue(3, running({ model: '', phase: '' })),
      issue(4, running()),
      issue(5, running({ model: null, phase: undefined })),
    ] });
    assert.deepEqual(host.byClass('team-model').map((n) => n.textContent),
      ['— · ToolUse', 'opus · —', '— · —', '— · —', '— · —']);
  });

  it('carries the full text in the title attribute, also for the fallback', () => {
    const { host, render } = setup();
    const long = 'claude-opus-5-5-with-a-very-long-model-name-that-would-be-cut';
    render({ issues: [issue(1, running({ model: long, phase: 'StreamingTurn' })), issue(2, running())] });
    const [a, b] = host.byClass('team-model');
    assert.equal(a!.getAttribute('title'), long + ' · StreamingTurn');
    assert.equal(a!.textContent, long + ' · StreamingTurn');
    assert.equal(b!.getAttribute('title'), '— · —');
  });

  it('styles the line monospace with ellipsis truncation', () => {
    const css = rule('.team-model');
    assert.match(css, /var\(--mono\)/);
    assert.match(css, /white-space:\s*nowrap/);
    assert.match(css, /overflow:\s*hidden/);
    assert.match(css, /text-overflow:\s*ellipsis/);
  });

  it('updates the line when model or phase change between polls', () => {
    const { host, render } = setup();
    render({ issues: [issue(1, running({ model: 'opus', phase: 'Init' }))] });
    assert.equal(host.byClass('team-model')[0]!.textContent, 'opus · Init');
    render({ issues: [issue(1, running({ model: 'opus', phase: 'ToolUse' }))] }, NOW + 1000);
    assert.equal(host.byClass('team-model')[0]!.textContent, 'opus · ToolUse');
    assert.equal(host.byClass('team-model')[0]!.getAttribute('title'), 'opus · ToolUse');
    render({ issues: [issue(1, running({ model: 'sonnet', phase: 'ToolUse' }))] }, NOW + 2000);
    assert.equal(host.byClass('team-model')[0]!.textContent, 'sonnet · ToolUse');
    render({ issues: [issue(1, running({ phase: 'ToolUse' }))] }, NOW + 3000);
    assert.equal(host.byClass('team-model')[0]!.textContent, '— · ToolUse');
  });

  it('a change of model or phase alone triggers a re-render, an unchanged poll does not', () => {
    const { host, render } = setup();
    let calls = 0;
    const orig = host.replaceChildren.bind(host);
    host.replaceChildren = (...n) => { calls++; orig(...n); };
    const s = (model: string, phase: string) => ({ issues: [issue(1, running({ model, phase }))] });
    render(s('opus', 'Init'));
    assert.equal(calls, 1);
    render(s('opus', 'Init'), NOW + 1000);
    assert.equal(calls, 1);
    render(s('opus', 'ToolUse'), NOW + 2000);
    assert.equal(calls, 2);
    render(s('sonnet', 'ToolUse'), NOW + 3000);
    assert.equal(calls, 3);
    assert.equal(host.byClass('team-model')[0]!.textContent, 'sonnet · ToolUse');
  });
});

describe('E4-1 Teams live: whole row is a link', () => {
  it('each row is an anchor to the team view of its issue, with the model line inside it', () => {
    const { host, render } = setup();
    render({ issues: [issue(7, running({ model: 'opus', phase: 'Init' })), issue(8, running())] });
    const rows = host.byClass('team-row');
    assert.equal(rows.length, 2);
    assert.equal(rows[0]!.tagName, 'a');
    assert.equal(rows[0]!.getAttribute('href'), '/issue?id=' + encodeURIComponent('acme/app#7'));
    assert.equal(rows[1]!.getAttribute('href'), '/issue?id=' + encodeURIComponent('acme/app#8'));
    assert.equal(rows[0]!.byClass('team-model').length, 1);
    assert.equal(host.childNodes.length, 2);
  });

  it('shows a visible keyboard focus and is at least 44 px high', () => {
    assert.match(rule('.team-row:focus-visible'), /outline:\s*[^;]*\d+px/);
    const m = /min-height:\s*(\d+)px/.exec(rule('.team-row'));
    assert.ok(m, 'min-height on .team-row');
    assert.ok(Number(m[1]) >= 44);
    assert.doesNotMatch(rule('.team-row'), /outline:\s*none/);
  });
});

describe('E4-1 Teams live: empty state with slots and queue', () => {
  it('is a single line "Kein Team spielt gerade · n Slots belegt · m in der Queue" from counts', () => {
    const { host, render } = setup();
    assert.equal(render({ issues: [], counts: { running: 2, queued: 4 } }), 0);
    assert.equal(host.textContent, EMPTY(2, 4));
    assert.equal(host.childNodes.length, 1);
    assert.equal(host.byClass('team-row').length, 0);
    assert.equal(host.byClass('team-empty').length, 1);
  });

  it('shows 0 / 0 without counts, with partial counts and with idle issues in the list', () => {
    const { host, render } = setup();
    render({ issues: [] });
    assert.equal(host.textContent, EMPTY(0, 0));
    render({ issues: [], counts: {} });
    assert.equal(host.textContent, EMPTY(0, 0));
    render({ issues: [issue(1, null), issue(2, null)], counts: { running: 0 } });
    assert.equal(host.textContent, EMPTY(0, 0));
    render({ issues: [], counts: { running: 0, queued: 6 } });
    assert.equal(host.textContent, EMPTY(0, 6));
  });

  it('uses the singular for exactly one slot (same wording as the former tasks line)', () => {
    const { host, render } = setup();
    render({ issues: [], counts: { running: 1, queued: 0 } });
    assert.equal(host.textContent, 'Kein Team spielt gerade · 1 Slot belegt · 0 in der Queue');
  });

  it('re-renders when only slots or only queue change, and not when both are unchanged', () => {
    const { host, render } = setup();
    let calls = 0;
    const orig = host.replaceChildren.bind(host);
    host.replaceChildren = (...n) => { calls++; orig(...n); };
    render({ issues: [], counts: { running: 0, queued: 1 } });
    assert.equal(calls, 1);
    render({ issues: [], counts: { running: 0, queued: 1 } });
    assert.equal(calls, 1);
    render({ issues: [], counts: { running: 0, queued: 2 } });
    assert.equal(calls, 2);
    assert.equal(host.textContent, EMPTY(0, 2));
    render({ issues: [], counts: { running: 3, queued: 2 } });
    assert.equal(calls, 3);
    assert.equal(host.textContent, EMPTY(3, 2));
  });

  it('switches between rows and the empty state in both directions', () => {
    const { host, render } = setup();
    render({ issues: [issue(1, running({ model: 'opus', phase: 'Init' }))], counts: { running: 1, queued: 0 } });
    assert.equal(host.byClass('team-row').length, 1);
    assert.ok(!host.textContent.includes('Kein Team spielt gerade'));
    render({ issues: [], counts: { running: 0, queued: 2 } });
    assert.equal(host.textContent, EMPTY(0, 2));
    render({ issues: [issue(1, running({ model: 'opus', phase: 'Init' }))], counts: { running: 1, queued: 2 } });
    assert.equal(host.byClass('team-row').length, 1);
    assert.equal(host.byClass('team-model')[0]!.textContent, 'opus · Init');
  });
});

describe('E4-2 scope: #tasks-line is gone, no new state fields', () => {
  it('drops #tasks-line and #tasks-line-text from the dashboard; the empty state keeps the slot/queue wording', () => {
    assert.ok(!DASHBOARD_HTML.includes('id="tasks-line"'));
    assert.ok(!DASHBOARD_HTML.includes('id="tasks-line-text"'));
    assert.ok(DASHBOARD_HTML.includes("' in der Queue'"));
    assert.ok(DASHBOARD_HTML.includes('id="teams-section"'));
  });

  it('the page script still compiles and calls renderTeams with the full state', () => {
    const m = /<script>([\s\S]*)<\/script>/.exec(DASHBOARD_HTML);
    assert.ok(m);
    assert.doesNotThrow(() => new vm.Script(m[1]!));
    assert.ok(DASHBOARD_HTML.includes("renderTeams($('teams'), state, Date.now())"));
  });

  it('model and phase come from fields the state already provides per running issue', () => {
    const src = readFileSync(new URL('../src/orchestrator/orchestrator.ts', import.meta.url), 'utf8');
    assert.match(src, /phase: entry\.phase,/);
    assert.match(src, /model: primaryModelOf\(entry\.modelUsage\) \?\? entry\.model,/);
    for (const f of ['running.model', 'running.phase', 'counts.running', 'counts.queued']) assert.ok(TEAMS_JS.includes(f.split('.')[1]!), f);
  });
});
