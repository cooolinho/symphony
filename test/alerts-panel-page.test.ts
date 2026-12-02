import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E2-4a (#354): the "Hinweise" panel, tested through the whole overview page (fake DOM, frozen clock 2026-10-30T12:00:00Z).
const T = (hm: string) => `2026-10-30T${hm}:00Z`;
const settle = () => new Promise((resolve) => setImmediate(resolve));

const budgetReport = (over: Record<string, unknown> = {}) => ({
  generated_at: T('11:55'),
  five_hour: { alert: true, resets_at: T('13:00'), forecast: { eta: T('12:30'), limit_tokens: 100 } },
  seven_day: { alert: false, resets_at: null, forecast: null },
  ...over,
});
const hold = { model: 'opus', source: 'limit', since: T('11:30'), until: T('14:00'), text: 'weekly limit', issue_identifier: 'acme/app#3' };
const withHealth = (over: Record<string, unknown>) => ({ health: { ...dashboardState().health, ...over } });

/** Page with a budget answer (or a failing budget fetch); the state is rendered once the budget has arrived. */
async function open(state: Record<string, unknown>, budget: unknown) {
  const page = renderPage(DASHBOARD_HTML, undefined, {
    fetch: (url) => {
      if (url.startsWith('/api/v1/budget')) {
        if (budget instanceof Error) throw budget;
        return budget;
      }
      return dashboardState();
    },
  });
  await settle();
  page.render(dashboardState(state));
  await settle();
  return page;
}
const items = (page: Awaited<ReturnType<typeof open>>) => page.$('am-list').children;

describe('Hinweise panel on the overview', () => {
  it('has bell and modal instead of the card, and the old sections are gone', () => {
    assert.doesNotMatch(DASHBOARD_HTML, /id="alerts"|id="alerts-count"|id="alerts-list"|class="alerts-badge"/);
    assert.doesNotMatch(DASHBOARD_HTML, /Hinweise/);
    assert.doesNotMatch(DASHBOARD_HTML, /id="problems"|id="model-holds"|id="problem-list"|id="model-hold-list"|Needs attention/);
    const page = renderPage(DASHBOARD_HTML, dashboardState());
    assert.ok(page.$('shell-bell-n').hidden);
    assert.equal(page.$('am-title').textContent, 'Alerts');
    assert.ok(page.$('am-active-t').classList.contains('lbl'));
    assert.equal(page.query('#problems').length + page.query('#model-holds').length, 0);
  });

  it('two sources: two entries, counter 2, newest first, with kind label, relative time, title, text and link', async () => {
    const page = await open(
      { ...withHealth({ last_tracker_error: { at: T('11:00'), message: 'tracker down' } }), model_holds: [hold] },
      budgetReport(),
    );
    const rows = items(page);
    assert.equal(page.$('shell-bell-n').textContent, '2');
    assert.equal(rows.length, 2);
    assert.equal(page.$('am-active-t').textContent, 'Aktiv · 2');
    // hold 11:30 > tracker error 11:00; the limit forecast is no alert
    assert.match(rows[0]!.textContent, /opus/);
    assert.match(rows[1]!.textContent, /Tracker/);
    assert.match(rows[1]!.textContent, /tracker down/);
    assert.deepEqual(rows.map((r) => r.querySelector('a')!.href), ['/issue?id=acme%2Fapp%233', '/stats']);
    assert.deepEqual(rows.map((r) => /vor \d+ (min|h)|gerade eben/.exec(r.textContent)?.[0]), ['vor 30 min', 'vor 1 h']);
    assert.deepEqual(rows.map((r) => r.querySelector('.alert-kind')!.textContent), ['Model-Hold', 'Fehler']);
  });

  it('needs-human issues link to the issue page, also from the parked list, once per issue', async () => {
    const row = { issue_identifier: 'acme/app#12', title: 'Frage an den Operator', labels: ['needs-human'], updated_at: T('11:50') };
    const page = await open({ blocked: [row], issues: [row] }, budgetReport({ five_hour: null }));
    const rows = items(page);
    assert.equal(rows.length, 1);
    assert.equal(page.$('shell-bell-n').textContent, '1');
    assert.equal(rows[0]!.querySelector('a')!.href, '/issue?id=acme%2Fapp%2312');
    assert.match(rows[0]!.textContent, /Frage an den Operator/);
    assert.match(rows[0]!.textContent, /vor 10 min/);
  });

  it('shows the empty state of the modal and no badge at 0', async () => {
    const calm = await open({}, budgetReport({ five_hour: null }));
    assert.equal(calm.$('shell-bell-n').textContent, '0');
    assert.ok(calm.$('shell-bell-n').hidden);
    assert.equal(calm.$('shell-bell').getAttribute('aria-label'), 'Alerts: keine aktiven');
    assert.equal(items(calm).length, 0);
    assert.ok(!calm.$('am-empty').hidden);
    assert.match(calm.$('am-empty').textContent, /Alles ruhig\. Kein aktiver Alert\./);
    assert.ok(calm.$('am-empty').querySelector('.dot.tone-green'));
    assert.ok(calm.$('am-active').hidden);
    assert.equal(calm.query('#am-list a').length, 0);
  });

  it('badge: red with a red alert, amber without, aria-label names count and errors; the modal never opens by itself', async () => {
    const amber = await open({ model_holds: [hold] }, null);
    assert.equal(amber.$('shell-bell-n').className, 'n amber');
    assert.equal(amber.$('shell-bell').getAttribute('aria-label'), 'Alerts: 1 aktiv');
    const red = await open({ ...withHealth({ last_tracker_error: { at: T('11:00'), message: 'tracker down' } }), model_holds: [hold] }, null);
    assert.equal(red.$('shell-bell-n').textContent, '2');
    assert.equal(red.$('shell-bell-n').className, 'n red');
    assert.equal(red.$('shell-bell').getAttribute('aria-label'), 'Alerts: 2 aktiv, davon 1 Fehler');
    assert.equal(red.$('alerts-modal').open, false, 'a new red alert does not open the modal');
  });

  it('rerendering replaces the entries instead of appending', async () => {
    const page = await open({ model_holds: [hold] }, null);
    assert.equal(items(page).length, 1);
    page.render(dashboardState({ model_holds: [hold, { ...hold, model: 'sonnet', since: T('11:40') }] }));
    assert.equal(items(page).length, 2);
    assert.equal(page.$('shell-bell-n').textContent, '2');
    page.render(dashboardState({ model_holds: [] }));
    assert.equal(page.$('shell-bell-n').textContent, '0');
    assert.ok(!page.$('am-empty').hidden);
  });

  it('operator pause of a model is a hint linking to /stats without an issue', async () => {
    const page = await open({ model_holds: [{ model: 'opus', source: 'operator', since: T('11:00'), until: null, text: null, issue_identifier: null }] }, null);
    assert.equal(items(page).length, 1);
    assert.match(items(page)[0]!.textContent, /opus pausiert · vom Operator angehalten/);
    assert.equal(items(page)[0]!.querySelector('a')!.href, '/stats');
  });

  it('collects workflow, dispatch, tracker, pricing and slot problems as attention entries linking to /stats', async () => {
    const page = await open(
      {
        ...withHealth({
          workflow_error: { message: 'wf broken' },
          dispatch_errors: ['WORKFLOW.md: wf broken', 'no token'],
          last_tracker_error: { at: T('11:00'), message: 'tracker down' },
          pricing_error: 'pricing broken',
        }),
        limits: { ...dashboardState().limits, reservation_problem: 'reserve broken', slot_problems: ['slot broken'] },
      },
      null,
    );
    const text = page.$('am-list').textContent;
    for (const t of ['wf broken', 'no token', 'tracker down', 'pricing broken', 'reserve broken', 'slot broken']) assert.ok(text.includes(t), t);
    assert.equal((text.match(/wf broken/g) ?? []).length, 1, 'workflow error is not repeated by the dispatch error');
    assert.equal(page.$('shell-bell-n').textContent, '6');
    for (const r of items(page)) assert.equal(r.querySelector('a')!.href, '/stats');
  });

  it('status chips in the title block follow tracker and workflow errors', async () => {
    const chips = (p: Awaited<ReturnType<typeof open>>) => p.$('ov-chips').textContent;
    assert.match(chips(await open(withHealth({ last_tracker_error: { at: T('11:00'), message: 'x' } }), null)), /Tracker Fehler/);
    assert.match(chips(await open(withHealth({ workflow_error: { message: 'x' } }), null)), /Workflow ungültig/);
    assert.match(chips(await open({ model_holds: [hold] }, budgetReport())), /Tracker ok.*Workflow gültig/);
  });

  it('writes data as text, never as markup', async () => {
    const evil = '<img src=x onerror=alert(1)>';
    const page = await open(withHealth({ pricing_error: evil }), null);
    const row = items(page)[0]!;
    assert.ok(row.textContent.includes(evil));
    assert.equal(row.descendants().filter((e) => e.tagName === 'img').length, 0);
  });
});

describe('Hinweise panel: budget source', () => {
  it('limit forecasts are no alerts: no entry, no badge, even with an alert window', async () => {
    const page = renderPage(DASHBOARD_HTML, undefined, { fetch: (url) => (url.startsWith('/api/v1/budget') ? budgetReport({ seven_day: { alert: true, resets_at: T('23:00'), forecast: { eta: T('20:00'), limit_tokens: 5 } } }) : dashboardState()) });
    assert.ok(page.fetches.some((f) => f.url.startsWith('/api/v1/budget')), 'budget is fetched');
    await settle();
    page.render(dashboardState());
    await settle();
    assert.equal(items(page).length, 0);
    assert.ok(page.$('shell-bell-n').hidden);
  });

  it('a failing budget fetch does not touch the panel', async () => {
    const page = await open({ model_holds: [hold] }, new Error('budget down'));
    assert.equal(items(page).length, 1);
    assert.match(items(page)[0]!.textContent, /opus/);
    assert.equal(page.$('shell-bell-n').textContent, '1');
  });

  it('a budget report without windows does not break the panel', async () => {
    const page = await open({}, {});
    assert.equal(page.$('shell-bell-n').textContent, '0');
    assert.ok(!page.$('am-empty').hidden);
  });
});

describe('Hinweise panel: state fetch fails', () => {
  it('shows the error in the panel and the Offline header instead of breaking', async () => {
    const page = renderPage(DASHBOARD_HTML, undefined, {
      fetch: (url) => {
        if (url.startsWith('/api/v1/budget')) return budgetReport();
        throw new Error('connection refused');
      },
    });
    await settle();
    assert.match(page.$('am-list').textContent, /connection refused/);
    assert.ok(Number(page.$('shell-bell-n').textContent) >= 1);
    assert.match(page.$('ov-subtitle').textContent, /Orchestrator nicht erreichbar/);
  });
});

describe('Hinweise panel: stable refresh (focus and aria-live survive the 2-s poll)', () => {
  it('an unchanged list keeps the very same entry nodes and does not rewrite the counter', async () => {
    const page = await open({ ...withHealth({ last_tracker_error: { at: T('11:00'), message: 'tracker down' } }), model_holds: [hold] }, null);
    const before = [...items(page)];
    assert.equal(before.length, 2);
    const counter = page.$('shell-bell-n');
    let writes = 0;
    const text = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(counter), 'textContent');
    assert.ok(text?.set, 'textContent setter is observable in the fake DOM');
    {
      Object.defineProperty(counter, 'textContent', { get: () => text.get!.call(counter), set: (v) => { writes++; text.set!.call(counter, v); }, configurable: true });
    }
    page.render(dashboardState({ ...withHealth({ last_tracker_error: { at: T('11:00'), message: 'tracker down' } }), model_holds: [hold] }));
    const after = [...items(page)];
    assert.equal(after.length, 2);
    assert.ok(after.every((node, i) => node === before[i]), 'entry nodes are reused, a focused link keeps focus');
    assert.equal(writes, 0, 'counter is not rewritten when unchanged');
    assert.equal(counter.textContent, '2');
  });

  it('a changed list updates counter and entries', async () => {
    const page = await open({ ...withHealth({ last_tracker_error: { at: T('11:00'), message: 'tracker down' } }), model_holds: [hold] }, null);
    page.render(dashboardState({ model_holds: [] }));
    assert.equal(page.$('shell-bell-n').textContent, '0');
    assert.equal(items(page).length, 0);
    page.render(dashboardState({ model_holds: [hold, { ...hold, model: 'sonnet', since: T('11:40') }] }));
    assert.equal(page.$('shell-bell-n').textContent, '2');
    assert.equal(items(page).length, 2);
  });

  it('switching to the empty state and back leaves no stale entries', async () => {
    const page = await open({}, null);
    assert.ok(!page.$('am-empty').hidden);
    page.render(dashboardState({ model_holds: [hold] }));
    assert.equal(items(page).length, 1);
    assert.ok(page.$('am-empty').hidden);
    page.render(dashboardState());
    assert.equal(items(page).length, 0);
    assert.ok(!page.$('am-empty').hidden);
    assert.equal(page.$('shell-bell-n').textContent, '0');
  });

});

