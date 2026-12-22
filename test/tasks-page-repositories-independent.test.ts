import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TASKS_CSS, TASKS_HTML, TASK_COLUMNS } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueRow } from './helpers/page-fixtures.ts';

// Independent tests of #675 (repository order on /tasks), derived from the acceptance criteria: the "Repositories"
// control (rank, ↑, ↓, "Nach oben", reset to .env), the PUT/DELETE flow like the slot control, the re-sorted "Als
// Nächstes" list, the order note and keyboard/phone use. Timers never fire on their own in renderPage: a test runs
// the recorded setTimeout callbacks itself.

type Obj = Record<string, any>;
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const text = (n: { textContent: string }) => n.textContent;
const ROUTE = '/api/v1/settings/repositories';
const ORDER_SENTENCE = 'Reihenfolge: Spalte (nur column_first) → Repository-Rang → Priorität → ältestes Issue';

const order = (names: string[], source: 'env' | 'dashboard' = 'env') => ({ source, customized: source === 'dashboard', repositories: names.map((name, i) => ({ name, rank: i + 1, paused: false, source: 'env', check: null })) });
const NAMES = ['owner/a', 'owner/b', 'owner/c'];

interface Ctx {
  p: ReturnType<typeof renderPage>;
  /** The state GET /api/v1/state answers with; replace it to simulate the next plan. */
  current: { state: Obj };
  /** The answer to PUT/DELETE of the route; replace to simulate failures. */
  answer: { route: (init: { method: string; body?: unknown }) => unknown };
}

async function open(over: Obj = {}): Promise<Ctx> {
  const current = { state: dashboardState({ repository_order: order(NAMES), ...over }) };
  const answer = { route: (_init: { method: string; body?: unknown }): unknown => ({ changed: true }) };
  const p = renderPage(TASKS_HTML, current.state, {
    fetch: (url, init) => {
      if (url === '/api/v1/state') return current.state;
      if (url === ROUTE) return answer.route(init);
      return { entries: [] };
    },
  });
  await settle();
  p.render(current.state);
  return { p, current, answer };
}

const box = (p: Ctx['p']) => p.document.getElementById('task-repos') as { hidden: boolean; textContent: string } | null;
const buttonsOf = (p: Ctx['p']) => p.query('#task-repos button');
const rowOf = (p: Ctx['p'], name: string) => p.query('#task-repos li').find((li) => text(li).includes(name))!;
const rowButton = (p: Ctx['p'], name: string, symbol: string) => rowOf(p, name).querySelectorAll('button').find((b: any) => text(b).includes(symbol));
const sent = (p: Ctx['p']) => p.fetches.filter((f) => f.url === ROUTE);
const stateGets = (p: Ctx['p']) => p.fetches.filter((f) => f.url === '/api/v1/state').length;
const resetButton = (p: Ctx['p']) => buttonsOf(p).find((b) => text(b).includes('Auf .env zurücksetzen'));
const isShown = (p: Ctx['p']) => { const b = box(p); return !!b && !b.hidden; };

/** Runs the callbacks of the timeouts registered since `from` that fire within `maxMs`. */
async function fire(p: Ctx['p'], from: number, maxMs: number): Promise<void> {
  for (const t of p.timeouts.slice(from)) if (t.ms <= maxMs) { await t.fn(); await settle(); }
}

