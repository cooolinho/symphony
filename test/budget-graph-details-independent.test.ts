import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { LOGS_HTML } from '../src/http/logs-page.ts';
import { type RenderOptions, renderPage, until } from './helpers.ts';
import { analyticsFixture, dashboardState, entriesFixture } from './helpers/page-fixtures.ts';

// #624 (independent, derived from the issue): chart in <details>, remembered state, tokens per role on /stats.

const KEY = 'budget.graph.open';
const win = (window: string, by_role: Record<string, number> = { developer: 1000 }) => ({
  window, used_tokens: 3_000_000, burn_rate_per_min: 1500, resets_at: '2026-10-30T14:00:00.000Z', forecast: null, alert: false, by_role,
});
const report = (by_role?: Record<string, number>) => ({ five_hour: win('five_hour', by_role), seven_day: win('seven_day', by_role), generated_at: '2026-10-30T12:00:00.000Z' });

/** A matchMedia that really evaluates min-/max-width queries against a viewport width. */
function viewport(px: number): (q: string) => boolean {
  return (q) => {
    const max = /max-width:\s*(\d+)px/.exec(q);
    const min = /min-width:\s*(\d+)px/.exec(q);
    return (!max || px <= Number(max[1])) && (!min || px >= Number(min[1])) && !!(max || min);
  };
}

const T0 = Date.parse('2026-10-30T09:00:00.000Z');
const pts = Array.from({ length: 10 }, (_, i) => ({ at: new Date(T0 + (i + 1) * 18 * 60_000).toISOString(), percent: (i + 1) * 8, rejected: false }));
const SERIES = {
  range: 'window', now: '2026-10-30T12:00:00.000Z', from: '2026-10-30T09:00:00.000Z', to: '2026-10-30T14:00:00.000Z', percent_source: 'sdk', forecast: null,
  windows: [{ start: pts[0]!.at, resets_at: '2026-10-30T14:00:00.000Z', points: pts, peak: pts[9], over_limit: false, over_limit_at: null, pause: null, current: true }],
  summary: { windows: 1, over_limit: 0, paused_min: 0 },
};

async function overview(opts: RenderOptions = {}) {
  const state = dashboardState();
  const page = renderPage(DASHBOARD_HTML, state, {
    ...opts,
    fetch: (url) => (url.startsWith('/api/v1/budget/five-hour') ? SERIES : url === '/api/v1/budget' ? report() : url === '/api/v1/state' ? state : url === '/api/v1/history' ? { recent: [] } : {}),
  });
  await until(() => page.fetches.some((f) => f.url === '/api/v1/budget'), 3_000, 'budget fetch');
  await new Promise((r) => setTimeout(r, 30));
  return page;
}
type Page = Awaited<ReturnType<typeof overview>>;
const details = (page: Page) => {
  const found = page.$('budget-body').querySelectorAll('details');
  assert.equal(found.length, 1, 'exactly one <details> in #budget-body');
  return found[0]!;
};

