import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { REPO_ACCESS_LABELS, REPO_HINT_LABELS, TASKS_CSS, TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { FakeElement } from './helpers/fake-dom.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// #693: the block "Repositories" on /tasks manages the list: rows with source, pause and check status, the form
// "Repository hinzufügen" with its result area, "Fehlende Labels anlegen", pause, resume, remove and reset to .env.
// The fetch mock answers by exact URL and method; timers never fire on their own.

type Obj = Record<string, any>;
type Answer = (url: string, init: { method: string; body?: unknown }) => unknown;
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const text = (n: { textContent: string }) => n.textContent;
const ROUTE = '/api/v1/settings/repositories';

const repo = (name: string, rank: number, over: Obj = {}) => ({ name, rank, paused: false, source: 'env', check: null, ...over });
const orderOf = (repositories: Obj[], customized = false) => ({ source: customized ? 'dashboard' : 'env', customized, repositories });

const check = (repository: string, over: Obj = {}) => ({
  repository,
  checked_at: '2026-10-30T11:00:00Z',
  access: { ok: true, permission: 'admin', reason: null, message: `the token account has admin access to ${repository}` },
  board: { reachable: true, title: 'Symphony Board', url: 'https://github.com/users/x/projects/1', has_issues: true },
  labels: { missing: [] },
  hints: [],
  ...over,
});
const hinted = (repository: string) =>
  check(repository, { board: { reachable: true, title: 'Symphony Board', url: null, has_issues: false }, labels: { missing: ['status: blocked', 'complexity: s'] }, hints: ['labels_missing', 'board_empty'] });
const denied = (repository: string) =>
  check(repository, { access: { ok: false, permission: null, reason: 'read_only', message: `the token account has only read access to ${repository}` }, labels: null, hints: [] });

/** Answer of an action route: the list after the action. */
const ok = (repositories: Obj[], extra: Obj = {}, customized = false) => ({ changed: true, source: customized ? 'dashboard' : 'env', customized, repositories, requested_at: '2026-10-30T12:00:00Z', ...extra });

const TWO = [repo('owner/a', 1), repo('owner/b', 2)];

async function open(over: Obj = {}, answer: Answer = () => ({ entries: [] }), opts: { confirm?: boolean } = {}) {
  const state = dashboardState({ repository_order: orderOf(TWO), ...over });
  const p = renderPage(TASKS_HTML, state, { fetch: (url, init) => (url === '/api/v1/state' ? state : answer(url, init)), ...opts });
  await settle();
  p.render(state);
  return p;
}
type Page = Awaited<ReturnType<typeof open>>;

const rows = (p: Page) => p.query('#task-repo-list li.task-repo-item');
const row = (p: Page, name: string) => rows(p).find((li) => li.getAttribute('data-repo') === name)!;
const byLabel = (p: Page, label: string) => p.query('#task-repos button').find((b) => b.getAttribute('aria-label') === label);
const sent = (p: Page) => p.fetches.filter((f) => f.url.startsWith(ROUTE));
const form = (p: Page) => p.document.getElementById('task-repo-form') as FakeElement | null;
const input = (p: Page) => p.$('task-repo-input');
const result = (p: Page) => p.$('task-repo-result');

describe('tasks page: Repositories block is always visible (#693)', () => {
  it('one repository: block visible, one row without rank buttons, summary "1 · aus .env"', async () => {
    const p = await open({ repository_order: orderOf([repo('owner/a', 1)]) });
    assert.equal(p.$('task-repos').hidden, false);
    assert.equal(rows(p).length, 1);
    assert.equal(p.query('button.task-repo-move').length, 0);
    assert.equal(text(p.$('task-repo-source')), '1 · aus .env');
    assert.equal(p.$('task-repo-empty').hidden, true);
  });

  it('without repositories (empty, undefined, null): the sentence about GITHUB_REPOSITORY, no form, no input', async () => {
    for (const repository_order of [orderOf([]), undefined, null]) {
      const p = await open({ repository_order });
      assert.equal(p.$('task-repos').hidden, false);
      assert.equal(p.$('task-repo-empty').hidden, false);
      assert.equal(text(p.$('task-repo-empty')), 'Diese Instanz bedient alle Repositories des Boards. Setze GITHUB_REPOSITORY, um Repositories hier zu verwalten.');
      assert.equal(p.query('#task-repos form').length, 0);
      assert.equal(p.query('#task-repos input').length, 0);
      assert.equal(p.$('task-repo-form-host').hidden, true);
      assert.equal(text(p.$('task-repo-source')), '');
    }
  });

  it('the summary says "im Dashboard geändert" when customized', async () => {
    const p = await open({ repository_order: orderOf(TWO, true) });
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
  });
});

describe('tasks page: Repositories rows (#693)', () => {
  const MANY = [
    repo('owner/a', 1, { check: check('owner/a') }),
    repo('owner/b', 2, { source: 'dashboard', paused: true, check: hinted('owner/b') }),
    repo('owner/c', 3, { source: 'dashboard', check: denied('owner/c') }),
    repo('owner/d', 4),
  ];

  it('several repositories: source, "pausiert", all four check states with their hints and the English message', async () => {
    const p = await open({ repository_order: orderOf(MANY, true) });
    const cell = (name: string, cls: string) => row(p, name).querySelector(cls);
    assert.equal(text(cell('owner/a', '.task-repo-origin')!), 'aus .env');
    assert.equal(text(cell('owner/b', '.task-repo-origin')!), 'im Dashboard hinzugefügt');
    assert.equal(text(cell('owner/b', '.task-repo-paused')!), 'pausiert');
    assert.equal(cell('owner/a', '.task-repo-paused'), null);
    assert.equal(text(cell('owner/a', '.task-repo-check')!), 'geprüft · in Ordnung');
    assert.equal(text(cell('owner/b', '.task-repo-check')!), 'geprüft · 2 Hinweise');
    assert.equal(text(cell('owner/b', '.task-repo-hints')!), 'Standard-Labels fehlen (2) · noch kein Issue dieses Repositories auf dem Board');
    assert.equal(text(cell('owner/c', '.task-repo-check')!), 'kein Zugriff');
    assert.ok(cell('owner/c', '.task-repo-check')!.classList.contains('is-bad'));
    assert.equal(text(cell('owner/c', '.task-repo-hints')!), 'nur Lesezugriff, Schreibrecht fehlt (the token account has only read access to owner/c)');
    assert.equal(text(cell('owner/d', '.task-repo-check')!), 'nicht geprüft');
    // The name is wrapped, and its full text is in the title.
    assert.equal(cell('owner/a', '.task-repo-name')!.getAttribute('title'), 'owner/a');
  });

  it('one hint reads "1 Hinweis"', async () => {
    const one = check('owner/a', { hints: ['board_unreachable'], board: { reachable: false, title: null, url: null, has_issues: null } });
    const p = await open({ repository_order: orderOf([repo('owner/a', 1, { check: one }), repo('owner/b', 2)]) });
    assert.equal(text(row(p, 'owner/a').querySelector('.task-repo-check')!), 'geprüft · 1 Hinweis');
    assert.equal(text(row(p, 'owner/a').querySelector('.task-repo-hints')!), 'Board nicht erreichbar');
  });

  it('every row has "Prüfen", "Pausieren" or ("Fortsetzen" when paused) and "Entfernen"; clicks send POST to the routes', async () => {
    const p = await open({ repository_order: orderOf(MANY, true) }, (url) => (url.startsWith(ROUTE) ? ok(MANY, {}, true) : { entries: [] }));
    const acts = (name: string) => row(p, name).querySelectorAll('button.task-repo-act').map(text);
    assert.deepEqual(acts('owner/a'), ['Prüfen', 'Pausieren', 'Entfernen']);
    assert.deepEqual(acts('owner/b'), ['Prüfen', 'Fortsetzen', 'Entfernen']);
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    p.click(byLabel(p, 'owner/b fortsetzen')!);
    await settle();
    p.click(byLabel(p, 'owner/d prüfen')!);
    await settle();
    assert.deepEqual(sent(p).map((f) => [f.method, f.url, f.body]), [
      ['POST', `${ROUTE}/owner/a/pause`, undefined],
      ['POST', `${ROUTE}/owner/b/resume`, undefined],
      ['POST', `${ROUTE}/owner/d/check`, undefined],
    ]);
  });

  it('a row check shows its result under the form and announces the status', async () => {
    const after = [repo('owner/a', 1), repo('owner/b', 2, { check: hinted('owner/b') })];
    const p = await open({}, (url) => (url === `${ROUTE}/owner/b/check` ? ok(after, { check: hinted('owner/b'), changed: false }) : { entries: [] }));
    p.click(byLabel(p, 'owner/b prüfen')!);
    await settle();
    assert.equal(text(p.$('announce')), 'Repositories: owner/b geprüft · geprüft · 2 Hinweise');
    assert.equal(text(row(p, 'owner/b').querySelector('.task-repo-check')!), 'geprüft · 2 Hinweise');
    assert.equal(result(p).hidden, false);
    assert.match(text(result(p)), /Fehlende Labels \(2\):/);
  });

  it('API texts are set as text, never as HTML', async () => {
    const evil = '<b>x</b>/<i>y</i>';
    const p = await open({ repository_order: orderOf([repo(evil, 1, { check: check(evil, { access: { ok: false, permission: null, reason: 'forbidden', message: '<img src=x>' } }) }), repo('owner/b', 2)]) });
    const name = row(p, evil).querySelector('.task-repo-name')!;
    assert.equal(text(name), evil);
    assert.equal(name.children.length, 0);
    assert.match(text(row(p, evil).querySelector('.task-repo-hints')!), /<img src=x>/);
  });
});

describe('tasks page: form "Repository hinzufügen" (#693)', () => {
  it('the form is static: label, input, "Prüfen", "Hinzufügen" and the repo-init note', async () => {
    assert.match(TASKS_HTML, /<form class="task-repo-form" id="task-repo-form">/);
    assert.match(TASKS_HTML, /<label class="task-repo-form-label" for="task-repo-input">Repository hinzufügen<\/label>/);
    const p = await open();
    assert.ok(form(p));
    assert.equal(text(p.$('task-repo-check')), 'Prüfen');
    assert.equal(text(p.$('task-repo-add')), 'Hinzufügen');
    assert.match(TASKS_HTML, /Board-Spalten und Laravel Boost richtet <code>npm run repo-init<\/code> ein\./);
    assert.deepEqual(p.query('#task-repos code').map(text), ['npm run repo-init']);
  });

  it('Enter (submit) adds: POST with the name; the result shows access, board, empty board and missing labels; the input is cleared', async () => {
    const after = [...TWO, repo('owner/x', 3, { source: 'dashboard', check: hinted('owner/x') })];
    const p = await open({}, (url, init) => (url === ROUTE && init.method === 'POST' ? ok(after, { check: hinted('owner/x') }, true) : { entries: [] }));
    input(p).value = ' owner/x ';
    form(p)!.dispatch('submit', { bubbles: true });
    await settle();
    assert.deepEqual(sent(p), [{ url: ROUTE, method: 'POST', body: { name: 'owner/x' } }]);
    assert.equal(rows(p).length, 3);
    assert.equal(input(p).value, '');
    assert.equal(text(p.$('announce')), 'Repositories: owner/x hinzugefügt');
    const shown = text(result(p));
    assert.match(shown, /Prüfung von owner\/x/);
    assert.match(shown, /Zugriff: in Ordnung \(admin\)/);
    assert.match(shown, /Board: Symphony Board · noch kein Issue dieses Repositories auf dem Board/);
    assert.deepEqual(p.query('#task-repo-result ul.task-repo-labels li').map(text), ['status: blocked', 'complexity: s']);
    // The answer was taken over with customized.
    assert.equal(text(p.$('task-repo-source')), '3 · im Dashboard geändert');
  });

  it('no access (422): the API message in the notes and announce, "Kein Zugriff" in the result, nothing added, the input stays', async () => {
    const p = await open({}, (url) => (url === ROUTE ? { __status: 422, error: { code: 'repository_no_access', message: 'the token account has only read access to owner/x' }, check: denied('owner/x') } : { entries: [] }));
    input(p).value = 'owner/x';
    p.click(p.$('task-repo-add'));
    await settle();
    assert.deepEqual(sent(p), [{ url: ROUTE, method: 'POST', body: { name: 'owner/x' } }]);
    assert.equal(rows(p).length, 2);
    assert.equal(input(p).value, 'owner/x');
    const message = 'kein Zugriff · nur Lesezugriff, Schreibrecht fehlt (the token account has only read access to owner/x)';
    assert.equal(text(p.$('task-repo-notes')), message);
    assert.equal(text(p.$('announce')), `Repositories: ${message}`);
    assert.match(text(result(p)), /Kein Zugriff: nur Lesezugriff, Schreibrecht fehlt \(the token account has only read access to owner\/x\)/);
    assert.ok(p.timeouts.some((t) => t.ms === 8000));
  });

  it('"Prüfen" of the form checks the entered repository; an invalid name sends nothing', async () => {
    const p = await open({}, (url) => (url === `${ROUTE}/owner/x/check` ? ok(TWO, { changed: false, check: check('owner/x') }) : { entries: [] }));
    input(p).value = 'nonsense';
    p.click(p.$('task-repo-check'));
    await settle();
    assert.equal(sent(p).length, 0);
    assert.equal(text(p.$('task-repo-notes')), 'Bitte den Namen als owner/name eingeben');
    input(p).value = 'owner/x';
    p.click(p.$('task-repo-check'));
    await settle();
    assert.deepEqual(sent(p), [{ url: `${ROUTE}/owner/x/check`, method: 'POST' }]);
    assert.match(text(result(p)), /Labels: alle Standard-Labels vorhanden/);
    // Not in the list: no label button.
    assert.equal(p.query('button.task-repo-labels-create').length, 0);
  });

  it('input value and focus survive state polls (the same node stays)', async () => {
    const p = await open();
    const node = input(p);
    node.value = 'owner/half';
    node.focus();
    p.render(dashboardState({ repository_order: orderOf([repo('owner/b', 1), repo('owner/a', 2, { paused: true })], true) }));
    p.render(dashboardState({ repository_order: orderOf([repo('owner/b', 1), repo('owner/a', 2), repo('owner/c', 3)], true) }));
    assert.equal(input(p), node);
    assert.equal(input(p).value, 'owner/half');
    assert.equal(FakeElement.active, node);
  });
});

describe('tasks page: "Fehlende Labels anlegen" (#693)', () => {
  it('after a check with missing labels the button calls the label route and shows created and failed labels', async () => {
    const listed = [repo('owner/a', 1), repo('Owner/B', 2)];
    const after = check('owner/b', { labels: { missing: ['complexity: s'] }, hints: ['labels_missing'] });
    const p = await open({ repository_order: orderOf(listed) }, (url) => {
      if (url === `${ROUTE}/Owner/B/check`) return ok(listed, { changed: false, check: hinted('owner/b') });
      if (url === `${ROUTE}/Owner/B/labels`) return ok(listed, { changed: false, check: after, labels: { created: ['status: blocked'], failures: ['complexity: s: 422 validation failed'] } });
      return { entries: [] };
    });
    p.click(byLabel(p, 'Owner/B prüfen')!);
    await settle();
    // check.repository has another spelling: the button uses the name of the list.
    const create = p.query('button.task-repo-labels-create');
    assert.equal(create.length, 1);
    assert.equal(create[0]!.getAttribute('aria-label'), 'Fehlende Labels in Owner/B anlegen');
    FakeElement.active = null;
    p.click(create[0]!);
    await settle();
    assert.deepEqual(sent(p).at(-1), { url: `${ROUTE}/Owner/B/labels`, method: 'POST' });
    assert.match(text(result(p)), /Angelegt: status: blocked/);
    assert.match(text(result(p)), /Fehlgeschlagen: complexity: s: 422 validation failed/);
    assert.equal(text(p.$('announce')), 'Repositories: Owner/B: 1 Labels angelegt, 1 fehlgeschlagen');
    assert.equal((FakeElement.active as FakeElement | null)?.getAttribute('aria-label'), 'Fehlende Labels in Owner/B anlegen');
  });

  it('a repository outside the list gets no button but a sentence', async () => {
    const p = await open({}, (url) => (url === `${ROUTE}/owner/x/check` ? ok(TWO, { changed: false, check: hinted('owner/x') }) : { entries: [] }));
    input(p).value = 'owner/x';
    p.click(p.$('task-repo-check'));
    await settle();
    assert.equal(p.query('button.task-repo-labels-create').length, 0);
    assert.match(text(result(p)), /Labels lassen sich anlegen, sobald das Repository in der Liste steht\./);
  });
});

describe('tasks page: "Entfernen" (#693)', () => {
  it('asks first, then DELETE; focus moves to the input', async () => {
    const p = await open({}, (url) => (url === `${ROUTE}/owner/b` ? ok([repo('owner/a', 1)], {}, true) : { entries: [] }));
    FakeElement.active = null;
    p.click(byLabel(p, 'owner/b entfernen')!);
    await settle();
    assert.deepEqual(p.confirms, ['Repository owner/b entfernen? Laufende Agenten laufen zu Ende, Workspaces und Logs bleiben liegen.']);
    assert.deepEqual(sent(p), [{ url: `${ROUTE}/owner/b`, method: 'DELETE' }]);
    assert.equal(rows(p).length, 1);
    assert.equal(text(p.$('announce')), 'Repositories: owner/b entfernt');
    assert.equal(FakeElement.active, input(p));
  });

  it('a "no" to the question sends nothing', async () => {
    const p = await open({}, () => ({ entries: [] }), { confirm: false });
    p.click(byLabel(p, 'owner/b entfernen')!);
    await settle();
    assert.equal(p.confirms.length, 1);
    assert.equal(sent(p).length, 0);
  });

  it('is disabled with a reason at the last repository', async () => {
    const p = await open({ repository_order: orderOf([repo('owner/a', 1)]) });
    const remove = byLabel(p, 'owner/a entfernen')!;
    assert.equal(remove.disabled, true);
    assert.match(remove.getAttribute('title')!, /letzte Repository kann nicht entfernt werden/);
    p.click(remove);
    await settle();
    assert.equal(p.confirms.length, 0);
    assert.equal(sent(p).length, 0);
  });
});

describe('tasks page: "Auf .env zurücksetzen" (#693)', () => {
  it('shows only when customized', async () => {
    assert.equal((await open()).query('button.task-repo-reset').length, 0);
    const p = await open({ repository_order: orderOf(TWO, true) });
    assert.equal(p.query('button.task-repo-reset').length, 1);
    assert.equal(p.query('button.task-repo-reset')[0]!.getAttribute('aria-label'), 'Repositories auf .env zurücksetzen');
  });

  it('asks only when added repositories drop out or pauses end, then DELETE; the answer hides the button at once', async () => {
    const plain = await open({ repository_order: orderOf(TWO, true) }, (url) => (url === ROUTE ? ok(TWO) : { entries: [] }));
    plain.click(plain.query('button.task-repo-reset')[0]!);
    await settle();
    assert.equal(plain.confirms.length, 0);
    assert.deepEqual(sent(plain), [{ url: ROUTE, method: 'DELETE' }]);
    assert.equal(plain.query('button.task-repo-reset').length, 0);
    assert.equal(text(plain.$('task-repo-source')), '2 · aus .env');
    const list = [repo('owner/a', 1, { paused: true }), repo('owner/x', 2, { source: 'dashboard' })];
    const asked = await open({ repository_order: orderOf(list, true) }, (url) => (url === ROUTE ? ok(TWO) : { entries: [] }));
    asked.click(asked.query('button.task-repo-reset')[0]!);
    await settle();
    assert.deepEqual(asked.confirms, ['Auf .env zurücksetzen? Es entfallen: owner/x (laufende Agenten laufen zu Ende). Pausen enden: owner/a.']);
    assert.deepEqual(sent(asked), [{ url: ROUTE, method: 'DELETE' }]);
    const no = await open({ repository_order: orderOf(list, true) }, () => ({ entries: [] }), { confirm: false });
    no.click(no.query('button.task-repo-reset')[0]!);
    await settle();
    assert.equal(sent(no).length, 0);
  });
});

describe('tasks page: Repositories flow (#693)', () => {
  it('busy lock over the whole block: second click sends nothing, list aria-busy, form buttons aria-disabled', async () => {
    const p = await open({}, (url) => (url.startsWith(ROUTE) ? new Promise(() => {}) : { entries: [] }));
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(sent(p).length, 1);
    assert.equal(p.$('task-repo-list').getAttribute('aria-busy'), 'true');
    assert.equal(p.$('task-repo-add').getAttribute('aria-disabled'), 'true');
    assert.equal(p.$('task-repo-check').getAttribute('aria-disabled'), 'true');
    p.click(byLabel(p, 'owner/b pausieren')!);
    input(p).value = 'owner/x';
    p.click(p.$('task-repo-add'));
    form(p)!.dispatch('submit', { bubbles: true });
    await settle();
    assert.equal(sent(p).length, 1);
  });

  it('success: announce, the answer with customized is drawn at once, reload after 300 ms', async () => {
    const after = [repo('owner/a', 1, { paused: true }), repo('owner/b', 2)];
    const p = await open({}, (url) => (url === `${ROUTE}/owner/a/pause` ? ok(after, {}, true) : { entries: [] }));
    const from = p.timeouts.length;
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(text(p.$('announce')), 'Repositories: owner/a pausiert');
    assert.equal(text(row(p, 'owner/a').querySelector('.task-repo-paused')!), 'pausiert');
    assert.equal(p.query('button.task-repo-reset').length, 1, 'customized of the answer is kept');
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
    const reload = p.timeouts.slice(from).find((t) => t.ms === 300);
    assert.ok(reload);
    const loads = p.fetches.filter((f) => f.url === '/api/v1/state').length;
    await reload.fn();
    await settle();
    assert.equal(p.fetches.filter((f) => f.url === '/api/v1/state').length, loads + 1);
  });

  it('an answer without a list (prefix mocks) changes nothing in the rows', async () => {
    const p = await open({}, (url) => (url.startsWith(ROUTE) ? { entries: [] } : { entries: [] }));
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(rows(p).length, 2);
    assert.equal(row(p, 'owner/a').querySelector('.task-repo-paused'), null);
  });

  it('an error (404) shows its message for 8 s, then reloads', async () => {
    const p = await open({}, (url) => (url.startsWith(ROUTE) ? { __status: 404, error: { code: 'repository_not_found', message: 'owner/a is not in the repository list' } } : { entries: [] }));
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(text(p.$('task-repo-notes')), 'owner/a is not in the repository list');
    assert.equal(text(p.$('announce')), 'Repositories: owner/a is not in the repository list');
    const clear = p.timeouts.find((t) => t.ms === 8000)!;
    const loads = p.fetches.filter((f) => f.url === '/api/v1/state').length;
    await clear.fn();
    await settle();
    assert.equal(p.fetches.filter((f) => f.url === '/api/v1/state').length, loads + 1);
    assert.equal(p.$('task-repo-notes').hidden, true);
  });

  it('focus returns to the same row: after "Pausieren" to "Fortsetzen", after "Prüfen" to "Prüfen"', async () => {
    const paused = [repo('owner/a', 1, { paused: true }), repo('owner/b', 2)];
    const p = await open({}, (url) => (url === `${ROUTE}/owner/a/pause` ? ok(paused, {}, true) : url === `${ROUTE}/owner/b/check` ? ok(paused, { changed: false, check: check('owner/b') }, true) : { entries: [] }));
    FakeElement.active = null;
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal((FakeElement.active as FakeElement | null)?.getAttribute('aria-label'), 'owner/a fortsetzen');
    FakeElement.active = null;
    p.click(byLabel(p, 'owner/b prüfen')!);
    await settle();
    assert.equal((FakeElement.active as FakeElement | null)?.getAttribute('aria-label'), 'owner/b prüfen');
  });
});

describe('tasks page: Repositories without control (#693)', () => {
  it('no buttons and no form, rows with source and status stay; with control the same form node is back', async () => {
    const list = [repo('owner/a', 1, { check: check('owner/a') }), repo('owner/b', 2, { source: 'dashboard', paused: true })];
    const p = await open({ controls: { retry: false }, repository_order: orderOf(list, true) });
    assert.equal(p.query('#task-repos button').length, 0);
    assert.equal(form(p), null);
    assert.equal(p.query('#task-repos input').length, 0);
    assert.equal(rows(p).length, 2);
    assert.equal(text(row(p, 'owner/b').querySelector('.task-repo-origin')!), 'im Dashboard hinzugefügt');
    assert.equal(text(row(p, 'owner/a').querySelector('.task-repo-check')!), 'geprüft · in Ordnung');
    p.render(dashboardState({ repository_order: orderOf(list, true) }));
    const node = form(p);
    assert.ok(node);
    p.render(dashboardState({ controls: { retry: false }, repository_order: orderOf(list, true) }));
    p.render(dashboardState({ repository_order: orderOf(list, true) }));
    assert.equal(form(p), node);
  });
});

describe('tasks page: Repositories keyboard and phone (#693)', () => {
  it('every button names the repository (or the action) in its aria-label and is 36 px high', async () => {
    const p = await open({ repository_order: orderOf([repo('owner/a', 1), repo('owner/b', 2, { check: hinted('owner/b') })], true) }, (url) => (url === `${ROUTE}/owner/b/check` ? ok(TWO, { changed: false, check: hinted('owner/b') }) : { entries: [] }));
    p.click(byLabel(p, 'owner/b prüfen')!);
    await settle();
    for (const name of ['owner/a', 'owner/b']) {
      for (const b of row(p, name).querySelectorAll('button')) assert.ok(b.getAttribute('aria-label')!.includes(name), b.getAttribute('aria-label')!);
    }
    assert.ok(p.query('button.task-repo-labels-create')[0]!.getAttribute('aria-label')!.includes('owner/b'));
    for (const b of p.query('#task-repos button')) {
      assert.ok(b.getAttribute('aria-label'), 'every button has an aria-label');
      assert.ok(b.classList.contains('ui-btn-36'), 'every button is 36 px high');
      assert.equal(b.getAttribute('type'), 'button');
    }
    for (const n of p.query('#task-repos [onclick], #task-repos [role="button"]')) assert.fail(`no fake button: ${n.tagName}`);
  });

  it('the CSS wraps actions and the form row and keeps the input small enough for 390 px', () => {
    assert.match(TASKS_CSS, /\.task-repo-actions \{[^}]*flex-wrap: wrap/);
    assert.match(TASKS_CSS, /\.task-repo-form-row \{[^}]*flex-wrap: wrap/);
    assert.match(TASKS_CSS, /\.task-repo-input \{[^}]*min-width: 0[^}]*min-height: 36px/);
    assert.match(TASKS_CSS, /\.task-repo-hints \{[^}]*overflow-wrap: anywhere/);
    assert.match(TASKS_CSS, /\.task-repo-result \{[^}]*overflow-wrap: anywhere/);
  });

  it('the German tables have a text for every code', () => {
    for (const code of ['not_found', 'forbidden', 'read_only', 'archived', 'issues_disabled'] as const) assert.ok(REPO_ACCESS_LABELS[code].length > 0, code);
    for (const code of ['labels_missing', 'board_empty', 'board_unreachable'] as const) assert.ok(REPO_HINT_LABELS[code].length > 0, code);
  });
});

