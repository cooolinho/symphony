import assert from 'node:assert/strict';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { BRAIN_JS, BRAIN_PANELS_HTML } from '../src/http/overview-brain.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { createFakeDocument, parseHtml, run, type FakeElement } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E2-6 (#374), E2-9 (#384): Brain panels on the overview.
const NOW = Date.parse('2026-10-31T12:00:00Z');
const vitals = {
  notes_by_status: { approved: 3, candidate: 2, deprecated: 1, none: 0 },
  links: { total: 7, per_note: 1 }, orphans: 2, broken_links: 1, candidates: 2, writes_today: 4, reads_today: { total: 9, by_folder: [] },
  last_commit: { sha: 'abcdef1234', at: new Date(NOW - 5 * 60000).toISOString(), author: 'symphony' },
};
const access = [
  { at: '2026-10-31T11:00:00Z', role: 'developer', op: 'read', path_or_query: 'Notes/a.md', purpose: 'Kontext', result: 'ok' },
  { at: '2026-10-31T11:01:00Z', role: 'architect', op: 'search', path_or_query: 'inbox', purpose: '', result: 'ok' },
  { at: '2026-10-31T11:02:00Z', role: 'reviewer', op: 'write', path_or_query: 'Notes/b.md', purpose: 'Review', result: 'rejected', reason: 'window' },
  { at: '2026-10-31T11:03:00Z', role: null, op: 'list', path_or_query: 'x.md', purpose: 'Sync', result: 'ok' },
];

type Answer = { ok: boolean; status: number; body?: unknown } | Error;
function setup(answer?: (url: string) => Answer | Promise<Answer>, data: { vitals: unknown; access: unknown[]; clashes?: unknown } = { vitals, access }) {
  const urls: string[] = [];
  const root = parseHtml(BRAIN_PANELS_HTML);
  const fetch = async (url: string) => {
    urls.push(url);
    if (answer) {
      const a = await answer(url);
      if (a instanceof Error) throw a;
      return { ok: a.ok, status: a.status, json: async () => a.body ?? {} };
    }
    if (url.startsWith('/api/v1/brain/vitals')) return { ok: true, status: 200, json: async () => data.vitals };
    if (url.startsWith('/api/v1/brain/clashes')) return { ok: true, status: 200, json: async () => data.clashes ?? { clashes: [] } };
    return { ok: true, status: 200, json: async () => ({ access: data.access, next_before: null }) };
  };
  const ctx = vm.createContext({ document: createFakeDocument(root), fetch, setTimeout: (fn: () => void) => (fn(), 1), clearTimeout: () => {} });
  for (const src of [BASE_JS, ALERTS_JS, BRAIN_JS]) vm.runInContext(src, ctx);
  run(ctx, `Date.now = () => ${NOW}`);
  const $ = (id: string) => root.querySelector(`#${id}`) as FakeElement;
  return { ctx, urls, $, root };
}
type S = ReturnType<typeof setup>;
const withRows = (list: unknown[]) => setup(undefined, { vitals, access: list });

