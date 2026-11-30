import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { HEAD_JS } from '../src/http/overview-head.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { FakeElement, scriptContext, run } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E2-8 (#383): title block of the overview.
const NOW = Date.parse('2026-10-31T12:00:00Z');
const ctx = scriptContext(BASE_JS, ALERTS_JS, HEAD_JS);
const call = (expr: string, state: unknown, now = NOW) => { ctx.__s = state; ctx.__n = now; return run(ctx, expr); };
const sub = (state: unknown, now = NOW): string => call('headSubtitle(__s, __n)', state, now);
const chips = (state: unknown): FakeElement[] => Array.from(call('headChips(__s)', state));
const running = (n: number) => Array.from({ length: n }, (_, i) => ({ issue_identifier: 'a#' + i, running: { role: 'developer' } }));
const next = (n: number) => Array.from({ length: n }, () => ({ status: 'next' }));
const tick = (s: number) => ({ last_tick_at: new Date(NOW - s * 1000).toISOString() });

describe('headSubtitle', () => {
  it('uses plural for 0 and 2+, singular for 1', () => {
    assert.equal(sub({ issues: [], queue: [], health: tick(12) }), '0 Teams spielen · 0 warten auf einen Slot · letzter Poll vor 12 s');
    assert.equal(sub({ issues: running(1), queue: next(1), health: tick(3) }), '1 Team spielt · 1 wartet auf einen Slot · letzter Poll vor 3 s');
    assert.equal(sub({ issues: running(2), queue: next(3), health: tick(0) }), '2 Teams spielen · 3 warten auf einen Slot · letzter Poll vor 0 s');
  });

  it('counts only running issues and queue entries with status next', () => {
    const q = [{ status: 'next' }, { status: 'waiting' }, { status: 'paused' }];
    assert.match(sub({ issues: [...running(1), { issue_identifier: 'x#9', running: null }], queue: q, health: tick(1) }), /^1 Team spielt · 1 wartet/);
  });

  it('says "noch kein Poll" without a poll', () => {
    assert.match(sub({ issues: [], queue: [], health: {} }), / · noch kein Poll$/);
    assert.match(sub({}), / · noch kein Poll$/);
  });
});

describe('headChips', () => {
  const text = (c: FakeElement) => c.textContent;
  it('shows Tracker ok and Workflow gültig in green with a dot, and no clash chip', () => {
    const list = chips({ health: { workflow_version: 3 } });
    assert.deepEqual(list.map(text), ['Tracker ok', 'Workflow gültig', 'alle Repositories']);
    for (const c of list.slice(0, 2)) assert.equal(c.querySelectorAll('.ui-dot').length, 1);
    assert.equal(list[0]!.style.color, list[1]!.style.color);
    assert.equal(list[1]!.title, 'v3');
  });

  it('turns red on a tracker or workflow error and carries the message as tooltip', () => {
    const list = chips({ health: { last_tracker_error: { at: 'x', message: 'tracker down' }, workflow_error: { message: 'wf broken' } } });
    assert.deepEqual(list.map(text), ['Tracker Fehler', 'Workflow ungültig', 'alle Repositories']);
    assert.equal(list[0]!.title, 'tracker down');
    assert.equal(list[1]!.title, 'wf broken');
    const ok = chips({ health: {} });
    assert.notEqual(list[0]!.style.color, ok[0]!.style.color);
  });

  it('shows the write-clash chip in amber only for open clashes', () => {
    const clash = (status: string) => ({ id: status, path: 'a.md', status, at: ['2026-10-31T11:00:00Z', '2026-10-31T11:03:00Z'] });
    assert.equal(chips({ health: {} }).length, 3);
    assert.equal(chips({ health: {}, brain_clashes: [clash('resolved')] }).length, 3);
    const one = chips({ health: {}, brain_clashes: [clash('open'), clash('resolved')] });
    assert.equal(one.length, 4);
    assert.equal(text(one[2]!), '1 Write-Clash');
    assert.equal(text(chips({ health: {}, brain_clashes: [clash('open'), clash('open')] })[2]!), '2 Write-Clashes');
    assert.equal(one[2]!.querySelectorAll('.ui-dot').length, 1);
    assert.notEqual(one[2]!.style.color, one[0]!.style.color);
  });
});

