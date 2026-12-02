import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BASE_JS } from '../src/http/styles.ts';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { scriptContext, run } from './helpers/fake-dom.ts';

// E3-5 (#626): budgetForecast gives the per-window hint of the budget card; alerts() shares its amber texts.
const ctx = scriptContext(BASE_JS, ALERTS_JS);
const NOW = Date.parse('2026-10-31T10:00:00Z');
const T = (hm: string) => `2026-10-31T${hm}:00Z`;
const clock = (iso: string): string => { const d = new Date(iso); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const win = (o: Record<string, unknown> = {}) => ({ percent: 66, percent_source: 'sdk', alert: true, resets_at: T('13:00'), forecast: { eta: T('12:00') }, ...o });
const fc = (b: unknown, gate: unknown = null): any => { ctx.__b = b; ctx.__g = gate; ctx.__n = NOW; return JSON.parse(JSON.stringify(run(ctx, 'budgetForecast(__b, __g, __n)'))); };
const alertList = (b: unknown): any[] => { ctx.__s = { health: {} }; ctx.__b = b; return JSON.parse(JSON.stringify(run(ctx, 'alerts(__s, __b)'))); };

describe('budgetForecast', () => {
  it('amber with the alert text for alert: true and eta (sdk and estimate variants)', () => {
    const r = fc({ five_hour: win(), seven_day: win({ percent_source: 'calibrated' }) });
    assert.deepEqual(r.five_hour, { level: 'amber', title: '5-h-Limit in Sicht', text: `5-h-Fenster bei 66 % · Limit ca. ${clock(T('12:00'))} · Reset ${clock(T('13:00'))}` });
    assert.deepEqual(r.seven_day, { level: 'amber', title: '7-Tage-Limit in Sicht', text: `Beim aktuellen Verbrauch ist das Limit gegen ${clock(T('12:00'))} erreicht, Reset um ${clock(T('13:00'))}.` });
  });

  it('null without alert, without forecast, without eta and without budget', () => {
    const r = fc({ five_hour: win({ alert: false }), seven_day: win({ forecast: null }) });
    assert.deepEqual(r, { five_hour: null, seven_day: null });
    assert.equal(fc({ five_hour: win({ forecast: {} }) }).five_hour, null);
    assert.deepEqual(fc(null), { five_hour: null, seven_day: null });
  });

  it('red at 100 % and above with the reset time; red beats amber', () => {
    const r = fc({ five_hour: win({ percent: 100 }), seven_day: win({ percent: 112, alert: false }) });
    assert.deepEqual(r.five_hour, { level: 'red', title: '5-h-Limit erreicht', text: `Reset ${clock(T('13:00'))}` });
    assert.equal(r.seven_day.level, 'red');
    assert.equal(r.seven_day.title, '7-Tage-Limit erreicht');
    assert.equal(fc({ five_hour: win({ percent: 100, resets_at: null }) }).five_hour.text, 'Reset unbekannt');
  });

  it('percent_source none is never red', () => {
    assert.equal(fc({ five_hour: win({ percent: null, percent_source: 'none', alert: false }) }).five_hour, null);
  });

  it('an active dispatch pause makes the window red below 100 %, only for its window', () => {
    const gate = { window: 'seven_day', until: T('10:30') };
    const r = fc({ five_hour: win({ alert: false }), seven_day: win({ percent: 40, alert: false }) }, gate);
    assert.equal(r.five_hour, null);
    assert.deepEqual(r.seven_day, { level: 'red', title: '7-Tage-Limit erreicht', text: `Dispatch pausiert bis ${clock(T('10:30'))}` });
    assert.equal(fc({ seven_day: win({ percent: 40, alert: false }) }, { window: 'seven_day', until: T('09:00') }).seven_day, null);
  });

  it('hint and alert carry the same title and text for the same report', () => {
    const b = { generated_at: T('09:59'), five_hour: win(), seven_day: win({ percent_source: 'calibrated' }) };
    const hint = fc(b);
    const alerts = alertList(b).filter((a) => a.kind === 'budget');
    assert.equal(alerts.length, 2);
    assert.deepEqual(alerts.map((a) => [a.title, a.text]).sort(), [hint.five_hour, hint.seven_day].map((h: any) => [h.title, h.text]).sort());
  });

  it('the alert stays in the list at 100 % with alert: true', () => {
    const a = alertList({ five_hour: win({ percent: 100 }), seven_day: win({ alert: false }) }).filter((x) => x.kind === 'budget');
    assert.equal(a.length, 1);
    assert.equal(a[0].title, '5-h-Limit in Sicht');
  });
});