describe('Brain-Vitals', () => {
  it('shows four tiles with de-DE numbers and the colours of the mockup', async () => {
    const s = setup(undefined, { vitals: { ...vitals, notes_by_status: { approved: 1000, candidate: 284, deprecated: 0, none: 0 }, links: { total: 1284, per_note: 1 } }, access });
    await run(s.ctx, 'loadBrain()');
    const tiles = s.$('brain-tiles');
    assert.deepEqual(tiles.querySelectorAll('.ui-kpi-label').map((e) => e.textContent), ['Notizen', 'Kandidaten warten', 'Links', 'Waisen ohne Links']);
    const values = tiles.querySelectorAll('.ui-kpi-value');
    assert.deepEqual(values.map((e) => e.textContent), ['1.284', '2', '1.284', '2']);
    assert.deepEqual(values.map((e) => e.style.color || ''), ['', '#fbbf24', '#7dd3fc', '#c4b5fd']);
    assert.equal(s.$('brain-title').textContent, 'Brain-Vitals');
    assert.equal(s.$('brain-panel').hidden, false);
    assert.equal(s.$('brain-access').hidden, false);
  });

  it('shows the Obsidian button only for a valid obsidian_url', async () => {
    const s = setup(undefined, { vitals: { ...vitals, obsidian_url: 'obsidian://open?vault=b' }, access });
    await run(s.ctx, 'loadBrain()');
    const a = s.$('brain-obsidian').querySelector('a.ui-btn.ui-btn-36')!;
    assert.equal(a.textContent, 'In Obsidian öffnen ↗');
    assert.equal(a.getAttribute('href'), 'obsidian://open?vault=b');
    for (const url of [null, 'javascript:x']) {
      const t = setup(undefined, { vitals: { ...vitals, obsidian_url: url }, access });
      await run(t.ctx, 'loadBrain()');
      assert.equal(t.$('brain-obsidian').children.length, 0);
    }
  });

  it('builds the footer and shows conflicts only when there are some', async () => {
    const parts = (s: S) => s.$('brain-foot').querySelectorAll('.brain-foot-part').map((e) => e.textContent);
    const s = setup();
    await run(s.ctx, 'loadBrain()');
    assert.deepEqual(parts(s), ['4 Writes heute', '9 Reads', 'letzter Commit vor 5 min']);
    const one = setup(undefined, { vitals, access, clashes: { clashes: [{}] } });
    await run(one.ctx, 'loadBrain()');
    assert.deepEqual(parts(one), ['4 Writes heute', '9 Reads', '1 Konflikt', 'letzter Commit vor 5 min']);
    const two = setup(undefined, { vitals, access, clashes: { clashes: [{}, {}] } });
    await run(two.ctx, 'loadBrain()');
    assert.equal(parts(two)[2], '2 Konflikte');
    const none = setup(undefined, { vitals: { ...vitals, last_commit: null }, access });
    await run(none.ctx, 'loadBrain()');
    assert.deepEqual(parts(none), ['4 Writes heute', '9 Reads', 'noch kein Commit']);
  });

  it('keeps the panels when only the clash request fails', async () => {
    const s = setup((url) => (url.includes('clashes') ? new Error('down') : { ok: true, status: 200, body: url.includes('vitals') ? vitals : url.includes('clashes') ? { clashes: [] } : { access } }));
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-panel').hidden, false);
    assert.equal(s.$('brain-foot').querySelectorAll('.brain-foot-part').length, 3);
  });
});

