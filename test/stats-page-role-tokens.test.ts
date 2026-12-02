import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LOGS_HTML } from '../src/http/logs-page.ts';
import { ROLE_COLORS } from '../src/http/ui/palette.ts';
import { renderPage, until } from './helpers.ts';
import { analyticsFixture, entriesFixture } from './helpers/page-fixtures.ts';

// #624: tokens per role of the 5 h window on /stats.
const win = (window: string, byRole: Record<string, number>) => ({ window, used_tokens: 2_000_000, burn_rate_per_min: 1000, resets_at: '2026-10-30T14:00:00.000Z', forecast: null, alert: false, by_role: byRole });
const reportOf = (byRole: Record<string, number>) => ({ five_hour: win('five_hour', byRole), seven_day: win('seven_day', {}), generated_at: '2026-10-30T12:00:00.000Z' });

const load = async (budget: (() => unknown) | null) => {
  const page = renderPage(LOGS_HTML, undefined, {
    url: 'http://127.0.0.1/stats',
    fetch: (u: string) => {
      if (u === '/api/v1/budget') { if (!budget) throw new Error('offline'); return budget(); }
      return u.startsWith('/api/v1/history/entries') ? entriesFixture() : analyticsFixture();
    },
  });
  await until(() => page.$('log-count').textContent === '1', 3000, 'the page to load');
  await new Promise((r) => setTimeout(r, 30));
  return page;
};
const texts = (page: Awaited<ReturnType<typeof load>>, sel: string) => page.query(sel).map((n) => n.textContent.trim());

describe('statistics page: tokens per role', () => {
  it('shows role, share and tokens, descending, without zero roles', async () => {
    const page = await load(() => reportOf({ analyst: 640_000, developer: 1_200_000, tester: 0, reviewer: 160_000 }));
    assert.equal(page.$('h-role-tokens').textContent, 'Tokens je Rolle · 5-h-Fenster');
    assert.deepEqual(texts(page, '#role-tokens .rt-name'), ['Developer', 'Analyst', 'Reviewer']);
    assert.deepEqual(texts(page, '#role-tokens .rt-pct'), ['60 %', '32 %', '8 %']);
    assert.deepEqual(texts(page, '#role-tokens .rt-tok'), ['1.2M', '640k', '160k']);
    const bars = page.query('#role-tokens .ui-bar');
    assert.equal(bars.length, 3);
    assert.ok(bars[0]!.classList.contains('ui-bar-h6'));
    assert.equal(bars[0]!.querySelectorAll('.ui-bar-fill')[0]!.style.background, ROLE_COLORS.developer);
  });

  for (const [name, budget] of [
    ['a failing request', null],
    ['an error status', () => ({ __status: 500 })],
    ['no consumption', () => reportOf({ developer: 0 })],
    ['a wrong shape', () => analyticsFixture()],
  ] as const) {
    it(`shows an empty hint on ${name} and the other cards still render`, async () => {
      const page = await load(budget);
      assert.equal(page.query('#role-tokens .state.empty').length, 1);
      assert.ok(page.$('role-tokens').textContent.includes('Noch kein Verbrauch im 5-h-Fenster'));
      assert.ok(page.query('#role-summary tr').length > 1);
    });
  }
});
