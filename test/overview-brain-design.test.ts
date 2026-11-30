import assert from 'node:assert/strict';
import vm from 'node:vm';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { BRAIN_CSS, BRAIN_JS, BRAIN_PANELS_HTML } from '../src/http/overview-brain.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { createFakeDocument, parseHtml, run, type FakeElement } from './helpers/fake-dom.ts';

// E2-9 (#384): independent tests derived from the acceptance criteria (mockup values, markup, filters, 404).
const NOW = Date.parse('2026-10-31T12:00:00Z');
const vitals = {
  notes_by_status: { approved: 1000, candidate: 284, deprecated: 0, none: 0 },
  links: { total: 31, per_note: 1 }, orphans: 5, broken_links: 0, candidates: 4, writes_today: 12, reads_today: { total: 1234567, by_folder: [] },
  obsidian_url: null as string | null,
  last_commit: { sha: 'abc', at: new Date(NOW - 2 * 3600_000).toISOString(), author: 'x' } as { sha: string; at: string; author: string } | null,
};
type Row = Record<string, unknown>;
const mk = (over: Row = {}): Row => ({ at: '2026-10-31T11:00:00Z', role: 'developer', issue: 'acme/app#331', op: 'read', path_or_query: 'Notes/a.md', purpose: 'Grund', result: 'ok', ...over });

type Answer = { ok: boolean; status: number; body?: unknown } | Error;
function setup(data: { vitals?: unknown; access?: Row[]; clashes?: unknown } = {}, override?: (url: string) => Answer | undefined) {
  const root = parseHtml(BRAIN_PANELS_HTML);
  const fetch = async (url: string) => {
    const o = override?.(url);
    if (o instanceof Error) throw o;
    if (o) return { ok: o.ok, status: o.status, json: async () => o.body ?? {} };
    const body = url.startsWith('/api/v1/brain/vitals') ? (data.vitals ?? vitals)
      : url.startsWith('/api/v1/brain/clashes') ? (data.clashes ?? { clashes: [] })
        : { access: data.access ?? [mk()], next_before: null };
    return { ok: true, status: 200, json: async () => body };
  };
  const ctx = vm.createContext({ document: createFakeDocument(root), fetch, setTimeout: (fn: () => void) => (fn(), 1), clearTimeout: () => {} });
  for (const src of [BASE_JS, ALERTS_JS, BRAIN_JS]) vm.runInContext(src, ctx);
  run(ctx, `Date.now = () => ${NOW}`);
  const $ = (id: string) => root.querySelector(`#${id}`) as FakeElement;
  return { ctx, $, root };
}
const list = (s: ReturnType<typeof setup>) => s.$('brain-access-list');

/** Declarations of the CSS rule whose selector list contains `sel`, whitespace-normalised. */
function rule(css: string, sel: string): string {
  const flat = css.replace(/\s+/g, ' ');
  const out: string[] = [];
  for (const m of flat.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1]!.split(',').map((x) => x.trim()).includes(sel)) out.push(m[2]!.trim());
  }
  assert.ok(out.length, `no CSS rule for ${sel}`);
  return out.join(' ');
}
const hasDecl = (decls: string, d: string) => assert.ok(decls.replace(/\s+/g, ' ').replace(/ ?, ?/g, ',').includes(d.replace(/ ?, ?/g, ',')), `"${d}" missing in "${decls}"`);

