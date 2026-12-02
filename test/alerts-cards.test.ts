import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERTS_CSS, ALERTS_JS } from '../src/http/alerts.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { FakeElement, scriptContext, run } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E2-8 (#383): alert cards with coloured border and kind label.
const ctx = scriptContext(BASE_JS, ALERTS_JS);
const T = (hm: string) => `2026-10-31T${hm}:00Z`;
const clock = (iso: string): string => { const d = new Date(iso); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };

const state = {
  health: { dispatch_errors: [], last_tick_at: T('10:30'), last_tracker_error: { at: T('10:00'), message: 'boom' } },
  brain_clashes: [
    { id: 'c1', path: 'notes/api.md', status: 'open', at: [T('09:00'), T('09:03')], roles: ['reviewer', 'developer'], issues: ['acme/app#4', 'acme/app#5'] },
    { id: 'c2', path: 'old.md', status: 'resolved', at: [T('08:00'), T('08:01')] },
  ],
  issues: [{ issue_identifier: 'acme/app#12', title: 'Hilfe', labels: ['needs-human'], updated_at: T('08:00'), review_rounds: 3 }],
  model_holds: [{ model: 'fable', source: 'limit', since: T('07:00'), until: T('12:00'), text: 'x', issue_identifier: 'acme/app#3' }],
};
const budget = { generated_at: T('11:00'), five_hour: { alert: true, resets_at: T('13:00'), forecast: { eta: T('12:00') } }, seven_day: { alert: false } }; // forecasts are no alerts since E7-1
const list = (s: unknown, b: unknown = null): any[] => { ctx.__s = s; ctx.__b = b; return JSON.parse(JSON.stringify(run(ctx, 'alerts(__s, __b)'))); };
const bellUi = () => {
  const ui = { bell: new FakeElement('button'), badge: new FakeElement('span'), title: new FakeElement('h3'), list: new FakeElement('ul'), active: new FakeElement('section'), empty: new FakeElement('p'), wait: new FakeElement('p') };
  ui.empty.hidden = true;
  return ui;
};
const render = (l: unknown) => {
  const ui = bellUi();
  ctx.__l = l; ctx.__u = ui;
  run(ctx, 'renderAlerts(__l, __u)');
  return { host: ui.list, badge: ui.badge, ui };
};

describe('alert cards', () => {
  const all = list(state, budget);
  const byKind = (k: string) => all.find((a) => a.kind === k);

  it('builds the four kinds, newest first, ignoring resolved clashes and forecasts', () => {
    assert.deepEqual(all.map((a) => a.kind), ['attention', 'clash', 'needs_human', 'model_hold']);
  });

  it('writes the texts of the issue', () => {
    assert.equal(byKind('clash').text, 'Developer (#5) wollte 3 min nach Reviewer (#4) schreiben – abgewiesen, Hash passt nicht. Beide Fassungen prüfen.');
    assert.equal(byKind('clash').title, 'notes/api.md');
    assert.equal(byKind('needs_human').text, 'Nach 3 Review-Runden an dich übergeben.');
    assert.equal(byKind('model_hold').text, `fable pausiert · Limit bis ${clock(T('12:00'))}`);
  });

  it('needs-human text copes with 1 and without review rounds', () => {
    const row = (n: unknown) => ({ health: {}, issues: [{ issue_identifier: 'a#1', title: 't', labels: ['needs-human'], review_rounds: n }] });
    assert.equal(list(row(1))[0].text, 'Nach 1 Review-Runde an dich übergeben.');
    assert.equal(list(row(null))[0].text, 'An dich übergeben.');
    assert.equal(list(row(undefined))[0].text, 'An dich übergeben.');
  });

  it('links each kind to its target', () => {
    assert.deepEqual(
      Object.fromEntries(all.map((a) => [a.kind, a.href])),
      { attention: '/stats', clash: '/brain', needs_human: '/issue?id=acme%2Fapp%2312', model_hold: '/issue?id=acme%2Fapp%233' },
    );
  });

  it('renders a link card .gi per alert with label, time, title and text; red for clash/attention, amber for the rest', () => {
    const { host } = render(all);
    const cards = host.querySelectorAll('a.gi.alert');
    assert.equal(cards.length, 4);
    const expect: Record<string, [string, string]> = {
      clash: ['Write-Clash', 'alert-red'], attention: ['Fehler', 'alert-red'],
      needs_human: ['needs-human', 'alert-amber'], model_hold: ['Model-Hold', 'alert-amber'],
    };
    all.forEach((a, i) => {
      const card = cards[i]!;
      assert.equal(card.querySelector('.alert-kind')!.textContent, expect[a.kind]![0]);
      assert.ok(card.classList.contains(expect[a.kind]![1]), a.kind);
      assert.ok(card.querySelector('.lbl'));
      assert.ok(card.querySelector('.alert-time'));
      assert.equal(card.querySelector('.alert-title')!.textContent, a.title);
      assert.equal(card.querySelector('.alert-text')!.textContent, a.text);
      assert.equal(card.getAttribute('href'), a.href);
    });
  });

  it('has the border and label colours of the issue in the CSS', () => {
    const css = ALERTS_CSS.replace(/\s+/g, '');
    for (const v of ['rgba(248,113,113,0.4)', 'rgba(251,191,36,0.35)', '#fca5a5', '#fcd34d', 'padding:12px14px']) {
      assert.ok(css.includes(v), v);
    }
  });
});

describe('alerts badge and empty state', () => {
  it('shows the number in the badge and hides it at 0', () => {
    const { badge } = render(list(state, budget));
    assert.equal(badge.textContent, '4');
    assert.equal(badge.hidden, false);
    const none = render([]);
    assert.equal(none.badge.textContent, '0');
    assert.equal(none.badge.hidden, true);
  });

  it('shows the calm message of the modal instead of a list entry', () => {
    const { host, ui } = render([]);
    assert.equal(host.children.length, 0);
    assert.ok(!ui.empty.hidden);
  });
});

describe('alerts card is gone from the page', () => {
  it('the masonry container has no #alerts child and the bell is in the shell', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState());
    const ids = [...page.$('ov-masonry').children].map((c) => c.id);
    assert.ok(!ids.includes('alerts'));
    assert.doesNotMatch(DASHBOARD_HTML, /#alerts \{/);
    assert.equal(page.$('am-title').textContent, 'Alerts');
  });

  it('shows a clash card and the clash chip once the state carries brain_clashes', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState());
    page.render(dashboardState({ brain_clashes: state.brain_clashes }));
    assert.equal(page.$('shell-bell-n').textContent, '1');
    assert.match(page.$('am-list').textContent, /Write-Clash/);
    assert.match(page.$('ov-chips').textContent, /1 Write-Clash/);
  });
});
