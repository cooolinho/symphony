import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUDGET_CHART_JS } from '../src/http/budget-chart.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { type RenderOptions, renderPage, until } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// #624: the 5 h chart sits in a lasting <details> with a remembered state.
const KEY = 'budget.graph.open';
const NARROW = (q: string) => q.includes('max-width: 640px');
const win = (window: string) => ({ window, used_tokens: 1_000_000, burn_rate_per_min: 1000, resets_at: '2026-10-30T14:00:00.000Z', forecast: null, alert: false, by_role: { developer: 1000 } });
const report = { five_hour: win('five_hour'), seven_day: win('seven_day'), generated_at: '2026-10-30T12:00:00.000Z' };

async function overview(opts: RenderOptions = {}) {
  const state = dashboardState();
  const page = renderPage(DASHBOARD_HTML, state, {
    ...opts,
    fetch: (url) => (url === '/api/v1/budget' ? report : url === '/api/v1/state' ? state : url === '/api/v1/history' ? { recent: [] } : {}),
  });
  await until(() => page.fetches.some((f) => f.url === '/api/v1/budget'), 3_000, 'budget fetch');
  await new Promise((r) => setTimeout(r, 30));
  return page;
}
const details = (page: Awaited<ReturnType<typeof overview>>) => page.$('budget-body').children[1]!;

describe('#624 budget graph details', () => {
  it('has a details with the summary "Verlauf" around the chart, open by default on wide screens', async () => {
    const page = await overview();
    const d = details(page);
    assert.equal(d.tagName.toLowerCase(), 'details');
    assert.equal(d.id, 'budget-graph');
    assert.equal(d.querySelector('summary')!.textContent.trim(), 'Verlauf');
    assert.ok(d.querySelector('.b5h'));
    assert.equal(d.open, true);
  });

  it('is closed by default at <= 640 px', async () => {
    assert.equal(details(await overview({ matchMedia: NARROW })).open, false);
  });

  it('a stored value beats the default', async () => {
    assert.equal(details(await overview({ storage: { [KEY]: '0' } })).open, false);
    assert.equal(details(await overview({ storage: { [KEY]: '1' }, matchMedia: NARROW })).open, true);
  });

  it('toggle stores real changes only', async () => {
    const page = await overview();
    const d = details(page);
    d.dispatch('toggle');
    assert.equal(page.storage.has(KEY), false);
    d.open = false;
    d.dispatch('toggle');
    assert.equal(page.storage.get(KEY), '0');
    d.open = true;
    d.dispatch('toggle');
    assert.equal(page.storage.get(KEY), '1');
  });

  it('keeps the node and its state across renders', async () => {
    const page = await overview({ matchMedia: NARROW });
    const d = details(page);
    page.render(dashboardState());
    page.render(dashboardState());
    assert.equal(details(page), d);
    assert.equal(d.open, false);
    assert.ok(d.querySelector('.b5h'));
  });

  it('survives a throwing localStorage and follows matchMedia', async () => {
    const wide = await overview({ storage: 'throw' });
    assert.equal(details(wide).open, true);
    const narrow = await overview({ storage: 'throw', matchMedia: NARROW });
    const d = details(narrow);
    assert.equal(d.open, false);
    d.open = true;
    assert.doesNotThrow(() => d.dispatch('toggle'));
  });

  it('re-measures the chart when opened', () => {
    assert.match(BUDGET_CHART_JS, /chart\.measure = /);
    assert.match(BUDGET_CHART_JS, /new ResizeObserver\(\(\) => chart\.measure\(\)\)/);
    assert.match(DASHBOARD_HTML, /if \(shown\) fiveHour\(\)\.measure\(\)/);
  });
});
