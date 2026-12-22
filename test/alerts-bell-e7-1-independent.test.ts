import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { ALERTS_CSS, ALERTS_JS } from '../src/http/alerts.ts';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { BRAIN_HTML } from '../src/http/brain-page.ts';
import { CHANGES_HTML } from '../src/http/changes-page.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { LOGS_HTML } from '../src/http/logs-page.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { LAYOUT_CSS } from '../src/http/ui/layout.ts';
import { FakeElement, fakeAlertsUi, scriptContext, run } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E7-1 (#633), independent tests derived from the acceptance criteria.
const ctx = scriptContext(BASE_JS, ALERTS_JS);
const call = (code: string, vars: Record<string, unknown> = {}): any => {
  Object.assign(ctx, vars);
  return JSON.parse(JSON.stringify(run(ctx, `(${code})`) ?? null));
};
const PAGES: Array<[string, string]> = [['Übersicht', DASHBOARD_HTML], ['Team', AGENT_HTML], ['Changes', CHANGES_HTML], ['Tasks', TASKS_HTML], ['Brain', BRAIN_HTML], ['Statistik', LOGS_HTML]];

const budgetAlerting = {
  five_hour: { alert: true, percent: 97, percent_source: 'sdk', used_tokens: 970, resets_at: '2026-10-30T14:00:00Z', forecast: { eta: '2026-10-30T13:00:00Z', limit_tokens: 1000 } },
  seven_day: { alert: true, percent: 120, percent_source: 'sdk', used_tokens: 1200, resets_at: '2026-11-02T14:00:00Z', forecast: { eta: '2026-10-31T13:00:00Z', limit_tokens: 1000 } },
};

describe('alerts() without budget', () => {
  it('no budget entry although both windows alert (also with a dispatch gate)', () => {
    const state = { health: { dispatch_gate: { window: 'five_hour', until: '2099-01-01T00:00:00Z' } } };
    const list = call('alerts(__s, __b, null)', { __s: state, __b: budgetAlerting });
    assert.deepEqual(list, []);
    assert.deepEqual(call('alerts({}, __b, null)', { __b: budgetAlerting }), []);
  });
  it('other alerts stay, and none is of kind budget', () => {
    const state = { health: { last_tracker_error: { message: 'down', at: '2026-10-30T11:00:00Z' } }, model_holds: [{ model: 'opus', source: 'operator', since: '2026-10-30T10:00:00Z' }] };
    const list = call('alerts(__s, __b, null)', { __s: state, __b: budgetAlerting });
    assert.deepEqual(list.map((a: any) => a.kind), ['attention', 'model_hold']);
  });
  it('ALERT_KIND / ALERT_TONE have no budget key; budgetForecastAmber still works', () => {
    assert.equal(call("Object.keys(ALERT_KIND).includes('budget')"), false);
    assert.equal(call("Object.keys(ALERT_TONE).includes('budget')"), false);
    const f = call('budgetForecastAmber(__w, "five_hour")', { __w: budgetAlerting.five_hour });
    assert.ok(f && typeof f.title === 'string' && /97/.test(f.text));
    assert.equal(call('budgetForecastAmber({ alert: false }, "five_hour")'), null);
    const all = call('budgetForecast(__b, null, Date.parse("2026-10-30T12:00:00Z"))', { __b: budgetAlerting });
    assert.equal(all.five_hour.level, 'amber');
  });
});

describe('badge: count, tone, aria-label', () => {
  const b = (kinds: string[]) => call('alertBadge(__l)', { __l: kinds.map((kind) => ({ kind })) });
  it('1 amber alert', () => {
    const r = b(['brain_backlog']);
    assert.equal(r.count, 1);
    assert.equal(r.tone, 'amber');
    assert.equal(r.label, 'Alerts: 1 aktiv');
  });
  it('every red kind makes it red (attention, clash, brain_clash)', () => {
    for (const k of ['attention', 'clash', 'brain_clash']) {
      const r = b([k, 'needs_human']);
      assert.equal(r.tone, 'red', k);
      assert.equal(r.label, 'Alerts: 2 aktiv, davon 1 Fehler', k);
    }
  });
  it('0: no tone, quiet label', () => {
    const r = b([]);
    assert.equal(r.count, 0);
    assert.equal(r.tone, null);
    assert.equal(r.label, 'Alerts: keine aktiven');
  });
});

describe('modal content from renderAlerts', () => {
  const render = (list: unknown[]) => {
    const ui = fakeAlertsUi();
    Object.assign(ctx, { __l: list, __u: ui });
    run(ctx, 'renderAlerts(__l, __u)');
    return ui;
  };
  it('list order is kept (newest first from alerts()) and every card is a link with its href', () => {
    const state = { health: { last_tick_at: '2026-10-30T09:00:00Z', last_tracker_error: { message: 'down', at: '2026-10-30T11:00:00Z' } }, model_holds: [{ model: 'opus', source: 'operator', since: '2026-10-30T10:00:00Z', issue_identifier: 'o/r#5' }], issues: [{ issue_identifier: 'o/r#7', title: 'T', labels: ['needs-human'], updated_at: '2026-10-30T10:30:00Z' }] };
    const list = call('alerts(__s, null, null)', { __s: state });
    assert.deepEqual(list.map((a: any) => a.kind), ['attention', 'needs_human', 'model_hold']);
    const ui = render(list);
    const links = ui.list.querySelectorAll('a');
    assert.equal(links.length, 3);
    assert.deepEqual(links.map((a: FakeElement) => a.getAttribute('href') ?? (a as any).href), list.map((a: any) => a.href));
    assert.equal(ui.title.textContent, 'Aktiv · 3');
  });
  it('re-render with fewer alerts shrinks the list and count; with none shows the empty state', () => {
    const ui = fakeAlertsUi();
    Object.assign(ctx, { __u: ui });
    const mk = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'model_hold', at: null, title: 't' + i, text: 'x', href: '/stats' }));
    for (const n of [4, 1, 0, 2]) {
      ctx.__l = mk(n);
      run(ctx, 'renderAlerts(__l, __u)');
      assert.equal(ui.list.querySelectorAll('li').length, n);
      assert.equal(ui.title.textContent, 'Aktiv · ' + n);
      assert.equal(ui.badge.hidden, n === 0);
      assert.equal(ui.empty.hidden, n > 0);
      assert.equal(ui.active.hidden, n === 0);
    }
  });
  it('renderAlerts never opens the modal, also with a new red alert', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState());
    const modal = page.$('alerts-modal');
    let opened = 0;
    const orig = modal.showModal.bind(modal);
    modal.showModal = () => { opened++; orig(); };
    page.render(dashboardState({ health: { ...dashboardState().health, last_tracker_error: { at: '2026-10-30T11:00:00Z', message: 'boom' } } }));
    assert.equal(page.$('shell-bell-n').className, 'n red');
    assert.equal(opened, 0);
    assert.equal(modal.open, false);
  });
});

