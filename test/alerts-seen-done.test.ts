import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { LAYOUT_CSS } from '../src/http/ui/layout.ts';
import { fakeAlertsUi, scriptContext, run } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E7-2 (#634): unseen alerts and the "Zuletzt erledigt" history in localStorage.
type Store = Map<string, string>;
const mk = (title: string, kind = 'model_hold', at: string | null = null) => ({ kind, at, title, text: 'Text ' + title, href: '/stats' });
const T = (h: number, m: number, day = 2) => new Date(2026, 11, day, h, m).getTime();
const key = (a: { kind: string; title: string }) => a.kind + '|' + a.title;

function session(store: Store | 'throw' | 'none' = new Map()) {
  const ctx = scriptContext(BASE_JS, ALERTS_JS);
  if (store !== 'none') {
    const bad = store === 'throw';
    const s = bad ? new Map() : store;
    ctx.localStorage = {
      getItem: (k: string) => { if (bad) throw new Error('SecurityError'); return s.get(k) ?? null; },
      setItem: (k: string, v: unknown) => { if (bad) throw new Error('SecurityError'); s.set(k, String(v)); },
    };
  }
  const ui = fakeAlertsUi();
  ctx.__u = ui;
  return {
    ui,
    render(list: unknown[], opts: Record<string, unknown> = {}) {
      ctx.__l = list;
      ctx.__o = opts;
      run(ctx, 'renderAlerts(__l, __u, __o)');
    },
    open() { run(ctx, 'alertsMarkSeen(__u)'); },
  };
}
const json = (s: Store, k: string): any => JSON.parse(s.get(k) ?? 'null');

describe('history "Zuletzt erledigt"', () => {
  it('A,B then only B: A lands in alerts.done with from/to and is shown with the span', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A', 'model_hold', new Date(T(9, 30)).toISOString()), mk('B')], { now: T(10, 5) });
    assert.deepEqual(json(s, 'alerts.done'), []);
    x.render([mk('B')], { now: T(10, 10) });
    const done = json(s, 'alerts.done');
    assert.equal(done.length, 1);
    assert.equal(done[0].key, 'model_hold|A');
    assert.equal(done[0].from, T(9, 30));
    assert.equal(done[0].to, T(10, 10));
    assert.equal(x.ui.doneList.children.length, 1);
    assert.ok(x.ui.doneList.textContent.includes('Text A'));
    assert.ok(x.ui.doneList.textContent.includes('09:30–10:10'));
    assert.ok(!x.ui.doneList.hidden);
    assert.ok(x.ui.doneEmpty.hidden);
  });
  it('no entries: "Noch nichts erledigt." visible, list hidden', () => {
    const x = session();
    x.render([mk('A')], { now: T(10, 0) });
    assert.ok(x.ui.doneList.hidden);
    assert.ok(!x.ui.doneEmpty.hidden);
    assert.match(DASHBOARD_HTML, /id="am-done-empty">Noch nichts erledigt\.</);
  });
  it('first poll with empty storage creates no done entry; stale alerts.active (> 15 min) counts as none', () => {
    const s: Store = new Map();
    session(s).render([mk('A'), mk('B')], { now: T(10, 0) });
    assert.deepEqual(json(s, 'alerts.done'), []);
    const s2: Store = new Map();
    session(s2).render([mk('A')], { now: T(10, 0) });
    session(s2).render([], { now: T(10, 20) });
    assert.deepEqual(json(s2, 'alerts.done'), []);
  });
  it('track: false writes neither done nor active', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A')], { now: T(10, 0) });
    x.render([], { now: T(10, 1), track: false });
    assert.deepEqual(json(s, 'alerts.done'), []);
    assert.equal(json(s, 'alerts.active').items.length, 1);
  });
  it('keeps at most 10 entries, the 11th pushes out the oldest', () => {
    const s: Store = new Map();
    const x = session(s);
    for (let i = 0; i < 12; i++) {
      x.render([mk('X' + i)], { now: T(10, i) });
    }
    x.render([], { now: T(10, 12) });
    const done = json(s, 'alerts.done');
    assert.equal(done.length, 10);
    assert.equal(done[0].key, 'model_hold|X11');
    assert.ok(!done.some((d: any) => d.key === 'model_hold|X0'));
  });
  it('drops entries with to older than 24 h on load and does not write them back', () => {
    const now = T(12, 0);
    const old = { key: 'model_hold|Old', kind: 'model_hold', title: 'Old', text: 't', href: '', from: now - 26 * 3600000, to: now - 25 * 3600000 };
    const fresh = { ...old, key: 'model_hold|New', title: 'New', to: now - 3600000 };
    const s: Store = new Map([['alerts.done', JSON.stringify([fresh, old])]]);
    const x = session(s);
    x.render([mk('B')], { now });
    assert.deepEqual(json(s, 'alerts.done').map((d: any) => d.title), ['New']);
    assert.equal(x.ui.doneList.children.length, 1);
  });
  it('an entry of the previous day shows the date before from', () => {
    const now = T(10, 0, 2);
    const e = { key: 'model_hold|A', kind: 'model_hold', title: 'A', text: 't', href: '/stats', from: T(23, 30, 1), to: T(23, 50, 1) };
    const x = session(new Map([['alerts.done', JSON.stringify([e])]]));
    x.render([], { now });
    assert.ok(x.ui.doneList.textContent.includes('01.12. 23:30–23:50'), x.ui.doneList.textContent);
  });
  it('reappearing alert is removed from done and rings when not seen; foreign seen keys are dropped', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A')], { now: T(10, 0) });
    x.render([], { now: T(10, 1) });
    assert.equal(json(s, 'alerts.done').length, 1);
    s.set('alerts.seen', JSON.stringify(['model_hold|X', 'model_hold|A']));
    x.render([mk('A')], { now: T(10, 2) });
    assert.deepEqual(json(s, 'alerts.done'), []);
    assert.deepEqual(json(s, 'alerts.seen'), ['model_hold|A']);
    assert.ok(!x.ui.bell.classList.contains('unseen'));
    s.set('alerts.seen', '[]');
    x.render([mk('A')], { now: T(10, 3) });
    assert.ok(x.ui.bell.classList.contains('unseen'));
  });
});