describe('headChips: repositories and dispatch pause', () => {
  const text = (c: FakeElement) => c.textContent;
  const repos = (repositories: unknown) => chips({ health: { repositories } }).slice(2);
  const gate = { until: '2026-10-30T14:00:00Z', window: 'five_hour', issue_identifier: 'acme/app#2' };

  it('shows one GitHub link chip per repository, up to four', () => {
    const two = repos(['acme/app', 'acme/api']);
    assert.deepEqual(two.map(text), ['acme/app', 'acme/api']);
    for (const a of two) {
      assert.equal(a.tagName.toLowerCase(), 'a');
      assert.equal(a.href, 'https://github.com/' + a.textContent);
      assert.equal(a.target, '_blank');
      assert.match(a.rel, /noopener/);
      assert.match(a.rel, /noreferrer/);
    }
    assert.equal(repos(['a/1', 'a/2', 'a/3', 'a/4']).length, 4);
  });

  it('collapses more than four repositories into one chip with the names in the title', () => {
    const five = repos(['a/1', 'a/2', 'a/3', 'a/4', 'a/5']);
    assert.equal(five.length, 1);
    assert.equal(text(five[0]!), '5 Repositories');
    assert.equal(five[0]!.title, 'a/1, a/2, a/3, a/4, a/5');
    assert.equal(five[0]!.tagName.toLowerCase(), 'span');
  });

  it('shows a neutral "alle Repositories" chip without a configured list', () => {
    for (const health of [{ repositories: null }, { repositories: [] }, {}]) {
      const last = chips({ health }).at(-1)!;
      assert.equal(text(last), 'alle Repositories');
      assert.equal(last.tagName.toLowerCase(), 'span');
      assert.ok(!last.href);
    }
  });

  it('renders a hostile repository name as text only', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const [a] = repos([evil]);
    assert.equal(a!.textContent, evil);
    assert.equal(a!.querySelectorAll('img').length, 0);
    assert.equal(a!.querySelectorAll('script').length, 0);
  });

  it('adds an amber role=status chip "Dispatch pausiert" with the reason in the title during a pause', () => {
    const list = chips({ health: { dispatch_gate: gate, repositories: ['acme/app'] } });
    assert.deepEqual(list.map(text), ['Tracker ok', 'Workflow gültig', 'Dispatch pausiert', 'acme/app']);
    const g = list[2]!;
    assert.equal(g.getAttribute('role'), 'status');
    assert.equal(g.querySelectorAll('.ui-dot').length, 1);
    assert.notEqual(g.style.color, list[0]!.style.color);
    assert.match(g.title, /^bis .+ · Session-Limit \(five_hour\) · ausgelöst von acme\/app#2$/);
    assert.ok(!chips({ health: {} }).some((c) => text(c) === 'Dispatch pausiert'));
  });

  it('shows no chips offline, even with a pause and repositories', () => {
    const c = scriptContext(BASE_JS, ALERTS_JS, HEAD_JS);
    const subEl = run(c, 'document.createElement("p")');
    const box = run(c, 'document.createElement("div")');
    c.document.getElementById = (id: string) => (id === 'ov-subtitle' ? subEl : box);
    c.s = { issues: [], queue: [], health: { dispatch_gate: gate, repositories: ['a/b'] } };
    run(c, 'renderHead(s, 0, true)');
    assert.equal(box.children.length, 4);
    run(c, 'renderHead(s, 0, false)');
    assert.equal(box.children.length, 0);
  });
});

describe('title block on the page', () => {
  it('has exactly one h1 "Übersicht", subtitle, chips and the Jetzt-pollen button; the sysinfo list is gone', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState());
    const h1 = page.query('h1');
    assert.equal(h1.length, 1);
    assert.equal(h1[0]!.textContent, 'Übersicht');
    assert.match(page.$('ov-subtitle').textContent, /Teams? spiel.* · .* · (letzter Poll vor \d+ s|noch kein Poll)/);
    assert.match(page.$('ov-chips').textContent, /Tracker ok/);
    assert.match(DASHBOARD_HTML, /id="shell-poll"[^>]*aria-label="Jetzt pollen"/);
    assert.equal(page.query('dl.sysinfo').length, 0);
  });

  it('shows a notice and no chips when the state cannot be loaded', async () => {
    const page = renderPage(DASHBOARD_HTML, undefined, { fetch: () => { throw new Error('refused'); } });
    await new Promise((r) => setImmediate(r));
    assert.equal(page.$('ov-subtitle').textContent, 'Orchestrator nicht erreichbar');
    assert.equal(page.$('ov-chips').children.length, 0);
  });

  it('marks a stale poll in the subtitle', () => {
    const c = scriptContext(BASE_JS, ALERTS_JS, HEAD_JS);
    const sub = run(c, 'document.createElement("p")');
    sub.id = 'ov-subtitle';
    const box = run(c, 'document.createElement("div")');
    box.id = 'ov-chips';
    c.document.getElementById = (id: string) => (id === 'ov-subtitle' ? sub : box);
    c.s = { issues: [], queue: [], health: { ...tick(200), poll_interval_ms: 5000 } };
    c.n = NOW;
    run(c, 'renderHead(s, n, true)');
    assert.ok(sub.classList.contains('is-stale'));
    c.s = { issues: [], queue: [], health: { ...tick(10), poll_interval_ms: 5000 } };
    run(c, 'renderHead(s, n, true)');
    assert.ok(!sub.classList.contains('is-stale'));
  });
});
