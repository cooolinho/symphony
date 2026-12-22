import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { HEAD_JS } from '../src/http/overview-head.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { FakeElement, scriptContext, run } from './helpers/fake-dom.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// E3-2 (#623): independent tests for repositories and the dispatch pause as chips in the head status row.
const ctx = scriptContext(BASE_JS, ALERTS_JS, HEAD_JS);
const chips = (state: unknown): FakeElement[] => { ctx.__s = state; return Array.from(run(ctx, 'headChips(__s)')); };
const gate = { until: '2026-10-30T14:00:00Z', window: 'five_hour', issue_identifier: 'acme/app#2' };
const stateWith = (health: Record<string, unknown>) => dashboardState({ health: { ...dashboardState().health, ...health } });
const names = (n: number) => Array.from({ length: n }, (_, i) => `org/repo${i + 1}`);
const isLink = (c: FakeElement) => c.tagName.toLowerCase() === 'a';

describe('E3-2 repository chips', () => {
  it('one chip per repository for 1 to 4, the summary chip from 5 on (boundary)', () => {
    for (const n of [1, 2, 3, 4]) {
      const list = chips({ health: { repositories: names(n) } }).filter((c) => c.textContent.startsWith('org/'));
      assert.deepEqual(list.map((c) => c.textContent), names(n));
    }
    for (const n of [5, 6, 12]) {
      const list = chips({ health: { repositories: names(n) } });
      assert.ok(!list.some((c) => c.textContent.startsWith('org/repo')), 'no single chip with a name');
      const sum = list.find((c) => c.textContent === `${n} Repositories`);
      assert.ok(sum, `summary chip for ${n}`);
      assert.ok(!sum.title, 'no tooltip with the names');
      assert.equal(sum.tagName.toLowerCase(), 'button');
      assert.ok(!isLink(sum));
    }
  });

  it('every single chip is a safe link to https://github.com/<repo>', () => {
    const links = chips({ health: { repositories: ['acme/app', 'acme/api'] } }).filter(isLink);
    assert.deepEqual(links.map((a) => a.href), ['https://github.com/acme/app', 'https://github.com/acme/api']);
    for (const a of links) {
      assert.equal(a.target, '_blank');
      assert.deepEqual(a.rel.split(/\s+/).sort(), ['noopener', 'noreferrer']);
    }
  });

  it('the neutral chip carries no tone colour; link chips carry none either', () => {
    const neutral = chips({ health: {} }).at(-1)!;
    assert.equal(neutral.textContent, 'alle Repositories');
    assert.ok(!neutral.style.color);
    const link = chips({ health: { repositories: ['a/b'] } }).at(-1)!;
    assert.ok(!link.querySelectorAll('.ui-chip')[0]!.style.color);
  });

  it('a non-array repositories value falls back to the neutral chip', () => {
    for (const repositories of ['a/b', 5, {}]) {
      assert.equal(chips({ health: { repositories } }).at(-1)!.textContent, 'alle Repositories');
    }
  });

  it('keeps the repositories behind the status chips: Tracker and Workflow stay first', () => {
    const list = chips({ health: { repositories: ['a/b'] } }).map((c) => c.textContent);
    assert.deepEqual(list.slice(0, 2), ['Tracker ok', 'Workflow gültig']);
  });
});

describe('E3-2 dispatch pause chip', () => {
  const pause = () => chips({ health: { dispatch_gate: gate } }).find((c) => c.textContent === 'Dispatch pausiert')!;

  it('is amber like every other amber chip, with a dot', () => {
    const amber = chips({ health: {}, brain_clashes: [{ id: 'x', path: 'a.md', status: 'open', at: ['2026-10-31T11:00:00Z', '2026-10-31T11:03:00Z'] }] })
      .find((c) => c.textContent === '1 Write-Clash')!;
    const p = pause();
    assert.ok(p);
    assert.ok(p.style.color);
    assert.equal(p.style.color, amber.style.color);
    assert.equal(p.style.borderColor, amber.style.borderColor);
    assert.equal(p.querySelectorAll('.ui-dot').length, 1);
  });

  it('puts until, window and issue into the title', () => {
    const t = pause().title;
    assert.match(t, /^bis /);
    assert.match(t, /\d{1,2}:\d{2}/, 'a time');
    assert.ok(t.includes('five_hour'));
    assert.ok(t.includes('acme/app#2'));
    const other = chips({ health: { dispatch_gate: { until: '2026-11-02T03:30:00Z', window: 'seven_day', issue_identifier: 'o/r#9' } } }).find((c) => c.textContent === 'Dispatch pausiert')!;
    assert.ok(other.title.includes('seven_day') && other.title.includes('o/r#9'));
    assert.ok(!other.title.includes('five_hour'));
  });

  it('announces itself with role=status, and only the pause chip does', () => {
    const list = chips({ health: { dispatch_gate: gate, repositories: ['a/b'] } });
    assert.deepEqual(list.filter((c) => c.getAttribute('role') === 'status').map((c) => c.textContent), ['Dispatch pausiert']);
    assert.equal(chips({ health: {} }).filter((c) => c.getAttribute('role') === 'status').length, 0);
  });

  it('is absent for a null or missing gate', () => {
    for (const dispatch_gate of [null, undefined]) {
      assert.ok(!chips({ health: { dispatch_gate } }).some((c) => c.textContent === 'Dispatch pausiert'));
    }
  });
});

