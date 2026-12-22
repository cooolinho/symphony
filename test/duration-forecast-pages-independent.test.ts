import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueDetail, issueRow } from './helpers/page-fixtures.ts';

// Duration forecast (#682), UI and docs side, written from the acceptance criteria: the tasks cards, the issue page and
// the overview show the forecast (with and without a time), backlog rows show nothing, docs/usage.md documents it.
// The renderPage clock is frozen at 2026-10-30T12:00:00Z; assertions use German keywords, never a clock time.

type Obj = Record<string, any>;
const AGENT_URL = 'http://127.0.0.1/issue?id=acme%2Fapp%231';

const basis = (over: Obj = {}): Obj => ({ tier: 'complexity_type', issues: 12, complexity: 'M', type: 'feature', from_state: 'In progress', ...over });

/** A forecast with a time: ends in 1 h 20 min, usual 50 min to 2 h 10 min. */
const withEta = (over: Obj = {}): Obj => ({
  eta: '2026-10-30T13:20:00.000Z',
  start_at: null,
  remaining_seconds: 4800,
  overdue: false,
  usual_seconds: 5400,
  range: { p25_seconds: 3000, p75_seconds: 7800 },
  basis: basis(),
  reason: null,
  ...over,
});

const noData = (reason = 'insufficient_data'): Obj => ({
  eta: null, start_at: null, remaining_seconds: null, overdue: false, usual_seconds: null, range: null, basis: null, reason,
});

const overdue = (): Obj => withEta({ eta: null, remaining_seconds: 0, overdue: true });

const total = (over: Obj = {}): Obj => ({
  generated_at: '2026-10-30T11:59:00.000Z',
  eta: '2026-10-30T15:00:00.000Z',
  remaining_seconds: 10800,
  issues: 3,
  overdue: 0,
  without: {},
  ...over,
});

const row = (n: number, over: Obj = {}): Obj => issueRow({ issue_id: String(n), issue_identifier: `acme/app#${n}`, title: `Issue ${n}`, ...over });
const next = (n: number, over: Obj = {}): Obj => row(n, { section: 'next', status: 'queued', running: null, position: n, reason: { code: 'no_free_slot', text: 'x' }, ...over });

const text = (n: { textContent: string }): string => n.textContent;

describe('tasks page: duration forecast per card', () => {
  it('shows an estimated end time on cards in Läuft and in Als Nächstes (ca. and ≈ mark it as an estimate)', () => {
    const state = dashboardState({
      issues: [row(1, { duration_forecast: withEta() }), next(2, { duration_forecast: withEta({ start_at: '2026-10-30T13:20:00.000Z', eta: '2026-10-30T14:20:00.000Z', remaining_seconds: 8400 }) })],
    });
    const page = renderPage(TASKS_HTML, state);
    const running = text(page.query('#col-running .task-card')[0]!);
    const queued = text(page.query('#col-next .task-card')[0]!);
    for (const card of [running, queued]) {
      assert.match(card, /fertig ca\./, card);
      assert.match(card, /≈/, card);
    }
    assert.match(running, /1 h 20 min/);
    assert.match(queued, /2 h 20 min/);
  });

  it('says "keine Prognose (zu wenig Vergleichsdaten)" for a card without a time because of too little data', () => {
    const state = dashboardState({ issues: [row(1, { duration_forecast: noData('insufficient_data') }), next(2, { duration_forecast: noData('insufficient_data') })] });
    const page = renderPage(TASKS_HTML, state);
    for (const col of ['running', 'next']) {
      const card = text(page.query(`#col-${col} .task-card`)[0]!);
      assert.match(card, /keine Prognose \(zu wenig Vergleichsdaten\)/, col);
      assert.doesNotMatch(card, /fertig ca\./, col);
    }
  });

  it('shows "länger als üblich" instead of a time for a running issue past its usual duration', () => {
    const page = renderPage(TASKS_HTML, dashboardState({ issues: [row(1, { duration_forecast: overdue() })] }));
    const card = text(page.query('#col-running .task-card')[0]!);
    assert.match(card, /länger als üblich/);
    assert.doesNotMatch(card, /fertig ca\./);
    assert.doesNotMatch(card, /-\d+ min|noch ≈ -/, 'a rest is never negative');
  });

  it('shows no forecast text on a card without duration_forecast (null or absent)', () => {
    const state = dashboardState({ issues: [row(1, { duration_forecast: null }), next(2)] });
    const page = renderPage(TASKS_HTML, state);
    for (const col of ['running', 'next']) {
      const card = text(page.query(`#col-${col} .task-card`)[0]!);
      assert.doesNotMatch(card, /fertig ca\.|Prognose|länger als üblich/, col);
    }
  });

  it('renders every card of a mixed board and still renders the other columns', () => {
    const state = dashboardState({
      issues: [
        row(1, { duration_forecast: withEta() }),
        next(2, { duration_forecast: withEta() }),
        next(3, { duration_forecast: noData() }),
        row(4, { section: 'paused', status: 'paused', running: null, paused: { source: 'operator' }, reason: { code: 'paused', text: 'x' }, duration_forecast: noData('paused') }),
      ],
    });
    const page = renderPage(TASKS_HTML, state);
    assert.equal(page.query('#col-running .task-card').length, 1);
    assert.equal(page.query('#col-next .task-card').length, 2);
    assert.equal(page.query('#col-paused .task-card').length, 1);
  });
});