describe('Brain-Zugriffe', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({
    at: new Date(NOW - i * 60000).toISOString(), role: 'developer', issue: 'acme/app#7', op: 'read', path_or_query: `Notes/n${i}.md`, purpose: 'p', result: 'ok',
  }));

  it('shows the 8 newest of 50 entries, one line each: time, role #issue, operation, note', async () => {
    const s = withRows(many(50));
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.urls.filter((u) => u.startsWith('/api/v1/brain/access')).length, 1);
    assert.ok(s.urls.includes('/api/v1/brain/access?limit=50'));
    const r = s.$('brain-access-list').querySelectorAll('li.brain-line');
    assert.equal(r.length, 8);
    assert.equal(r[0]!.querySelector('.brain-line-note')!.textContent, 'Notes/n0.md');
    assert.equal(r[7]!.querySelector('.brain-line-note')!.textContent, 'Notes/n7.md');
    for (const row of r) assert.equal(row.children.length, 4);
    assert.match(r[0]!.querySelector('.brain-line-t')!.textContent, /^\d\d:\d\d:\d\d$/);
    assert.equal(r[0]!.querySelector('.brain-line-who')!.textContent, 'Developer #7');
    assert.equal(r[0]!.querySelector('.brain-line-who')!.getAttribute('title'), 'Developer #7');
    assert.equal(r[0]!.querySelector('.brain-line-op')!.textContent, 'READ');
    assert.equal(r[0]!.querySelector('.brain-line-note')!.getAttribute('title'), 'Notes/n0.md');
    assert.equal(s.$('brain-count').textContent, '8 von 50');
  });

  it('has no chips, no search field, no day labels', async () => {
    const s = setup();
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.root.querySelector('#brain-q'), null);
    assert.equal(s.root.querySelector('#brain-roles'), null);
    assert.equal(s.root.querySelector('label.brain-search'), null);
    assert.equal(s.$('brain-access').querySelectorAll('button.ui-fchip').length, 0);
    assert.equal(s.$('brain-access').querySelectorAll('.brain-day').length, 0);
  });

  it('colours the operations', async () => {
    const mk = (op: string, extra = {}) => ({ at: '2026-10-31T11:00:00Z', role: 'developer', op, path_or_query: 'a.md', purpose: 'p', result: 'ok', ...extra });
    const s = withRows([mk('read'), mk('write'), mk('append'), mk('search'), mk('list'), mk('write', { result: 'rejected' })]);
    await run(s.ctx, 'loadBrain()');
    const ops = s.$('brain-access-list').querySelectorAll('.brain-line-op');
    assert.deepEqual(ops.map((o) => [o.textContent, o.style.color]), [
      ['READ', '#7dd3fc'], ['WRITE', '#fbbf24'], ['APPEND', '#fbbf24'], ['SEARCH', '#c4b5fd'], ['LIST', '#94a3b8'], ['ABGEWIESEN', '#f87171'],
    ]);
  });

  it('shows the quoted query for a search and the role name without issue', async () => {
    const s = withRows([
      { at: '2026-10-31T11:00:00Z', role: 'developer', op: 'search', path_or_query: 'zebra', result: 'ok' },
      { at: '2026-10-31T11:00:00Z', role: 'developer', issue: 'acme/app#331', op: 'read', path_or_query: 'Notes/a.md', result: 'rejected', reason: 'window' },
    ]);
    await run(s.ctx, 'loadBrain()');
    const r = s.$('brain-access-list').querySelectorAll('li.brain-line');
    assert.equal(r[0]!.querySelector('.brain-line-note')!.textContent, '„zebra“');
    assert.equal(r[0]!.querySelector('.brain-line-who')!.textContent, 'Developer');
    assert.equal(r[1]!.querySelector('.brain-line-who')!.textContent, 'Developer #331');
    assert.equal(r[1]!.querySelector('.brain-line-op')!.getAttribute('title'), 'window');
  });

  it('shows one empty line and 0 von 0', async () => {
    const s = withRows([]);
    await run(s.ctx, 'loadBrain()');
    const empty = s.$('brain-access-list').querySelectorAll('.brain-empty');
    assert.equal(empty.length, 1);
    assert.equal(empty[0]!.textContent, 'Noch keine Zugriffe');
    assert.equal(s.$('brain-access-list').querySelectorAll('li').length, 0);
    assert.equal(s.$('brain-count').textContent, '0 von 0');
  });

  it('counts n von n below 8 entries', async () => {
    const s = setup();
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-count').textContent, '4 von 4');
  });

  it('renders agent texts as text, never as markup', async () => {
    const s = withRows([{ at: '2026-10-31T11:00:00Z', role: 'developer', op: 'read', path_or_query: 'Notes/<img src=x>.md', result: 'ok' }]);
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-access-list').querySelectorAll('img').length, 0);
    assert.equal(s.$('brain-access-list').querySelector('.brain-line-note')!.textContent, 'Notes/<img src=x>.md');
  });

  it('links to the full list on the Brain page', () => {
    const a = parseHtml(BRAIN_PANELS_HTML).querySelector('#brain-access .section-head a')!;
    assert.equal(a.getAttribute('href'), '/brain#zugriffe');
    assert.equal(a.textContent, 'Alle auf der Brain-Seite →');
  });

  it('refreshes the masonry layout only after the rows are rendered', async () => {
    const s = setup();
    run(s.ctx, `var seen = []; function brainOnVisibility() { seen.push(document.querySelectorAll('#brain-access-list li.brain-line').length); }`);
    await run(s.ctx, 'loadBrain()');
    const seen = run(s.ctx, 'seen') as number[];
    assert.equal(seen[seen.length - 1], 4);
    assert.equal(s.$('brain-access').hidden, false);
  });

  it('keeps the result of the newer load when an older answer arrives late', async () => {
    let release: () => void = () => {};
    let n = 0;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup(async (url) => {
      if (url.startsWith('/api/v1/brain/vitals')) return { ok: true, status: 200, body: vitals };
      if (url.startsWith('/api/v1/brain/clashes')) return { ok: true, status: 200, body: { clashes: [] } };
      const mine = ++n;
      if (mine === 1) await gate;
      return { ok: true, status: 200, body: { access: mine === 1 ? access : access.slice(0, 1) } };
    });
    const first = run(s.ctx, 'loadBrain()');
    await run(s.ctx, 'loadBrain()');
    release();
    await first;
    assert.equal(s.$('brain-access-list').querySelectorAll('li.brain-line').length, 1);
  });
});