describe('tasks page: Repositories control (#675)', () => {
  it('criterion 1: shows rank 1..n in state order with ↑, ↓ and a source hint from two repositories on', async () => {
    const { p } = await open({ repository_order: order(['owner/b', 'owner/a', 'owner/c']) });
    assert.equal(isShown(p), true);
    assert.match(text(box(p)!), /Repositories/);
    const rows = p.query('#task-repos li');
    assert.equal(rows.length, 3);
    ['owner/b', 'owner/a', 'owner/c'].forEach((name, i) => {
      assert.match(text(rows[i]!), new RegExp(`^\\s*${i + 1}\\b`), `rank ${i + 1}`);
      assert.ok(text(rows[i]!).includes(name), name);
      assert.ok(rowButton(p, name, '↑'), `${name} has ↑`);
      assert.ok(rowButton(p, name, '↓'), `${name} has ↓`);
    });
    const two = await open({ repository_order: order(['owner/a', 'owner/b']) });
    assert.equal(isShown(two.p), true);
    assert.equal(two.p.query('#task-repos li').length, 2);
  });

  it('criterion 1 (#693): the block stays visible with one repository, an empty list or no repository_order, without rank buttons', async () => {
    for (const repository_order of [order(['owner/a']), { source: 'env', customized: false, repositories: [] }, undefined, null]) {
      const { p } = await open({ repository_order });
      assert.equal(isShown(p), true, JSON.stringify(repository_order));
      assert.equal(p.query('#task-repo-list li').length, repository_order && repository_order.repositories.length ? 1 : 0);
      assert.equal(buttonsOf(p).filter((b) => /↑|↓|Nach oben|zurücksetzen/.test(text(b))).length, 0);
      assert.equal(resetButton(p), undefined);
    }
  });

  it('criterion 1: "Nach oben" is missing at the first repository only', async () => {
    const { p } = await open();
    assert.equal(rowOf(p, 'owner/a').querySelectorAll('button').filter((b: any) => text(b).includes('Nach oben')).length, 0);
    assert.equal(rowButton(p, 'owner/b', 'Nach oben') !== undefined, true);
    assert.equal(rowButton(p, 'owner/c', 'Nach oben') !== undefined, true);
  });

  it('criterion 1: "Auf .env zurücksetzen" shows only for a list changed on the dashboard (customized), and the hint names the source', async () => {
    const env = await open({ repository_order: order(NAMES, 'env') });
    assert.equal(resetButton(env.p), undefined);
    assert.match(text(box(env.p)!), /aus \.env/);
    assert.doesNotMatch(text(box(env.p)!), /im Dashboard geändert/);
    const dash = await open({ repository_order: order(NAMES, 'dashboard') });
    assert.ok(resetButton(dash.p));
    assert.equal(dash.p.query('#task-repos button').filter((b) => text(b).includes('Auf .env zurücksetzen')).length, 1);
    assert.match(text(box(dash.p)!), /im Dashboard geändert/);
    assert.doesNotMatch(text(dash.p.$('task-repo-source')), /aus \.env/, 'the summary names the dashboard; rows still name their own source');
  });

  it('criterion 1: a next state with another order and source redraws the control', async () => {
    const { p } = await open({ repository_order: order(NAMES, 'env') });
    p.render(dashboardState({ repository_order: order(['owner/c', 'owner/a', 'owner/b'], 'dashboard') }));
    const rows = p.query('#task-repos li');
    assert.deepEqual(['owner/c', 'owner/a', 'owner/b'].map((n, i) => text(rows[i]!).includes(n)), [true, true, true]);
    assert.ok(resetButton(p));
    p.render(dashboardState({ repository_order: order(['owner/a']) }));
    assert.equal(isShown(p), true);
    assert.equal(p.query('#task-repos button.task-repo-move').length, 0);
  });
});

