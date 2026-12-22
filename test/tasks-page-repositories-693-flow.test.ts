import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TASKS_CSS, TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { FakeElement } from './helpers/fake-dom.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// #693 (4/4), flow of the "Repositories" block of /tasks: one way for all actions (busy lock, announce, 8 s error, reload),
// `customized` survives an action, keyboard operation, aria-labels and 36 px, focus after an action, form survives a
// state poll, no buttons without control, and the phone layout (static CSS check).

type Obj = Record<string, any>;
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const text = (n: { textContent: string }) => n.textContent;
const ROUTE = '/api/v1/settings/repositories';

type Row = { name: string; paused?: boolean; source?: 'env' | 'dashboard'; check?: Obj | null };
const makeRows = (rows: Array<string | Row>) => rows.map((r, i) => {
  const row: Row = typeof r === 'string' ? { name: r } : r;
  return { name: row.name, rank: i + 1, paused: row.paused ?? false, source: row.source ?? 'env', check: row.check ?? null };
});
const order = (rows: Array<string | Row>, customized = false) => ({ source: customized ? 'dashboard' : 'env', customized, repositories: makeRows(rows) });
const checkOf = (repository: string, over: Obj = {}) => ({
  repository,
  checked_at: '2026-10-30T11:58:00.000Z',
  access: { ok: true, permission: 'write', reason: null, message: null },
  board: { reachable: true, title: 'Symphony Board', url: 'https://github.com/orgs/acme/projects/1', has_issues: true },
  labels: { missing: [] as string[] },
  hints: [] as string[],
  ...over,
});
const noAccess = (repository: string, message: string) => checkOf(repository, { access: { ok: false, permission: null, reason: 'not_found', message }, board: { reachable: false, title: null, url: null, has_issues: false }, labels: null, hints: ['board_unreachable'] });
const ok = (rows: Array<string | Row>, over: Obj = {}) => ({ changed: true, source: 'dashboard', customized: true, repositories: makeRows(rows), requested_at: '2026-10-30T12:00:00.000Z', ...over });

