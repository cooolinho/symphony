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

// E7-3 (#635), independent of the developer's tests: derived from the acceptance criteria of the issue only.

type Page = ReturnType<typeof renderPage>;
const NOW = Date.parse('2026-10-30T12:00:00Z');
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const win = (w: string) => ({ window: w, used_tokens: 1, burn_rate_per_min: 0, resets_at: null, forecast: null, alert: false, by_role: {} });
const budget = { five_hour: win('five_hour'), seven_day: win('seven_day'), generated_at: '2026-10-30T12:00:00.000Z' };
const clash = { path: 'Lessons/a.md', at: ['2026-10-30T11:00:00Z', '2026-10-30T11:05:00Z'], runs: ['r1', 'r2'], reason: 'hash' };

function state(brainEnabled: boolean, alerting = true) {
  const base = dashboardState();
  return dashboardState({
    health: { ...base.health, brain_enabled: brainEnabled, ...(alerting ? { workflow_error: { message: 'kaputt' } } : {}) },
    issues: alerting ? [issueRow({ labels: ['needs-human'] })] : [],
  });
}

interface Answers { state?: unknown; vitals?: unknown; clashes?: unknown; throws?: boolean }
function setup(html: string, url: string, answers: Answers = {}, storage?: Record<string, string>) {
  const ans: Answers = { state: state(false), clashes: { clashes: [clash] }, vitals: { candidates: 0 }, ...answers };
  const page = renderPage(html, undefined, {
    url: `http://127.0.0.1${url}`,
    now: NOW,
    ...(storage ? { storage } : {}),
    fetch: (u) => {
      if (ans.throws) throw new Error('offline');
      if (u === '/api/v1/state') return ans.state;
      if (u === '/api/v1/budget') return budget;
      if (u.startsWith('/api/v1/brain/clashes')) return ans.clashes;
      if (u === '/api/v1/brain/vitals') return ans.vitals;
      return { __status: 404 };
    },
  });
  return { page, ans };
}
const count = (p: Page, url: string) => p.fetches.filter((f) => f.url === url).length;
const runCycle = async (p: Page) => { p.intervals.find((i) => i.fn.name === 'shellCycle')!.fn(); await settle(); };
const badge = (p: Page) => ({ n: p.$('shell-bell-n').textContent, hidden: p.$('shell-bell-n').hidden, label: p.$('shell-bell').getAttribute('aria-label') });

const SUBPAGES: Array<[string, string, string]> = [
  ['changes', CHANGES_HTML, '/changes'],
  ['tasks', TASKS_HTML, '/tasks'],
  ['brain', BRAIN_HTML, '/brain'],
  ['stats', LOGS_HTML, '/stats'],
  ['issue/team', AGENT_HTML, '/issue/1'],
];

