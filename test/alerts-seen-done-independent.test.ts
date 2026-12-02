import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { BRAIN_HTML } from '../src/http/brain-page.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { LAYOUT_CSS } from '../src/http/ui/layout.ts';
import { fakeAlertsUi, scriptContext, run } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E7-2 (#634), independent tests derived from the acceptance criteria (not from the implementation):
// only the public entry points renderAlerts(list, ui) / the modal markup / the bell click are used, with real time.
type Store = Map<string, string>;
const HOUR = 3600000;
const mk = (title: string, kind = 'model_hold', at: string | null = null) => ({ kind, at, title, text: 'Text ' + title, href: '/stats' });
const keyOf = (a: { kind: string; title: string }) => a.kind + '|' + a.title;

function session(store: Store | 'throw' | 'none' = new Map()) {
  const ctx = scriptContext(BASE_JS, ALERTS_JS);
  if (store !== 'none') {
    const bad = store === 'throw';
    const s: Store = bad ? new Map() : store;
    ctx.localStorage = {
      getItem: (k: string) => { if (bad) throw new Error('SecurityError'); return s.get(k) ?? null; },
      setItem: (k: string, v: unknown) => { if (bad) throw new Error('SecurityError'); s.set(k, String(v)); },
      removeItem: (k: string) => void s.delete(k),
    };
  }
  const ui = fakeAlertsUi();
  ctx.__u = ui;
  return {
    ui,
    render(list: unknown[]) {
      ctx.__l = list;
      run(ctx, 'renderAlerts(__l, __u)');
    },
    open() { run(ctx, 'alertsMarkSeen(__u)'); },
  };
}
const json = (s: Store, k: string): any => JSON.parse(s.get(k) ?? 'null');
const rung = (ui: ReturnType<typeof fakeAlertsUi>) => ui.bell.classList.contains('unseen');
const doneEntry = (title: string, from: number, to: number, kind = 'model_hold') => ({ key: kind + '|' + title, kind, title, text: 'Text ' + title, href: '/stats', from, to });
const hhmm = (ms: number) => { const d = new Date(ms); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

describe('E7-2 history "Zuletzt erledigt" (real time)', () => {
  it('two polls A,B then only B: A is in alerts.done with from <= to, shown with title, text and HH:MM–HH:MM', () => {
    const s: Store = new Map();
    const x = session(s);
    const before = Date.now();
    const at = new Date(before - 30 * 60000).toISOString();
    x.render([mk('A', 'model_hold', at), mk('B')]);
    x.render([mk('B')]);
    const after = Date.now();
    const done = json(s, 'alerts.done');
    assert.equal(done.length, 1);
    assert.equal(done[0].title, 'A');
    assert.ok(done[0].from <= done[0].to);
    assert.ok(done[0].to >= before && done[0].to <= after, 'to is the time of the poll');
    assert.ok(done[0].from <= before, 'from is the first seen / at time');
    assert.equal(x.ui.doneList.children.length, 1);
    const text = x.ui.doneList.textContent;
    assert.ok(text.includes('A') && text.includes('Text A'));
    assert.ok(text.includes(hhmm(done[0].from) + '–' + hhmm(done[0].to)) || /\d\d\.\d\d\. \d\d:\d\d–/.test(text), text);
    assert.ok(!x.ui.doneList.hidden);
    assert.ok(x.ui.doneEmpty.hidden);
  });

  it('from is the first time seen when the alert has no at', () => {
    const s: Store = new Map();
    const x = session(s);
    const t0 = Date.now();
    x.render([mk('A')]);
    x.render([]);
    const done = json(s, 'alerts.done');
    assert.equal(done.length, 1);
    assert.ok(done[0].from >= t0 - 1000 && done[0].from <= done[0].to);
  });

  it('identical alerts (same kind + title) do not vanish; same title with other kind is another alert', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A', 'model_hold'), mk('A', 'attention')]);
    x.render([mk('A', 'attention')]);
    const done = json(s, 'alerts.done');
    assert.equal(done.length, 1);
    assert.equal(done[0].key, 'model_hold|A');
  });

  it('empty list at start: "Noch nichts erledigt." visible, list hidden; markup carries the text and section title', () => {
    const x = session();
    x.render([mk('A')]);
    assert.ok(x.ui.doneList.hidden);
    assert.ok(!x.ui.doneEmpty.hidden);
    for (const html of [DASHBOARD_HTML, AGENT_HTML, BRAIN_HTML]) {
      assert.ok(html.includes('Zuletzt erledigt'));
      assert.ok(html.includes('Noch nichts erledigt.'));
    }
  });

  it('first poll after empty localStorage creates no done entry, and the bell rings for all active alerts', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A'), mk('B'), mk('C', 'attention')]);
    assert.deepEqual(json(s, 'alerts.done') ?? [], []);
    assert.equal(x.ui.doneList.children.length, 0);
    assert.ok(rung(x.ui));
  });

  it('newest first: later vanished alert is listed before the earlier one', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A'), mk('B'), mk('C')]);
    x.render([mk('B'), mk('C')]); // A gone
    x.render([mk('C')]); // B gone
    const done = json(s, 'alerts.done');
    assert.deepEqual(done.map((d: any) => d.title), ['B', 'A']);
    assert.ok(x.ui.doneList.children[0]!.textContent.includes('Text B'));
    assert.ok(x.ui.doneList.children[1]!.textContent.includes('Text A'));
  });

  it('at most 10 entries: the 11th vanished alert pushes out the oldest', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render(Array.from({ length: 11 }, (_, i) => mk('X' + i)));
    for (let i = 0; i < 11; i++) x.render(Array.from({ length: 10 - i }, (_, j) => mk('X' + (i + 1 + j))));
    x.render([]);
    const done = json(s, 'alerts.done');
    assert.equal(done.length, 10);
    assert.equal(x.ui.doneList.children.length, 10);
    // 11 alerts vanished one after another; X0 vanished first = oldest, it is gone
    assert.ok(!done.some((d: any) => d.title === 'X0'));
    assert.equal(done[0].title, 'X10');
  });

  it('a stored list with more than 10 entries is cut to 10 on load', () => {
    const now = Date.now();
    const many = Array.from({ length: 14 }, (_, i) => doneEntry('E' + i, now - 2 * HOUR, now - i * 60000));
    const s: Store = new Map([['alerts.done', JSON.stringify(many)]]);
    const x = session(s);
    x.render([mk('B')]);
    assert.equal(x.ui.doneList.children.length, 10);
    assert.ok(json(s, 'alerts.done').length <= 10);
  });

  it('entries with to older than 24 h are dropped on load (not shown) and not written back; fresh ones stay', () => {
    const now = Date.now();
    const old = doneEntry('Old', now - 30 * HOUR, now - 25 * HOUR);
    const fresh = doneEntry('Fresh', now - 3 * HOUR, now - 2 * HOUR);
    const s: Store = new Map([['alerts.done', JSON.stringify([fresh, old])]]);
    const x = session(s);
    x.render([mk('B')]);
    assert.equal(x.ui.doneList.children.length, 1);
    assert.ok(x.ui.doneList.textContent.includes('Text Fresh'));
    assert.ok(!x.ui.doneList.textContent.includes('Text Old'));
    assert.deepEqual(json(s, 'alerts.done').map((d: any) => d.title), ['Fresh']);
  });

  it('only old entries: empty state is shown', () => {
    const now = Date.now();
    const s: Store = new Map([['alerts.done', JSON.stringify([doneEntry('Old', now - 40 * HOUR, now - 30 * HOUR)])]]);
    const x = session(s);
    x.render([]);
    assert.ok(x.ui.doneList.hidden);
    assert.ok(!x.ui.doneEmpty.hidden);
  });

  it('entry whose span lies on another day shows the date', () => {
    const now = Date.now();
    // from yesterday (within 24 h of to), to = a few minutes ago: different calendar day unless run just after midnight
    const to = now - 60000;
    const from = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate() - 1, 23, 30).getTime();
    const s: Store = new Map([['alerts.done', JSON.stringify([doneEntry('Day', from, Math.max(to, from + 60000))])]]);
    const x = session(s);
    x.render([]);
    assert.match(x.ui.doneList.textContent, /\d\d\.\d\d\./);
  });

  it('reappearing alert leaves the done list and rings when no longer in alerts.seen', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A')]);
    x.open();
    x.render([]);
    assert.equal(json(s, 'alerts.done').length, 1);
    x.render([mk('A')]);
    assert.deepEqual(json(s, 'alerts.done'), []);
    assert.equal(x.ui.doneList.children.length, 0);
    assert.ok(!x.ui.doneEmpty.hidden);
  });

  it('reappearing alert whose key is not in alerts.seen rings', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A')]);
    x.render([]);
    s.set('alerts.seen', '[]');
    x.render([mk('A')]);
    assert.ok(rung(x.ui));
  });

  it('alerts.seen is limited to active keys and keys in alerts.done (no growth)', () => {
    const s: Store = new Map();
    const x = session(s);
    x.render([mk('A'), mk('B')]);
    x.open();
    assert.deepEqual(json(s, 'alerts.seen').sort(), ['model_hold|A', 'model_hold|B']);
    s.set('alerts.seen', JSON.stringify(['model_hold|A', 'model_hold|B', 'model_hold|Gone', 'attention|Other']));
    x.render([mk('B')]); // A vanished -> done; Gone/Other are neither active nor done
    const seen = json(s, 'alerts.seen');
    assert.ok(seen.includes('model_hold|B'));
    assert.ok(seen.includes('model_hold|A'), 'done keys stay');
    assert.ok(!seen.includes('model_hold|Gone'));
    assert.ok(!seen.includes('attention|Other'));
  });

  it('repeated polls with a stable list do not grow alerts.seen or alerts.done', () => {
    const s: Store = new Map();
    const x = session(s);
    for (let i = 0; i < 30; i++) {
      x.render([mk('A'), mk('B')]);
      if (i === 3) x.open();
    }
    assert.equal(json(s, 'alerts.seen').length, 2);
    assert.deepEqual(json(s, 'alerts.done'), []);
  });
});

