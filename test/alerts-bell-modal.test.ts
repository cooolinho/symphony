import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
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

// E7-1 (#633): bell with badge and the native alerts modal in the shell.
const ctx = scriptContext(BASE_JS, ALERTS_JS);
const badge = (kinds: string[]): any => {
  ctx.__l = kinds.map((kind) => ({ kind }));
  return JSON.parse(JSON.stringify(run(ctx, 'alertBadge(__l)')));
};
const render = (kinds: string[]) => {
  const ui = fakeAlertsUi();
  ctx.__l = kinds.map((kind, i) => ({ kind, at: null, title: 't' + i, text: 'x', href: '/stats' }));
  ctx.__u = ui;
  run(ctx, 'renderAlerts(__l, __u)');
  return ui;
};

describe('alertBadge', () => {
  it('0 alerts: no tone, "Alerts: keine aktiven"', () => {
    assert.deepEqual(badge([]), { count: 0, red: 0, tone: null, label: 'Alerts: keine aktiven' });
  });
  it('only amber kinds: amber, no error part', () => {
    const b = badge(['needs_human', 'model_hold']);
    assert.equal(b.tone, 'amber');
    assert.equal(b.label, 'Alerts: 2 aktiv');
  });
  it('with a red kind: red and the number of errors', () => {
    const b = badge(['attention', 'clash', 'model_hold']);
    assert.equal(b.tone, 'red');
    assert.equal(b.label, 'Alerts: 3 aktiv, davon 2 Fehler');
  });
});

describe('renderAlerts fills bell and modal', () => {
  it('badge hidden at 0, class n red / n amber with the count, aria-label on the bell', () => {
    const none = render([]);
    assert.ok(none.badge.hidden);
    assert.equal(none.bell.getAttribute('aria-label'), 'Alerts: keine aktiven');
    const amber = render(['model_hold']);
    assert.ok(!amber.badge.hidden);
    assert.equal(amber.badge.className, 'n amber');
    assert.equal(amber.badge.textContent, '1');
    const red = render(['model_hold', 'attention']);
    assert.equal(red.badge.className, 'n red');
    assert.equal(red.bell.getAttribute('aria-label'), 'Alerts: 2 aktiv, davon 1 Fehler');
  });
  it('3 entries: "Aktiv · 3", three linked cards, no empty state, no wait note', () => {
    const ui = render(['attention', 'needs_human', 'model_hold']);
    assert.equal(ui.title.textContent, 'Aktiv · 3');
    assert.equal(ui.list.querySelectorAll('li a[href]').length, 3);
    assert.ok(ui.empty.hidden && ui.wait.hidden && !ui.active.hidden);
  });
  it('empty list: active section hidden, calm message shown', () => {
    const ui = render([]);
    assert.ok(ui.active.hidden && !ui.empty.hidden);
    assert.equal(ui.title.textContent, 'Aktiv · 0');
  });
});

const PAGES: Array<[string, string]> = [['Übersicht', DASHBOARD_HTML], ['Team', AGENT_HTML], ['Changes', CHANGES_HTML], ['Tasks', TASKS_HTML], ['Brain', BRAIN_HTML], ['Statistik', LOGS_HTML]];