describe('Repositories block: documentation (#693)', () => {
  const usage = readFileSync('docs/usage.md', 'utf8');
  it('usage.md describes the block, its control-table row and no longer limits it to two repositories', () => {
    assert.match(usage, /### Repositories on the Tasks page/);
    assert.match(usage, /\| Add, check, pause or remove a repository \|/);
    for (const s of ['Repository hinzufügen', 'Fehlende Labels anlegen', 'npm run repo-init', 'Auf .env zurücksetzen', 'Entfernen']) assert.ok(usage.includes(s), s);
    assert.doesNotMatch(usage, /from two repositories on/);
  });
  it('environment.md calls GITHUB_REPOSITORY the starting value; configuration.md no longer hides the block', () => {
    const env = readFileSync('docs/environment.md', 'utf8').split('\n').find((l) => l.startsWith('| `GITHUB_REPOSITORY`'))!;
    assert.match(env, /starting value/);
    assert.match(env, /without writing `\.env`/);
    assert.doesNotMatch(readFileSync('docs/configuration.md', 'utf8'), /the block is hidden/);
  });
  it('the screenshots embedded in usage.md exist', () => {
    const shots = [...usage.matchAll(/screenshots\/(693-tasks-repos-[a-z]+-\d+\.png)/g)].map((m) => m[1]!);
    assert.ok(shots.length >= 4);
    for (const s of shots) assert.ok(existsSync('docs/screenshots/' + s), s);
  });
});