const decoded = (url: string) => decodeURIComponent(url);
/** Answers by "METHOD url" (decoded); unknown requests get the empty object like the other page tests. */
function api(routes: Record<string, unknown | ((body: any) => unknown)>) {
  return (url: string, init: { method: string; body?: unknown }) => {
    const hit = routes[`${init.method} ${decoded(url)}`];
    if (hit === undefined) return { entries: [] };
    return typeof hit === 'function' ? (hit as (b: unknown) => unknown)(init.body) : hit;
  };
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

type Page = Awaited<ReturnType<typeof open>>;
async function open(over: Obj = {}, answer: (url: string, init: { method: string; body?: unknown }) => unknown = () => ({ entries: [] }), opts: Obj = {}) {
  const state = dashboardState({ repository_order: order(['owner/a', 'owner/b', 'owner/c']), ...over });
  const p = renderPage(TASKS_HTML, state, { fetch: answer, ...opts });
  await settle();
  p.render(state);
  return p;
}

const rows = (p: Page) => p.query('#task-repo-list li.task-repo-item');
const rowOf = (p: Page, name: string) => rows(p).find((li) => li.getAttribute('data-repo') === name)!;
const blockButtons = (p: Page) => p.query('#task-repos button');
const byLabel = (p: Page, label: string) => blockButtons(p).find((b) => b.getAttribute('aria-label') === label);
const mutations = (p: Page) => p.fetches.filter((f) => f.method !== 'GET' && decoded(f.url).startsWith(ROUTE));
const stateLoads = (p: Page) => p.fetches.filter((f) => f.method === 'GET' && f.url === '/api/v1/state').length;
const formEl = (p: Page) => p.document.getElementById('task-repo-form') as any;
const input = (p: Page) => p.query('#task-repo-form input')[0]!;
const type = (p: Page, value: string) => { const el = input(p); el.value = value; el.dispatch('input', { bubbles: true }); };
const formButton = (p: Page, label: string) => p.query('#task-repo-form button').find((b) => b.getAttribute('aria-label') === label)!;
const resetButtons = (p: Page) => p.query('button.task-repo-reset');
/** Text without the hidden parts (a hidden node may stay in the page for the other state). */
const visibleText = (n: any): string => (n.hidden || n.hasAttribute('hidden') ? '' : n.ownText + n.children.map(visibleText).join(' '));
const blockText = (p: Page) => visibleText(p.$('task-repos')).replace(/\s+/g, ' ');
/** Like a mouse click: the button gets the focus, then the click arrives. */
const press = (p: Page, button: FakeElement) => { button.focus(); p.click(button); };

// ---------------------------------------------------------------------------------------------------------------------
// 1. Flow like the order: busy lock, announce, 8 s error, reload
// ---------------------------------------------------------------------------------------------------------------------

interface Action {
  name: string;
  over: Obj;
  trigger: (p: Page) => FakeElement | FakeElement[];
  route: string;
  mutation: Obj;
  success: Obj;
  announce: RegExp | string;
  confirm?: boolean;
}
const ACTIONS: Action[] = [
  {
    name: 'pause',
    over: { repository_order: order(['owner/a', 'owner/b']) },
    trigger: (p) => byLabel(p, 'owner/a pausieren')!,
    route: `POST ${ROUTE}/owner/a/pause`,
    mutation: { method: 'POST', url: `${ROUTE}/owner/a/pause` },
    success: ok([{ name: 'owner/a', paused: true }, 'owner/b']),
    announce: 'Repositories: owner/a pausiert',
  },
  {
    name: 'resume',
    over: { repository_order: order([{ name: 'owner/a', paused: true }, 'owner/b'], true) },
    trigger: (p) => byLabel(p, 'owner/a fortsetzen')!,
    route: `POST ${ROUTE}/owner/a/resume`,
    mutation: { method: 'POST', url: `${ROUTE}/owner/a/resume` },
    success: ok(['owner/a', 'owner/b'], { customized: false, source: 'env' }),
    announce: 'Repositories: owner/a fortgesetzt',
  },
  {
    name: 'check',
    over: { repository_order: order(['owner/a', 'owner/b']) },
    trigger: (p) => byLabel(p, 'owner/a prüfen')!,
    route: `POST ${ROUTE}/owner/a/check`,
    mutation: { method: 'POST', url: `${ROUTE}/owner/a/check` },
    success: { ...ok([{ name: 'owner/a', check: checkOf('owner/a') }, 'owner/b']), changed: false, check: checkOf('owner/a') },
    announce: /^Repositories: owner\/a geprüft/,
  },
  {
    name: 'add',
    over: { repository_order: order(['owner/a', 'owner/b']) },
    trigger: (p) => { type(p, 'owner/new'); return formButton(p, 'Eingegebenes Repository hinzufügen'); },
    route: `POST ${ROUTE}`,
    mutation: { method: 'POST', url: ROUTE, body: { name: 'owner/new' } },
    success: ok(['owner/a', 'owner/b', { name: 'owner/new', source: 'dashboard' }]),
    announce: 'Repositories: owner/new hinzugefügt',
  },
  {
    name: 'remove',
    over: { repository_order: order(['owner/a', 'owner/b', 'owner/c']) },
    trigger: (p) => byLabel(p, 'owner/b entfernen')!,
    route: `DELETE ${ROUTE}/owner/b`,
    mutation: { method: 'DELETE', url: `${ROUTE}/owner/b` },
    success: ok(['owner/a', 'owner/c']),
    announce: 'Repositories: owner/b entfernt',
  },
  {
    name: 'reset',
    over: { repository_order: order(['owner/b', 'owner/a'], true) },
    trigger: (p) => resetButtons(p)[0]!,
    route: `DELETE ${ROUTE}`,
    mutation: { method: 'DELETE', url: ROUTE },
    success: ok(['owner/a', 'owner/b'], { customized: false, source: 'env' }),
    announce: 'Repositories: auf .env zurückgesetzt',
  },
];

const strip = (f: { method: string; url: string; body?: unknown }) => ({ method: f.method, url: decoded(f.url), ...(f.body === undefined ? {} : { body: f.body }) });

describe('tasks page #693 flow: one way for every action', () => {
  for (const action of ACTIONS) {
    it(`${action.name}: a double click sends one request; the answer is announced and the state is loaded again after 300 ms`, async () => {
      const gate = deferred<unknown>();
      const p = await open(action.over, api({ [action.route]: () => gate.promise }));
      const button = action.trigger(p) as FakeElement;
      assert.ok(button, 'the trigger exists');
      const timersBefore = p.timeouts.length;
      p.click(button);
      p.click(button);
      await settle();
      assert.equal(mutations(p).length, 1, 'only one request while the action runs');
      assert.deepEqual(strip(mutations(p)[0]!), action.mutation);
      gate.resolve(action.success);
      await settle();
      assert.equal(mutations(p).length, 1, 'the answer triggers no further request');
      const announced = text(p.$('announce'));
      if (typeof action.announce === 'string') assert.equal(announced, action.announce);
      else assert.match(announced, action.announce);
      const reload = p.timeouts.slice(timersBefore).find((t) => t.ms === 300);
      assert.ok(reload, 'a reload after 300 ms is scheduled');
      const loads = stateLoads(p);
      reload.fn();
      await settle();
      assert.equal(stateLoads(p), loads + 1, 'the state is loaded again');
    });
  }

  it('one running action locks the whole block: rows, form, Enter and reset send nothing; afterwards actions work again', async () => {
    const gate = deferred<unknown>();
    const p = await open(
      { repository_order: order(['owner/a', 'owner/b', 'owner/c'], true) },
      api({ [`POST ${ROUTE}/owner/a/pause`]: () => gate.promise, [`POST ${ROUTE}/owner/b/check`]: ok(['owner/a', 'owner/b', 'owner/c']) }),
    );
    type(p, 'owner/new');
    const everyButton = blockButtons(p);
    assert.ok(everyButton.length > 10, 'rows, form and reset are in the block');
    press(p, byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(mutations(p).length, 1);
    for (const b of everyButton) {
      p.click(b);
      await settle();
    }
    input(p).dispatch('keydown', { bubbles: true, key: 'Enter', code: 'Enter' });
    formEl(p).dispatch('submit', { bubbles: true });
    await settle();
    assert.equal(mutations(p).length, 1, `nothing else was sent: ${JSON.stringify(mutations(p).map(strip))}`);
    gate.resolve(ok([{ name: 'owner/a', paused: true }, 'owner/b', 'owner/c']));
    await settle();
    assert.equal(mutations(p).length, 1);
    p.click(byLabel(p, 'owner/b prüfen')!);
    await settle();
    assert.deepEqual(strip(mutations(p).at(-1)!), { method: 'POST', url: `${ROUTE}/owner/b/check` });
    assert.equal(mutations(p).length, 2, 'the lock is released after the answer');
  });

  it('the lock also holds while the form runs an action', async () => {
    const gate = deferred<unknown>();
    const p = await open({}, api({ [`POST ${ROUTE}`]: () => gate.promise }));
    type(p, 'owner/new');
    press(p, formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    for (const b of [byLabel(p, 'owner/a pausieren')!, byLabel(p, 'owner/b prüfen')!, byLabel(p, 'owner/c entfernen')!, formButton(p, 'Eingegebenes Repository prüfen'), formButton(p, 'Eingegebenes Repository hinzufügen')]) {
      p.click(b);
      await settle();
    }
    assert.equal(mutations(p).length, 1);
    assert.deepEqual(strip(mutations(p)[0]!), { method: 'POST', url: ROUTE, body: { name: 'owner/new' } });
  });

  const failures: Array<[string, number, string]> = [
    ['pause', 422, 'owner/a is not a configured repository'],
    ['resume', 400, 'owner/a is not paused'],
    ['check', 502, 'GitHub antwortet nicht'],
    ['add', 422, 'Kein Zugriff auf owner/new: das Repository existiert nicht oder der Token darf es nicht lesen.'],
    ['remove', 409, 'Das letzte Repository kann nicht entfernt werden.'],
    ['reset', 500, 'Die Einstellungen konnten nicht gespeichert werden.'],
  ];
  for (const [name, status, message] of failures) {
    it(`${name}: an error answer (${status}) is shown for 8 s, then cleared and the state is loaded again`, async () => {
      const action = ACTIONS.find((a) => a.name === name)!;
      const p = await open(action.over, api({ [action.route]: { __status: status, error: { code: 'failed', message } } }));
      const button = action.trigger(p) as FakeElement;
      const timersBefore = p.timeouts.length;
      press(p, button);
      await settle();
      assert.equal(mutations(p).length, 1);
      assert.equal(text(p.$('announce')), `Repositories: ${message}`);
      assert.ok(blockText(p).includes(message), 'the message is visible in the block');
      const clear = p.timeouts.slice(timersBefore).find((t) => t.ms === 8000);
      assert.ok(clear, 'a timer of 8 s clears the error');
      assert.ok(blockText(p).includes(message), 'still visible before the 8 s are over');
      const loads = stateLoads(p);
      clear.fn();
      await settle();
      assert.equal(stateLoads(p), loads + 1, 'the state is loaded again after the error');
      assert.ok(!blockText(p).includes(message), 'the message is gone after the 8 s');
    });
  }

  it('an error with a check without access says "kein Zugriff · <Grund> (<Meldung>)"', async () => {
    const message = 'Kein Zugriff auf owner/secret: das Repository existiert nicht oder der Token darf es nicht lesen.';
    const p = await open({}, api({ [`POST ${ROUTE}`]: { __status: 422, error: { code: 'repository_no_access', message }, check: noAccess('owner/secret', message) } }));
    type(p, 'owner/secret');
    press(p, formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    const announced = text(p.$('announce'));
    const match = /^Repositories: kein Zugriff · (.+) \((.*)\)$/.exec(announced);
    assert.ok(match, announced);
    assert.equal(match[2], message);
    assert.match(match[1]!, /\S/);
    assert.notEqual(match[1], 'not_found', 'a German reason, not the API code');
    assert.doesNotMatch(match[1]!, /_/, 'a German reason, not the API code');
    assert.ok(blockText(p).includes('kein Zugriff'), 'the block shows it too');
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b', 'owner/c']);
  });

  it('the same text for a failed check of a row', async () => {
    const message = 'Das Repository ist nicht erreichbar.';
    const p = await open({}, api({ [`POST ${ROUTE}/owner/a/check`]: { __status: 422, error: { code: 'repository_no_access', message }, check: noAccess('owner/a', message) } }));
    press(p, byLabel(p, 'owner/a prüfen')!);
    await settle();
    assert.match(text(p.$('announce')), /^Repositories: kein Zugriff · .+ \(Das Repository ist nicht erreichbar\.\)$/);
  });

  it('an error without a check keeps the plain message of the API', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}/owner/a/pause`]: { __status: 400, error: { code: 'invalid_settings', message: 'plain message' } } }));
    press(p, byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(text(p.$('announce')), 'Repositories: plain message');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 2. customized survives an action
// ---------------------------------------------------------------------------------------------------------------------

describe('tasks page #693 flow: customized survives an action', () => {
  it('keeps "im Dashboard geändert" and the reset button after pause, add, remove and check; reset brings ".env" back', async () => {
    const p = await open(
      { repository_order: order(['owner/a', 'owner/b']) },
      api({
        [`POST ${ROUTE}/owner/a/pause`]: ok([{ name: 'owner/a', paused: true }, 'owner/b']),
        [`POST ${ROUTE}`]: ok([{ name: 'owner/a', paused: true }, 'owner/b', { name: 'owner/new', source: 'dashboard' }]),
        [`POST ${ROUTE}/owner/b/check`]: { ...ok([{ name: 'owner/a', paused: true }, 'owner/b', { name: 'owner/new', source: 'dashboard' }]), changed: false, check: checkOf('owner/b') },
        [`DELETE ${ROUTE}/owner/new`]: ok([{ name: 'owner/a', paused: true }, 'owner/b']),
        [`DELETE ${ROUTE}`]: ok(['owner/a', 'owner/b'], { customized: false, source: 'env' }),
      }),
    );
    assert.equal(text(p.$('task-repo-source')), '2 · aus .env');
    assert.equal(resetButtons(p).length, 0);

    press(p, byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
    assert.equal(resetButtons(p).length, 1);

    type(p, 'owner/new');
    press(p, formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    assert.equal(text(p.$('task-repo-source')), '3 · im Dashboard geändert');
    assert.equal(resetButtons(p).length, 1);

    press(p, byLabel(p, 'owner/b prüfen')!);
    await settle();
    assert.equal(text(p.$('task-repo-source')), '3 · im Dashboard geändert');
    assert.equal(resetButtons(p).length, 1);

    press(p, byLabel(p, 'owner/new entfernen')!);
    await settle();
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
    assert.equal(resetButtons(p).length, 1);
    assert.equal(text(rowOf(p, 'owner/a').querySelector('.task-repo-paused')!), 'pausiert');

    press(p, resetButtons(p)[0]!);
    await settle();
    assert.equal(text(p.$('task-repo-source')), '2 · aus .env');
    assert.equal(resetButtons(p).length, 0);
    assert.equal(rowOf(p, 'owner/a').querySelector('.task-repo-paused'), null);
  });

  it('an action on an already customized list keeps it customized (answer carries customized)', async () => {
    const p = await open(
      { repository_order: order(['owner/a', 'owner/b'], true) },
      api({ [`POST ${ROUTE}/owner/b/pause`]: ok(['owner/a', { name: 'owner/b', paused: true }]) }),
    );
    press(p, byLabel(p, 'owner/b pausieren')!);
    await settle();
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
    assert.equal(resetButtons(p).length, 1);
    p.render(dashboardState({ repository_order: order(['owner/a', { name: 'owner/b', paused: true }], true) }));
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
    assert.equal(resetButtons(p).length, 1);
  });

  for (const [label, answer] of [
    ['an answer without repositories (the stub answers every URL the same)', { entries: [] }],
    ['an answer with repositories that is no array', { changed: true, repositories: null, entries: [] }],
    ['an answer with an object as repositories', { changed: true, repositories: { name: 'owner/x' } }],
  ] as Array<[string, Obj]>) {
    it(`${label} does not falsify a customized list`, async () => {
      const state = { repository_order: order([{ name: 'owner/a' }, { name: 'owner/b', paused: true, source: 'dashboard' }], true) };
      const p = await open(state, () => answer);
      press(p, byLabel(p, 'owner/a prüfen')!);
      await settle();
      assert.equal(mutations(p).length, 1);
      assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
      assert.equal(resetButtons(p).length, 1);
      assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b']);
      assert.equal(text(rowOf(p, 'owner/b').querySelector('.task-repo-paused')!), 'pausiert');
      assert.equal(text(rowOf(p, 'owner/b').querySelector('.task-repo-origin')!), 'im Dashboard hinzugefügt');
      assert.ok(byLabel(p, 'owner/b fortsetzen'), 'the paused row still offers "Fortsetzen"');
    });

    it(`${label} does not make an env list customized`, async () => {
      const p = await open({ repository_order: order(['owner/a', 'owner/b']) }, () => answer);
      press(p, byLabel(p, 'owner/a pausieren')!);
      await settle();
      assert.equal(mutations(p).length, 1);
      assert.equal(text(p.$('task-repo-source')), '2 · aus .env');
      assert.equal(resetButtons(p).length, 0);
      assert.equal(rowOf(p, 'owner/a').querySelector('.task-repo-paused'), null);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// 3. Keyboard
// ---------------------------------------------------------------------------------------------------------------------

describe('tasks page #693 flow: keyboard', () => {
  /** A page with every kind of button: rows (rank, paused), form, reset and the label button of a check result. */
  async function fullPage() {
    const missing = checkOf('owner/a', { labels: { missing: ['bug'] }, hints: ['labels_missing'] });
    const p = await open(
      { repository_order: order([{ name: 'owner/a' }, { name: 'owner/b', paused: true, source: 'dashboard' }, { name: 'owner/c' }], true) },
      api({ [`POST ${ROUTE}/owner/a/check`]: { ...ok(['owner/a', 'owner/b', 'owner/c']), changed: false, check: missing } }),
    );
    type(p, 'owner/a');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    return p;
  }

  it('every button of the block is a real, focusable button (no tabindex=-1, not hidden)', async () => {
    const p = await fullPage();
    const buttons = blockButtons(p);
    assert.ok(buttons.length > 12);
    assert.ok(byLabel(p, 'Fehlende Labels in owner/a anlegen'), 'the label button is part of the check');
    for (const b of buttons) {
      const label = b.getAttribute('aria-label');
      assert.equal(b.tagName.toLowerCase(), 'button', label ?? '');
      assert.notEqual(b.getAttribute('tabindex'), '-1', `${label}: no tabindex=-1`);
      assert.equal(b.hidden, false, `${label}: not hidden`);
      b.focus();
      assert.equal(FakeElement.active, b, `${label}: can take the focus`);
    }
  });

  it('there is no clickable replacement for a button (no role=button on other elements)', async () => {
    const p = await fullPage();
    assert.equal(p.query('#task-repos [role=button]').length, 0);
  });

  it('Enter in the field adds the typed repository exactly once', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}`]: ok(['owner/a', 'owner/b', 'owner/c', 'owner/new']) }));
    type(p, 'owner/new');
    input(p).focus();
    input(p).dispatch('keydown', { bubbles: true, key: 'Enter', code: 'Enter' });
    await settle();
    if (mutations(p).length === 0) {
      // A native form submits on Enter without a keydown handler.
      formEl(p).dispatch('submit', { bubbles: true });
      await settle();
    }
    assert.deepEqual(mutations(p).map(strip), [{ method: 'POST', url: ROUTE, body: { name: 'owner/new' } }]);
    assert.equal(text(p.$('announce')), 'Repositories: owner/new hinzugefügt');
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b', 'owner/c', 'owner/new']);
  });

  it('other keys and an empty field add nothing', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}`]: ok(['owner/a', 'owner/b', 'owner/c', 'owner/new']) }));
    type(p, 'owner/new');
    for (const key of ['a', 'Tab', 'Escape', 'ArrowDown']) input(p).dispatch('keydown', { bubbles: true, key, code: key });
    await settle();
    assert.equal(mutations(p).length, 0);
    type(p, '');
    input(p).dispatch('keydown', { bubbles: true, key: 'Enter', code: 'Enter' });
    await settle();
    assert.equal(mutations(p).filter((f) => decoded(f.url) === ROUTE).length, 0, 'no repository without a name');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 4. aria-labels and 36 px
// ---------------------------------------------------------------------------------------------------------------------

/** All style text of the served page (the page carries its CSS and the shared component CSS). */
const STYLE = [...TASKS_HTML.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n') + '\n' + TASKS_CSS;
interface CssRule { selector: string; body: string; order: number }
const RULES: CssRule[] = [...STYLE.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]*)\}/g)].flatMap((m, order) => m[1]!.split(',').map((selector) => ({ selector: selector.trim(), body: m[2]!, order })));
const specificity = (sel: string) => (sel.match(/#[\w-]+/g)?.length ?? 0) * 100 + (sel.match(/\.[\w-]+|\[[^\]]+\]/g)?.length ?? 0) * 10 + (sel.match(/(^|[\s>+~])[a-z][\w-]*/g)?.length ?? 0);
/** The value of a property from the rule with the highest specificity (ties: the later rule) that matches the element. */
function computed(el: FakeElement, prop: string): string | null {
  const re = new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+?)\\s*(?:;|$)`);
  let best: { value: string; spec: number; order: number } | null = null;
  for (const rule of RULES) {
    const decl = re.exec(rule.body);
    if (!decl) continue;
    let hit = false;
    try { hit = el.matches(rule.selector); } catch { hit = false; }
    if (!hit) continue;
    const spec = specificity(rule.selector);
    if (best === null || spec > best.spec || (spec === best.spec && rule.order >= best.order)) best = { value: decl[1]!, spec, order: rule.order };
  }
  return best?.value ?? null;
}
const pixels = (value: string | null) => (value !== null && /^[\d.]+px$/.test(value) ? parseFloat(value) : null);