describe('issue page: duration forecast with its basis', () => {
  it('shows the forecast row, the end time and the basis (issues, complexity, type, usual range)', () => {
    const page = renderPage(AGENT_HTML, { detail: issueDetail({ duration_forecast: withEta() }) }, { url: AGENT_URL });
    const body = page.root.textContent;
    assert.match(body, /Prognose/);
    assert.match(body, /fertig ca\./);
    assert.match(body, /Grundlage/);
    assert.match(body, /aus 12 Issues mit Complexity M und Typ feature/);
    assert.match(body, /üblich 50 min – 2 h 10 min/);
  });

  it('names the fallback tier: complexity only, and all issues', () => {
    const complexity = renderPage(AGENT_HTML, { detail: issueDetail({ duration_forecast: withEta({ basis: basis({ tier: 'complexity', issues: 7, type: null }) }) }) }, { url: AGENT_URL }).root.textContent;
    assert.match(complexity, /aus 7 Issues mit Complexity M/);
    assert.doesNotMatch(complexity, /aus 7 Issues mit Complexity M und Typ/);
    const all = renderPage(AGENT_HTML, { detail: issueDetail({ duration_forecast: withEta({ basis: basis({ tier: 'all', issues: 9, complexity: null, type: null }) }) }) }, { url: AGENT_URL }).root.textContent;
    assert.match(all, /aus 9 [^,]*Issues/);
    assert.doesNotMatch(all, /aus 9 [^,]*Complexity/);
  });

  it('says "keine Prognose (zu wenig Vergleichsdaten)" without enough comparison issues', () => {
    const page = renderPage(AGENT_HTML, { detail: issueDetail({ duration_forecast: noData() }) }, { url: AGENT_URL });
    assert.match(page.root.textContent, /keine Prognose \(zu wenig Vergleichsdaten\)/);
    assert.doesNotMatch(page.root.textContent, /fertig ca\./);
  });

  it('shows "länger als üblich" with the usual range for an overdue issue', () => {
    const page = renderPage(AGENT_HTML, { detail: issueDetail({ duration_forecast: overdue() }) }, { url: AGENT_URL });
    assert.match(page.root.textContent, /länger als üblich/);
    assert.match(page.root.textContent, /üblich 50 min – 2 h 10 min/);
  });

  it('shows no forecast for an issue without duration_forecast', () => {
    for (const detail of [issueDetail({ duration_forecast: null }), issueDetail()]) {
      const page = renderPage(AGENT_HTML, { detail }, { url: AGENT_URL });
      assert.doesNotMatch(page.root.textContent, /fertig ca\.|keine Prognose|länger als üblich|Grundlage/);
    }
  });
});

describe('overview: total duration forecast', () => {
  it('shows "Alles Offene fertig ca. …" with the total', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ duration_forecast: total() }));
    assert.match(page.root.textContent, /Alles Offene fertig ca\./);
  });

  it('names the issues left out: "ohne 2 pausierte Issues"', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ duration_forecast: total({ without: { paused: 2 } }) }));
    assert.match(page.root.textContent, /Alles Offene fertig ca\./);
    assert.match(page.root.textContent, /ohne 2 pausierte Issues/);
  });

  it('shows no total when nothing is left to forecast (no end time) or the state has no forecast', () => {
    const empty = renderPage(DASHBOARD_HTML, dashboardState({ duration_forecast: total({ eta: null, remaining_seconds: null, issues: 0 }) }));
    assert.doesNotMatch(empty.root.textContent, /Alles Offene fertig ca\./);
    const missing = renderPage(DASHBOARD_HTML, dashboardState());
    assert.doesNotMatch(missing.root.textContent, /Alles Offene fertig ca\./);
    const nulled = renderPage(DASHBOARD_HTML, dashboardState({ duration_forecast: null }));
    assert.doesNotMatch(nulled.root.textContent, /Alles Offene fertig ca\./);
  });

  it('does not show "ohne N …" when nothing was left out', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ duration_forecast: total({ without: {} }) }));
    assert.doesNotMatch(page.root.textContent, /ohne \d+ /);
  });
});

describe('docs/usage.md: Dauer-Prognose', () => {
  const usage = fs.readFileSync(path.join(import.meta.dirname, '..', 'docs', 'usage.md'), 'utf8');

  it('has a section heading for the Dauer-Prognose', () => {
    assert.match(usage, /^#{2,4} .*Dauer-Prognose/m);
  });

  it('lists duration_forecast in the API table (state and issue routes)', () => {
    const rows = usage.split('\n').filter((line) => line.startsWith('|') && line.includes('duration_forecast'));
    assert.ok(rows.length >= 1, 'an API table row names duration_forecast');
    assert.ok(rows.some((r) => r.includes('/api/v1/state')), 'the /api/v1/state row mentions it');
  });

  it('keeps the budget forecast section apart from the duration forecast (budget row does not mention it)', () => {
    const budgetRow = usage.split('\n').find((line) => line.startsWith('| `GET /api/v1/budget` '));
    assert.ok(budgetRow, 'the budget row exists');
    assert.doesNotMatch(budgetRow, /duration_forecast/);
  });
});