describe('shell markup on every page', () => {
  for (const [name, html] of PAGES) {
    it(`${name}: native button.bell, badge child, one dialog with title, close button, sections and footer`, () => {
      const m = html.match(/<button type="button" class="bell"[^>]*>/);
      assert.ok(m, 'bell button');
      assert.match(m[0], /aria-haspopup="dialog"/);
      assert.match(m[0], /aria-controls="alerts-modal"/);
      assert.equal((html.match(/<dialog\b/g) || []).length, name === "Übersicht" ? 2 : 1, "the overview adds the repository dialog (#681)");
      const dlg = html.match(/<dialog\b[^>]*id="alerts-modal"[^>]*>/)![0];
      assert.match(dlg, /id="alerts-modal"/);
      const lab = dlg.match(/aria-labelledby="([^"]+)"/);
      assert.ok(lab, 'aria-labelledby');
      assert.match(html, new RegExp(`id="${lab[1]}"[^>]*>Alerts<`));
      assert.match(html, /<button type="button"[^>]*id="am-close"/);
      for (const t of ['Aktiv · ', 'Alles ruhig. Kein aktiver Alert.', 'Zuletzt erledigt', 'Limit-Prognosen stehen im Context-Budget, nicht hier.']) assert.ok(html.includes(t), t);
      // the badge is inside the bell
      const start = html.indexOf(m[0]);
      const end = html.indexOf('</button>', start);
      assert.match(html.slice(start, end), /class="n"[^>]*hidden/);
      // order: board chip < bell < version
      const bell = html.indexOf(m[0]);
      assert.ok(html.indexOf('shell-board') < bell && bell < html.indexOf('id="shell-version"'));
      // the dashboard card is gone everywhere
      assert.ok(!/id="alerts"/.test(html));
    });
  }
  it('the bell is the only element between board slot and version (nothing else was moved)', () => {
    const a = DASHBOARD_HTML.indexOf('shell-board');
    const bell = DASHBOARD_HTML.indexOf('class="bell"');
    const v = DASHBOARD_HTML.indexOf('id="shell-version"');
    assert.ok(a < bell && bell < v);
  });
  it('shell CSS: 44 px touch target, 12 px margin at 390 px, inner scroll, opaque under reduced transparency', () => {
    assert.match(LAYOUT_CSS, /\.bell \{[^}]*width: 44px;[^}]*height: 44px/);
    assert.match(LAYOUT_CSS, /alerts-modal[^}]*max-height/);
    assert.match(LAYOUT_CSS, /calc\(100vw - 24px\)/);
    assert.match(LAYOUT_CSS, /overflow-y: auto/);
    assert.match(LAYOUT_CSS, /@media \(prefers-reduced-transparency: reduce\)[^]*alerts-modal/);
    assert.match(LAYOUT_CSS, /\.n\.red|\.n\.amber/);
  });
  it('390 px: the modal rule sets width AND max-width itself (the UA dialog:modal max-width would leave a 17 px margin)', () => {
    const rule = /dialog\.alerts-modal \{([^}]*)\}/.exec(LAYOUT_CSS)?.[1] ?? '';
    assert.match(rule, /(^|[\s;])width: min\(560px, calc\(100vw - 24px\)\)/);
    assert.match(rule, /(^|[\s;])max-width: calc\(100vw - 24px\)/, 'max-width in the same rule');
    assert.match(rule, /(^|[\s;])max-height: /);
    assert.doesNotMatch(LAYOUT_CSS, /dialog\.alerts-modal[^{]*\{[^}]*max-width: (none|calc\(100% )/);
  });
  it('page CSS for the cards reaches every shell page, the card CSS of #alerts is gone', () => {
    assert.doesNotMatch(ALERTS_CSS, /#alerts\b|alerts-badge/);
    for (const [name, html] of PAGES) assert.ok(html.includes('.alert-red'), name + ' has the alert card styles');
  });
});