describe('tasks page #693 flow: aria-labels and size of the buttons', () => {
  async function everyButtonPage() {
    const missing = checkOf('owner/b', { labels: { missing: ['bug'] }, hints: ['labels_missing'] });
    const list: Row[] = [{ name: 'owner/a' }, { name: 'owner/b', paused: true, source: 'dashboard', check: missing }, { name: 'owner/c', check: checkOf('owner/c') }];
    const p = await open(
      { repository_order: order(list, true) },
      api({ [`POST ${ROUTE}/owner/b/check`]: { ...ok(list), changed: false, check: missing } }),
    );
    type(p, 'owner/b');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    return p;
  }

  it('every button of the block has an aria-label; the rows name the repository', async () => {
    const p = await everyButtonPage();
    const buttons = blockButtons(p);
    assert.ok(buttons.length > 12);
    for (const b of buttons) {
      const label = b.getAttribute('aria-label');
      assert.ok(label && label.trim() !== '', `button "${text(b)}" has an aria-label`);
      const row = b.closest('li.task-repo-item');
      if (row) assert.ok(label.includes(row.getAttribute('data-repo')!), `${label} names the repository of its row`);
    }
  });

  it('the labels are the agreed ones', async () => {
    const p = await everyButtonPage();
    const labels = blockButtons(p).map((b) => b.getAttribute('aria-label'));
    for (const name of ['owner/a', 'owner/c']) {
      for (const label of [`${name} prüfen`, `${name} pausieren`, `${name} entfernen`]) assert.ok(labels.includes(label), label);
    }
    assert.ok(labels.includes('owner/b prüfen'));
    assert.ok(labels.includes('owner/b fortsetzen'));
    assert.ok(labels.includes('owner/b entfernen'));
    assert.ok(labels.includes('Fehlende Labels in owner/b anlegen'));
    assert.ok(labels.includes('Eingegebenes Repository prüfen'));
    assert.ok(labels.includes('Eingegebenes Repository hinzufügen'));
    assert.ok(labels.includes('Repositories auf .env zurücksetzen'));
  });

  it('every button is at least 36 px high according to the CSS of the page', async () => {
    const p = await everyButtonPage();
    const seen = new Set<string>();
    for (const b of blockButtons(p)) {
      const height = pixels(computed(b, 'min-height')) ?? pixels(computed(b, 'height'));
      assert.ok(height !== null && height >= 36, `${b.getAttribute('aria-label')} (class "${b.className}") has min-height ${height}`);
      seen.add(b.className);
    }
    assert.ok(seen.size >= 3, 'rows, form and reset buttons were checked');
  });

  it('every button is type="button" (no accidental implicit submit)', async () => {
    const p = await everyButtonPage();
    for (const b of blockButtons(p)) assert.ok(['button', 'submit'].includes(b.getAttribute('type') ?? ''), `${b.getAttribute('aria-label')} has an explicit type`);
    for (const li of rows(p)) for (const b of li.querySelectorAll('button')) assert.equal(b.getAttribute('type'), 'button');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 5. Focus after an action
// ---------------------------------------------------------------------------------------------------------------------

describe('tasks page #693 flow: focus after an action', () => {
  /** The focused element is an enabled button of the row of `name` that is part of the page. */
  const assertFocusInRow = (p: Page, name: string, what: string) => {
    const active = FakeElement.active;
    assert.ok(active, `${what}: something has the focus`);
    assert.equal(active.tagName.toLowerCase(), 'button', `${what}: a button has the focus`);
    assert.ok(p.root.contains(active), `${what}: the focused button is part of the page (not an old, replaced node)`);
    assert.ok(rowOf(p, name).contains(active), `${what}: the focused button belongs to the row ${name}`);
  };

  it('check returns the focus to a button of the same row', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}/owner/b/check`]: { ...ok([{ name: 'owner/a' }, { name: 'owner/b', check: checkOf('owner/b') }, 'owner/c']), changed: false, check: checkOf('owner/b') } }));
    FakeElement.active = null;
    press(p, byLabel(p, 'owner/b prüfen')!);
    await settle();
    assert.equal(mutations(p).length, 1);
    assertFocusInRow(p, 'owner/b', 'after "Prüfen"');
  });

  it('pause returns the focus to a button of the same row (the button becomes "Fortsetzen")', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}/owner/b/pause`]: ok(['owner/a', { name: 'owner/b', paused: true }, 'owner/c']) }));
    FakeElement.active = null;
    press(p, byLabel(p, 'owner/b pausieren')!);
    await settle();
    assert.equal(mutations(p).length, 1);
    assert.ok(byLabel(p, 'owner/b fortsetzen'), 'the row was redrawn');
    assertFocusInRow(p, 'owner/b', 'after "Pausieren"');
  });

  it('resume returns the focus to a button of the same row (the button becomes "Pausieren")', async () => {
    const p = await open({ repository_order: order(['owner/a', { name: 'owner/b', paused: true }, 'owner/c'], true) }, api({ [`POST ${ROUTE}/owner/b/resume`]: ok(['owner/a', 'owner/b', 'owner/c']) }));
    FakeElement.active = null;
    press(p, byLabel(p, 'owner/b fortsetzen')!);
    await settle();
    assert.equal(mutations(p).length, 1);
    assert.ok(byLabel(p, 'owner/b pausieren'), 'the row was redrawn');
    assertFocusInRow(p, 'owner/b', 'after "Fortsetzen"');
  });

  it('a rank button keeps giving the focus to the moved repository', async () => {
    const p = await open({}, api({ [`PUT ${ROUTE}`]: { changed: true, source: 'dashboard', customized: true, repositories: makeRows(['owner/b', 'owner/a', 'owner/c']) } }));
    FakeElement.active = null;
    press(p, byLabel(p, 'owner/a eine Position tiefer')!);
    await settle();
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/b', 'owner/a', 'owner/c']);
    assertFocusInRow(p, 'owner/a', 'after a rank move');
  });

  it('remove returns the focus to the input field of the form', async () => {
    const p = await open({}, api({ [`DELETE ${ROUTE}/owner/b`]: ok(['owner/a', 'owner/c']) }));
    FakeElement.active = null;
    press(p, byLabel(p, 'owner/b entfernen')!);
    await settle();
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/c']);
    assert.ok(formEl(p).contains(FakeElement.active), 'the focus is inside the form');
    assert.equal(FakeElement.active, input(p), 'the focus is the input field of the attached form');
    assert.ok(p.root.contains(FakeElement.active));
  });

  it('remove to the last but one repository still focuses the input field', async () => {
    const p = await open({ repository_order: order(['owner/a', 'owner/b']) }, api({ [`DELETE ${ROUTE}/owner/a`]: ok(['owner/b']) }));
    FakeElement.active = null;
    press(p, byLabel(p, 'owner/a entfernen')!);
    await settle();
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/b']);
    assert.equal(FakeElement.active, input(p));
  });

  it('a cancelled removal sends nothing and does not move the focus away from the button', async () => {
    const p = await open({}, api({}), { confirm: false });
    const button = byLabel(p, 'owner/b entfernen')!;
    press(p, button);
    await settle();
    assert.equal(mutations(p).length, 0);
    assert.equal(FakeElement.active, button);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 6. Page tests: the form survives a state poll, no buttons without control
// ---------------------------------------------------------------------------------------------------------------------

describe('tasks page #693 flow: form and state poll', () => {
  it('the form node, its input and its focus survive every redraw, also with changed repositories', async () => {
    const p = await open();
    const form = formEl(p);
    const field = input(p);
    type(p, 'owner/ne');
    field.focus();
    const polls = [
      dashboardState({ repository_order: order(['owner/a', 'owner/b', 'owner/c']) }),
      dashboardState({ repository_order: order(['owner/a', { name: 'owner/b', paused: true }, 'owner/c'], true) }),
      dashboardState({ repository_order: order(['owner/c', 'owner/a'], true) }),
      dashboardState({ repository_order: order([{ name: 'owner/a', check: checkOf('owner/a', { labels: { missing: ['bug'] }, hints: ['labels_missing'] }) }]) }),
      dashboardState({ repository_order: order(['owner/a', 'owner/x', 'owner/y', 'owner/z']) }),
    ];
    for (const state of polls) {
      p.render(state);
      p.render(state);
      assert.equal(formEl(p), form, 'the same form node');
      assert.equal(input(p), field, 'the same input node');
      assert.equal(field.value, 'owner/ne', 'the typed value stays');
      assert.equal(FakeElement.active, field, 'the focus stays in the field');
      assert.equal(form.parentNode, p.$('task-repo-form-host'));
      assert.equal(p.$('task-repo-form-host').hidden, false);
      assert.ok(p.root.contains(field), 'the field is still part of the page');
    }
    // The typed text can still be added after the polls.
    assert.equal(p.document.getElementById('task-repo-form'), form);
  });

  it('the typed value is sent after state polls', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}`]: ok(['owner/a', 'owner/b', 'owner/c', 'owner/new']) }));
    type(p, 'owner/new');
    p.render(dashboardState({ repository_order: order(['owner/a', 'owner/b']) }));
    p.render(dashboardState({ repository_order: order(['owner/a', 'owner/b', 'owner/c'], true) }));
    press(p, formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    assert.deepEqual(mutations(p).map(strip), [{ method: 'POST', url: ROUTE, body: { name: 'owner/new' } }]);
  });

  it('the input survives a row action that redraws the state', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}/owner/a/pause`]: ok([{ name: 'owner/a', paused: true }, 'owner/b', 'owner/c']) }));
    const field = input(p);
    type(p, 'owner/half');
    press(p, byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.ok(byLabel(p, 'owner/a fortsetzen'), 'the list was redrawn');
    assert.equal(input(p), field);
    assert.equal(field.value, 'owner/half');
  });

  it('the form disappears with the control right and with the last repository, and comes back', async () => {
    const p = await open();
    p.render(dashboardState({ controls: { retry: false }, repository_order: order(['owner/a', 'owner/b']) }));
    assert.equal(formEl(p), null);
    assert.equal(p.$('task-repo-form-host').hidden, true);
    p.render(dashboardState({ repository_order: order(['owner/a', 'owner/b']) }));
    assert.ok(formEl(p), 'the form is back');
    assert.equal(p.$('task-repo-form-host').hidden, false);
    p.render(dashboardState({ repository_order: order([]) }));
    assert.equal(formEl(p), null);
    p.render(dashboardState({ repository_order: order(['owner/a']) }));
    assert.ok(formEl(p), 'with one repository the form is there');
  });
});