describe('#624 independent: details in #budget-body', () => {
  it('has <summary>Verlauf</summary> and the chart inside, nothing else of the card', async () => {
    const page = await overview();
    const d = details(page);
    assert.equal(d.querySelectorAll('summary').length, 1);
    assert.equal(d.querySelector('summary')!.textContent.trim(), 'Verlauf');
    assert.ok(d.querySelector('.b5h'), 'chart host is inside the details');
    assert.ok(d.parentNode === page.$('budget-body') || page.$('budget-body').children.includes(d), 'details is a direct part of #budget-body');
  });

  for (const [width, open] of [[1920, true], [1280, true], [900, true], [641, true], [640, false], [390, false], [320, false]] as const) {
    it(`default at ${width} px: ${open ? 'open' : 'closed'} (no stored value)`, async () => {
      const page = await overview({ matchMedia: viewport(width) });
      assert.equal(details(page).open, open);
      assert.equal(page.storage.has(KEY), false, 'the default is not written to localStorage');
    });
  }

  it('a stored value wins at every width; garbage falls back to the default', async () => {
    assert.equal(details(await overview({ matchMedia: viewport(390), storage: { [KEY]: '1' } })).open, true);
    assert.equal(details(await overview({ matchMedia: viewport(1920), storage: { [KEY]: '0' } })).open, false);
    assert.equal(details(await overview({ matchMedia: viewport(1920), storage: { [KEY]: 'banana' } })).open, true);
    assert.equal(details(await overview({ matchMedia: viewport(390), storage: { [KEY]: '' } })).open, false);
  });

  it('closing and opening via toggle writes the value; a reload restores it', async () => {
    const page = await overview({ matchMedia: viewport(1920) });
    const d = details(page);
    d.open = false;
    d.dispatch('toggle');
    assert.equal(page.storage.get(KEY), '0');
    const reloaded = await overview({ matchMedia: viewport(1920), storage: Object.fromEntries(page.storage) });
    assert.equal(details(reloaded).open, false);
    const d2 = details(reloaded);
    d2.open = true;
    d2.dispatch('toggle');
    assert.equal(reloaded.storage.get(KEY), '1');
    const again = await overview({ matchMedia: viewport(390), storage: Object.fromEntries(reloaded.storage) });
    assert.equal(details(again).open, true);
  });

  it('a user choice survives polls and re-renders (same node, no reset to the default)', async () => {
    const page = await overview({ matchMedia: viewport(1920) });
    const d = details(page);
    d.open = false;
    d.dispatch('toggle');
    for (let i = 0; i < 3; i++) page.render(dashboardState());
    // the periodic budget poll re-renders the card as well
    for (const iv of page.intervals) { try { await iv.fn(); } catch { /* timers of other widgets */ } }
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(details(page), d, 'node identity kept');
    assert.equal(d.open, false, 'user choice kept');
    assert.ok(d.querySelector('.b5h'));
  });

  it('a throwing localStorage never breaks the card; matchMedia default applies; toggle does not throw', async () => {
    for (const [width, open] of [[1920, true], [390, false]] as const) {
      const page = await overview({ storage: 'throw', matchMedia: viewport(width) });
      const d = details(page);
      assert.equal(d.open, open);
      assert.ok(page.$('budget-body').children.length >= 3, 'the rest of the card is still rendered');
      d.open = !open;
      assert.doesNotThrow(() => d.dispatch('toggle'));
      page.render(dashboardState());
      assert.equal(d.open, !open);
    }
  });

  it('opening re-measures: the chart redraws with the now known plot width', async () => {
    const page = await overview({ matchMedia: viewport(390) });
    const d = details(page);
    assert.equal(d.open, false);
    const plot = () => page.query('.b5h-plot')[0];
    const viewBox = () => {
      const svg = plot()?.querySelector('svg');
      return svg ? String(svg.getAttribute('viewBox')) : null;
    };
    const before = viewBox();
    // the plot was laid out (width known) while the details was closed/hidden -> still the old drawing
    const p = plot();
    assert.ok(p, 'the chart has a plot');
    (p as unknown as { clientWidth: number }).clientWidth = 777;
    d.open = true;
    d.dispatch('toggle');
    const after = viewBox();
    assert.notEqual(after, before, 'redrawn after opening');
    assert.match(String(after), /^0 0 777 /);
  });

  it('keeps the window bars, burn and reset of both windows visible next to the details', async () => {
    const page = await overview({ matchMedia: viewport(390) });
    const body = page.$('budget-body');
    const text = body.textContent.replace(/\s+/g, ' ');
    assert.match(text, /5-h-Fenster/);
    assert.match(text, /Woche/);
    assert.match(text, /Burn/i);
    assert.match(text, /Reset/i);
    const d = details(page);
    assert.equal(d.querySelector('summary')!.textContent.includes('Burn'), false);
    // the window blocks are not inside the closed details
    assert.equal(d.textContent.includes('Woche'), false);
  });

  it('removes "Tokens je Rolle" and the role list from the overview', async () => {
    const state = dashboardState();
    const page = await overview();
    page.render(state);
    const html = page.$('budget-body').textContent;
    assert.equal(/Tokens je Rolle/i.test(html), false);
    assert.equal(/budget-role/.test(page.$('budget-body').textContent), false);
    assert.equal(/budgetRoles/.test(DASHBOARD_HTML), false);
    assert.equal(/\.budget-role/.test(DASHBOARD_HTML), false);
    assert.equal(/Tokens je Rolle/.test(DASHBOARD_HTML), false);
  });
});

