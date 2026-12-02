import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { LOGS_HTML } from '../src/http/logs-page.ts';
import { TOKENS_CSS } from '../src/http/ui/tokens.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueRow } from './helpers/page-fixtures.ts';

// E3-3 (#625), independent acceptance tests: system card 3 x 2 without sparklines, KPI card 4 x 2 with "Runden".

const GB = 1073741824;
const settle = () => new Promise((r) => setTimeout(r, 40));

function sample(over: Record<string, unknown> = {}) {
  return {
    at: '2026-11-30T10:00:00Z', cpu_percent: 36, memory: { used_bytes: 11 * GB, total_bytes: 31 * GB }, load: { one: 2.31, five: 2, fifteen: 1.5 },
    disks: [{ name: 'state', path: '/d', used_bytes: 402 * GB, total_bytes: 465 * GB, device: 1 }],
    gpu: null, ...over,
  };
}
function system(cur = sample(), host: Record<string, unknown> | null = { hostname: 'build-01', container: 'symphony', uptime_seconds: 2 * 86400 + 4 * 3600 }) {
  return { current: cur, history: [sample({ cpu_percent: 10 }), sample({ cpu_percent: 20 }), cur], gpu: cur.gpu, cpu_count: 8, host, usage: null };
}
function stateWith(running: number, max: number): any {
  const s: any = dashboardState();
  s.counts = { ...s.counts, running, queued: 1 };
  s.health = { ...s.health, max_concurrent_agents: max, tracker_api: { remaining: 4120, limit: 5000, reset_at: null, observed_at: '2026-11-30T10:00:00Z' } };
  return s;
}
async function page(state: any, sys: unknown = system()) {
  const p = renderPage(DASHBOARD_HTML, state, { fetch: (url: string) => (url.startsWith('/api/v1/system') ? sys : state) });
  await settle();
  return p;
}
const sysCards = (p: any) => [...p.$('system-cards').children] as any[];
const kpiTiles = (p: any) => [...p.$('stats-tiles').children] as any[];
const lbl = (c: any) => c.byClass('syscard-label')[0].textContent;
const rowFor = (id: string, rounds: unknown) => ({ ...issueRow(), issue_id: id, issue_identifier: `acme/app#${id}`, review_rounds: rounds });