describe('Hinweise panel: brain source', () => {
  const clash = { id: 'c1', path: 'Wiki/a.md', runs: ['acme/app#1', 'acme/app#2'], at: [T('11:00'), T('11:30')], reason: 'stale base', status: 'open' };
  async function openBrain(clashes: unknown, vitals: unknown) {
    const page = renderPage(DASHBOARD_HTML, undefined, {
      fetch: (url) => {
        if (url.startsWith('/api/v1/brain/clashes')) {
          if (clashes instanceof Error) throw clashes;
          return clashes;
        }
        if (url.startsWith('/api/v1/brain/vitals')) return vitals;
        return dashboardState();
      },
    });
    await settle();
    page.render(dashboardState());
    await settle();
    return page;
  }

  it('one open clash and 25 candidates: two new entries, counted, linking to the brain page', async () => {
    const page = await openBrain({ clashes: [clash] }, { candidates: 25 });
    assert.ok(page.fetches.some((f) => f.url === '/api/v1/brain/clashes?status=open'));
    assert.equal(items(page).length, 2);
    assert.equal(page.$('shell-bell-n').textContent, '2');
    assert.deepEqual(items(page).map((r) => r.querySelector('a')!.href).sort(), ['/brain#candidates', '/brain#clashes']);
    assert.match(page.$('am-list').textContent, /Wiki\/a\.md/);
    assert.match(page.$('am-list').textContent, /25 Kandidaten warten auf Review/);
    assert.ok(page.$('am-empty').hidden);
  });

  it('24 candidates and no clash: no brain entry', async () => {
    const page = await openBrain({ clashes: [] }, { candidates: 24 });
    assert.equal(page.$('shell-bell-n').textContent, '0');
    assert.ok(!page.$('am-empty').hidden);
  });

  it('404 brain_disabled: no brain entries and no error', async () => {
    const page = await openBrain({ __status: 404, error: { code: 'brain_disabled' } }, { __status: 404, error: { code: 'brain_disabled' } });
    assert.equal(page.$('shell-bell-n').textContent, '0');
    assert.ok(!page.$('am-empty').hidden);
    assert.doesNotMatch(page.$('am-list').textContent, /nicht erreichbar|brain/i);
  });

  it('a failing brain fetch is skipped silently', async () => {
    const page = await openBrain(new Error('down'), { candidates: 30 });
    assert.equal(page.$('shell-bell-n').textContent, '0');
  });
});
