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

describe('E3-5 / E7-1 limit forecasts are no alerts (independent)', () => {
  it('the hint keeps its literal texts, the alert list has no budget entry', () => {
    const b = { generated_at: T('09:59'), five_hour: win(), seven_day: win({ percent_source: 'calibrated' }) };
    assert.equal(alertList(b).filter((x) => x.kind === 'budget').length, 0);
    const hint = fc(b);
    assert.deepEqual([hint.five_hour, hint.seven_day].map((x: any) => ({ title: x.title, text: x.text })), [
      { title: '5-h-Limit in Sicht', text: `5-h-Fenster bei 87 % · Limit ca. ${clock(T('11:40'))} · Reset ${clock(T('13:00'))}` },
      { title: '7-Tage-Limit in Sicht', text: `Beim aktuellen Verbrauch ist das Limit gegen ${clock(T('11:40'))} erreicht, Reset um ${clock(T('13:00'))}.` },
    ]);
  });

  it('no budget alert for alert: false, even at 100 %', () => {
    const a = alertList({ five_hour: win({ percent: 100, alert: false }), seven_day: win({ alert: false }) });
    assert.equal(a.filter((x) => x.kind === 'budget').length, 0);
  });

  it('amber hint text without resets_at has no Reset part', () => {
    const hint = fc({ five_hour: win({ resets_at: null }), seven_day: win({ resets_at: null, percent_source: 'calibrated' }) });
    assert.doesNotMatch(hint.five_hour.text, /Reset/);
    assert.doesNotMatch(hint.seven_day.text, /Reset/);
  });
});