describe('E7-2 unseen bell', () => {
  it('a new alert makes the bell ring, opening the modal clears it and stores all active keys', () => {
    const s: Store = new Map();
    const x = session(s);
    const list = [mk('A'), mk('B', 'attention')];
    x.render(list);
    assert.ok(rung(x.ui));
    x.open();
    assert.ok(!rung(x.ui));
    assert.deepEqual([...json(s, 'alerts.seen')].sort(), list.map(keyOf).sort());
  });

  it('a seen alert does not ring after a reload (new session on the same storage)', () => {
    const s: Store = new Map();
    const a = session(s);
    a.render([mk('A')]);
    a.open();
    const b = session(s);
    b.render([mk('A')]);
    assert.ok(!rung(b.ui));
    b.render([mk('A'), mk('N')]);
    assert.ok(rung(b.ui), 'a new alert rings again');
  });

  it('stays quiet without alerts and rings again on the next poll with a new alert', () => {
    const x = session();
    x.render([]);
    assert.ok(!rung(x.ui));
    x.render([mk('A')]);
    assert.ok(rung(x.ui));
  });

  it('CSS: ring animation about 2.4 s with transform-origin at the top, off for prefers-reduced-motion', () => {
    assert.match(LAYOUT_CSS, /\.bell\.unseen[^{]*\{[^}]*animation:[^;}]*2\.4s/);
    assert.match(LAYOUT_CSS, /\.bell\.unseen[^{]*\{[^}]*transform-origin:\s*50%\s*(\d+(\.\d+)?%|top)/);
    const m = LAYOUT_CSS.match(/@media \(prefers-reduced-motion: reduce\)[^{]*\{([^@]*?\}[^}]*)\}/);
    assert.ok(m, 'reduced-motion media query exists');
    assert.match(m[1]!, /\.bell\.unseen[^{]*\{[^}]*animation:\s*none/);
    assert.match(LAYOUT_CSS, /@keyframes\s+[\w-]+\s*\{/);
  });

  it('page: bell click stores the shown alert keys in alerts.seen and clears unseen (also if alerts.seen is broken)', () => {
    const state = { ...dashboardState(), model_holds: [{ model: 'opus', source: 'operator', since: '2026-10-30T10:00:00Z' }] };
    const page = renderPage(DASHBOARD_HTML, state, { storage: { 'alerts.seen': '{kaputt' } });
    const bell = page.$('shell-bell');
    bell.classList.add('unseen');
    page.click(bell);
    assert.ok(!bell.classList.contains('unseen'));
    const seen = JSON.parse(page.storage.get('alerts.seen') ?? 'null');
    assert.ok(Array.isArray(seen));
  });

  it('page: with a model hold the first render rings, a click clears it and a re-render of the same state stays quiet', () => {
    const state = { ...dashboardState(), model_holds: [{ model: 'opus', source: 'operator', since: '2026-10-30T10:00:00Z' }] };
    const page = renderPage(DASHBOARD_HTML, state);
    const bell = page.$('shell-bell');
    assert.ok(bell.classList.contains('unseen'));
    page.click(bell);
    assert.ok(!bell.classList.contains('unseen'));
    const seen = JSON.parse(page.storage.get('alerts.seen') ?? '[]');
    assert.ok(seen.length >= 1);
    page.render(state);
    assert.ok(!bell.classList.contains('unseen'));
  });

  it('page: stored alerts.done entries appear in the modal list of the overview', () => {
    const now = Date.parse('2026-10-30T12:00:00Z');
    const e = doneEntry('Weg', now - 2 * HOUR, now - HOUR);
    const page = renderPage(DASHBOARD_HTML, dashboardState(), { storage: { 'alerts.done': JSON.stringify([e]) } });
    assert.ok(page.$('am-done').textContent.includes('Text Weg'));
  });

  it('subpage bell click does not fail without the alerts script', () => {
    const page = renderPage(AGENT_HTML, undefined, {});
    assert.doesNotThrow(() => page.click(page.$('shell-bell')));
  });
});

describe('E7-2 robustness and escaping', () => {
  it('broken JSON / wrong shapes in every key give an empty state, no error', () => {
    const s: Store = new Map([['alerts.seen', '{kaputt'], ['alerts.done', 'nope'], ['alerts.active', '[[[']]);
    const x = session(s);
    assert.doesNotThrow(() => x.render([mk('A')]));
    assert.ok(x.ui.doneList.hidden);
    assert.ok(rung(x.ui));
    const t = new Map([['alerts.seen', '42'], ['alerts.done', '{"a":1}'], ['alerts.active', '"x"']]);
    const y = session(t);
    assert.doesNotThrow(() => y.render([mk('A')]));
    assert.ok(y.ui.doneList.hidden);
    assert.doesNotThrow(() => y.render([]));
  });

  it('garbage entries inside alerts.done are ignored, valid ones stay', () => {
    const now = Date.now();
    const s: Store = new Map([['alerts.done', JSON.stringify([null, 5, 'x', { title: 1 }, doneEntry('Good', now - 2 * HOUR, now - HOUR)])]]);
    const x = session(s);
    assert.doesNotThrow(() => x.render([]));
    assert.ok(x.ui.doneList.textContent.includes('Text Good'));
  });

  it('forbidden storage access (getItem/setItem throw) and missing localStorage do not break render or open', () => {
    for (const mode of ['throw', 'none'] as const) {
      const x = session(mode);
      assert.doesNotThrow(() => x.render([mk('A'), mk('B')]), mode);
      assert.doesNotThrow(() => x.render([mk('B')]), mode);
      assert.doesNotThrow(() => x.open(), mode);
      assert.ok(x.ui.doneList.hidden, mode);
      assert.ok(!x.ui.doneEmpty.hidden, mode);
      assert.equal(x.ui.badge.textContent, '1', mode);
    }
  });

  it('page with throwing storage renders and the bell click does not throw', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState(), { storage: 'throw' });
    assert.doesNotThrow(() => page.click(page.$('shell-bell')));
  });

  it('title and text of done entries are set as text, no markup is created', () => {
    const now = Date.now();
    const title = '<img src=x onerror=alert(1)>';
    const e = { ...doneEntry(title, now - 2 * HOUR, now - HOUR), text: '<b>fett</b><script>1</script>' };
    const s: Store = new Map([['alerts.done', JSON.stringify([e])]]);
    const x = session(s);
    x.render([]);
    const list = x.ui.doneList;
    assert.ok(list.textContent.includes(title));
    assert.ok(list.textContent.includes('<b>fett</b>'));
    assert.equal(list.querySelectorAll('img').length, 0);
    assert.equal(list.querySelectorAll('b').length, 0);
    assert.equal(list.querySelectorAll('script').length, 0);
  });

  it('a vanished alert with markup in title/text is stored raw and rendered as text', () => {
    const s: Store = new Map();
    const x = session(s);
    const evil = { kind: 'attention', at: null, title: '<i>t</i>', text: '<u>x</u>', href: '/stats' };
    x.render([evil]);
    x.render([]);
    assert.equal(x.ui.doneList.querySelectorAll('i').length, 0);
    assert.equal(x.ui.doneList.querySelectorAll('u').length, 0);
    assert.ok(x.ui.doneList.textContent.includes('<i>t</i>'));
  });
});