describe('tasks page: Repositories requests (#675)', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ['second repository ↑', 'owner/b', '↑', ['owner/b', 'owner/a', 'owner/c']],
    ['first repository ↓', 'owner/a', '↓', ['owner/b', 'owner/a', 'owner/c']],
    ['middle repository ↓', 'owner/b', '↓', ['owner/a', 'owner/c', 'owner/b']],
    ['last repository ↑', 'owner/c', '↑', ['owner/a', 'owner/c', 'owner/b']],
    ['third repository "Nach oben"', 'owner/c', 'Nach oben', ['owner/c', 'owner/a', 'owner/b']],
    ['second repository "Nach oben"', 'owner/b', 'Nach oben', ['owner/b', 'owner/a', 'owner/c']],
  ];
  for (const [name, repo, symbol, expected] of cases) {
    it(`criterion 2: ${name} sends the complete new order with PUT`, async () => {
      const { p } = await open();
      p.click(rowButton(p, repo, symbol)!);
      await settle();
      assert.deepEqual(sent(p), [{ url: ROUTE, method: 'PUT', body: { order: expected } }]);
    });
  }

  it('criterion 2: with a longer list every action still sends all repositories', async () => {
    const names = ['owner/a', 'owner/b', 'owner/c', 'owner/d'];
    const { p } = await open({ repository_order: order(names) });
    p.click(rowButton(p, 'owner/d', '↑')!);
    await settle();
    assert.deepEqual(sent(p).at(-1)!.body, { order: ['owner/a', 'owner/b', 'owner/d', 'owner/c'] });
  });

  it('criterion 2: "Auf .env zurücksetzen" sends DELETE without a body', async () => {
    const { p } = await open({ repository_order: order(['owner/b', 'owner/a'], 'dashboard') });
    p.click(resetButton(p)!);
    await settle();
    assert.deepEqual(sent(p), [{ url: ROUTE, method: 'DELETE' }]);
  });

  it('criterion 2: ↑ at the first and ↓ at the last repository are disabled and send nothing', async () => {
    const { p } = await open();
    const up = rowButton(p, 'owner/a', '↑')!;
    const down = rowButton(p, 'owner/c', '↓')!;
    assert.equal(up.disabled, true);
    assert.equal(down.disabled, true);
    p.click(up);
    p.click(down);
    await settle();
    assert.equal(sent(p).length, 0);
    assert.equal(rowButton(p, 'owner/b', '↑')!.disabled, false);
    assert.equal(rowButton(p, 'owner/b', '↓')!.disabled, false);
  });
});

describe('tasks page: Repositories flow like the slot control (#675)', () => {
  it('criterion 3: a second action while the request runs sends no second request, then works again', async () => {
    const { p } = await open({ repository_order: order(NAMES, 'dashboard') });
    p.click(rowButton(p, 'owner/b', '↑')!);
    // the request is still in flight: the controls are locked
    const locked = p.query('#task-repos [aria-busy="true"]').length > 0 || buttonsOf(p).every((b) => b.disabled);
    assert.equal(locked, true, 'the control shows the busy lock');
    p.click(rowButton(p, 'owner/c', 'Nach oben')!);
    p.click(resetButton(p)!);
    await settle();
    assert.equal(sent(p).length, 1);
    assert.equal(sent(p)[0]!.method, 'PUT');
    assert.equal(p.query('#task-repos [aria-busy="true"]').length, 0, 'the lock is gone after the answer');
    p.click(rowButton(p, 'owner/c', 'Nach oben')!);
    await settle();
    assert.equal(sent(p).length, 2);
  });

  it('criterion 3: success is announced in the aria-live region and reloads the state', async () => {
    assert.match(TASKS_HTML, /id="announce"[^>]*aria-live="polite"/);
    const { p } = await open();
    const from = p.timeouts.length;
    const before = stateGets(p);
    p.click(rowButton(p, 'owner/b', '↑')!);
    await settle();
    assert.ok(text(p.$('announce')).trim().length > 0, 'announce has a message');
    assert.match(text(p.$('announce')), /Repositor/i);
    await fire(p, from, 1000);
    assert.ok(stateGets(p) > before, 'taskLoad fetched the state again');
    p.click(resetButton(p) ?? rowButton(p, 'owner/c', 'Nach oben')!);
    await settle();
    assert.ok(text(p.$('announce')).trim().length > 0);
  });

  it('criterion 3: an HTTP 400 keeps the error visible for 8 s, then taskLoad reloads', async () => {
    const { p, answer, current } = await open();
    answer.route = () => ({ __status: 400, error: { code: 'invalid_settings', message: 'Unbekanntes Repository owner/x' } });
    const from = p.timeouts.length;
    p.click(rowButton(p, 'owner/b', '↑')!);
    await settle();
    const shown = () => /Unbekanntes Repository owner\/x|fehlgeschlagen/i.test(text(box(p)!));
    assert.equal(shown(), true, 'the error is shown in the control');
    assert.ok(text(p.$('announce')).trim().length > 0);
    const eight = p.timeouts.slice(from).filter((t) => t.ms === 8000);
    assert.equal(eight.length >= 1, true, 'a timer of 8 s is set');
    p.render(current.state);
    assert.equal(shown(), true, 'a refresh in between keeps the error');
    const before = stateGets(p);
    await eight[0]!.fn();
    await settle();
    assert.ok(stateGets(p) > before, 'after 8 s taskLoad fetches the state again');
    assert.equal(shown(), false, 'the error is gone after the reload');
  });

  it('criterion 3: a failing request (network error) behaves the same', async () => {
    const { p, answer } = await open();
    answer.route = () => { throw new Error('offline'); };
    const from = p.timeouts.length;
    p.click(rowButton(p, 'owner/b', '↑')!);
    await settle();
    assert.match(text(box(p)!), /fehlgeschlagen/i);
    const eight = p.timeouts.slice(from).filter((t) => t.ms === 8000);
    assert.equal(eight.length >= 1, true);
    const before = stateGets(p);
    await eight[0]!.fn();
    await settle();
    assert.ok(stateGets(p) > before);
    // the lock was released: the next action goes through
    answer.route = () => ({ changed: true });
    p.click(rowButton(p, 'owner/b', '↑')!);
    await settle();
    assert.equal(sent(p).length, 2);
  });
});