describe('without Brain', () => {
  const hiddenAll = (s: ReturnType<typeof setup>) => ['brain-panel', 'brain-access'].every((id) => s.$(id).hidden);
  for (const [name, answer] of [
    ['404 brain_disabled', { ok: false, status: 404, body: { error: { code: 'brain_disabled' } } }],
    ['network error', new Error('down')],
    ['invalid answer', { ok: true, status: 200, body: {} }],
  ] as const) {
    it(`hides both panels on ${name}`, async () => {
      const s = setup(() => answer);
      await run(s.ctx, 'loadBrain()');
      assert.ok(hiddenAll(s));
      assert.equal(s.$('brain-access-list').children.length, 0);
    });
  }

  it('hides a visible panel again when the next load fails', async () => {
    let up = true;
    const s = setup((url) => (up ? { ok: true, status: 200, body: url.includes('vitals') ? vitals : { access } } : new Error('down')));
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-panel').hidden, false);
    up = false;
    await run(s.ctx, 'loadBrain()');
    assert.ok(hiddenAll(s));
  });
});

describe('overview integration', () => {
  const settle = () => new Promise((r) => setImmediate(r));
  it('reloads every 30 s and shows the panels when the API answers', async () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState(), {
      fetch: (url) => (url.startsWith('/api/v1/brain/vitals') ? vitals : url.startsWith('/api/v1/brain/access') ? { access } : url.startsWith('/api/v1/brain/clashes') ? { clashes: [] } : dashboardState()),
    });
    await settle();
    assert.equal(page.$('brain-panel').hidden, false);
    assert.equal(page.$('brain-access-list').querySelectorAll('li.brain-line').length, 4);
    const before = page.fetches.length;
    const tick = page.intervals.find((i) => i.ms === 30000 && i.fn.name === 'loadBrain');
    assert.ok(tick, 'an interval of 30 s reloads the Brain');
    await tick!.fn();
    assert.ok(page.fetches.slice(before).some((f) => f.url === '/api/v1/brain/vitals'));
    assert.ok(page.fetches.slice(before).some((f) => f.url.startsWith('/api/v1/brain/access')));
  });

  it('keeps the panels hidden when the Brain API is down', async () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState(), {
      fetch: (url) => {
        if (url.includes('/brain/')) throw new Error('down');
        return dashboardState();
      },
    });
    await settle();
    assert.ok(['brain-panel', 'brain-access'].every((id) => page.$(id).hidden));
  });
});
