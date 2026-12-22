import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { HEAD_JS } from '../src/http/overview-head.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { run, scriptContext } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueDetail, issueRow } from './helpers/page-fixtures.ts';

// #682: the duration forecast on the tasks page, the issue page and the overview.
type Obj = Record<string, any>;
const ctx = scriptContext(BASE_JS, ALERTS_JS, HEAD_JS);
const call = (expr: string, ...args: unknown[]) => {
  args.forEach((a, i) => (ctx['__a' + i] = a));
  return run(ctx, expr);
};
// Local time, so the clock text does not depend on the time zone of the test machine.
const NOW = new Date(2026, 11, 22, 12, 0).getTime();
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const forecast = (over: Obj = {}): Obj => ({
  eta: iso(NOW + 80 * MIN),
  start_at: null,
  remaining_seconds: 4800,
  overdue: false,
  usual_seconds: 3000,
  range: { p25_seconds: 3000, p75_seconds: 7800 },
  basis: { tier: 'complexity_type', issues: 12, complexity: 'M', type: 'feature', from_state: 'In progress' },
  reason: null,
  ...over,
});
const text = (f: unknown, now = NOW): string => call('durationForecastText(__a0, __a1)', f, now);
const basis = (f: unknown): string => call('durationBasisText(__a0)', f);

describe('duration forecast texts', () => {
  it('shows the clock on the same day and the date on another day', () => {
    assert.equal(text(forecast()), 'fertig ca. 13:20 (noch ≈ 1 h 20 min)');
    assert.equal(text(forecast({ eta: iso(new Date(2026, 11, 23, 9, 5).getTime()) })), 'fertig ca. 23.12. 09:05 (noch ≈ 21 h 5 min)');
    assert.equal(text(forecast({ eta: iso(NOW + 3 * 24 * 60 * MIN) })), 'fertig ca. 25.12. 12:00 (noch ≈ 3 d)');
    assert.equal(text(forecast({ eta: iso(NOW + 20_000) })), 'fertig ca. 12:00 (noch ≈ < 1 min)');
  });

  it('says "länger als üblich" for an overdue issue, never a negative rest', () => {
    assert.equal(text(forecast({ eta: null, overdue: true, remaining_seconds: 0 })), 'länger als üblich (üblich ≈ 50 min)');
    // The eta passed between two polls.
    assert.equal(text(forecast({ eta: iso(NOW - MIN) })), 'länger als üblich (üblich ≈ 50 min)');
  });

  it('names every reason instead of a time', () => {
    const reasons: Record<string, string> = {
      insufficient_data: 'zu wenig Vergleichsdaten',
      paused: 'pausiert',
      model_hold: 'Modell pausiert',
      dispatch_paused: 'Dispatch pausiert',
      waiting_for_sub_issues: 'wartet auf Sub-Issues',
      not_dispatchable: 'nicht startbar',
      blocker_without_forecast: 'Blocker ohne Prognose',
      blocker_cycle: 'Blocker im Kreis',
    };
    for (const [reason, words] of Object.entries(reasons)) assert.equal(text(forecast({ eta: null, reason })), `keine Prognose (${words})`);
    assert.equal(text(null), '');
  });

  it('explains the basis per tier', () => {
    assert.equal(basis(forecast()), 'aus 12 Issues mit Complexity M und Typ feature, üblich 50 min – 2 h 10 min (ab Spalte In progress)');
    assert.equal(basis(forecast({ basis: { tier: 'complexity', issues: 7, complexity: 'L', type: null, from_state: null } })), 'aus 7 Issues mit Complexity L, üblich 50 min – 2 h 10 min');
    assert.equal(basis(forecast({ basis: { tier: 'all', issues: 30, complexity: null, type: null, from_state: null } })), 'aus 30 abgeschlossenen Issues, üblich 50 min – 2 h 10 min');
    assert.equal(basis(forecast({ basis: null })), '');
  });
});