describe('shell: bell and dialog on every page', () => {
  for (const [name, html] of PAGES) {
    it(`${name}: exactly one bell between board and version, exactly one dialog`, () => {
      assert.equal(html.split('id="alerts-modal"').length - 1, 1);
      assert.equal(html.split('class="bell" id="shell-bell" aria-haspopup="dialog" aria-controls="alerts-modal"').length - 1, 1);
      const bell = html.indexOf('id="shell-bell"');
      assert.ok(html.indexOf('shell-board') < bell && bell < html.indexOf('id="shell-version"'));
      assert.match(html, /<dialog class="alerts-modal" id="alerts-modal" aria-labelledby="am-title">/);
      assert.ok(html.includes('Zuletzt erledigt') && html.includes('Limit-Prognosen stehen im Context-Budget, nicht hier.'));
      assert.ok(html.includes('id="shell-bell-n" aria-hidden="true" hidden'));
    });
  }
  it('CSS: 44 px bell, modal width with 12 px margin, opaque modal for prefers-reduced-transparency', () => {
    assert.match(LAYOUT_CSS, /\.bell \{[^}]*width: 44px; height: 44px/);
    assert.match(LAYOUT_CSS, /calc\(100vw - 24px\)/);
    assert.match(LAYOUT_CSS, /\.am-body \{[^}]*overflow-y: auto/);
    assert.match(LAYOUT_CSS, /prefers-reduced-transparency[^]*dialog\.alerts-modal \{ background: var\(--solid\)/);
  });
});

describe('bell opens and closes the modal without the dashboard script', () => {
  const open = () => renderPage(LOGS_HTML, undefined);
  it('click opens with showModal, close button closes and the focus returns to the bell', () => {
    const page = open();
    const modal = page.$('alerts-modal');
    assert.equal(modal.open, false);
    page.$('shell-bell').click();
    assert.equal(modal.open, true);
    page.$('am-close').click();
    assert.equal(modal.open, false);
    assert.equal(FakeElement.active, page.$('shell-bell'));
  });
  it('click on the backdrop (target is the dialog) closes; click on content does not', () => {
    const page = open();
    const modal = page.$('alerts-modal');
    page.$('shell-bell').click();
    page.$('am-title').dispatch('click');
    assert.equal(modal.open, true);
    modal.dispatch('click');
    assert.equal(modal.open, false);
  });
  it('Esc (native close event) returns the focus to the bell', () => {
    const page = open();
    page.$('shell-bell').click();
    FakeElement.active = null;
    page.$('alerts-modal').close();
    assert.equal(FakeElement.active, page.$('shell-bell'));
  });
  it('on a subpage the badge stays hidden and the modal says there is no data yet', () => {
    const page = open();
    assert.ok(page.$('shell-bell-n').hidden);
    assert.ok(!page.$('am-wait').hidden);
    assert.ok(page.$('am-empty').hidden);
  });
});

describe('overview feeds bell and modal', () => {
  it('error and hold give badge 2 (red); the modal stays closed', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState());
    page.render(dashboardState({
      health: { ...dashboardState().health, last_tracker_error: { at: '2026-10-30T11:00:00Z', message: 'down' } },
      model_holds: [{ model: 'opus', source: 'operator', since: '2026-10-30T11:00:00Z', until: null, text: null, issue_identifier: null }],
    }));
    assert.equal(page.$('shell-bell-n').textContent, '2');
    assert.equal(page.$('shell-bell-n').className, 'n red');
    assert.equal(page.$('am-list').children.length, 2);
    assert.equal(page.$('alerts-modal').open, false);
    assert.ok(page.$('am-wait').hidden);
  });
  it('the unreachable orchestrator still feeds bell and modal', async () => {
    const page = renderPage(DASHBOARD_HTML, undefined, { fetch: (url) => { if (url.startsWith('/api/v1/state')) throw new Error('refused'); return { __status: 404, error: { code: 'x' } }; } });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.match(page.$('am-list').textContent, /Orchestrator nicht erreichbar/);
    assert.equal(page.$('shell-bell-n').textContent, '1');
    assert.equal(page.$('shell-bell-n').className, 'n red');
  });
});

describe('E7-1 modal width at 390 px', () => {
  it('dialog.alerts-modal sets max-width itself (the UA rule would leave 17 px)', async () => {
    const { LAYOUT_CSS } = await import('../src/http/ui/layout.ts');
    const rule = /dialog\.alerts-modal \{[^}]*\}/.exec(LAYOUT_CSS)![0];
    assert.match(rule, /max-width: calc\(100vw - 24px\)/);
    assert.match(rule, /max-height:/);
  });
});
