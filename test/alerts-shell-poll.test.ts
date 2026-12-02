import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { BRAIN_HTML } from '../src/http/brain-page.ts';
import { CHANGES_HTML } from '../src/http/changes-page.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { LOGS_HTML } from '../src/http/logs-page.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueRow } from './helpers/page-fixtures.ts';

// E7-3 (#635): the shell fills the bell on every page but the overview, one 30 s cycle: budget, state, brain.

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const budget = { five_hour: { window: 'five_hour', used_tokens: 1, burn_rate_per_min: 0, resets_at: null, forecast: null, alert: false, by_role: {} }, seven_day: { window: 'seven_day', used_tokens: 1, burn_rate_per_min: 0, resets_at: null, forecast: null, alert: false, by_role: {} }, generated_at: '2026-10-30T12:00:00.000Z' };
const clash = { path: 'Lessons/a.md', at: ['2026-10-30T11:00:00Z', '2026-10-30T11:05:00Z'], runs: ['r1', 'r2'], reason: 'hash' };

function fakeState(brainEnabled?: boolean) {
  const base = dashboardState();
  return dashboardState({
    health: { ...base.health, workflow_error: { message: 'kaputt' }, ...(brainEnabled === undefined ? {} : { brain_enabled: brainEnabled }) },
    issues: [issueRow({ labels: ['needs-human'] })],
  });
}

interface Answers { offline?: boolean; state?: unknown; brain?: boolean; vitals?: unknown }
function setup(html: string, url: string, answers: Answers = {}) {
  const ans: Answers = { state: fakeState(answers.brain), vitals: { candidates: 0 }, ...answers };
  const page = renderPage(html, undefined, {
    url: `http://127.0.0.1${url}`,
    fetch: (u) => {
      if (ans.offline) throw new Error('offline');
      if (u === '/api/v1/state') return ans.state;
      if (u === '/api/v1/budget') return budget;
      if (u.startsWith('/api/v1/brain/clashes')) return { clashes: [clash] };
      if (u === '/api/v1/brain/vitals') return ans.vitals;
      return { __status: 404 };
    },
  });
  return { page, ans };
}
const count = (p: ReturnType<typeof renderPage>, url: string) => p.fetches.filter((f) => f.url === url).length;
const cycle = () => (p: ReturnType<typeof renderPage>) => p.intervals.find((i) => i.fn.name === 'shellCycle')!;
const badge = (p: ReturnType<typeof renderPage>) => ({ n: p.$('shell-bell-n').textContent, hidden: p.$('shell-bell-n').hidden, label: p.$('shell-bell').getAttribute('aria-label') });