describe('tasks page: "Als Nächstes" and the order note (#675)', () => {
  const next = (id: string, repo: string, position: number) =>
    issueRow({ issue_id: id, issue_identifier: `${repo}#${id}`, title: `Issue ${id}`, repo, section: 'next', status: 'queued', running: null, position });
  const titles = (p: Ctx['p']) => p.query('#col-next .task-title').map(text);

  it('criterion 4: after a change the list is re-sorted with the next state', async () => {
    const issues = (aFirst: boolean) => [next('1', 'owner/a', aFirst ? 1 : 2), next('2', 'owner/b', aFirst ? 2 : 1)];
    const { p, current } = await open({ repository_order: order(['owner/a', 'owner/b']), issues: issues(true) });
    assert.deepEqual(titles(p), ['Issue 1', 'Issue 2']);
    const from = p.timeouts.length;
    p.click(rowButton(p, 'owner/b', '↑')!);
    await settle();
    assert.deepEqual(sent(p).at(-1)!.body, { order: ['owner/b', 'owner/a'] });
    current.state = dashboardState({ repository_order: order(['owner/b', 'owner/a'], 'dashboard'), issues: issues(false) });
    await fire(p, from, 1000);
    assert.deepEqual(titles(p), ['Issue 2', 'Issue 1']);
    const rows = p.query('#task-repos li');
    assert.ok(text(rows[0]!).includes('owner/b'));
    assert.ok(resetButton(p), 'the reset is offered once the order comes from the dashboard');
  });

  it('criterion 5: the order sentence is in the page and visible under "Als Nächstes"', async () => {
    assert.ok(TASKS_HTML.includes(ORDER_SENTENCE));
    for (const over of [{}, { repository_order: undefined }, { repository_order: order(['owner/a']) }]) {
      const { p } = await open(over);
      const heading = p.query('h2').find((h) => text(h) === 'Als Nächstes')!;
      assert.ok(heading);
      const column = heading.closest('section')!;
      assert.ok(column, 'the title sits in a column section');
      assert.ok(text(column).includes(ORDER_SENTENCE), 'the sentence stands in the column');
      const holder = p.root.descendants().filter((e) => e.children.length === 0 && text(e).includes(ORDER_SENTENCE));
      assert.equal(holder.length >= 1, true);
      for (const node of holder) for (let n: any = node; n; n = n.parentNode) assert.equal(n.hidden === true, false, 'nothing hides the sentence');
    }
  });
});