describe('tasks page: forecast on the cards', () => {
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
  const state = (rows: Obj[]) => dashboardState({ issues: rows });
  const open = (s: Obj) => renderPage(TASKS_HTML, s, { now: NOW, fetch: (url) => (url.includes('/history/') ? { entries: [] } : s) });

  it('shows the forecast on a card and nothing without one', async () => {
    const eta = NOW + 90 * MIN;
    const p = open(state([
      issueRow({ issue_id: '1', issue_identifier: 'acme/app#1', duration_forecast: forecast({ eta: iso(eta) }) }),
      issueRow({ issue_id: '2', issue_identifier: 'acme/app#2', duration_forecast: forecast({ eta: null, reason: 'insufficient_data' }) }),
      issueRow({ issue_id: '3', issue_identifier: 'acme/app#3', duration_forecast: null }),
    ]));
    await settle();
    const cards = p.query('.task-card');
    const etaOf = (id: string) => {
      const card = cards.find((c) => c.textContent.includes(id.replace('acme/app', '')))!;
      return card.querySelectorAll('.task-eta').map((n) => n.textContent);
    };
    assert.equal(cards.length, 3);
    assert.deepEqual(etaOf('acme/app#1'), ['fertig ca. 13:30 (noch ≈ 1 h 30 min)']);
    assert.deepEqual(etaOf('acme/app#2'), ['keine Prognose (zu wenig Vergleichsdaten)']);
    assert.deepEqual(etaOf('acme/app#3'), []);
  });
});

describe('issue page: Prognose and Grundlage', () => {
  const URL_ = 'http://127.0.0.1/issue?id=acme%2Fapp%231';
  const kv = (detail: Obj) => {
    const page = renderPage(AGENT_HTML, { detail: issueDetail(detail) }, { url: URL_, now: NOW });
    return page.$('life-kv').textContent;
  };

  it('shows the forecast with its basis for an open issue', () => {
    const content = kv({ duration_forecast: forecast({ eta: iso(NOW + 2 * 60 * MIN) }) });
    assert.match(content, /Prognose/);
    assert.match(content, /fertig ca\. 14:00 \(noch ≈ 2 h\)/);
    assert.match(content, /Grundlage/);
    assert.match(content, /aus 12 Issues mit Complexity M und Typ feature/);
  });

  it('shows the reason without a basis, and nothing for a closed issue', () => {
    const content = kv({ duration_forecast: forecast({ eta: null, reason: 'insufficient_data', basis: null, range: null }) });
    assert.match(content, /keine Prognose \(zu wenig Vergleichsdaten\)/);
    assert.doesNotMatch(content, /Grundlage/);
    assert.doesNotMatch(kv({ duration_forecast: null }), /Prognose/);
  });
});

describe('overview: total forecast in the subtitle', () => {
  const sub = (state: unknown): string => call('headSubtitle(__a0, __a1)', state, NOW);
  const total = (over: Obj = {}) => ({ generated_at: iso(NOW), eta: iso(NOW + 285 * MIN), remaining_seconds: 17100, issues: 4, overdue: 0, without: {}, ...over });
  const base = { issues: [], queue: [], health: { last_tick_at: iso(NOW - 2000) } };

  it('ends with the total and names the paused issues', () => {
    assert.equal(sub({ ...base, duration_forecast: total() }), '0 Teams spielen · 0 warten auf einen Slot · letzter Poll vor 2 s · Alles Offene fertig ca. 16:45');
    assert.match(sub({ ...base, duration_forecast: total({ without: { paused: 1, model_hold: 1 } }) }), / · Alles Offene fertig ca\. 16:45 \(ohne 2 pausierte Issues\)$/);
    assert.match(sub({ ...base, duration_forecast: total({ without: { dispatch_paused: 1 } }) }), /\(ohne 1 pausiertes Issue\)$/);
    assert.match(sub({ ...base, duration_forecast: total({ without: { insufficient_data: 2, blocker_cycle: 1 }, overdue: 1 }) }), /\(3 ohne Prognose, 1 länger als üblich\)$/);
  });

  it('says "keine Prognose" when nothing has a time, and stays unchanged without the field or open issues', () => {
    assert.match(sub({ ...base, duration_forecast: total({ eta: null, issues: 0, without: { insufficient_data: 3 } }) }), / · Alles Offene: keine Prognose \(3 ohne Prognose\)$/);
    assert.equal(sub(base), '0 Teams spielen · 0 warten auf einen Slot · letzter Poll vor 2 s');
    assert.equal(sub({ ...base, duration_forecast: total({ eta: null, issues: 0 }) }), '0 Teams spielen · 0 warten auf einen Slot · letzter Poll vor 2 s');
  });
});