describe('E7-3 shell poll (independent)', () => {
  for (const [name, html, url] of SUBPAGES) {
    it(`${name}: one shellCycle interval of 30 s, state and budget fetched, budget once per cycle, bell filled in the first cycle`, async () => {
      const { page } = setup(html, url);
      await settle();
      const cycles = page.intervals.filter((i) => i.fn.name === 'shellCycle');
      assert.equal(cycles.length, 1);
      assert.equal(cycles[0]!.ms, 30000);
      assert.ok(count(page, '/api/v1/state') >= 1);
      assert.equal(count(page, '/api/v1/budget'), 1);
      assert.deepEqual(badge(page), { n: '2', hidden: false, label: 'Alerts: 2 aktiv, davon 1 Fehler' });
      await runCycle(page);
      assert.equal(count(page, '/api/v1/budget'), 2);
    });
  }

  it('requests run one after the other: with a budget request that never answers nothing else is fetched', async () => {
    const page = renderPage(LOGS_HTML, undefined, { url: 'http://127.0.0.1/stats' });
    await settle();
    assert.deepEqual(page.fetches.map((f) => f.url).filter((u) => !u.startsWith('/api/v1/history/')), ['/api/v1/budget']);
  });

  it('brain data are fetched sequentially (clashes, then vitals) after the state, and only for brain_enabled', async () => {
    const on = setup(LOGS_HTML, '/stats', { state: state(true) });
    await settle();
    const urls = on.page.fetches.map((f) => f.url).filter((u) => u.startsWith('/api/v1/') && !u.startsWith('/api/v1/history/'));
    assert.deepEqual(urls, ['/api/v1/budget', '/api/v1/state', '/api/v1/brain/clashes?status=open', '/api/v1/brain/vitals']);
    assert.equal(badge(on.page).n, '3');
    await runCycle(on.page);
    assert.equal(on.page.fetches.filter((f) => f.url.startsWith('/api/v1/brain/')).length, 4);

    const off = setup(LOGS_HTML, '/stats', { state: state(false) });
    await settle();
    await runCycle(off.page);
    assert.equal(off.page.fetches.filter((f) => f.url.startsWith('/api/v1/brain/')).length, 0);
    assert.equal(badge(off.page).n, '2');
  });

  it('a brain request that fails on the first load leaves the bell untouched (no half-filled badge)', async () => {
    const { page } = setup(LOGS_HTML, '/stats', { state: state(true), vitals: { __status: 500 } });
    await settle();
    assert.equal(page.$('shell-bell-n').hidden, true);
  });

  it('offline from the first request on: no crash, bell stays empty; recovery fills it on the next cycle', async () => {
    const { page, ans } = setup(LOGS_HTML, '/stats', { throws: true });
    await settle();
    assert.equal(page.$('shell-bell-n').hidden, true);
    ans.throws = false;
    await runCycle(page);
    assert.equal(badge(page).n, '2');
  });

  it('a 5xx state keeps the last count; a later good answer with fewer alerts updates it', async () => {
    const { page, ans } = setup(LOGS_HTML, '/stats');
    await settle();
    const before = badge(page);
    ans.state = { __status: 503 };
    await runCycle(page);
    assert.deepEqual(badge(page), before);
    ans.state = state(false, false);
    await runCycle(page);
    assert.equal(page.$('shell-bell-n').hidden, true);
  });

  it('hidden ticks fetch nothing; coming back fetches at once and only once', async () => {
    const { page } = setup(LOGS_HTML, '/stats');
    await settle();
    page.document.hidden = true;
    await runCycle(page);
    await runCycle(page);
    assert.equal(count(page, '/api/v1/state'), 1);
    assert.equal(count(page, '/api/v1/budget'), 1);
    page.document.hidden = false;
    page.document.dispatch('visibilitychange');
    await settle();
    assert.equal(count(page, '/api/v1/state'), 2);
    page.document.dispatch('visibilitychange');
    await settle();
    assert.equal(count(page, '/api/v1/state'), 2);
  });

  it('shares localStorage with the overview: seen keys written there silence the subpage bell, count and label stay', async () => {
    const overview = setup(DASHBOARD_HTML, '/');
    overview.page.render(overview.ans.state);
    await settle();
    overview.page.click(overview.page.$('shell-bell'));
    const seen = overview.page.storage.get('alerts.seen');
    assert.ok(seen);
    const { page } = setup(LOGS_HTML, '/stats', {}, { 'alerts.seen': seen });
    await settle();
    assert.doesNotMatch(page.$('shell-bell').className, /unseen/);
    assert.equal(badge(page).n, '2');
    assert.match(badge(page).label ?? '', /2 aktiv/);
  });

  it('without seen keys the bell rings; a click clears it and a later cycle with the same alerts keeps it quiet', async () => {
    const { page } = setup(TASKS_HTML, '/tasks');
    await settle();
    assert.match(page.$('shell-bell').className, /unseen/);
    page.click(page.$('shell-bell'));
    assert.doesNotMatch(page.$('shell-bell').className, /unseen/);
    await runCycle(page);
    assert.doesNotMatch(page.$('shell-bell').className, /unseen/);
    assert.equal(badge(page).n, '2');
  });

  it('history: an alert of the previous poll that is gone lands in alerts.done, written by the shell cycle', async () => {
    const gone = { key: 'attention|Weg', kind: 'attention', title: 'Weg', text: 'war da', href: '/tasks', from: NOW - 120000 };
    const { page } = setup(LOGS_HTML, '/stats', { state: state(false, false) }, { 'alerts.active': JSON.stringify({ at: NOW - 30000, items: [gone] }) });
    await settle();
    const done = JSON.parse(page.storage.get('alerts.done') ?? '[]') as Array<{ key: string; to: number }>;
    assert.equal(done.length, 1);
    assert.equal(done[0]!.key, 'attention|Weg');
    assert.equal(done[0]!.to, NOW);
    assert.ok(page.storage.get('alerts.active'));
  });

  it('the overview keeps its own 2 s state poll as the only one: no state request from the shell, no shell brain request', async () => {
    const { page } = setup(DASHBOARD_HTML, '/');
    await settle();
    assert.equal(page.$('shell-bell').getAttribute('data-alerts'), 'page');
    assert.equal(page.intervals.filter((i) => i.ms === 2000).length, 1);
    const state0 = count(page, '/api/v1/state');
    await runCycle(page);
    await runCycle(page);
    assert.equal(count(page, '/api/v1/state'), state0);
  });

  it('ALERTS_JS is part of every page exactly once (no redeclaration)', () => {
    for (const html of [DASHBOARD_HTML, ...SUBPAGES.map((s) => s[1])]) {
      assert.equal(html.split('const ALERT_SEEN_KEY').length - 1, 1);
      assert.equal(html.split('function alertsMarkSeen(').length - 1, 1);
    }
  });
});
