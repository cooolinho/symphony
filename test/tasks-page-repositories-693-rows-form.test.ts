import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// #693 (4/4): the "Repositories" block of /tasks manages the repositories of the instance: rows with rank, name,
// source, check status, pause/resume and remove, the "Repository hinzufügen" form with its check result, the
// "Fehlende Labels anlegen" action and the reset to .env.

type Obj = Record<string, any>;
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
const text = (n: { textContent: string }) => n.textContent;
const ROUTE = '/api/v1/settings/repositories';
const INJECTION = '<img src=x onerror=alert(1)>';
const NO_REPOSITORIES_SENTENCE = 'Diese Instanz bedient alle Repositories des Boards. Setze GITHUB_REPOSITORY, um Repositories hier zu verwalten.';
const LAST_REPOSITORY_TITLE = 'Das letzte Repository kann nicht entfernt werden: Ohne Liste würde die Instanz alle Repositories des Boards bedienen.';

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
const noAccess = (repository: string, message = 'Kein Zugriff auf das Repository.') => checkOf(repository, { access: { ok: false, permission: null, reason: 'not_found', message }, board: { reachable: false, title: null, url: null, has_issues: false }, labels: null, hints: ['board_unreachable'] });

const decoded = (url: string) => decodeURIComponent(url);
/** Answers by method and URL (decoded); unknown requests get an empty object like the other page tests. */
function api(routes: Record<string, unknown | ((body: any) => unknown)>) {
  return (url: string, init: { method: string; body?: unknown }) => {
    const hit = routes[`${init.method} ${decoded(url)}`];
    if (hit === undefined) return { entries: [] };
    return typeof hit === 'function' ? (hit as (b: unknown) => unknown)(init.body) : hit;
  };
}
const ok = (rows: Array<string | Row>, over: Obj = {}) => ({ changed: true, source: 'dashboard', customized: true, repositories: makeRows(rows), requested_at: '2026-10-30T12:00:00.000Z', ...over });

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
const byLabel = (p: Page, label: string) => p.query('#task-repos button').find((b) => b.getAttribute('aria-label') === label);
const mutations = (p: Page) => p.fetches.filter((f) => f.method !== 'GET' && decoded(f.url).startsWith(ROUTE));
const formEl = (p: Page) => p.document.getElementById('task-repo-form') as any;
const input = (p: Page) => p.query('#task-repo-form input')[0]!;
const type = (p: Page, value: string) => { const el = input(p); el.value = value; el.dispatch('input', { bubbles: true }); };
const formButton = (p: Page, label: string) => p.query('#task-repo-form button').find((b) => b.getAttribute('aria-label') === label)!;
const blockText = (p: Page) => text(p.$('task-repos'));
/** Text without the hidden parts (a hidden node may stay in the page for the other state). */
const visibleText = (n: any): string => (n.hidden || n.hasAttribute('hidden') ? '' : n.ownText + n.children.map(visibleText).join(' '));

describe('tasks page #693: block "Repositories" (always visible)', () => {
  it('is visible without repositories, with one and with several', async () => {
    for (const repository_order of [undefined, order([]), order(['owner/a']), order(['owner/a', 'owner/b', 'owner/c'])]) {
      const p = await open({ repository_order });
      assert.equal(p.$('task-repos').hidden, false);
      assert.match(blockText(p), /Repositories/);
    }
  });

  it('summarises the list: empty without repositories, ".env" or "im Dashboard geändert" by customized', async () => {
    assert.equal(text((await open({ repository_order: order([]) })).$('task-repo-source')), '');
    assert.equal(text((await open({ repository_order: order(['owner/a', 'owner/b']) })).$('task-repo-source')), '2 · aus .env');
    assert.equal(text((await open({ repository_order: order(['owner/a']), }, undefined)).$('task-repo-source')), '1 · aus .env');
    const dash = await open({ repository_order: order(['owner/a', 'owner/b', 'owner/c'], true) });
    assert.equal(text(dash.$('task-repo-source')), '3 · im Dashboard geändert');
  });

  it('names npm run repo-init for board columns and Laravel Boost', async () => {
    const p = await open();
    assert.match(blockText(p), /Board-Spalten und Laravel Boost richtet/);
    assert.match(blockText(p), /npm run repo-init/);
  });
});

