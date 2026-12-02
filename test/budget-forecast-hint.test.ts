import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { renderPage, until } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E3-5 (#626): forecast hint (div.fc[role=status]) under the bar of each budget window. Clock of renderPage: 2026-10-30T12:00:00Z.
const RESET = '2026-10-30T14:00:00.000Z';
const ETA = '2026-10-30T13:00:00.000Z';
const hm = (iso: string) => new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const win = (o: Record<string, unknown> = {}) => ({
  used_tokens: 1_500_000, burn_rate_per_min: 2000, resets_at: RESET, percent: 75, percent_source: 'sdk',
  forecast: { limit_tokens: 2_000_000, limit_source: 'sdk', eta: ETA }, alert: false, by_role: {}, ...o,
});
const report = (five: Record<string, unknown>, seven: Record<string, unknown>) =>
  ({ five_hour: { window: 'five_hour', ...win(five) }, seven_day: { window: 'seven_day', ...win({ alert: false, percent: 40, forecast: { limit_tokens: 2e7, eta: null } }), ...seven }, generated_at: '2026-10-30T12:00:00.000Z' });
const gateState = (untilIso: string, window = 'five_hour') => {
  const s = dashboardState();
  (s.health as Record<string, unknown>).dispatch_gate = { reason: 'session_limit', window, until: untilIso, issue_identifier: 'acme/app#1' };
  return s;
};
async function overview(budget: unknown, state: unknown = dashboardState()) {
  const page = renderPage(DASHBOARD_HTML, state, {
    fetch: (url) => (url === '/api/v1/budget' ? budget : url === '/api/v1/state' ? state : url === '/api/v1/history' ? { recent: [] } : {}),
  });
  await until(() => page.fetches.some((f) => f.url === '/api/v1/budget'), 3_000, 'budget fetch');
  await new Promise((r) => setTimeout(r, 30));
  return page;
}
const text = (n: { textContent: string }) => n.textContent.replace(/\s+/g, ' ').trim();
const wins = (page: Awaited<ReturnType<typeof overview>>) => page.query('.budget-win');

describe('E3-5 forecast hint on the budget card', () => {
  it('alert: true with eta: amber hint with role=status, kind, title and the alert text; the line has only burn and reset', async () => {
    const page = await overview(report({ alert: true }, {}));
    const [five, seven] = wins(page);
    const hints = five!.querySelectorAll('.fc');
    assert.equal(hints.length, 1);
    assert.equal(hints[0]!.getAttribute('role'), 'status');
    assert.doesNotMatch(hints[0]!.className, /\bred\b/);
    assert.equal(text(hints[0]!.querySelectorAll('.fc-k')[0]!), 'Prognose');
    assert.equal(text(hints[0]!), `Prognose5-h-Limit in Sicht · 5-h-Fenster bei 75 % · Limit ca. ${hm(ETA)} · Reset ${hm(RESET)}`);
    const line = text(five!.querySelectorAll('.budget-win-text')[0]!);
    assert.match(line, new RegExp(`^laut SDK · Stand \\S+ · Burn 120k Tokens/h · Reset ${hm(RESET)}$`));
    assert.doesNotMatch(line, /Limit ca\.|pausiert/);
    assert.equal(seven!.querySelectorAll('.fc').length, 0);
  });

  it('hint comes after the line, below the bar', async () => {
    const page = await overview(report({ alert: true }, {}));
    const kids = wins(page)[0]!.children.map((c) => c.className.split(' ')[0]);
    assert.ok(kids.indexOf('fc') > kids.indexOf('budget-win-text'), kids.join());
  });

  it('100 %: red hint "Limit" with the reset time', async () => {
    const page = await overview(report({}, { percent: 100 }));
    const [five, seven] = wins(page);
    assert.equal(five!.querySelectorAll('.fc').length, 0);
    const hint = seven!.querySelectorAll('.fc')[0]!;
    assert.match(hint.className, /\bred\b/);
    assert.equal(hint.getAttribute('role'), 'status');
    assert.equal(text(hint), `Limit7-Tage-Limit erreicht · Reset ${hm(RESET)}`);
  });

  it('active dispatch pause: red hint with "Dispatch pausiert bis" below 100 %, line without pause text', async () => {
    const untilIso = '2026-10-30T13:30:00.000Z';
    const page = await overview(report({}, {}), gateState(untilIso));
    const five = wins(page)[0]!;
    assert.equal(text(five.querySelectorAll('.fc')[0]!), `Limit5-h-Limit erreicht · Dispatch pausiert bis ${hm(untilIso)}`);
    assert.doesNotMatch(text(five.querySelectorAll('.budget-win-text')[0]!), /pausiert/);
  });

  it('no alert, below 100 %: no hint in the DOM', async () => {
    const page = await overview(report({}, {}));
    assert.equal(page.query('.fc').length, 0);
  });
});
