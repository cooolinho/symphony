import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ORDER_NOTE, TASKS_CSS, TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueRow } from './helpers/page-fixtures.ts';

// #675: the "Repositories" control on /tasks (rank, ↑, ↓, "Nach oben", reset to .env) and the order note under
// "Als Nächstes".

type Obj = Record<string, any>;
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const text = (n: { textContent: string }) => n.textContent;
const ROUTE = '/api/v1/settings/repositories';

const order = (names: string[], source: 'env' | 'dashboard' = 'env') => ({ source, customized: source === 'dashboard', repositories: names.map((name, i) => ({ name, rank: i + 1, paused: false, source: 'env', check: null })) });

async function open(over: Obj = {}, answer: (url: string, init: { method: string; body?: unknown }) => unknown = () => ({ entries: [] })) {
  const state = dashboardState({ repository_order: order(['owner/a', 'owner/b', 'owner/c']), ...over });
  const p = renderPage(TASKS_HTML, state, { fetch: answer });
  await settle();
  p.render(state);
  return p;
}

const rows = (p: Awaited<ReturnType<typeof open>>) => p.query('#task-repo-list li.task-repo-item');
const byLabel = (p: Awaited<ReturnType<typeof open>>, label: string) => p.query('#task-repo-list button').find((b) => b.getAttribute('aria-label') === label);
const sent = (p: Awaited<ReturnType<typeof open>>) => p.fetches.filter((f) => f.url === ROUTE);