describe('tasks page #693 flow: without control', () => {
  it('no buttons, no form and no action reaches the API, also after state polls', async () => {
    const p = await open({
      controls: { retry: false },
      repository_order: order([{ name: 'owner/a', check: checkOf('owner/a', { labels: { missing: ['bug'] }, hints: ['labels_missing'] }) }, { name: 'owner/b', paused: true, source: 'dashboard' }], true),
    });
    for (const state of [
      dashboardState({ controls: { retry: false }, repository_order: order(['owner/a', 'owner/b', 'owner/c']) }),
      dashboardState({ controls: { retry: false }, repository_order: order(['owner/a'], true) }),
      dashboardState({ controls: { retry: false }, repository_order: order([]) }),
      dashboardState({ controls: { retry: false }, repository_order: undefined }),
    ]) {
      p.render(state);
      assert.equal(p.$('task-repos').hidden, false);
      assert.equal(blockButtons(p).length, 0, 'no buttons');
      assert.equal(formEl(p), null, 'no form');
      assert.equal(p.query('#task-repos input').length, 0, 'no input');
      assert.equal(resetButtons(p).length, 0);
    }
    assert.equal(mutations(p).length, 0);
  });

  it('a read-only page lists the rows with their display only', async () => {
    const p = await open({ controls: { retry: false }, repository_order: order([{ name: 'owner/a', check: checkOf('owner/a') }, { name: 'owner/b', paused: true }]) });
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b']);
    assert.equal(text(rowOf(p, 'owner/b').querySelector('.task-repo-paused')!), 'pausiert');
    assert.equal(blockButtons(p).length, 0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 7. Phone width (390 px): static CSS check
// ---------------------------------------------------------------------------------------------------------------------

describe('tasks page #693 flow: phone layout (390 px)', () => {
  const LONG = 'a-very-long-organisation-name-for-testing/an-even-longer-repository-name-that-does-not-fit-on-a-phone-390';

  it('every name carries its full name as title', async () => {
    const p = await open({ repository_order: order(['owner/a', LONG]) });
    for (const name of ['owner/a', LONG]) {
      const span = rowOf(p, name).querySelector('.task-repo-name')!;
      assert.equal(span.tagName.toLowerCase(), 'span');
      assert.equal(span.getAttribute('title'), name);
      assert.equal(text(span), name);
    }
  });

  it('rows wrap and long names break', async () => {
    const p = await open({ repository_order: order(['owner/a', LONG]) });
    const li = rowOf(p, LONG);
    const name = li.querySelector('.task-repo-name')!;
    assert.equal(computed(li, 'flex-wrap'), 'wrap', 'the row wraps');
    const overflowWrap = computed(name, 'overflow-wrap');
    const wordBreak = computed(name, 'word-break');
    assert.ok(['anywhere', 'break-word'].includes(overflowWrap ?? '') || ['break-all', 'break-word'].includes(wordBreak ?? ''), `the name breaks (overflow-wrap: ${overflowWrap}, word-break: ${wordBreak})`);
  });

  it('a name is never cut with an ellipsis without its title', async () => {
    const p = await open({ repository_order: order(['owner/a', LONG]) });
    const name = rowOf(p, LONG).querySelector('.task-repo-name')!;
    const cut = computed(name, 'white-space') === 'nowrap' && computed(name, 'text-overflow') === 'ellipsis';
    if (cut) assert.equal(name.getAttribute('title'), LONG, 'a truncated name needs its title');
  });
});