describe('Brain styles from the mockup (inlined in the overview)', () => {
  const page = DASHBOARD_HTML;
  it('is part of the page CSS', () => {
    assert.ok(page.replace(/\s+/g, ' ').includes(BRAIN_CSS.replace(/\s+/g, ' ').trim().slice(0, 80)));
  });
  it('vitals: 2x2 grid with gap 10px and a mono footer that wraps', () => {
    const grid = rule(BRAIN_CSS, '.brain-tiles');
    hasDecl(grid, 'display: grid');
    hasDecl(grid, 'repeat(2, minmax(0, 1fr))');
    hasDecl(grid, 'gap: 10px');
    const foot = rule(BRAIN_CSS, '.brain-foot');
    hasDecl(foot, 'flex-wrap: wrap');
    hasDecl(foot, 'gap: 6px 14px');
    assert.match(foot, /12px var\(--mono\)/);
    assert.match(foot, /var\(--fg-3/);
  });
  it('access panel: flex column with gap 12px; count in mono 12px', () => {
    const p = rule(BRAIN_CSS, '.brain-access');
    hasDecl(p, 'display: flex');
    hasDecl(p, 'flex-direction: column');
    hasDecl(p, 'gap: 12px');
    assert.match(rule(BRAIN_CSS, '#brain-count'), /12px var\(--mono\)/);
  });
  it('search field: min-height 44, radius 14, trough rgba(0,0,0,.25)', () => {
    const s = rule(BRAIN_CSS, '.brain-search');
    hasDecl(s, 'min-height: 44px');
    hasDecl(s, 'border-radius: 14px');
    hasDecl(s, 'rgba(0,0,0,.25)');
  });
  it('day label is sky #7dd3fc', () => {
    assert.match(rule(BRAIN_CSS, '.brain-day'), /color: #7dd3fc/i);
  });
  it('row grid 64px 104px minmax(0, 1fr), gap 4px 12px, padding 11px 8px, top line', () => {
    const r = rule(BRAIN_CSS, '.brain-acc');
    hasDecl(r, 'grid-template-columns: 64px 104px minmax(0,1fr)');
    hasDecl(r, 'gap: 4px 12px');
    hasDecl(r, 'padding: 11px 8px');
    hasDecl(r, 'border-top: 1px solid rgba(255,255,255,.06)');
  });
  it('typography of the row columns', () => {
    assert.match(rule(BRAIN_CSS, '.brain-time'), /12\.5px var\(--mono\)/);
    assert.match(rule(BRAIN_CSS, '.brain-time'), /var\(--fg-2/);
    assert.match(rule(BRAIN_CSS, '.brain-role'), /font-size: 12\.5px/);
    const op = rule(BRAIN_CSS, '.brain-op');
    assert.match(op, /11\.5px var\(--mono\)/);
    hasDecl(op, 'letter-spacing: .06em');
    const name = rule(BRAIN_CSS, '.brain-name');
    assert.match(name, /font-size: 13\.5px/);
    assert.match(name, /font-weight: 500/);
    hasDecl(name, 'overflow-wrap: anywhere');
    const folder = rule(BRAIN_CSS, '.brain-folder');
    assert.match(folder, /font-size: 12px/);
    assert.match(folder, /var\(--fg-3/);
    const purpose = rule(BRAIN_CSS, '.brain-purpose');
    assert.match(purpose, /font-size: 12\.5px/);
    assert.match(purpose, /font-style: italic/);
    assert.match(purpose, /var\(--fg-2/);
    assert.match(rule(BRAIN_CSS, '.brain-purpose.brain-nopurpose'), /color: #7c879b/i);
  });
  it('the sr class exists in the page styles', () => {
    assert.match(DASHBOARD_HTML, /\.sr\b[^{]*\{[^}]*(clip|position: absolute)/);
  });
});

describe('Brain-Vitals: Kacheln, Button, Fußzeile', () => {
  it('formats with de-DE thousands separators in all four tiles and in the footer', async () => {
    const s = setup({ vitals: { ...vitals, links: { total: 12345, per_note: 1 }, orphans: 1000 } });
    await run(s.ctx, 'loadBrain()');
    assert.deepEqual(s.$('brain-tiles').querySelectorAll('.ui-kpi-value').map((e) => e.textContent), ['1.284', '4', '12.345', '1.000']);
    assert.ok(s.$('brain-foot').textContent.includes('1.234.567 Reads'));
  });
  it('colours: Notizen default (fg-strong), amber, sky, violet #c4b5fd', async () => {
    const s = setup();
    await run(s.ctx, 'loadBrain()');
    const colors = s.$('brain-tiles').querySelectorAll('.ui-kpi-value').map((e) => String(e.style.color || ''));
    assert.equal(colors[0], '');
    assert.match(colors[1]!, /^#f(b|a)[0-9a-f]{4}$/i);
    assert.equal(colors[2]!.toLowerCase(), '#7dd3fc');
    assert.equal(colors[3]!.toLowerCase(), '#c4b5fd');
    assert.match(rule(DASHBOARD_HTML, '.ui-kpi-value'), /var\(--fg-strong\)/);
  });
  it('has four tiles in the tiles container and the head contains title and action host', async () => {
    const s = setup();
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-tiles').querySelectorAll('.ui-kpi').length, 4);
    const head = s.$('brain-panel').querySelector('.section-head')!;
    assert.ok(head.querySelector('#brain-title'));
    assert.ok(head.querySelector('#brain-obsidian'));
  });
  it('Obsidian button: 36px link with the exact label, http(s) and obsidian:// accepted, hidden otherwise', async () => {
    for (const url of ['https://notes.example/vault', 'obsidian://open?vault=brain']) {
      const s = setup({ vitals: { ...vitals, obsidian_url: url } });
      await run(s.ctx, 'loadBrain()');
      const a = s.$('brain-panel').querySelector('.section-head a')!;
      assert.ok(a, url);
      assert.equal(a.getAttribute('href'), url);
      assert.equal(a.textContent, 'In Obsidian öffnen ↗');
      assert.ok(a.classList.contains('ui-btn-36'));
    }
    for (const url of [null, '', 'javascript:alert(1)']) {
      const s = setup({ vitals: { ...vitals, obsidian_url: url } });
      await run(s.ctx, 'loadBrain()');
      assert.equal(s.$('brain-panel').querySelectorAll('a').length, 0, String(url));
    }
  });
  it('removes the button again when a later load has no obsidian_url', async () => {
    let url: string | null = 'obsidian://open?vault=b';
    const s = setup({}, (u) => (u.startsWith('/api/v1/brain/vitals') ? { ok: true, status: 200, body: { ...vitals, obsidian_url: url } } : undefined));
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-panel').querySelectorAll('a').length, 1);
    url = null;
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-panel').querySelectorAll('a').length, 0);
  });
  it('footer text: "<n> Writes heute · <n> Reads · letzter Commit vor <Dauer>" without conflicts', async () => {
    const s = setup();
    await run(s.ctx, 'loadBrain()');
    const foot = s.$('brain-foot').textContent.replace(/\s+/g, ' ');
    assert.ok(foot.includes('12 Writes heute'));
    assert.ok(foot.includes('Reads'));
    assert.ok(!/Konflikt/.test(foot));
    assert.match(foot, /letzter Commit vor 2 h/);
    assert.ok(foot.indexOf('Writes') < foot.indexOf('Reads') && foot.indexOf('Reads') < foot.indexOf('Commit'));
  });
  it('footer shows Konflikt/Konflikte between Reads and Commit, "noch kein Commit" without one', async () => {
    const s = setup({ clashes: { clashes: [{}, {}, {}] }, vitals: { ...vitals, last_commit: null } });
    await run(s.ctx, 'loadBrain()');
    const foot = s.$('brain-foot').textContent.replace(/\s+/g, ' ');
    assert.ok(foot.includes('3 Konflikte'));
    assert.ok(foot.includes('noch kein Commit'));
    assert.ok(foot.indexOf('Reads') < foot.indexOf('Konflikte') && foot.indexOf('Konflikte') < foot.indexOf('noch kein Commit'));
  });
  it('footer has no Konflikte when the clash list is empty or the clash call answers 404/500', async () => {
    for (const bad of [{ ok: false, status: 404 }, { ok: false, status: 500 }, new Error('x')] as Answer[]) {
      const s = setup({}, (u) => (u.startsWith('/api/v1/brain/clashes') ? bad : undefined));
      await run(s.ctx, 'loadBrain()');
      assert.equal(s.$('brain-panel').hidden, false);
      assert.ok(!s.$('brain-foot').textContent.includes('Konflikt'));
    }
  });
});

describe('Brain-Zugriffe: kompakte Zeilen', () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => mk({ at: new Date(NOW - i * 60000).toISOString(), path_or_query: `Notes/n${i}.md` }));
  it('compact line CSS: four columns, one-line height, ellipsis, no overflow on 390 px', () => {
    const r = rule(BRAIN_CSS, '.brain-line');
    hasDecl(r, 'grid-template-columns: 62px 104px 72px minmax(0,1fr)');
    hasDecl(r, 'padding: 5px 2px');
    hasDecl(r, 'line-height: 18px');
    hasDecl(rule(BRAIN_CSS, '.brain-line > *'), 'min-width: 0');
    for (const sel of ['.brain-line-who', '.brain-line-note']) {
      hasDecl(rule(BRAIN_CSS, sel), 'text-overflow: ellipsis');
      hasDecl(rule(BRAIN_CSS, sel), 'white-space: nowrap');
    }
    assert.match(BRAIN_CSS.replace(/\s+/g, ' '), /@media \(max-width: 640px\) \{[^@]*\.brain-line-note \{ grid-column: 1 \/ -1/);
    hasDecl(rule(BRAIN_CSS, '.brain-all'), 'white-space: nowrap');
  });
  it('the card has title, counter and the link in the head; no chips, search or day labels', async () => {
    const s = setup({ access: many(50) });
    await run(s.ctx, 'loadBrain()');
    assert.equal(s.$('brain-access-title').textContent.replace(/\s+/g, ' ').trim(), 'Brain-Zugriffe 8 von 50');
    const a = s.root.querySelector('#brain-access .section-head a')!;
    assert.equal(a.getAttribute('href'), '/brain#zugriffe');
    assert.equal(a.textContent, 'Alle auf der Brain-Seite →');
    for (const sel of ['#brain-q', '#brain-roles', 'label.brain-search', '.brain-day', 'button.ui-fchip']) assert.equal(s.root.querySelector(sel), null, sel);
    assert.equal(list(s).querySelectorAll('li.brain-line').length, 8);
  });
  it('row: time | role #issue | operation | note with the full text in title', async () => {
    const s = setup({ access: [mk(), mk({ op: 'search', path_or_query: 'zebra' }), mk({ role: 'architect', issue: undefined })] });
    await run(s.ctx, 'loadBrain()');
    const r = list(s).querySelectorAll('li.brain-line');
    assert.match(r[0]!.querySelector('.brain-line-t')!.textContent, /^\d\d:\d\d:\d\d$/);
    assert.equal(r[0]!.querySelector('.brain-line-who')!.textContent, 'Developer #331');
    assert.equal(r[0]!.querySelector('.brain-line-op')!.textContent, 'READ');
    assert.equal(r[0]!.querySelector('.brain-line-note')!.getAttribute('title'), 'Notes/a.md');
    assert.equal(r[1]!.querySelector('.brain-line-note')!.textContent, '„zebra“');
    assert.equal(r[2]!.querySelector('.brain-line-who')!.textContent, 'Architect');
  });
  it('empty state is one line "Noch keine Zugriffe"', async () => {
    const s = setup({ access: [] });
    await run(s.ctx, 'loadBrain()');
    assert.equal(list(s).querySelectorAll('.brain-empty').length, 1);
    assert.equal(list(s).querySelector('.brain-empty')!.textContent, 'Noch keine Zugriffe');
    assert.equal(s.$('brain-count').textContent, '0 von 0');
  });
});

describe('ohne Brain: beide Panels fehlen', () => {
  const hidden = (s: ReturnType<typeof setup>) => ['brain-panel', 'brain-access'].every((id) => s.$(id).hidden);
  it('404 only on vitals hides both panels although access answers', async () => {
    const s = setup({}, (u) => (u.startsWith('/api/v1/brain/vitals') ? { ok: false, status: 404, body: { error: { code: 'brain_disabled' } } } : undefined));
    await run(s.ctx, 'loadBrain()');
    assert.ok(hidden(s));
    assert.equal(list(s).querySelectorAll('li').length, 0);
    assert.equal(list(s).textContent.trim(), '');
    assert.equal(s.$('brain-foot').textContent.trim(), '');
  });
  it('404 on everything shows no error text and nothing rendered', async () => {
    const s = setup({}, () => ({ ok: false, status: 404, body: { error: { code: 'brain_disabled' } } }));
    await run(s.ctx, 'loadBrain()');
    assert.ok(hidden(s));
    assert.equal(s.$('brain-tiles').children.length, 0);
    assert.ok(!/fehler|error|nicht/i.test(s.root.textContent.replace(/Notiz oder Zweck suchen/g, '')));
  });
  it('panels are hidden before the first answer (no empty frame on first paint)', () => {
    const s = setup();
    assert.ok(hidden(s));
  });
  it('panels reappear once the Brain answers after having been disabled', async () => {
    let on = false;
    const s = setup({}, (u) => (!on ? { ok: false, status: 404 } : undefined));
    await run(s.ctx, 'loadBrain()');
    assert.ok(hidden(s));
    on = true;
    await run(s.ctx, 'loadBrain()');
    assert.ok(['brain-panel', 'brain-access'].every((id) => !s.$(id).hidden));
  });
});