describe('E7-3 shell poll of the bell', () => {
  it('fetches state and budget once per cycle, budget first, one interval named shellCycle', async () => {
    const { page } = setup(LOGS_HTML, '/stats');
    await settle();
    assert.equal(count(page, '/api/v1/state'), 1);
    assert.equal(count(page, '/api/v1/budget'), 1);
    assert.ok(page.fetches.findIndex((f) => f.url === '/api/v1/budget') < page.fetches.findIndex((f) => f.url === '/api/v1/state'));
    assert.equal(page.intervals.filter((i) => i.fn.name === 'shellCycle').length, 1);
    assert.equal(page.intervals.filter((i) => i.fn.name === 'shellCycle')[0]!.ms, 30000);
    assert.equal(page.intervals.filter((i) => i.fn.name === 'loadBudget').length, 0);
    cycle()(page).fn();
    await settle();
    assert.equal(count(page, '/api/v1/state'), 2);
    assert.equal(count(page, '/api/v1/budget'), 2);
  });

  it('fills the badge within the first cycle on /stats and /tasks', async () => {
    for (const [html, url] of [[LOGS_HTML, '/stats'], [TASKS_HTML, '/tasks']] as const) {
      const { page } = setup(html, url);
      await settle();
      assert.deepEqual(badge(page), { n: '2', hidden: false, label: 'Alerts: 2 aktiv, davon 1 Fehler' });
      assert.equal(page.$('am-wait').hidden, true);
    }
  });

  it('loads the brain data after the state only when the state reports the brain', async () => {
    const on = setup(LOGS_HTML, '/stats', { brain: true });
    await settle();
    const urls = on.page.fetches.map((f) => f.url);
    assert.ok(urls.indexOf('/api/v1/state') < urls.indexOf('/api/v1/brain/clashes?status=open'));
    assert.ok(urls.indexOf('/api/v1/brain/clashes?status=open') < urls.indexOf('/api/v1/brain/vitals'));
    assert.equal(badge(on.page).n, '3');
    for (const brain of [false, undefined]) {
      const off = setup(LOGS_HTML, '/stats', { brain });
      await settle();
      assert.equal(off.page.fetches.filter((f) => f.url.startsWith('/api/v1/brain/')).length, 0);
      assert.equal(badge(off.page).n, '2');
    }
  });

  it('keeps the last badge on a failing state, failing brain or throwing fetch', async () => {
    const { page, ans } = setup(LOGS_HTML, '/stats', { brain: true });
    await settle();
    const before = badge(page);
    ans.state = { __status: 500 };
    cycle()(page).fn();
    await settle();
    assert.deepEqual(badge(page), before);
    ans.state = fakeState(true);
    ans.vitals = { __status: 500 };
    cycle()(page).fn();
    await settle();
    assert.deepEqual(badge(page), before);
    ans.state = fakeState(true);
    ans.vitals = { candidates: 0 };
    ans.offline = true;
    cycle()(page).fn();
    await settle();
    assert.deepEqual(badge(page), before);
  });

  it('pauses in a hidden tab and catches up on visibilitychange', async () => {
    const { page } = setup(LOGS_HTML, '/stats');
    await settle();
    page.document.hidden = true;
    cycle()(page).fn();
    await settle();
    assert.equal(count(page, '/api/v1/state'), 1);
    assert.equal(count(page, '/api/v1/budget'), 1);
    page.document.hidden = false;
    page.document.dispatch('visibilitychange');
    await settle();
    assert.equal(count(page, '/api/v1/state'), 2);
    assert.equal(count(page, '/api/v1/budget'), 2);
  });

  it('the overview is its own source: no second state poll, one budget request per cycle', async () => {
    const { page } = setup(DASHBOARD_HTML, '/');
    await settle();
    assert.equal(page.$('shell-bell').getAttribute('data-alerts'), 'page');
    const state = count(page, '/api/v1/state');
    const budgets = count(page, '/api/v1/budget');
    cycle()(page).fn();
    await settle();
    assert.equal(count(page, '/api/v1/state'), state);
    assert.equal(count(page, '/api/v1/budget'), budgets + 1);
  });

  it('ALERTS_JS is on every page exactly once; subpages are fed by the shell', () => {
    for (const html of [DASHBOARD_HTML, TASKS_HTML, LOGS_HTML, BRAIN_HTML, CHANGES_HTML, AGENT_HTML]) {
      assert.equal(html.split('function renderAlerts(').length - 1, 1);
    }
    for (const html of [TASKS_HTML, LOGS_HTML, BRAIN_HTML, CHANGES_HTML, AGENT_HTML]) assert.match(html, /data-alerts="shell"/);
  });

  it('shows the same count on the overview and on /tasks, /brain, /stats', async () => {
    const overview = setup(DASHBOARD_HTML, '/', { brain: true });
    overview.page.render(overview.ans.state);
    await settle();
    const expected = badge(overview.page).n;
    assert.equal(expected, '3');
    for (const [html, url] of [[TASKS_HTML, '/tasks'], [BRAIN_HTML, '/brain'], [LOGS_HTML, '/stats']] as const) {
      const { page } = setup(html, url, { brain: true });
      await settle();
      assert.equal(badge(page).n, expected, url);
    }
  });

  it('a click on the bell marks the alerts as seen', async () => {
    const { page } = setup(LOGS_HTML, '/stats');
    await settle();
    assert.match(page.$('shell-bell').className, /unseen/);
    page.click(page.$('shell-bell'));
    assert.doesNotMatch(page.$('shell-bell').className, /unseen/);
    const seen = JSON.parse(page.storage.get('alerts.seen') ?? '[]') as string[];
    assert.equal(seen.length, 2);
    assert.ok(seen.every((k) => k.includes('|')));
  });
});
