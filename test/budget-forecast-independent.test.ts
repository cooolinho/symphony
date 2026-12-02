import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { existsSync } from 'node:fs';
import { BASE_JS } from '../src/http/styles.ts';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { scriptContext, run } from './helpers/fake-dom.ts';
import { renderPage, until } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E3-5 (#626), independent of the developer's tests: derived from the issue text only.
const ctx = scriptContext(BASE_JS, ALERTS_JS);
const NOW = Date.parse('2026-10-31T10:00:00Z');
const T = (hm: string) => `2026-10-31T${hm}:00Z`;
const clock = (iso: string): string => { const d = new Date(iso); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const win = (o: Record<string, unknown> = {}) => ({ percent: 87, percent_source: 'sdk', alert: true, resets_at: T('13:00'), forecast: { eta: T('11:40') }, ...o });
const fc = (b: unknown, gate: unknown = null, now: unknown = NOW): any => { ctx.__b = b; ctx.__g = gate; ctx.__n = now; return JSON.parse(JSON.stringify(run(ctx, 'budgetForecast(__b, __g, __n)'))); };
const alertList = (b: unknown): any[] => { ctx.__s = { health: {} }; ctx.__b = b; return JSON.parse(JSON.stringify(run(ctx, 'alerts(__s, __b)'))); };

describe('E3-5 budgetForecast (independent)', () => {
  it('returns exactly the keys five_hour and seven_day, each null or { level, title, text }', () => {
    const r = fc({ five_hour: win(), seven_day: win({ alert: false }) });
    assert.deepEqual(Object.keys(r).sort(), ['five_hour', 'seven_day']);
    assert.deepEqual(Object.keys(r.five_hour).sort(), ['level', 'text', 'title']);
    assert.equal(r.seven_day, null);
  });

  it('amber text matches the concept wording: window name, percent, Limit ca., Reset', () => {
    const r = fc({ five_hour: win() });
    assert.equal(r.five_hour.level, 'amber');
    assert.equal(r.five_hour.title, '5-h-Limit in Sicht');
    assert.equal(r.five_hour.text, `5-h-Fenster bei 87 % · Limit ca. ${clock(T('11:40'))} · Reset ${clock(T('13:00'))}`);
  });

  it('alert only counts when strictly true (truthy values do not trigger)', () => {
    assert.equal(fc({ five_hour: win({ alert: 'yes' }) }).five_hour, null);
    assert.equal(fc({ five_hour: win({ alert: 1 }) }).five_hour, null);
  });

  it('alert: true without eta stays null below 100 %', () => {
    assert.equal(fc({ five_hour: win({ forecast: { eta: null } }) }).five_hour, null);
  });

  it('exactly 99 % is not red; 100 % is red even with alert: false and no forecast', () => {
    assert.equal(fc({ five_hour: win({ percent: 99, alert: false }) }).five_hour, null);
    const r = fc({ five_hour: win({ percent: 100, alert: false, forecast: null }) });
    assert.equal(r.five_hour.level, 'red');
    assert.equal(r.five_hour.title, '5-h-Limit erreicht');
    assert.match(r.five_hour.text, new RegExp(clock(T('13:00'))));
  });

  it('red text names the reset only when the state reports no pause; no "pausiert" then', () => {
    const r = fc({ seven_day: win({ percent: 100 }) });
    assert.equal(r.seven_day.title, '7-Tage-Limit erreicht');
    assert.doesNotMatch(r.seven_day.text, /pausiert/);
    assert.match(r.seven_day.text, /Reset/);
  });

  it('pause of the other window does not turn this window red', () => {
    const r = fc({ five_hour: win({ alert: false, percent: 30 }), seven_day: win({ alert: false, percent: 30 }) }, { window: 'five_hour', until: T('10:45') });
    assert.equal(r.five_hour.level, 'red');
    assert.equal(r.five_hour.text, `Dispatch pausiert bis ${clock(T('10:45'))}`);
    assert.equal(r.seven_day, null);
  });

  it('pause at 100 % names the pause, not just the reset', () => {
    const r = fc({ five_hour: win({ percent: 100 }) }, { window: 'five_hour', until: T('10:45') });
    assert.equal(r.five_hour.text, `Dispatch pausiert bis ${clock(T('10:45'))}`);
  });

  it('a pause in the past or a gate without until is ignored', () => {
    const b = { five_hour: win({ alert: false, percent: 30 }) };
    assert.equal(fc(b, { window: 'five_hour', until: T('09:59') }).five_hour, null);
    assert.equal(fc(b, { window: 'five_hour' }).five_hour, null);
    assert.equal(fc(b, undefined).five_hour, null);
  });

  it('pause makes a window with an amber alert red (red beats amber)', () => {
    const r = fc({ five_hour: win() }, { window: 'five_hour', until: T('10:45') });
    assert.equal(r.five_hour.level, 'red');
  });

  it('does not mutate the report', () => {
    const b = { five_hour: win(), seven_day: win({ percent: 100 }) };
    const before = JSON.stringify(b);
    fc(b, { window: 'five_hour', until: T('10:45') });
    assert.equal(JSON.stringify(b), before);
  });
});

describe('E3-5 alert list unchanged (independent)', () => {
  it('budget alerts keep their pre-change literal texts', () => {
    const b = { generated_at: T('09:59'), five_hour: win(), seven_day: win({ percent_source: 'calibrated' }) };
    const a = alertList(b).filter((x) => x.kind === 'budget');
    assert.equal(a.length, 2);
    assert.deepEqual(a.map((x) => ({ title: x.title, text: x.text, href: x.href, at: x.at })), [
      { title: '5-h-Limit in Sicht', text: `5-h-Fenster bei 87 % · Limit ca. ${clock(T('11:40'))} · Reset ${clock(T('13:00'))}`, href: '/stats', at: T('09:59') },
      { title: '7-Tage-Limit in Sicht', text: `Beim aktuellen Verbrauch ist das Limit gegen ${clock(T('11:40'))} erreicht, Reset um ${clock(T('13:00'))}.`, href: '/stats', at: T('09:59') },
    ]);
  });

  it('no budget alert for alert: false, even at 100 % (red is a card hint only)', () => {
    const a = alertList({ five_hour: win({ percent: 100, alert: false }), seven_day: win({ alert: false }) });
    assert.equal(a.filter((x) => x.kind === 'budget').length, 0);
  });

  it('amber text without resets_at has no Reset part, same in hint and alert', () => {
    const b = { five_hour: win({ resets_at: null }), seven_day: win({ resets_at: null, percent_source: 'calibrated' }) };
    const hint = fc(b);
    const al = alertList(b).filter((x) => x.kind === 'budget');
    assert.doesNotMatch(hint.five_hour.text, /Reset/);
    assert.equal(al[0].text, hint.five_hour.text);
    assert.equal(al[1].text, hint.seven_day.text);
  });
});

// ---- Fake DOM of the overview page. renderPage clock: 2026-10-30T12:00:00Z ----
const RESET = '2026-10-30T14:00:00.000Z';
const ETA = '2026-10-30T13:00:00.000Z';
const hm = (iso: string) => new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dwin = (o: Record<string, unknown> = {}) => ({
  window: 'five_hour', used_tokens: 1_000_000, burn_rate_per_min: 1000, resets_at: RESET, percent: 50, percent_source: 'sdk',
  forecast: { limit_tokens: 2_000_000, limit_source: 'sdk', eta: null }, alert: false, by_role: {}, ...o,
});
async function overview(five: Record<string, unknown>, seven: Record<string, unknown>, state: any = dashboardState()) {
  const budget = { five_hour: dwin(five), seven_day: dwin({ window: 'seven_day', ...seven }), generated_at: '2026-10-30T12:00:00.000Z' };
  const page = renderPage(DASHBOARD_HTML, state, {
    fetch: (url) => (url === '/api/v1/budget' ? budget : url === '/api/v1/state' ? state : url === '/api/v1/history' ? { recent: [] } : {}),
  });
  await until(() => page.fetches.some((f) => f.url === '/api/v1/budget'), 3_000, 'budget fetch');
  await new Promise((r) => setTimeout(r, 30));
  return page;
}
const txt = (n: { textContent: string }) => n.textContent.replace(/\s+/g, ' ').trim();
const hintCount = (w: any) => w.querySelectorAll('[role="status"]').length;

describe('E3-5 budget card (independent)', () => {
  it('both windows can show a hint at the same time, amber and red, each under its own bar', async () => {
    const page = await overview({ alert: true, percent: 66, forecast: { limit_tokens: 2e6, eta: ETA } }, { percent: 100 });
    const [five, seven] = page.query('.budget-win');
    assert.equal(hintCount(five), 1);
    assert.equal(hintCount(seven), 1);
    const a = five!.querySelectorAll('[role="status"]')[0]!;
    const r = seven!.querySelectorAll('[role="status"]')[0]!;
    assert.ok(txt(a).startsWith('Prognose'));
    assert.ok(txt(a).includes('5-h-Limit in Sicht'));
    assert.ok(txt(r).startsWith('Limit'));
    assert.ok(txt(r).includes('7-Tage-Limit erreicht'));
    assert.doesNotMatch(r.className, /(^|\s)amber(\s|$)/);
  });

  it('hint text equals "<Prognose|Limit> · title · text" of the alert for the same report (amber)', async () => {
    const budget = { generated_at: '2026-10-30T12:00:00.000Z', five_hour: dwin({ alert: true, percent: 66, forecast: { limit_tokens: 2e6, eta: ETA } }), seven_day: dwin({ window: 'seven_day' }) };
    ctx.__s = { health: {} }; ctx.__b = budget;
    const alert = (JSON.parse(JSON.stringify(run(ctx, 'alerts(__s, __b)'))) as any[]).find((a) => a.kind === 'budget');
    const page = await overview({ alert: true, percent: 66, forecast: { limit_tokens: 2e6, eta: ETA } }, {});
    const hint = txt(page.query('.budget-win')[0]!.querySelectorAll('[role="status"]')[0]!);
    assert.ok(hint.includes(alert.title), hint);
    assert.ok(hint.includes(alert.text), hint);
    assert.ok(hint.indexOf(alert.title) < hint.indexOf(alert.text));
    assert.equal(alert.text, `5-h-Fenster bei 66 % · Limit ca. ${hm(ETA)} · Reset ${hm(RESET)}`);
  });

  it('the line above the bar never carries the forecast, at 100 %, with pause, or with eta', async () => {
    const untilIso = '2026-10-30T13:30:00.000Z';
    const s = dashboardState() as any;
    s.health.dispatch_gate = { reason: 'session_limit', window: 'five_hour', until: untilIso, issue_identifier: 'acme/app#1' };
    const page = await overview({ alert: true, percent: 100, forecast: { limit_tokens: 2e6, eta: ETA } }, { alert: true, percent: 66, forecast: { limit_tokens: 2e7, eta: ETA } }, s);
    for (const w of page.query('.budget-win')) {
      const line = txt(w.querySelectorAll('.budget-win-text')[0]!);
      assert.doesNotMatch(line, /Limit ca\.|Limit erreicht|pausiert|in Sicht/, line);
      assert.match(line, /Reset/);
    }
  });

  it('hint is a sibling of the line element, one per window', async () => {
    const page = await overview({ percent: 100 }, {});
    const five = page.query('.budget-win')[0]!;
    assert.equal(hintCount(five), 1);
    assert.equal(five.querySelectorAll('.budget-win-text')[0]!.querySelectorAll('[role="status"]').length, 0);
    assert.equal(page.query('.budget-win')[1]!.querySelectorAll('[role="status"]').length, 0);
  });

  it('pause below 100 % and no alert: red hint, "Dispatch pausiert bis" with the clock', async () => {
    const untilIso = '2026-10-30T13:15:00.000Z';
    const s = dashboardState() as any;
    s.health.dispatch_gate = { reason: 'session_limit', window: 'seven_day', until: untilIso, issue_identifier: 'acme/app#1' };
    const page = await overview({}, { percent: 40 }, s);
    const [five, seven] = page.query('.budget-win');
    assert.equal(hintCount(five), 0);
    assert.equal(txt(seven!.querySelectorAll('[role="status"]')[0]!), `Limit7-Tage-Limit erreicht · Dispatch pausiert bis ${hm(untilIso)}`);
  });

  it('empty report (no data) shows no hint', async () => {
    const page = await overview({ used_tokens: 0, percent: null, percent_source: 'none', forecast: null }, { used_tokens: 0, percent: null, percent_source: 'none', forecast: null });
    assert.equal(page.query('.budget-win [role="status"]').length, 0);
  });
});

describe('E3-5 screenshots (independent)', () => {
  for (const f of ['prognose-1920', 'prognose-390', 'limit-1920', 'limit-390']) {
    it(`docs/screenshots/masonry-e3-5-budget-${f}.png exists`, () => {
      assert.ok(existsSync(`docs/screenshots/masonry-e3-5-budget-${f}.png`));
    });
  }
});