describe('tasks page #693: repository rows', () => {
  it('one repository: rank, name, source, check status, pause and remove, but no rank buttons', async () => {
    const p = await open({ repository_order: order(['owner/a']) });
    const list = rows(p);
    assert.equal(list.length, 1);
    assert.equal(text(list[0]!.querySelector('.task-repo-rank')!), '1.');
    assert.equal(text(list[0]!.querySelector('.task-repo-name')!), 'owner/a');
    assert.ok(list[0]!.querySelector('.task-repo-name')!.getAttribute('title'), 'the name carries a title');
    assert.equal(text(list[0]!.querySelector('.task-repo-origin')!), 'aus .env');
    assert.equal(text(list[0]!.querySelector('.task-repo-check')!), 'nicht geprüft');
    assert.equal(list[0]!.querySelector('.task-repo-paused'), null);
    assert.equal(p.query('button.task-repo-move').length, 0);
    const acts = list[0]!.querySelectorAll('button.task-repo-act');
    assert.deepEqual(acts.map((b) => b.getAttribute('data-act')), ['check', 'pause', 'remove']);
    assert.deepEqual(acts.map(text), ['Prüfen', 'Pausieren', 'Entfernen']);
    assert.deepEqual(acts.map((b) => b.getAttribute('aria-label')), ['owner/a prüfen', 'owner/a pausieren', 'owner/a entfernen']);
    for (const b of acts) assert.equal(b.getAttribute('data-repo'), 'owner/a');
    for (const b of p.query('#task-repos button')) assert.equal(b.getAttribute('type'), 'button');
  });

  it('several repositories: rank buttons with their aria-labels, sources and a paused row with "Fortsetzen"', async () => {
    const p = await open({ repository_order: order([{ name: 'owner/a' }, { name: 'owner/b', paused: true, source: 'dashboard' }, { name: 'owner/c', source: 'dashboard' }], true) });
    assert.deepEqual(rows(p).map((li) => text(li.querySelector('.task-repo-rank')!)), ['1.', '2.', '3.']);
    assert.deepEqual(rows(p).map((li) => text(li.querySelector('.task-repo-name')!)), ['owner/a', 'owner/b', 'owner/c']);
    assert.deepEqual(rows(p).map((li) => text(li.querySelector('.task-repo-origin')!)), ['aus .env', 'im Dashboard hinzugefügt', 'im Dashboard hinzugefügt']);
    assert.ok(byLabel(p, 'owner/a eine Position tiefer'));
    assert.ok(byLabel(p, 'owner/b eine Position höher'));
    assert.ok(byLabel(p, 'owner/c an die erste Stelle'));
    assert.equal(byLabel(p, 'owner/a eine Position höher')!.disabled, true);
    assert.equal(byLabel(p, 'owner/c eine Position tiefer')!.disabled, true);
    // Only the paused row is marked and offers "Fortsetzen" instead of "Pausieren".
    assert.equal(text(rowOf(p, 'owner/b').querySelector('.task-repo-paused')!), 'pausiert');
    assert.equal(rowOf(p, 'owner/a').querySelector('.task-repo-paused'), null);
    const resume = byLabel(p, 'owner/b fortsetzen')!;
    assert.equal(text(resume), 'Fortsetzen');
    assert.equal(resume.getAttribute('data-act'), 'resume');
    assert.equal(byLabel(p, 'owner/b pausieren'), undefined);
    assert.equal(text(byLabel(p, 'owner/a pausieren')!), 'Pausieren');
    assert.equal(byLabel(p, 'owner/a fortsetzen'), undefined);
    for (const name of ['owner/a', 'owner/b', 'owner/c']) {
      assert.ok(byLabel(p, `${name} prüfen`), `${name} prüfen`);
      assert.ok(byLabel(p, `${name} entfernen`), `${name} entfernen`);
    }
  });

  it('shows the check status: in Ordnung, Hinweise with German texts, kein Zugriff, nicht geprüft', async () => {
    const p = await open({
      repository_order: order([
        { name: 'owner/ok', check: checkOf('owner/ok') },
        { name: 'owner/one', check: checkOf('owner/one', { labels: { missing: ['bug'] }, hints: ['labels_missing'] }) },
        { name: 'owner/two', check: checkOf('owner/two', { labels: { missing: ['bug'] }, board: { reachable: true, title: 'Symphony Board', url: null, has_issues: false }, hints: ['labels_missing', 'board_empty'] }) },
        { name: 'owner/bad', check: noAccess('owner/bad') },
        { name: 'owner/none' },
      ]),
    });
    const status = (name: string) => rowOf(p, name).querySelector('.task-repo-check')!;
    assert.equal(text(status('owner/ok')), 'geprüft · in Ordnung');
    assert.ok(status('owner/ok').classList.contains('is-ok'));
    assert.equal(rowOf(p, 'owner/ok').querySelector('.task-repo-hints'), null);
    assert.equal(text(status('owner/one')), 'geprüft · 1 Hinweis');
    assert.ok(status('owner/one').classList.contains('is-warn'));
    assert.equal(text(status('owner/two')), 'geprüft · 2 Hinweise');
    assert.ok(status('owner/two').classList.contains('is-warn'));
    assert.equal(text(status('owner/bad')), 'kein Zugriff');
    assert.ok(status('owner/bad').classList.contains('is-bad'));
    assert.equal(text(status('owner/none')), 'nicht geprüft');
    for (const name of ['owner/one', 'owner/two']) {
      const hints = rowOf(p, name).querySelector('.task-repo-hints');
      assert.ok(hints, `${name} lists its hints`);
      assert.match(text(hints!), /\S/);
      assert.doesNotMatch(text(hints!), /labels_missing|board_empty|board_unreachable/, 'German text, not the API code');
    }
    assert.match(text(rowOf(p, 'owner/one').querySelector('.task-repo-hints')!), /[Ll]abel/);
  });

  it('pause, resume and check send the row routes and announce the result', async () => {
    const after = (paused: boolean) => ok([{ name: 'owner/a', paused }, { name: 'owner/b', paused: true }]);
    const p = await open(
      { repository_order: order(['owner/a', { name: 'owner/b', paused: true }]) },
      api({
        [`POST ${ROUTE}/owner/a/pause`]: after(true),
        [`POST ${ROUTE}/owner/b/resume`]: ok(['owner/a', 'owner/b']),
        [`POST ${ROUTE}/owner/a/check`]: { ...ok([{ name: 'owner/a', check: checkOf('owner/a') }, 'owner/b']), check: checkOf('owner/a') },
      }),
    );
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.deepEqual(mutations(p).at(-1) && { method: mutations(p).at(-1)!.method, url: decoded(mutations(p).at(-1)!.url) }, { method: 'POST', url: `${ROUTE}/owner/a/pause` });
    assert.equal(text(p.$('announce')), 'Repositories: owner/a pausiert');
    p.click(byLabel(p, 'owner/b fortsetzen')!);
    await settle();
    assert.deepEqual({ method: mutations(p).at(-1)!.method, url: decoded(mutations(p).at(-1)!.url) }, { method: 'POST', url: `${ROUTE}/owner/b/resume` });
    assert.equal(text(p.$('announce')), 'Repositories: owner/b fortgesetzt');
    p.click(byLabel(p, 'owner/a prüfen')!);
    await settle();
    assert.deepEqual({ method: mutations(p).at(-1)!.method, url: decoded(mutations(p).at(-1)!.url) }, { method: 'POST', url: `${ROUTE}/owner/a/check` });
    assert.match(text(p.$('announce')), /^Repositories: owner\/a geprüft · (geprüft · )?in Ordnung$/);
  });

  it('keeps customized from the answer even when the answer rows carry no check', async () => {
    const p = await open(
      { repository_order: order(['owner/a', 'owner/b']) },
      api({ [`POST ${ROUTE}/owner/a/pause`]: ok([{ name: 'owner/a', paused: true }, 'owner/b']) }),
    );
    assert.equal(p.query('button.task-repo-reset').length, 0);
    p.click(byLabel(p, 'owner/a pausieren')!);
    await settle();
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
    assert.equal(p.query('button.task-repo-reset').length, 1, 'the reset button appears after the action');
    assert.equal(text(rowOf(p, 'owner/a').querySelector('.task-repo-paused')!), 'pausiert');
  });
});

