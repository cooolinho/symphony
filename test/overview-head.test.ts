import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { HEAD_CSS, HEAD_JS } from '../src/http/overview-head.ts';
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

  it('turns more than four repositories into one button chip that opens the dialog, without a tooltip', () => {
    const five = repos(['a/1', 'a/2', 'a/3', 'a/4', 'a/5']);
    assert.equal(five.length, 1);
    const b = five[0]!;
    assert.equal(text(b), '5 Repositories');
    assert.equal(b.tagName.toLowerCase(), 'button');
    assert.equal(b.type, 'button');
    assert.equal(b.id, 'ov-repos-btn');
    assert.equal(b.getAttribute('aria-haspopup'), 'dialog');
    assert.equal(b.getAttribute('aria-controls'), 'ov-repos-modal');
    assert.equal(b.getAttribute('aria-label'), '5 Repositories anzeigen');
    assert.ok(!b.title);
    assert.ok(!repos(['a/1', 'a/2', 'a/3', 'a/4']).some((c) => c.id === 'ov-repos-btn'));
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

describe('repository dialog (#681)', () => {
  const NAMES = ['a/1', 'a/2', 'a/3', 'a/4', 'a/5'];
  const order = (source: string, rows: Array<[string, number, number]>) => ({
    source,
    repositories: rows.map(([name, rank, open_issues]) => ({ name, rank, open_issues })),
  });
  const stateOf = (over: Record<string, unknown> = {}) =>
    dashboardState({
      health: { repositories: NAMES },
      repository_order: order('dashboard', [['a/3', 3, 0], ['a/1', 1, 4], ['a/2', 2, 1], ['a/5', 5, 2], ['a/4', 4, 7]]),
      ...over,
    });
  const rows = (page: ReturnType<typeof renderPage>) => page.query('#ov-repos-list li');
  const page5 = () => renderPage(DASHBOARD_HTML, stateOf());

  it('never opens by itself, not even after further polls', () => {
    const page = page5();
    assert.equal(page.$('ov-repos-modal').open, false);
    page.render(stateOf());
    assert.equal(page.$('ov-repos-modal').open, false);
  });

  it('the chip click opens the dialog with rank-sorted rows: rank, GitHub link, open issues', () => {
    const page = page5();
    page.$('ov-repos-btn').click();
    const modal = page.$('ov-repos-modal');
    assert.equal(modal.open, true);
    assert.equal(page.$('ov-repos-title').textContent, 'Repositories · 5');
    const list = rows(page);
    assert.deepEqual(list.map((li) => li.children.map((c) => c.textContent)), [
      ['1', 'a/1', '4 offen'], ['2', 'a/2', '1 offen'], ['3', 'a/3', '0 offen'], ['4', 'a/4', '7 offen'], ['5', 'a/5', '2 offen'],
    ]);
    const a = list[0]!.children[1]!;
    assert.equal(a.href, 'https://github.com/a/1');
    assert.equal(a.target, '_blank');
    assert.match(a.rel, /noopener/);
    assert.match(a.rel, /noreferrer/);
  });

  it('names the source of the order and links "Reihenfolge ändern" to the block on /tasks', () => {
    const page = page5();
    assert.equal(page.$('ov-repos-source').textContent, 'Reihenfolge im Dashboard festgelegt');
    assert.match(page.$('ov-repos-order').href, /\/tasks#task-repos$/);
    assert.equal(page.$('ov-repos-order').textContent, 'Reihenfolge ändern');
    page.render(stateOf({ repository_order: order('env', [['a/1', 1, 0], ['a/2', 2, 0], ['a/3', 3, 0], ['a/4', 4, 0], ['a/5', 5, 0]]) }));
    assert.equal(page.$('ov-repos-source').textContent, 'Reihenfolge aus .env');
  });

  it('without repository_order the dialog lists health.repositories with "–"', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ health: { repositories: NAMES }, repository_order: undefined }));
    page.$('ov-repos-btn').click();
    assert.deepEqual(rows(page).map((li) => li.children.map((c) => c.textContent)).slice(0, 2), [['1', 'a/1', '–'], ['2', 'a/2', '–']]);
  });

  it('a hostile repository name is text only', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const page = renderPage(DASHBOARD_HTML, stateOf({ repository_order: order('env', [[evil, 1, 0], ['a/2', 2, 0], ['a/3', 3, 0], ['a/4', 4, 0], ['a/5', 5, 0]]) }));
    assert.equal(page.query('#ov-repos-list img').length, 0);
    assert.equal(rows(page)[0]!.children[1]!.textContent, evil);
  });

  it('close button, backdrop click and Esc close it and return the focus to the chip; a click inside does not close', () => {
    const page = page5();
    const modal = page.$('ov-repos-modal');
    page.$('ov-repos-btn').click();
    page.$('ov-repos-title').dispatch('click');
    assert.equal(modal.open, true);
    page.$('ov-repos-close').click();
    assert.equal(modal.open, false);
    assert.equal(FakeElement.active, page.$('ov-repos-btn'));
    page.$('ov-repos-btn').click();
    FakeElement.active = null;
    modal.dispatch('click');
    assert.equal(modal.open, false);
    assert.equal(FakeElement.active, page.$('ov-repos-btn'));
    page.$('ov-repos-btn').click();
    FakeElement.active = null;
    modal.close();
    assert.equal(FakeElement.active, page.$('ov-repos-btn'));
  });

  it('a poll updates an open dialog in place: numbers and order change, it stays open and the focused row stays', () => {
    const page = page5();
    page.$('ov-repos-btn').click();
    const second = rows(page)[1]!.children[1]!;
    second.focus();
    page.render(stateOf({ repository_order: order('dashboard', [['a/2', 1, 9], ['a/1', 2, 5], ['a/3', 3, 0], ['a/4', 4, 7], ['a/5', 5, 2]]) }));
    assert.equal(page.$('ov-repos-modal').open, true);
    assert.equal(FakeElement.active, second);
    assert.equal(rows(page)[1]!.children[1], second);
    assert.deepEqual(rows(page).slice(0, 2).map((li) => li.children.map((c) => c.textContent)), [['1', 'a/2', '9 offen'], ['2', 'a/1', '5 offen']]);
  });

  it('CSS: long names wrap and the name column may shrink (360 px)', () => {
    assert.match(HEAD_CSS, /\.ov-rr-name \{[^}]*overflow-wrap: anywhere/);
    assert.match(HEAD_CSS, /grid-template-columns: 2\.2em minmax\(0, 1fr\) auto/);
  });
});
