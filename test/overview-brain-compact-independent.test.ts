import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BRAIN_HTML } from '../src/http/brain-page.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { BRAIN_CSS, BRAIN_PANELS_HTML } from '../src/http/overview-brain.ts';
import { parseHtml } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E5-2 (#630), independent acceptance tests: compact "Brain-Zugriffe" card on the overview. Derived from the issue,
// not from the code. The whole overview page runs with a frozen clock of 2026-10-30T12:00:00Z (renderPage).
type Obj = Record<string, any>;

const vitals = {
  notes_by_status: { candidate: 1, approved: 2, deprecated: 0, none: 0 }, links: { total: 3, per_note: 1 }, orphans: 0, broken_links: 0,
  candidates: 1, writes_today: 1, reads_today: { total: 1, by_folder: [] }, last_commit: null, obsidian_url: null,
};
const entry = (i: number, over: Obj = {}): Obj => ({
  at: new Date(Date.parse('2026-10-30T11:59:00Z') - i * 60000).toISOString(), role: 'developer', issue: 'acme/app#12', op: 'read',
  path_or_query: `Lessons/note-${i}.md`, purpose: 'Kontext', result: 'ok', ...over,
});
const many = (n: number): Obj[] => Array.from({ length: n }, (_, i) => entry(i));
const settle = () => new Promise((r) => setImmediate(r));

async function overview(access: Obj[] | null) {
  const page = renderPage(DASHBOARD_HTML, dashboardState(), {
    fetch: (url) => {
      if (url.startsWith('/api/v1/brain/vitals')) return access ? vitals : (() => { throw new Error('brain_disabled'); })();
      if (url.startsWith('/api/v1/brain/access')) return { access: access ?? [], next_before: null };
      if (url.startsWith('/api/v1/brain/clashes')) return { clashes: [] };
      return dashboardState();
    },
  });
  await settle();
  return page;
}
const lines = (page: Awaited<ReturnType<typeof overview>>) => page.$('brain-access').querySelectorAll('li');

describe('overview card "Brain-Zugriffe" (E5-2)', () => {
  it('shows at most 8 rows, newest first, from 50 loaded entries, and asks the API with limit=50', async () => {
    const page = await overview(many(50));
    const rows = lines(page);
    assert.equal(rows.length, 8);
    assert.deepEqual(rows.map((r) => r.textContent.includes(`note-${rows.indexOf(r)}.md`)), Array(8).fill(true));
    assert.ok(page.fetches.some((f) => f.url === '/api/v1/brain/access?limit=50'));
    assert.ok(page.fetches.every((f) => !f.url.startsWith('/api/v1/brain/access') || f.url === '/api/v1/brain/access?limit=50'));
  });

  it('each row carries time, role #issue, operation and the note with the full text in title', async () => {
    const long = 'Lessons/' + 'sehr-langer-pfad-'.repeat(12) + 'ende.md';
    const page = await overview([entry(0, { path_or_query: long, issue: 'acme/app#331', role: 'reviewer', op: 'write' })]);
    const row = lines(page)[0]!;
    const text = row.textContent;
    assert.match(text, /\d\d:\d\d/);
    assert.match(text, /Reviewer #331/);
    assert.match(text, /WRITE/i);
    assert.ok(text.includes(long));
    const withTitle = row.querySelectorAll('[title]').filter((e) => e.getAttribute('title') === long);
    assert.ok(withTitle.length >= 1, 'the full note is available as title');
    assert.ok(text.indexOf('Reviewer') < text.toUpperCase().indexOf('WRITE') && text.toUpperCase().indexOf('WRITE') < text.indexOf('Lessons/'));
  });

  it('the counter reads "8 von 50", "8 von 9", "8 von 8" and "n von n" below 8', async () => {
    for (const [n, want] of [[50, '8 von 50'], [9, '8 von 9'], [8, '8 von 8'], [7, '7 von 7'], [1, '1 von 1']] as const) {
      const page = await overview(many(n));
      assert.equal(page.$('brain-count').textContent, want, `${n} entries`);
      assert.equal(lines(page).length, Math.min(8, n));
      assert.ok(page.$('brain-access').querySelector('h2')!.textContent.startsWith('Brain-Zugriffe'));
    }
  });

  it('the header link says "Alle auf der Brain-Seite →" and points at /brain#zugriffe, which exists on the Brain page', async () => {
    const page = await overview(many(3));
    const a = page.$('brain-access').querySelectorAll('a').find((x) => x.textContent.trim() === 'Alle auf der Brain-Seite →');
    assert.ok(a, 'link found');
    assert.equal(a!.getAttribute('href'), '/brain#zugriffe');
    const head = page.$('brain-access').querySelector('.section-head')!;
    assert.ok(head.querySelectorAll('a').includes(a!), 'link sits in the card head');
    const brainPage = parseHtml(BRAIN_HTML);
    assert.ok(brainPage.querySelector('#zugriffe'), 'anchor target on /brain');
  });

  it('has no role chips, no search field, no day labels and no #brain-q / #brain-roles on the whole page', async () => {
    const page = await overview(many(20));
    const card = page.$('brain-access');
    assert.equal(card.querySelectorAll('button').length, 0);
    assert.equal(card.querySelectorAll('input').length, 0);
    assert.equal(card.querySelectorAll('.brain-day').length, 0);
    assert.equal(card.querySelectorAll('.ui-fchip').length, 0);
    for (const id of ['brain-q', 'brain-roles']) {
      assert.ok(!DASHBOARD_HTML.includes(`id="${id}"`), id);
      assert.ok(!BRAIN_PANELS_HTML.includes(`id="${id}"`), id);
    }
    assert.ok(!BRAIN_PANELS_HTML.includes('type="search"'));
  });

  it('dashboard.ts script no longer binds a search field or sets a filter profile on the overview', () => {
    assert.ok(!/brainBind\(\$\('brain-q'\)\)/.test(DASHBOARD_HTML));
    assert.ok(!DASHBOARD_HTML.includes("getElementById('brain-q')"));
    assert.ok(!/brainSetProfile\(/.test(DASHBOARD_HTML));
  });

  it('shows one line "Noch keine Zugriffe" for an empty log', async () => {
    const page = await overview([]);
    assert.equal(page.$('brain-access').hidden, false);
    assert.equal(lines(page).length, 0);
    const empty = page.$('brain-access-list').children;
    assert.equal(empty.length, 1);
    assert.equal(empty[0]!.textContent.trim(), 'Noch keine Zugriffe');
  });

  it('keeps the card hidden when the Brain is disabled', async () => {
    const page = await overview(null);
    assert.equal(page.$('brain-access').hidden, true);
    assert.equal(page.$('brain-panel').hidden, true);
  });

  it('is a section in the masonry container and the layout refresh hook exists', () => {
    assert.match(BRAIN_PANELS_HTML, /<section[^>]*id="brain-access"[^>]*\bhidden\b/);
    assert.ok(DASHBOARD_HTML.includes('brainOnVisibility'));
  });

  it('escapes agent-written paths and queries', async () => {
    const page = await overview([entry(0, { path_or_query: '<img src=x onerror=alert(1)>', op: 'search' })]);
    assert.equal(page.$('brain-access').querySelectorAll('img').length, 0);
    assert.ok(lines(page)[0]!.textContent.includes('<img src=x onerror=alert(1)>'));
  });
});

describe('overview card styles (E5-2)', () => {
  const css = `${BRAIN_CSS}`;
  it('truncates the note with an ellipsis on one line', () => {
    assert.match(css, /white-space:\s*nowrap/);
    assert.match(css, /text-overflow:\s*ellipsis/);
    assert.match(css, /overflow:\s*hidden/);
  });
  it('has a narrow-screen rule so the card cannot overflow at 390 px', () => {
    assert.match(css, /@media\s*\(max-width:\s*\d+px\)/);
    assert.match(css, /minmax\(0,\s*1fr\)/);
  });
});

describe('Brain page stays unchanged (E5-2)', () => {
  it('still has filter chips, search and the list in section "Zugriffe"', () => {
    const root = parseHtml(BRAIN_HTML);
    for (const id of ['zugriffe-roles', 'zugriffe-q', 'zugriffe-list', 'zugriffe-count']) assert.ok(root.querySelector(`#${id}`), id);
  });
});

describe('role column keeps the issue number (E5-2, review finding R1)', () => {
  it('the longest realistic role "test-engineer #16" is in the text and in the title of the role cell', async () => {
    const page = await overview([entry(0, { role: 'test-engineer', issue: 'acme/app#16' }), entry(1, { role: 'test-engineer', issue: 'acme/app#1234' })]);
    const rows = lines(page);
    for (const [i, want] of [[0, 'test-engineer #16'], [1, 'test-engineer #1234']] as const) {
      const who = rows[i]!.children.find((c) => c.className.includes('who'));
      assert.ok(who, 'role cell found');
      assert.equal(who!.textContent.trim(), want);
      assert.equal(who!.getAttribute('title'), want, 'full role and issue as hover text');
    }
  });

  it('the role column is at least 140 px wide, so the longest role fits without ellipsis', () => {
    const m = /\.brain-line\s*\{[^}]*grid-template-columns:\s*([^;]+);/.exec(BRAIN_CSS);
    assert.ok(m, 'grid rule');
    const cols = m![1]!.trim().split(/\s+(?![^(]*\))/);
    assert.equal(cols.length, 4);
    const px = /^(\d+)px$/.exec(cols[1]!);
    assert.ok(px ? Number(px[1]) >= 140 : /max-content|auto/.test(cols[1]!), `role column: ${cols[1]}`);
  });
});