describe('tasks page #693: add form and check result', () => {
  it('is in the host with control and at least one repository, with a labelled input and both buttons', async () => {
    const p = await open();
    assert.equal(p.$('task-repo-form-host').hidden, false);
    assert.ok(formEl(p), 'the form node is attached');
    assert.equal(formEl(p).parentNode, p.$('task-repo-form-host'));
    assert.ok(input(p), 'a text input');
    const labels = p.query('#task-repo-form label');
    assert.ok(labels.length >= 1 && /\S/.test(text(labels[0]!)), 'the input has a visible label');
    assert.equal(text(formButton(p, 'Eingegebenes Repository prüfen')), 'Prüfen');
    assert.equal(text(formButton(p, 'Eingegebenes Repository hinzufügen')), 'Hinzufügen');
    assert.equal(p.$('task-repo-result').textContent.trim(), '', 'no result before a check');
  });

  it('is removed without control and without repositories', async () => {
    const readOnly = await open({ controls: { retry: false } });
    assert.equal(formEl(readOnly), null);
    assert.equal(readOnly.$('task-repo-form-host').hidden, true);
    const empty = await open({ repository_order: order([]) });
    assert.equal(formEl(empty), null);
    assert.equal(empty.$('task-repo-form-host').hidden, true);
    const missing = await open({ repository_order: undefined });
    assert.equal(formEl(missing), null);
    assert.equal(missing.$('task-repo-form-host').hidden, true);
  });

  it('"Prüfen" shows access, board title and the missing labels as a list and does not add the repository', async () => {
    const check = checkOf('owner/new', { labels: { missing: ['bug', 'feature'] }, hints: ['labels_missing'] });
    const p = await open({}, api({ [`POST ${ROUTE}/owner/new/check`]: { ...ok(['owner/a', 'owner/b', 'owner/c']), changed: false, check } }));
    type(p, 'owner/new');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    assert.ok(p.fetches.some((f) => decoded(f.url).includes('owner/new')), 'the entered repository is checked');
    assert.equal(mutations(p).filter((f) => decoded(f.url) === ROUTE).length, 0, 'nothing is added');
    const result = p.$('task-repo-result');
    assert.match(text(result), /Symphony Board/);
    assert.match(text(result), /Zugriff/);
    const items = result.querySelectorAll('li').map(text);
    assert.ok(items.includes('bug') && items.includes('feature'), `missing labels are listed: ${JSON.stringify(items)}`);
    assert.equal(rows(p).length, 3);
  });

  it('shows an empty board as a hint', async () => {
    const check = checkOf('owner/new', { board: { reachable: true, title: 'Symphony Board', url: null, has_issues: false }, hints: ['board_empty'] });
    const p = await open({}, api({ [`POST ${ROUTE}/owner/new/check`]: { ...ok(['owner/a']), changed: false, check } }));
    type(p, 'owner/new');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    assert.match(text(p.$('task-repo-result')), /noch kein Issue dieses Repositories auf dem Board/);
  });

  it('"Hinzufügen" posts the name, shows the check, announces and lists the new repository', async () => {
    const check = checkOf('owner/new', { labels: { missing: ['bug'] }, hints: ['labels_missing'] });
    const p = await open({}, api({ [`POST ${ROUTE}`]: (body: Obj) => ({ ...ok(['owner/a', 'owner/b', 'owner/c', { name: body.name, source: 'dashboard', check }]), check }) }));
    type(p, 'owner/new');
    p.click(formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    assert.deepEqual(mutations(p).at(-1), { url: ROUTE, method: 'POST', body: { name: 'owner/new' } });
    assert.equal(text(p.$('announce')), 'Repositories: owner/new hinzugefügt');
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b', 'owner/c', 'owner/new']);
    assert.equal(text(rowOf(p, 'owner/new').querySelector('.task-repo-origin')!), 'im Dashboard hinzugefügt');
    assert.match(text(p.$('task-repo-result')), /bug/);
    assert.equal(text(p.$('task-repo-source')), '4 · im Dashboard geändert');
  });

  it('Enter in the field adds the repository', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}`]: ok(['owner/a', 'owner/b', 'owner/c', 'owner/new']) }));
    type(p, 'owner/new');
    input(p).dispatch('keydown', { bubbles: true, key: 'Enter', code: 'Enter' });
    await settle();
    if (mutations(p).length === 0) {
      formEl(p).dispatch('submit', { bubbles: true });
      await settle();
    }
    assert.deepEqual(mutations(p), [{ url: ROUTE, method: 'POST', body: { name: 'owner/new' } }]);
  });

  it('without access the clear message of the API appears and the repository is not added', async () => {
    const message = 'Kein Zugriff auf owner/secret: das Repository existiert nicht oder der Token darf es nicht lesen.';
    const p = await open({}, api({ [`POST ${ROUTE}`]: { __status: 422, error: { code: 'repository_no_access', message } } }));
    type(p, 'owner/secret');
    p.click(formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    assert.match(blockText(p), /Kein Zugriff auf owner\/secret: das Repository existiert nicht/);
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b', 'owner/c']);
    assert.equal(rowOf(p, 'owner/secret' as string), undefined);
    assert.equal(text(p.$('announce')), `Repositories: ${message}`);
  });

  it('a check without access shows the message of the check', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}/owner/secret/check`]: { ...ok(['owner/a', 'owner/b', 'owner/c']), changed: false, check: noAccess('owner/secret', 'Der Token sieht owner/secret nicht.') } }));
    type(p, 'owner/secret');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    assert.match(text(p.$('task-repo-result')), /Der Token sieht owner\/secret nicht\./);
    assert.equal(rows(p).length, 3);
  });
});