describe('#624 independent: /stats tokens per role', () => {
  async function stats(budget: unknown | (() => unknown), extra: { calls?: string[] } = {}) {
    const page = renderPage(LOGS_HTML, undefined, {
      url: 'http://127.0.0.1/stats',
      fetch: (u: string) => {
        extra.calls?.push(u);
        if (u === '/api/v1/budget') {
          if (typeof budget === 'function') return (budget as () => unknown)();
          return budget;
        }
        return u.startsWith('/api/v1/history/entries') ? entriesFixture() : analyticsFixture();
      },
    });
    await until(() => page.$('log-count').textContent === '1', 3000, 'the page to load');
    await new Promise((r) => setTimeout(r, 30));
    return page;
  }
  const rows = (page: Awaited<ReturnType<typeof stats>>) => page.$('role-tokens').textContent.replace(/\s+/g, ' ').trim();

  it('uses by_role of the budget report (five_hour), descending, 0-token roles missing, with % and tokens', async () => {
    const calls: string[] = [];
    const page = await stats(report({ reviewer: 100_000, developer: 700_000, analyst: 200_000, tester: 0 }), { calls });
    const t = rows(page);
    const order = ['Developer', 'Analyst', 'Reviewer'].map((n) => t.indexOf(n));
    assert.ok(order.every((i) => i >= 0), t);
    assert.ok(order[0]! < order[1]! && order[1]! < order[2]!, `descending: ${t}`);
    assert.equal(/Tester/.test(t), false, 'zero-token role is missing');
    assert.match(t, /70\s?%/);
    assert.match(t, /20\s?%/);
    assert.match(t, /10\s?%/);
    assert.match(t, /700k/);
    assert.match(t, /200k/);
    assert.match(t, /100k/);
    assert.ok(calls.includes('/api/v1/budget'), 'budget report is fetched');
    assert.equal(calls.filter((c) => c.startsWith('/api/v1/budget')).every((c) => c === '/api/v1/budget'), true, 'endpoint is called unchanged');
  });

  it('gives every role label the full role name as title (a narrow column must not hide it)', async () => {
    const page = await stats(report({ 'test-engineer': 900_000, developer: 100_000 }));
    const labels = page.query('#role-tokens .rt-name');
    assert.equal(labels.length, 2);
    for (const l of labels) {
      const shown = l.textContent.trim();
      assert.ok(l.title && l.title.length > 0, 'title is set');
      assert.equal(l.title, shown, 'title carries the full name');
    }
    assert.equal(labels[0]!.title, 'Test-engineer');
  });

  it('is its own heading "Tokens je Rolle" and the "Rollen" card stays', async () => {
    const page = await stats(report({ developer: 5 }));
    assert.match(page.root.textContent, /Tokens je Rolle/);
    assert.ok(page.query('#rs-panel').length === 1);
    assert.ok(page.query('#role-summary tr').length > 1);
  });

  it('does not use the seven_day window', async () => {
    const r = report({ developer: 1000 });
    r.seven_day.by_role = { tester: 999_999 };
    const t = rows(await stats(r));
    assert.match(t, /Developer/);
    assert.equal(/Tester/.test(t), false);
  });

  for (const [name, b] of [
    ['rejection', () => { throw new Error('boom'); }],
    ['HTTP 500', { __status: 500 }],
    ['no consumption (empty by_role)', report({})],
    ['only zero tokens', report({ developer: 0, tester: 0 })],
    ['null report', null],
    ['missing by_role', { five_hour: { window: 'five_hour' }, seven_day: {} }],
    ['by_role garbage values', report({ developer: 'x' as unknown as number, tester: -5, reviewer: Number.NaN })],
  ] as const) {
    it(`empty hint instead of a crash on ${name}`, async () => {
      const page = await stats(b as never);
      assert.ok(rows(page).length > 0, 'a hint is shown');
      assert.equal(page.query('#role-tokens .ui-bar').length, 0);
      assert.ok(page.query('#role-summary tr').length > 1, 'the rest of the page still renders');
    });
  }
});
