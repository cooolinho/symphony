import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { TOKENS_CSS } from '../src/http/ui/tokens.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E3-3 (#625): System card as 3 x 2 tiles without sparklines, KPI card as 4 x 2 tiles with "Runden".

const GB = 1073741824;
const sample = (cpu: number) => ({
  at: '2026-11-30T10:00:00Z', cpu_percent: cpu, memory: { used_bytes: 8 * GB, total_bytes: 16 * GB }, load: { one: 1, five: 1, fifteen: 1 },
  disks: [{ name: 'state', path: '/d', used_bytes: 20 * GB, total_bytes: 100 * GB, device: 1 }, { name: 'workspace', path: '/w', used_bytes: 97 * GB, total_bytes: 100 * GB, device: 2 }],
  gpu: { utilization_percent: 10, memory_used_mib: 1, memory_total_mib: 2, temperature_c: 40 },
});
const systemData = () => {
  const history = [sample(10), sample(20), sample(30)];
  return { current: history.at(-1), history, gpu: history[0]!.gpu, cpu_count: 4, host: { hostname: 'build-01', container: 'symphony', uptime_seconds: 187200 }, usage: null };
};
const fetchFor = (state: unknown) => (url: string) => (url.startsWith('/api/v1/system') ? systemData() : state);
const row = (id: string, rounds: number) => ({ ...(dashboardState().issues[0] ?? {}), issue_id: id, issue_identifier: id, review_rounds: rounds });

const tiles = (page: ReturnType<typeof renderPage>) => [...page.$('stats-tiles').children];
const labelOf = (t: any) => t.byClass('label')[0]!.textContent;

describe('E3-3 System card', () => {
  const state: any = dashboardState();
  state.counts = { ...state.counts, running: 2 };
  state.health = { ...state.health, max_concurrent_agents: 4 };
  const page = renderPage(DASHBOARD_HTML, state, { fetch: fetchFor(state) });

  it('shows exactly six tiles without sparkline or sub line', async () => {
    await new Promise((r) => setTimeout(r, 30));
    const cards = [...page.$('system-cards').children];
    assert.deepEqual(cards.map((c: any) => c.byClass('syscard-label')[0].textContent), ['CPU', 'RAM', 'Disk', 'Load', 'Slots', 'GitHub API'].slice(0, cards.length));
    assert.equal(cards.length, 6);
    for (const c of cards as any[]) {
      assert.equal(c.find((e: any) => e.tagName === 'svg').length, 0);
      assert.equal(c.byClass('syscard-sub').length, 0);
    }
  });

  it('Slots shows running / max, Disk shows the fuller disk with a red dot', () => {
    const cards = [...page.$('system-cards').children] as any[];
    const slots = cards[4];
    assert.equal(slots.byClass('mono')[0].textContent, '2');
    assert.equal(slots.byClass('syscard-unit')[0].textContent, '/ 4');
    assert.equal(slots.byClass('ui-bar')[0].getAttribute('aria-valuenow'), '50');
    const disk = cards[2];
    assert.equal(disk.byClass('ui-bar')[0].getAttribute('aria-valuenow'), '97');
    assert.match(disk.getAttribute('title'), /State/);
    assert.match(disk.getAttribute('title'), /Workspaces/);
  });

  it('the head reads "<host> · seit <uptime>" with the container as tooltip', () => {
    const host = page.$('system-host') as any;
    assert.equal(host.textContent, 'build-01 · seit 2 d 4 h');
    assert.equal(host.getAttribute('title'), 'Container symphony');
  });

  it('CSS: 3 columns, 2 columns up to 640 px, no pushTrend', () => {
    assert.match(DASHBOARD_HTML, /\.syscards \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
    const narrow = DASHBOARD_HTML.slice(DASHBOARD_HTML.lastIndexOf('@media (max-width: 640px) {'));
    assert.match(narrow.slice(0, narrow.indexOf('\n  }\n')), /\.syscards \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
    assert.doesNotMatch(DASHBOARD_HTML, /pushTrend/);
  });
});

describe('E3-3 KPI card', () => {
  it('shows eight tiles, "Runden" sums review_rounds of issues and blocked once per issue', () => {
    const state: any = dashboardState();
    state.issues = [row('a', 2), row('b', 1)];
    state.blocked = [row('c', 3), row('a', 2)];
    const page = renderPage(DASHBOARD_HTML, state);
    const list = tiles(page) as any[];
    assert.deepEqual(list.map(labelOf), ['Running', 'Up next', 'Waiting', 'Blocked', 'Tokens', 'Est. cost', 'Agent-Zeit', 'Runden']);
    const last = list[7];
    assert.equal(last.byClass('value')[0].textContent, '06');
    assert.equal(last.byClass('sub')[0].textContent, 'Review-Runden');
    assert.ok(last.classList.contains('tone-violet'));
    assert.match(list[0].byClass('of')[0].textContent, /^ \/ /);
  });

  it('without rows "Runden" is 00 and gray', () => {
    const state: any = dashboardState();
    state.issues = [];
    state.blocked = [];
    const last = (tiles(renderPage(DASHBOARD_HTML, state)) as any[])[7];
    assert.equal(last.byClass('value')[0].textContent, '00');
    assert.ok(last.classList.contains('tone-gray'));
  });

  it('the grid is scoped to #stats-tiles; the shared .stats rule stays', () => {
    assert.match(DASHBOARD_HTML, /#stats-tiles \{ grid-template-columns: repeat\(4, minmax\(0, 1fr\)\);/);
    const narrow = DASHBOARD_HTML.slice(DASHBOARD_HTML.lastIndexOf('@media (max-width: 640px) {'));
    assert.match(narrow.slice(0, narrow.indexOf('\n  }\n')), /#stats-tiles \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/);
    assert.match(TOKENS_CSS, /\.stats \{ display: grid; grid-template-columns: repeat\(auto-fit, minmax\(150px, 1fr\)\); gap: 10px; \}/);
    assert.doesNotMatch(TOKENS_CSS, /tone-violet/);
  });
});