describe('tasks page #693: "Fehlende Labels anlegen"', () => {
  const missing = (repository: string) => checkOf(repository, { labels: { missing: ['bug', 'feature'] }, hints: ['labels_missing'] });

  it('is offered for a repository of the list with missing labels, calls the label route and lists the created labels', async () => {
    const p = await open({}, api({
      [`POST ${ROUTE}/owner/a/check`]: { ...ok(['owner/a', 'owner/b', 'owner/c']), changed: false, check: missing('owner/a') },
      [`POST ${ROUTE}/owner/a/labels`]: { ...ok(['owner/a', 'owner/b', 'owner/c']), changed: false, check: checkOf('owner/a'), labels: { created: ['bug', 'feature'], failures: [] } },
    }));
    assert.equal(byLabel(p, 'Fehlende Labels in owner/a anlegen'), undefined, 'not before a check');
    type(p, 'owner/a');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    const create = p.query('#task-repo-result button').find((b) => b.getAttribute('aria-label') === 'Fehlende Labels in owner/a anlegen');
    assert.ok(create, 'the button is in the result');
    assert.equal(text(create!), 'Fehlende Labels anlegen');
    p.click(create!);
    await settle();
    assert.deepEqual({ method: mutations(p).at(-1)!.method, url: decoded(mutations(p).at(-1)!.url) }, { method: 'POST', url: `${ROUTE}/owner/a/labels` });
    const result = text(p.$('task-repo-result'));
    assert.match(result, /bug/);
    assert.match(result, /feature/);
    assert.equal(text(p.$('announce')), 'Repositories: owner/a: 2 Labels angelegt');
  });

  it('announces failed labels', async () => {
    const p = await open({}, api({
      [`POST ${ROUTE}/owner/a/check`]: { ...ok(['owner/a']), changed: false, check: missing('owner/a') },
      [`POST ${ROUTE}/owner/a/labels`]: { ...ok(['owner/a']), changed: false, check: missing('owner/a'), labels: { created: ['bug', 'feature'], failures: [{ name: 'x', message: 'forbidden' }] } },
    }));
    type(p, 'owner/a');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    p.click(byLabel(p, 'Fehlende Labels in owner/a anlegen')!);
    await settle();
    assert.match(text(p.$('announce')), /^Repositories: owner\/a: 2 Labels angelegt, 1 fehlgeschlagen$/);
  });

  it('is offered after adding a repository with missing labels', async () => {
    const check = missing('owner/new');
    const p = await open({}, api({ [`POST ${ROUTE}`]: { ...ok(['owner/a', { name: 'owner/new', source: 'dashboard', check }]), check } }));
    type(p, 'owner/new');
    p.click(formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    assert.ok(byLabel(p, 'Fehlende Labels in owner/new anlegen'));
  });

  it('is not offered for a repository outside the list or without missing labels', async () => {
    const p = await open({}, api({
      [`POST ${ROUTE}/owner/new/check`]: { ...ok(['owner/a', 'owner/b', 'owner/c']), changed: false, check: missing('owner/new') },
      [`POST ${ROUTE}/owner/a/check`]: { ...ok(['owner/a', 'owner/b', 'owner/c']), changed: false, check: checkOf('owner/a') },
    }));
    type(p, 'owner/new');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    assert.equal(p.query('button').filter((b) => /Fehlende Labels/.test(b.getAttribute('aria-label') ?? '')).length, 0);
    type(p, 'owner/a');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    assert.equal(p.query('button').filter((b) => /Fehlende Labels/.test(b.getAttribute('aria-label') ?? '')).length, 0);
  });
});

describe('tasks page #693: remove', () => {
  it('asks first with the confirm text; cancelling sends nothing', async () => {
    const p = await open({}, api({}), { confirm: false });
    p.click(byLabel(p, 'owner/b entfernen')!);
    await settle();
    assert.deepEqual(p.confirms, ['Repository owner/b entfernen? Laufende Agenten laufen zu Ende, Workspaces und Logs bleiben liegen.']);
    assert.equal(mutations(p).length, 0);
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b', 'owner/c']);
  });

  it('after confirming it sends DELETE for the repository, announces and redraws the list', async () => {
    const p = await open({}, api({ [`DELETE ${ROUTE}/owner/b`]: ok(['owner/a', 'owner/c']) }));
    p.click(byLabel(p, 'owner/b entfernen')!);
    await settle();
    const last = mutations(p).at(-1)!;
    assert.deepEqual({ method: last.method, url: decoded(last.url) }, { method: 'DELETE', url: `${ROUTE}/owner/b` });
    assert.equal(text(p.$('announce')), 'Repositories: owner/b entfernt');
    assert.deepEqual(rows(p).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/c']);
  });

  it('is disabled for the last repository, with the explaining title, and a click sends nothing', async () => {
    const p = await open({ repository_order: order(['owner/a']) });
    const remove = byLabel(p, 'owner/a entfernen')!;
    assert.equal(remove.disabled, true);
    assert.equal(remove.getAttribute('title'), LAST_REPOSITORY_TITLE);
    p.click(remove);
    await settle();
    assert.equal(p.confirms.length, 0);
    assert.equal(mutations(p).length, 0);
    // With two repositories nobody is disabled.
    const two = await open({ repository_order: order(['owner/a', 'owner/b']) });
    assert.equal(byLabel(two, 'owner/a entfernen')!.disabled, false);
    assert.equal(byLabel(two, 'owner/b entfernen')!.disabled, false);
  });
});

describe('tasks page #693: reset to .env', () => {
  const reset = (p: Page) => p.query('button.task-repo-reset');

  it('is visible only when customized, with its text and aria-label', async () => {
    const env = await open();
    assert.equal(reset(env).length, 0);
    const dash = await open({ repository_order: order(['owner/b', 'owner/a'], true) });
    assert.equal(reset(dash).length, 1);
    assert.equal(text(reset(dash)[0]!), 'Auf .env zurücksetzen');
    assert.equal(reset(dash)[0]!.getAttribute('aria-label'), 'Repositories auf .env zurücksetzen');
  });

  it('sends DELETE on the base route without a question when only the order differs', async () => {
    const p = await open({ repository_order: order(['owner/b', 'owner/a'], true) }, api({ [`DELETE ${ROUTE}`]: ok(['owner/a', 'owner/b'], { source: 'env', customized: false }) }));
    p.click(reset(p)[0]!);
    await settle();
    assert.equal(p.confirms.length, 0);
    assert.deepEqual(mutations(p), [{ url: ROUTE, method: 'DELETE' }]);
    assert.equal(text(p.$('announce')), 'Repositories: auf .env zurückgesetzt');
    assert.equal(reset(p).length, 0);
    assert.equal(text(p.$('task-repo-source')), '2 · aus .env');
  });

  it('asks which repositories drop out and which pauses end; cancelling sends nothing', async () => {
    const state = { repository_order: order([{ name: 'owner/a' }, { name: 'owner/b', paused: true }, { name: 'owner/x', source: 'dashboard' }, { name: 'owner/y', source: 'dashboard' }], true) };
    const p = await open(state, api({ [`DELETE ${ROUTE}`]: ok(['owner/a', 'owner/b']) }), { confirm: false });
    p.click(reset(p)[0]!);
    await settle();
    assert.deepEqual(p.confirms, ['Auf .env zurücksetzen? Es entfallen: owner/x, owner/y (laufende Agenten laufen zu Ende). Pausen enden: owner/b.']);
    assert.equal(mutations(p).length, 0);
    const go = await open(state, api({ [`DELETE ${ROUTE}`]: ok(['owner/a', 'owner/b'], { source: 'env', customized: false }) }));
    go.click(reset(go)[0]!);
    await settle();
    assert.deepEqual(mutations(go), [{ url: ROUTE, method: 'DELETE' }]);
    assert.deepEqual(rows(go).map((li) => li.getAttribute('data-repo')), ['owner/a', 'owner/b']);
  });

  it('asks only about the dropped repositories when no pause ends, and only about pauses when none drops out', async () => {
    const dropped = await open({ repository_order: order([{ name: 'owner/a' }, { name: 'owner/x', source: 'dashboard' }], true) }, api({}), { confirm: false });
    dropped.click(reset(dropped)[0]!);
    await settle();
    assert.deepEqual(dropped.confirms, ['Auf .env zurücksetzen? Es entfallen: owner/x (laufende Agenten laufen zu Ende).']);
    const paused = await open({ repository_order: order([{ name: 'owner/a', paused: true }, 'owner/b'], true) }, api({}), { confirm: false });
    paused.click(reset(paused)[0]!);
    await settle();
    assert.deepEqual(paused.confirms, ['Auf .env zurücksetzen? Pausen enden: owner/a.']);
    assert.equal(mutations(paused).length, 0);
  });
});

describe('tasks page #693: no repositories and no control', () => {
  it('without repositories the block says so and has no form', async () => {
    for (const repository_order of [order([]), undefined]) {
      const p = await open({ repository_order });
      assert.equal(p.$('task-repos').hidden, false);
      assert.ok(visibleText(p.$('task-repos')).replace(/\s+/g, ' ').includes(NO_REPOSITORIES_SENTENCE), visibleText(p.$('task-repos')));
      assert.equal(rows(p).length, 0);
      assert.equal(formEl(p), null);
    }
  });

  it('with repositories the sentence is not shown', async () => {
    const p = await open();
    assert.ok(!visibleText(p.$('task-repos')).replace(/\s+/g, ' ').includes('Setze GITHUB_REPOSITORY'), 'the sentence is hidden or absent');
  });

  it('without control there are no buttons and no form, but the rows with their display', async () => {
    const p = await open({
      controls: { retry: false },
      repository_order: order([{ name: 'owner/a', check: checkOf('owner/a') }, { name: 'owner/b', paused: true, source: 'dashboard', check: noAccess('owner/b') }], true),
    });
    assert.equal(p.$('task-repos').hidden, false);
    assert.equal(p.query('#task-repos button').length, 0);
    assert.equal(p.query('#task-repos .task-repo-actions').length, 0);
    assert.equal(formEl(p), null);
    assert.equal(rows(p).length, 2);
    assert.equal(text(rowOf(p, 'owner/a').querySelector('.task-repo-check')!), 'geprüft · in Ordnung');
    assert.equal(text(rowOf(p, 'owner/b').querySelector('.task-repo-check')!), 'kein Zugriff');
    assert.equal(text(rowOf(p, 'owner/b').querySelector('.task-repo-origin')!), 'im Dashboard hinzugefügt');
    assert.equal(text(rowOf(p, 'owner/b').querySelector('.task-repo-paused')!), 'pausiert');
    assert.equal(text(p.$('task-repo-source')), '2 · im Dashboard geändert');
  });
});

describe('tasks page #693: API texts only via textContent', () => {
  it('a repository name with markup is shown as text and creates no element', async () => {
    const p = await open({ repository_order: order([{ name: INJECTION, check: checkOf(INJECTION, { labels: { missing: [INJECTION] }, hints: ['labels_missing'] }) }, 'owner/b']) });
    assert.equal(p.query('img').length, 0);
    assert.equal(text(rows(p)[0]!.querySelector('.task-repo-name')!), INJECTION);
    assert.ok(blockText(p).includes(INJECTION));
  });

  it('board title, access message and label names in the check result are shown as text', async () => {
    const check = checkOf('owner/new', {
      board: { reachable: true, title: INJECTION, url: null, has_issues: true },
      labels: { missing: [INJECTION] },
      hints: ['labels_missing'],
    });
    const p = await open({}, api({ [`POST ${ROUTE}/owner/new/check`]: { ...ok(['owner/a']), changed: false, check } }));
    type(p, 'owner/new');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    assert.equal(p.query('img').length, 0);
    assert.ok(text(p.$('task-repo-result')).includes(INJECTION));
  });

  it('an error message with markup is shown as text', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}`]: { __status: 422, error: { code: 'repository_no_access', message: INJECTION } } }));
    type(p, 'owner/secret');
    p.click(formButton(p, 'Eingegebenes Repository hinzufügen'));
    await settle();
    assert.equal(p.query('img').length, 0);
    assert.ok(blockText(p).includes(INJECTION));
  });

  it('a no-access message from a check is shown as text', async () => {
    const p = await open({}, api({ [`POST ${ROUTE}/owner/secret/check`]: { ...ok(['owner/a']), changed: false, check: noAccess('owner/secret', INJECTION) } }));
    type(p, 'owner/secret');
    p.click(formButton(p, 'Eingegebenes Repository prüfen'));
    await settle();
    assert.equal(p.query('img').length, 0);
    assert.ok(text(p.$('task-repo-result')).includes(INJECTION));
  });
});