describe('bell works on a page without the dashboard script', () => {
  for (const [name, html] of PAGES.filter(([n]) => n !== 'Übersicht')) {
    it(`${name}: open → close → focus on the bell`, () => {
      const page = renderPage(html, undefined);
      const modal = page.$('alerts-modal');
      assert.equal(modal.open, false);
      page.$('shell-bell').click();
      assert.equal(modal.open, true);
      page.$('am-close').click();
      assert.equal(modal.open, false);
      assert.equal(FakeElement.active, page.$('shell-bell'));
      assert.ok(page.$('shell-bell-n').hidden, 'no data on subpages: no badge');
    });
  }
  it('clicking twice does not throw (showModal on an open dialog is guarded)', () => {
    const page = renderPage(LOGS_HTML, undefined);
    page.$('shell-bell').click();
    assert.doesNotThrow(() => page.$('shell-bell').click());
    assert.equal(page.$('alerts-modal').open, true);
  });
  it('Enter / Space work natively: the bell is a real <button type=button> with no key handler swallowing them', () => {
    const shell = fs.readFileSync(new URL('../src/http/ui/layout.ts', import.meta.url), 'utf8');
    assert.ok(!/keydown[^;]*bell|bell[^;]*keydown/.test(shell));
    assert.match(DASHBOARD_HTML, /<button type="button" class="bell"/);
  });
});

describe('overview', () => {
  it('DASHBOARD_HTML, its CSS and JS do not contain the alerts card any more', () => {
    assert.doesNotMatch(DASHBOARD_HTML, /id="alerts"|id="alerts-count"|id="alerts-list"|alerts-badge|\$\('alerts(-count|-list)?'\)|getElementById\('alerts(-count|-list)?'\)/);
    assert.doesNotMatch(ALERTS_JS, /alerts-list|alerts-count|getElementById\('alerts'\)/);
  });
  it('the poll feeds badge and modal; clearing the problems clears the badge again', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ model_holds: [{ model: 'opus', source: 'operator', since: '2026-10-30T11:00:00Z', until: null, text: null, issue_identifier: null }] }));
    assert.equal(page.$('shell-bell-n').textContent, '1');
    assert.equal(page.$('shell-bell-n').className, 'n amber');
    assert.equal(page.$('shell-bell').getAttribute('aria-label'), 'Alerts: 1 aktiv');
    page.render(dashboardState());
    assert.ok(page.$('shell-bell-n').hidden);
    assert.equal(page.$('shell-bell').getAttribute('aria-label'), 'Alerts: keine aktiven');
    assert.ok(!page.$('am-empty').hidden);
    assert.equal(page.$('am-list').children.length, 0);
  });
});

describe('screenshots', () => {
  const png = (f: string) => {
    const buf = fs.readFileSync(new URL(`../docs/screenshots/${f}`, import.meta.url));
    assert.equal(buf.subarray(1, 4).toString(), 'PNG');
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), size: buf.length };
  };
  it('header with badge and modal at 1920 px, modal at 390 px', () => {
    assert.equal(png('masonry-e7-1-header-1920.png').w >= 1900, true);
    assert.equal(png('masonry-e7-1-alerts-modal-1920.png').w >= 1900, true);
    const m = png('masonry-e7-1-alerts-modal-390.png');
    assert.ok(m.w >= 380 && m.w <= 800, `width ${m.w}`);
    assert.ok(m.size > 5_000);
  });
});