describe('E3-3 QA: System card', () => {
  it('shows exactly CPU, RAM, Disk, Load, Slots, GitHub API, each with title, value and bar', async () => {
    const p = await page(stateWith(2, 4));
    const cards = sysCards(p);
    assert.deepEqual(cards.map(lbl), ['CPU', 'RAM', 'Disk', 'Load', 'Slots', 'GitHub API']);
    for (const c of cards) {
      assert.ok(c.byClass('mono')[0].textContent.length > 0, `${lbl(c)} has a value`);
      assert.equal(c.byClass('ui-bar').length, 1, `${lbl(c)} has one bar`);
    }
  });

  it('has no sparkline (svg / ui-spark) anywhere in the system card, also with GPU data', async () => {
    const gpu = { utilization_percent: 50, memory_used_mib: 1, memory_total_mib: 2, temperature_c: 60 };
    const p = await page(stateWith(1, 4), system(sample({ gpu })));
    const cards = sysCards(p);
    assert.equal(cards.length, 6, 'GPU gets no own tile');
    for (const c of cards) {
      assert.equal(c.find((e: any) => e.tagName === 'svg').length, 0);
      assert.equal(c.byClass('ui-spark').length, 0);
      assert.equal(c.byClass('syscard-sub').length, 0);
    }
    assert.equal(p.$('system-cards').find((e: any) => e.tagName === 'svg').length, 0);
  });

  it('two disks still give one Disk tile (not two)', async () => {
    const cur = sample({ disks: [
      { name: 'state', path: '/d', used_bytes: 10 * GB, total_bytes: 100 * GB, device: 1 },
      { name: 'workspace', path: '/w', used_bytes: 50 * GB, total_bytes: 100 * GB, device: 2 },
    ] });
    const cards = sysCards(await page(stateWith(0, 4), system(cur)));
    assert.equal(cards.filter((c) => lbl(c) === 'Disk').length, 1);
    assert.equal(cards.length, 6);
  });

  it('Slots shows "running / max", e.g. 2 / 4, and the bar follows the occupancy', async () => {
    const slots = sysCards(await page(stateWith(2, 4)))[4];
    assert.equal(lbl(slots), 'Slots');
    assert.equal(`${slots.byClass('mono')[0].textContent} ${slots.byClass('syscard-unit')[0].textContent}`, '2 / 4');
    assert.equal(slots.byClass('ui-bar')[0].getAttribute('aria-valuenow'), '50');
  });

  it('Slots at 0 and at full capacity', async () => {
    const zero = sysCards(await page(stateWith(0, 3)))[4];
    assert.equal(zero.byClass('mono')[0].textContent, '0');
    assert.equal(zero.byClass('syscard-unit')[0].textContent, '/ 3');
    const full = sysCards(await page(stateWith(3, 3)))[4];
    assert.equal(full.byClass('mono')[0].textContent, '3');
    assert.equal(full.byClass('ui-bar')[0].getAttribute('aria-valuenow'), '100');
  });

  it('keeps the traffic-light colour: bar of a 97 % disk is not the plain disk colour', async () => {
    const hot = sample({ disks: [{ name: 'state', path: '/d', used_bytes: 97 * GB, total_bytes: 100 * GB, device: 1 }] });
    const calm = sample({ disks: [{ name: 'state', path: '/d', used_bytes: 10 * GB, total_bytes: 100 * GB, device: 1 }] });
    const colourOf = (c: any) => JSON.stringify(c.byClass('ui-bar')[0].children.map((x: any) => x.style));
    const hotDisk = sysCards(await page(stateWith(0, 4), system(hot)))[2];
    const calmDisk = sysCards(await page(stateWith(0, 4), system(calm)))[2];
    assert.equal(hotDisk.byClass('ui-bar')[0].getAttribute('aria-valuenow'), '97');
    assert.notEqual(colourOf(hotDisk), colourOf(calmDisk));
  });

  it('host and uptime stand in the card head as "<host> · seit <uptime>"', async () => {
    const p = await page(stateWith(1, 4));
    assert.equal((p.$('system-host') as any).textContent, 'build-01 · seit 2 d 4 h');
  });

  it('without system data the six tiles still exist and show an empty value', async () => {
    const p = renderPage(DASHBOARD_HTML, stateWith(1, 4), { fetch: (url: string) => { if (url.startsWith('/api/v1/system')) throw new Error('down'); return stateWith(1, 4); } });
    await settle();
    const cards = sysCards(p);
    assert.equal(cards.length, 6);
    assert.equal(cards[0].byClass('mono')[0].textContent, '—');
    assert.equal(lbl(cards[4]), 'Slots');
  });

  it('CSS: 3 columns, 2 columns up to 640 px', () => {
    assert.match(DASHBOARD_HTML, /\.syscards \{[^}]*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
    assert.doesNotMatch(DASHBOARD_HTML, /\.syscards \{[^}]*auto-fit/);
    const m = /@media \(max-width: 640px\) \{([\s\S]*?)\n  \}/g;
    const blocks = [...DASHBOARD_HTML.matchAll(m)].map((x) => x[1]);
    assert.ok(blocks.some((b) => /\.syscards \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(b!)));
  });

  it('the page script no longer builds sparklines for the system card', () => {
    assert.doesNotMatch(DASHBOARD_HTML, /sparkline\(\s*(history|trend)/);
    assert.doesNotMatch(DASHBOARD_HTML, /pushTrend|trend\.slots|trend\.github/);
  });
});

describe('E3-3 QA: KPI card', () => {
  it('has eight tiles in order, Running with "/ max"', () => {
    const s = stateWith(2, 4);
    const t = kpiTiles(renderPage(DASHBOARD_HTML, s));
    assert.deepEqual(t.map((x) => x.byClass('label')[0].textContent), ['Running', 'Up next', 'Waiting', 'Blocked', 'Tokens', 'Est. cost', 'Agent-Zeit', 'Runden']);
    assert.equal(t[0].byClass('value')[0].textContent.replace(/\s+/g, ' ').trim().startsWith('02'), true);
    assert.match(t[0].byClass('of')[0].textContent, /\/\s*04/);
  });

  it('keeps today\'s tones: Running green when active / gray when idle, Blocked red when > 0', () => {
    const busy: any = stateWith(2, 4);
    busy.counts.blocked = 3;
    const t = kpiTiles(renderPage(DASHBOARD_HTML, busy));
    assert.ok(t[0].classList.contains('tone-green'));
    assert.ok(t[3].classList.contains('tone-red'));
    for (const i of [4, 5, 6]) assert.ok(t[i].classList.contains('tone-cyan'));
    const idle: any = stateWith(0, 4);
    idle.counts.blocked = 0;
    const u = kpiTiles(renderPage(DASHBOARD_HTML, idle));
    assert.ok(u[0].classList.contains('tone-gray'));
    assert.ok(u[3].classList.contains('tone-gray'));
  });

  it('"Runden" sums review_rounds of all rows; subtitle "Review-Runden"', () => {
    const s = stateWith(1, 4);
    s.issues = [rowFor('1', 2), rowFor('2', 0), rowFor('3', 4)];
    s.blocked = [];
    const last = kpiTiles(renderPage(DASHBOARD_HTML, s))[7];
    assert.equal(last.byClass('value')[0].textContent, '06');
    assert.equal(last.byClass('sub')[0].textContent, 'Review-Runden');
  });

  it('"Runden" is 0 without rows', () => {
    const s = stateWith(0, 4);
    s.issues = [];
    s.blocked = [];
    s.queue = [];
    const last = kpiTiles(renderPage(DASHBOARD_HTML, s))[7];
    assert.match(last.byClass('value')[0].textContent, /^0+$/);
  });

  it('"Runden" tolerates rows with missing, null or non-numeric review_rounds', () => {
    const s = stateWith(1, 4);
    s.issues = [rowFor('1', 3), rowFor('2', null), rowFor('3', undefined), rowFor('4', 'x')];
    s.blocked = [];
    const last = kpiTiles(renderPage(DASHBOARD_HTML, s))[7];
    assert.equal(last.byClass('value')[0].textContent, '03');
  });

  it('"Runden" counts a row once when it appears in issues and blocked', () => {
    const s = stateWith(1, 4);
    s.issues = [rowFor('1', 2)];
    s.blocked = [rowFor('1', 2), rowFor('2', 1)];
    const last = kpiTiles(renderPage(DASHBOARD_HTML, s))[7];
    assert.equal(last.byClass('value')[0].textContent, '03');
  });

  it('"Runden" with a single row shows the rounds of that row', () => {
    const s = stateWith(1, 4);
    s.issues = [rowFor('1', 1)];
    const p = renderPage(DASHBOARD_HTML, s);
    assert.equal(kpiTiles(p)[7].byClass('value')[0].textContent, '01');
  });

  it('CSS: 4 columns, 2 columns up to 640 px, only for #stats-tiles', () => {
    assert.match(DASHBOARD_HTML, /#stats-tiles \{ grid-template-columns: repeat\(4, minmax\(0, 1fr\)\)/);
    const blocks = [...DASHBOARD_HTML.matchAll(/@media \(max-width: 640px\) \{([\s\S]*?)\n  \}/g)].map((x) => x[1]);
    assert.ok(blocks.some((b) => /#stats-tiles \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(b!)));
  });
});

describe('E3-3 QA: unchanged parts', () => {
  it('shared .stats rule in tokens.ts keeps auto-fit, so other pages are not affected', () => {
    assert.match(TOKENS_CSS, /\.stats \{[^}]*repeat\(auto-fit, minmax\(150px, 1fr\)\)/);
    assert.doesNotMatch(TOKENS_CSS, /stats-tiles/);
  });

  it('the statistics page keeps its sparklines', () => {
    assert.match(LOGS_HTML, /sparkline\(trend,/);
  });

  it('the review_rounds field exists in /api/v1/state sources and no new "rounds" total field was added', () => {
    const orch = fs.readFileSync(new URL('../src/orchestrator/orchestrator.ts', import.meta.url), 'utf8');
    assert.match(orch, /review_rounds/);
    assert.doesNotMatch(orch, /review_rounds_total|total_review_rounds/);
  });

  it('screenshots of both cards exist for 1920 px and 390 px, compact in height at 1920 px', () => {
    const dir = new URL('../docs/screenshots/', import.meta.url);
    const size = (f: string) => {
      const b = fs.readFileSync(new URL(f, dir));
      assert.equal(b.subarray(1, 4).toString(), 'PNG');
      return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    };
    for (const w of ['1920', '390']) {
      for (const k of ['system', 'kpi']) assert.ok(size(`masonry-e3-3-system-kpi-${w}-${k}.png`).h > 50);
    }
    assert.ok(size('masonry-e3-3-system-kpi-1920-system.png').h <= 260 * 2, 'system card at most ~230 px (+ tolerance, maybe 2x scale)');
    assert.ok(size('masonry-e3-3-system-kpi-1920-kpi.png').h <= 230 * 2, 'KPI card at most ~200 px (+ tolerance, maybe 2x scale)');
  });
});

describe('E3-3 QA: KPI labels stay readable (review finding R1)', () => {
  it('every KPI tile carries label and subtitle as full-text tooltip', () => {
    const s = stateWith(2, 4);
    s.issues = [rowFor('1', 2), rowFor('2', 1)];
    const t = kpiTiles(renderPage(DASHBOARD_HTML, s));
    assert.equal(t.length, 8);
    for (const tile of t) {
      const label = tile.byClass('label')[0].textContent.trim();
      const sub = tile.byClass('sub')[0].textContent.trim();
      const title = tile.getAttribute('title');
      assert.ok(title, `tile ${label} has a title`);
      assert.ok(title.includes(label), `title of ${label} names the label: ${title}`);
      assert.ok(title.includes(sub), `title of ${label} names the subtitle: ${title}`);
    }
    assert.equal(t[7].getAttribute('title'), 'Runden · Review-Runden');
  });

  it('the tooltip also exists for the empty state (no rows, no counts)', () => {
    const s = stateWith(0, 4);
    s.issues = [];
    s.blocked = [];
    const t = kpiTiles(renderPage(DASHBOARD_HTML, s));
    assert.ok(t[7].getAttribute('title')?.startsWith('Runden'));
  });

  it('CSS: KPI labels and subtitles are not cut with an ellipsis (only #stats-tiles scoped rules)', () => {
    const rules = [...DASHBOARD_HTML.matchAll(/#stats-tiles[^{}]*\{([^}]*)\}/g)].map((m) => m[0]);
    assert.ok(rules.length > 0);
    for (const r of rules) assert.doesNotMatch(r, /text-overflow:\s*ellipsis/, `no ellipsis in: ${r}`);
    const sub = rules.find((r) => /#stats-tiles \.stat \.sub/.test(r) && /overflow-wrap|white-space:\s*normal|word-break/.test(r));
    assert.ok(sub, 'the subtitle may wrap instead of being cut');
  });

  it('the page script keeps the KPI tooltip free of the system card ellipsis rule (tile labels not hidden)', () => {
    assert.doesNotMatch(DASHBOARD_HTML, /#stats-tiles \.stat \.label[^{}]*\{[^}]*overflow:\s*hidden/);
  });
});