describe('unseen bell', () => {
  it('rings for a new alert, stops after opening, stays quiet after a reload', () => {
    const s: Store = new Map();
    const x = session(s);
    const list = [mk('A'), mk('B')];
    x.render(list, { now: T(10, 0) });
    assert.ok(x.ui.bell.classList.contains('unseen'));
    x.open();
    assert.ok(!x.ui.bell.classList.contains('unseen'));
    assert.deepEqual(json(s, 'alerts.seen').sort(), list.map(key).sort());
    const y = session(s);
    y.render(list, { now: T(10, 1) });
    assert.ok(!y.ui.bell.classList.contains('unseen'));
    y.render([...list, mk('C')], { now: T(10, 2) });
    assert.ok(y.ui.bell.classList.contains('unseen'));
  });
  it('CSS: 2.4 s ring from the top, off with prefers-reduced-motion', () => {
    assert.match(LAYOUT_CSS, /\.bell\.unseen svg \{ animation: bell-ring 2\.4s[^}]*transform-origin: 50% 10%/);
    assert.match(LAYOUT_CSS, /prefers-reduced-motion: reduce\) \{ \.bell\.unseen svg \{ animation: none/);
  });
  it('page: clicking the bell stores the active keys in alerts.seen and clears unseen', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState(), { storage: {} });
    const bell = page.$('shell-bell');
    bell.classList.add('unseen');
    page.click(bell);
    assert.ok(!bell.classList.contains('unseen'));
    assert.ok(Array.isArray(JSON.parse(page.storage.get('alerts.seen') ?? 'null')));
  });
});

describe('robustness', () => {
  it('broken JSON, wrong shapes, throwing and missing storage give an empty state', () => {
    const s: Store = new Map([['alerts.seen', '{kaputt'], ['alerts.done', '42'], ['alerts.active', 'null']]);
    const x = session(s);
    x.render([mk('A')], { now: T(10, 0) });
    assert.ok(x.ui.doneList.hidden);
    assert.ok(x.ui.bell.classList.contains('unseen'));
    for (const mode of ['throw', 'none'] as const) {
      const y = session(mode);
      y.render([mk('A')], { now: T(10, 0) });
      y.open();
      assert.ok(y.ui.doneList.hidden);
    }
  });
  it('done entries are set as text and unsafe hrefs give no link', () => {
    const title = '<img src=x onerror=1>';
    const mkE = (href: string) => ({ key: 'model_hold|' + title, kind: 'model_hold', title, text: '<b>x</b>', href, from: T(9, 0), to: T(9, 30) });
    const x = session(new Map([['alerts.done', JSON.stringify([mkE('//evil'), mkE('javascript:alert(1)'), mkE('/stats')])]]));
    x.render([], { now: T(10, 0) });
    const items = x.ui.doneList.children;
    assert.equal(items.length, 3);
    assert.ok(items[0]!.textContent.includes(title));
    assert.equal(x.ui.doneList.querySelectorAll('img').length, 0);
    assert.equal(x.ui.doneList.querySelectorAll('a').length, 1);
  });
});