describe('tasks page: repository order control (#675)', () => {
  it('is always visible (#693): without repository_order, with one repository and from two', async () => {
    const none = await open({ repository_order: undefined });
    assert.equal(none.$('task-repos').hidden, false);
    assert.equal(rows(none).length, 0);
    const one = await open({ repository_order: order(['owner/a']) });
    assert.equal(one.$('task-repos').hidden, false);
    assert.equal(rows(one).length, 1);
    assert.equal(one.query('button.task-repo-move').length, 0, 'no rank buttons with one repository');
    const two = await open({ repository_order: order(['owner/a', 'owner/b']) });
    assert.equal(two.$('task-repos').hidden, false);
    assert.equal(rows(two).length, 2);
    assert.match(text(two.$('task-repos')), /Repositories/);
  });

  it('lists rank and name with ↑, ↓ and "Nach oben" (not on the first), ↑ disabled first, ↓ disabled last', async () => {
    const p = await open();
    const list = rows(p);
    assert.deepEqual(list.map((li) => text(li.querySelector('.task-repo-rank')!)), ['1.', '2.', '3.']);
    assert.deepEqual(list.map((li) => text(li.querySelector('.task-repo-name')!)), ['owner/a', 'owner/b', 'owner/c']);
    assert.deepEqual(list[0]!.querySelectorAll('button.task-repo-move').map((b) => text(b)), ['↑', '↓']);
    assert.deepEqual(list[1]!.querySelectorAll('button.task-repo-move').map((b) => text(b)), ['↑', '↓', 'Nach oben']);
    assert.equal(byLabel(p, 'owner/a eine Position höher')!.disabled, true);
    assert.equal(byLabel(p, 'owner/c eine Position tiefer')!.disabled, true);
    assert.equal(byLabel(p, 'owner/b eine Position höher')!.disabled, false);
    for (const b of p.query('#task-repos button')) assert.equal(b.getAttribute('type'), 'button');
    for (const b of p.query('#task-repo-list button')) assert.ok(b.getAttribute('aria-label'), 'every move button has an aria-label');
  });

  it('shows the source and the reset button only for a list changed on the dashboard (customized)', async () => {
    const env = await open();
    assert.match(text(env.$('task-repo-source')), /aus \.env/);
    assert.equal(env.query('button.task-repo-reset').length, 0);
    const dash = await open({ repository_order: order(['owner/b', 'owner/a'], 'dashboard') });
    assert.match(text(dash.$('task-repo-source')), /im Dashboard geändert/);
    const reset = dash.query('button.task-repo-reset');
    assert.equal(reset.length, 1);
    assert.equal(text(reset[0]!), 'Auf .env zurücksetzen');
  });

  it('shows no buttons when control is not allowed', async () => {
    const p = await open({ controls: { retry: false }, repository_order: order(['owner/b', 'owner/a'], 'dashboard') });
    assert.equal(p.$('task-repos').hidden, false);
    assert.equal(p.query('#task-repos button').length, 0);
    assert.equal(rows(p).length, 2);
  });

  it('↓, ↑ and "Nach oben" send PUT with the complete new order; reset sends DELETE', async () => {
    const p = await open({}, (url, init) => (url === ROUTE ? { changed: true, source: 'dashboard', repositories: order(['owner/a', 'owner/b', 'owner/c']).repositories } : { entries: [] }));
    const cases: Array<[string, string[]]> = [
      ['owner/a eine Position tiefer', ['owner/b', 'owner/a', 'owner/c']],
      ['owner/c eine Position höher', ['owner/a', 'owner/c', 'owner/b']],
      ['owner/c an die erste Stelle', ['owner/c', 'owner/a', 'owner/b']],
    ];
    for (const [label, expected] of cases) {
      p.render(dashboardState({ repository_order: order(['owner/a', 'owner/b', 'owner/c']) }));
      p.click(byLabel(p, label)!);
      await settle();
      assert.deepEqual(sent(p).at(-1), { url: ROUTE, method: 'PUT', body: { order: expected } }, label);
    }
    assert.equal(text(p.$('announce')), 'Repositories: gespeichert');
    const dash = await open({ repository_order: order(['owner/b', 'owner/a'], 'dashboard') }, (url) => (url === ROUTE ? { changed: true, source: 'env', repositories: order(['owner/a', 'owner/b']).repositories } : { entries: [] }));
    dash.click(dash.query('button.task-repo-reset')[0]!);
    await settle();
    assert.deepEqual(sent(dash).at(-1), { url: ROUTE, method: 'DELETE' });
    assert.equal(text(dash.$('announce')), 'Repositories: auf .env zurückgesetzt');
    // The answer is drawn at once: the reset button is gone, the source says .env.
    assert.equal(dash.query('button.task-repo-reset').length, 0);
    assert.match(text(dash.$('task-repo-source')), /aus \.env/);
  });

  it('a disabled button and a second click while busy send nothing', async () => {
    const p = await open({}, (url) => (url === ROUTE ? new Promise(() => {}) : { entries: [] }));
    p.click(byLabel(p, 'owner/a eine Position höher')!);
    assert.equal(sent(p).length, 0);
    // The answer never comes: the list stays busy.
    p.click(byLabel(p, 'owner/a eine Position tiefer')!);
    await settle();
    assert.equal(sent(p).length, 1);
    assert.equal(p.$('task-repo-list').getAttribute('aria-busy'), 'true');
    assert.ok(p.$('task-repo-list').classList.contains('is-busy'));
    p.click(byLabel(p, 'owner/b eine Position tiefer')!);
    await settle();
    assert.equal(sent(p).length, 1);
  });

  it('shows an error for 8 s, then clears it and loads the state again', async () => {
    const p = await open({}, (url) => (url === ROUTE ? { __status: 400, error: { code: 'invalid_settings', message: 'owner/x is not a configured repository' } } : { entries: [] }));
    p.click(byLabel(p, 'owner/a eine Position tiefer')!);
    await settle();
    const notes = p.$('task-repo-notes');
    assert.equal(notes.hidden, false);
    assert.match(text(notes), /owner\/x is not a configured repository/);
    assert.equal(text(p.$('announce')), 'Repositories: owner/x is not a configured repository');
    const clear = p.timeouts.find((t) => t.ms === 8000);
    assert.ok(clear, 'a timer of 8 s clears the error');
    const loads = p.fetches.filter((f) => f.url === '/api/v1/state').length;
    clear.fn();
    await settle();
    assert.equal(p.fetches.filter((f) => f.url === '/api/v1/state').length, loads + 1, 'the state is loaded again');
    assert.equal(p.$('task-repo-notes').hidden, true);
  });

  it('gives the focus back to the moved repository after the answer', async () => {
    const p = await open({}, (url) => (url === ROUTE ? { changed: true, source: 'dashboard', repositories: order(['owner/b', 'owner/a', 'owner/c']).repositories } : { entries: [] }));
    p.click(byLabel(p, 'owner/a eine Position tiefer')!);
    await settle();
    assert.deepEqual(rows(p).map((li) => text(li.querySelector('.task-repo-name')!)), ['owner/b', 'owner/a', 'owner/c']);
    const { FakeElement } = await import('./helpers/fake-dom.ts');
    assert.equal(FakeElement.active?.getAttribute('aria-label'), 'owner/a eine Position tiefer');
  });

  it('explains the order under "Als Nächstes" and reorders the cards with a new plan', async () => {
    assert.match(ORDER_NOTE, /^Reihenfolge: Spalte \(nur column_first\) → Repository-Rang → Priorität → ältestes Issue/);
    const p = await open();
    assert.equal(text(p.$('col-next-order')), ORDER_NOTE);
    const a = (position: number) => issueRow({ issue_id: 'a', issue_identifier: 'owner/a#1', title: 'Issue A', repo: 'owner/a', section: 'next', status: 'queued', running: null, position });
    const b = (position: number) => issueRow({ issue_id: 'b', issue_identifier: 'owner/b#1', title: 'Issue B', repo: 'owner/b', section: 'next', status: 'queued', running: null, position });
    const titles = () => p.query('#col-next .task-title').map(text);
    p.render(dashboardState({ repository_order: order(['owner/a', 'owner/b']), issues: [a(1), b(2)] }));
    assert.deepEqual(titles(), ['Issue A', 'Issue B']);
    p.render(dashboardState({ repository_order: order(['owner/b', 'owner/a'], 'dashboard'), issues: [a(2), b(1)] }));
    assert.deepEqual(titles(), ['Issue B', 'Issue A']);
  });

  it('wraps on a phone: rows wrap and long names break', () => {
    assert.match(TASKS_CSS, /\.task-repo-item \{[^}]*flex-wrap: wrap/);
    assert.match(TASKS_CSS, /\.task-repo-name \{[^}]*overflow-wrap: anywhere/);
  });
});