describe('tasks page: keyboard and phone use (#675)', () => {
  it('criterion 6: every control is a real button with an accessible name that names the repository', async () => {
    const { p } = await open({ repository_order: order(NAMES, 'dashboard') });
    assert.equal(p.query('#task-repos [role="button"]').length, 0);
    assert.equal(p.query('#task-repos div[onclick], #task-repos span[onclick], #task-repos li[onclick]').length, 0);
    const moves = buttonsOf(p).filter((b) => /↑|↓|Nach oben/.test(text(b)));
    assert.equal(moves.length, 3 * 2 + 2, 'two arrows per repository plus Nach oben for all but the first');
    for (const b of moves) {
      assert.equal(b.tagName.toLowerCase(), 'button');
      const label = b.getAttribute('aria-label') ?? '';
      const row = p.query('#task-repos li').find((li) => li.contains(b))!;
      const name = NAMES.find((n) => text(row).includes(n))!;
      assert.ok(label.includes(name), `aria-label "${label}" names ${name}`);
    }
    for (const name of NAMES) {
      const labels = rowOf(p, name).querySelectorAll('button').map((b: any) => b.getAttribute('aria-label'));
      assert.equal(new Set(labels).size, labels.length, `${name}: the labels differ`);
    }
    const reset = resetButton(p)!;
    assert.equal(reset.tagName.toLowerCase(), 'button');
    assert.ok(text(reset).trim().length > 0);
  });

  it('criterion 6: the CSS lets the repository rows wrap (phone width)', () => {
    const rules = [...TASKS_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1]!.trim(), body: m[2]! }));
    const wrapping = rules.filter((r) => /task-repo/.test(r.selector) && /flex-wrap:\s*wrap/.test(r.body));
    assert.ok(wrapping.length >= 1, 'a rule for the repository rows sets flex-wrap: wrap');
    for (const m of TASKS_CSS.matchAll(/@media[^{]*max-width:\s*(\d+)px/g)) assert.ok(Number(m[1]) <= 1200);
  });
});

describe('tasks page: regression, the existing page is undisturbed (#675)', () => {
  it('criterion 7: still exactly the six column titles, and the block adds no heading', async () => {
    assert.equal(TASK_COLUMNS.length, 6);
    const without = await open({ repository_order: undefined });
    for (const over of [{}, { repository_order: undefined }]) {
      const { p } = await open(over);
      const columns = p.query('h2').filter((h) => /^col-\w+-title$/.test(h.id));
      assert.deepEqual(columns.map(text), TASK_COLUMNS.map((c) => c.title));
      assert.equal(p.query('h2').length, without.p.query('h2').length, 'the control adds no h2 to the page');
      assert.equal(p.query('#task-repos h1, #task-repos h2, #task-repos h3').length, 0);
    }
    assert.equal((TASKS_HTML.match(/<h2 id="col-\w+-title">/g) ?? []).length, TASK_COLUMNS.length);
  });

  it('criterion 7: the slot pill keeps its two buttons, with and without the repository control', async () => {
    for (const over of [{}, { repository_order: undefined }, { repository_order: order(['owner/a']) }]) {
      const { p } = await open(over);
      assert.deepEqual(p.query('#task-pill button').map((b: any) => b.getAttribute('aria-label')), ['Einen Slot weniger', 'Einen Slot mehr']);
    }
  });

  it('criterion 7: the control is its own block, outside the slot pill and the slot group', async () => {
    const { p } = await open();
    const repos = p.$('task-repos');
    assert.equal(p.$('task-pill').contains(repos), false);
    assert.equal(p.$('task-slots').contains(repos), false);
    assert.equal(repos.contains(p.$('task-pill')), false);
  });
});

describe('tasks page: anchor #task-repos (#681)', () => {
  const render = (url: string) => {
    const state = dashboardState({ repository_order: order(NAMES) });
    const p = renderPage(TASKS_HTML, state, { url });
    p.render(state);
    return p.$('task-repos') as unknown as { hidden: boolean; open: boolean };
  };
  it('opens and shows the block with the hash, stays closed without it', () => {
    const withHash = render('http://127.0.0.1/tasks#task-repos');
    assert.equal(withHash.hidden, false);
    assert.equal(withHash.open, true);
    assert.ok(!render('http://127.0.0.1/tasks').open);
  });
});