describe('E3-2 through the page', () => {
  it('the pause chip appears with a poll and goes away with the next one; the repositories stay', () => {
    const page = renderPage(DASHBOARD_HTML, stateWith({ repositories: ['acme/app'] }));
    const row = () => page.$('ov-chips');
    const pauseChips = () => row().children.filter((c) => c.textContent === 'Dispatch pausiert');
    assert.equal(pauseChips().length, 0);
    page.render(stateWith({ repositories: ['acme/app'], dispatch_gate: gate }));
    assert.equal(pauseChips().length, 1);
    assert.equal(pauseChips()[0]!.getAttribute('role'), 'status');
    page.render(stateWith({ repositories: ['acme/app'], dispatch_gate: gate }));
    assert.equal(pauseChips().length, 1, 'no duplicate on a second poll');
    page.render(stateWith({ repositories: ['acme/app'] }));
    assert.equal(pauseChips().length, 0);
    assert.equal(row().querySelectorAll('a').length, 1);
  });

  it('the chip row keeps role=group and is the only place of the pause notice', () => {
    const page = renderPage(DASHBOARD_HTML, stateWith({ dispatch_gate: gate }));
    assert.equal(page.$('ov-chips').getAttribute('role'), 'group');
    assert.equal(page.query('[role="status"]').filter((e) => e.textContent === 'Dispatch pausiert').length, 1);
  });

  it('a pause paired with five repositories shows both the amber and the summary chip', () => {
    const page = renderPage(DASHBOARD_HTML, stateWith({ repositories: names(5), dispatch_gate: gate }));
    const texts = page.$('ov-chips').children.map((c) => c.textContent);
    assert.ok(texts.includes('Dispatch pausiert'));
    assert.ok(texts.includes('5 Repositories'));
    assert.equal(page.$('ov-chips').querySelectorAll('a').length, 0);
  });

  it('shows no chips before the first poll', () => {
    const page = renderPage(DASHBOARD_HTML);
    assert.equal(page.$('ov-chips').children.length, 0);
  });
});

describe('E3-2 old bars are gone from HTML, CSS and JS', () => {
  it('has none of the old ids, classes or functions anywhere in the page source', () => {
    for (const needle of ['id="repositories"', 'id="repo-list"', 'id="dispatch-gate"', 'dispatch-gate-text', "$('repo-list')", "$('dispatch-gate')", 'renderRepositories', 'class="repos"', '.repos-label', '.repo-list', '.repo-chip', '.dispatch-gate', 'all repositories on the board']) {
      assert.ok(!DASHBOARD_HTML.includes(needle), needle);
    }
  });

  it('the page has no element for them', () => {
    const page = renderPage(DASHBOARD_HTML, stateWith({ dispatch_gate: gate, repositories: ['a/b'] }));
    for (const id of ['repositories', 'repo-list', 'dispatch-gate', 'dispatch-gate-text']) assert.equal(page.document.getElementById(id), null, id);
  });

  it('the budget gate on the page is untouched', () => {
    assert.match(DASHBOARD_HTML, /setBudgetGate/);
  });
});

describe('E3-2 screenshot', () => {
  it('is a PNG of the head at 1920 px width', () => {
    const buf = fs.readFileSync(new URL('../docs/screenshots/masonry-e3-2-head-chips-1920.png', import.meta.url));
    assert.equal(buf.subarray(1, 4).toString('latin1'), 'PNG');
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    assert.ok(width >= 1920, `width ${width}`);
    assert.ok(height > 50, `height ${height}`);
  });
});
