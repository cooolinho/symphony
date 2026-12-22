import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { HEAD_CSS } from '../src/http/overview-head.ts';
import { startHttpServer } from '../src/http/server.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { FakeElement } from './helpers/fake-dom.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, renderPage, tempDir, until } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// Independent tests for #681 (repository chip opens the list of all repositories), derived from the acceptance
// criteria of the issue only.

const root = path.resolve(import.meta.dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

// ---------------------------------------------------------------------------------------------------- snapshot

const hanging = () =>
  new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

function makeOrchestrator(repos: string, issues: ReturnType<typeof makeIssue>[], agents = 1): Orchestrator {
  const front = baseFront(tempDir(), {
    tracker: { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 'test-token', repositories: '$GITHUB_REPOSITORY' } },
    agent: { max_concurrent_agents: agents },
  });
  return new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(front)),
    runner: hanging(),
    logger: Logger.silent(),
    env: { GITHUB_REPOSITORY: repos },
    logDir: null,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => new FakeTracker(issues),
  });
}

const issueOf = (identifier: string, id: string, extra: Partial<ReturnType<typeof makeIssue>> = {}) => makeIssue({ id, identifier, ...extra });
const openOf = (o: Orchestrator) => Object.fromEntries(o.snapshot().repository_order.repositories.map((r) => [r.name, r.open_issues]));

describe('open_issues in the snapshot (#681, independent)', () => {
  it('counts running and waiting issues per repository, case-insensitively; Backlog and Done do not count', async () => {
    const o = makeOrchestrator('Owner/Alpha,owner/beta,owner/gamma', [
      issueOf('owner/alpha#1', 'a1'),
      issueOf('OWNER/ALPHA#2', 'a2'),
      issueOf('Owner/Alpha#3', 'a3'),
      issueOf('owner/beta#1', 'b1'),
      issueOf('owner/beta#2', 'b2', { state: 'Backlog' }),
      issueOf('owner/beta#3', 'b3', { state: 'Done' }),
      issueOf('owner/gamma#1', 'g1', { state: 'Backlog' }),
    ]);
    await o.tickNow();
    await until(() => o.snapshot().running.length === 1, 3_000, 'one running');
    assert.deepEqual(openOf(o), { 'Owner/Alpha': 3, 'owner/beta': 1, 'owner/gamma': 0 });
    await o.shutdown(1_000);
  });

  it('every entry carries a number; repositories without issues report 0', () => {
    const o = makeOrchestrator('owner/a,owner/b', []);
    for (const r of o.snapshot().repository_order.repositories) {
      assert.equal(typeof r.open_issues, 'number');
      assert.equal(r.open_issues, 0);
    }
  });

  it('the number equals the rows of issues[] and blocked[] of that repository (waiting + gated + running)', async () => {
    const o = makeOrchestrator('owner/a,owner/b', [
      issueOf('owner/a#1', 'a1'),
      issueOf('owner/a#2', 'a2'),
      issueOf('owner/a#3', 'a3', { dispatchable: false, blocked_by: [{ id: 'x', identifier: 'owner/a#9', state: 'OPEN' }], native_ref: { dispatch_note: 'blocked by owner/a#9' } }),
      issueOf('owner/b#1', 'b1'),
    ]);
    await o.tickNow();
    await until(() => o.snapshot().running.length === 1, 3_000, 'one running');
    const snap = o.snapshot();
    const rows = new Map<string, string>();
    for (const row of [...snap.issues, ...snap.blocked]) rows.set(row.issue_id, row.issue_identifier.toLowerCase());
    const expected = (repo: string) => [...rows.values()].filter((id) => id.startsWith(repo + '#')).length;
    const open = openOf(o);
    assert.equal(open['owner/a'], expected('owner/a'));
    assert.equal(open['owner/b'], expected('owner/b'));
    assert.ok((open['owner/a'] as number) >= 3, 'running, waiting and the gated issue all count');
    await o.shutdown(1_000);
  });

  it('issues of repositories that are not configured do not count anywhere', async () => {
    const o = makeOrchestrator('owner/a,owner/b', [issueOf('owner/a#1', 'a1'), issueOf('other/zzz#1', 'z1')]);
    await o.tickNow();
    await until(() => o.snapshot().running.length === 1, 3_000, 'one running');
    const open = openOf(o);
    assert.deepEqual(Object.keys(open).sort(), ['owner/a', 'owner/b']);
    assert.equal((open['owner/a'] ?? 0) + (open['owner/b'] ?? 0), 1);
    await o.shutdown(1_000);
  });

  it('the entries keep the rank order and the source after open_issues was added', async () => {
    const o = makeOrchestrator('owner/a,owner/b,owner/c', [issueOf('owner/c#1', 'c1')]);
    await o.tickNow();
    await until(() => o.snapshot().running.length === 1, 3_000, 'one running');
    const result = await o.updateRepositoryOrder({ order: ['owner/c', 'owner/a', 'owner/b'] });
    assert.ok(result.ok);
    const order = o.snapshot().repository_order;
    assert.equal(order.source, 'dashboard');
    assert.deepEqual(order.repositories.map((r) => [r.name.toLowerCase(), r.rank, r.open_issues]), [['owner/c', 1, 1], ['owner/a', 2, 0], ['owner/b', 3, 0]]);
    await o.shutdown(1_000);
  });
});

// ------------------------------------------------------------------------------------------------------- HTTP

function request(port: number, method: string, urlPath: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: method === 'GET' ? {} : { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('open_issues over HTTP (#681, independent)', () => {
  it('GET /api/v1/state carries open_issues; PUT stays valid and later states still carry the field', async () => {
    const o = makeOrchestrator('owner/a,owner/b', [issueOf('Owner/A#1', 'a1')]);
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: o, logger: Logger.silent() });
    try {
      await o.tickNow();
      await until(() => o.snapshot().running.length === 1, 3_000, 'one running');
      const state = JSON.parse((await request(server.port, 'GET', '/api/v1/state')).body);
      assert.deepEqual(state.repository_order.repositories.map((r: any) => [r.name, r.rank, r.open_issues]), [['owner/a', 1, 1], ['owner/b', 2, 0]]);

      const put = await request(server.port, 'PUT', '/api/v1/settings/repositories', JSON.stringify({ order: ['owner/b', 'owner/a'] }));
      assert.equal(put.status, 200);
      const answer = JSON.parse(put.body);
      assert.deepEqual(answer.repositories.map((r: any) => [r.name.toLowerCase(), r.rank]), [['owner/b', 1], ['owner/a', 2]]);
      for (const r of answer.repositories) assert.ok(r.open_issues === undefined || typeof r.open_issues === 'number');

      const del = await request(server.port, 'DELETE', '/api/v1/settings/repositories');
      assert.equal(del.status, 200);
      for (const r of JSON.parse(del.body).repositories) assert.ok(r.open_issues === undefined || typeof r.open_issues === 'number');

      const after = JSON.parse((await request(server.port, 'GET', '/api/v1/state')).body);
      for (const r of after.repository_order.repositories) assert.equal(typeof r.open_issues, 'number');
    } finally {
      await server.close();
      await o.shutdown(1_000);
    }
  });
});

// ------------------------------------------------------------------------------------------------- the head

const NAMES = ['acme/one', 'acme/two', 'acme/three', 'acme/four', 'acme/five'];
const order = (source: string, rows: Array<[string, number, number?]>) => ({
  source,
  repositories: rows.map(([name, rank, open_issues]) => ({ name, rank, ...(open_issues === undefined ? {} : { open_issues }) })),
});
const stateOf = (names: string[], over: Record<string, unknown> = {}) =>
  dashboardState({ health: { repositories: names }, repository_order: order('env', names.map((n, i) => [n, i + 1, i] as [string, number, number])), ...over });
const text = (n: FakeElement) => n.textContent;
// The first two chips are Tracker and Workflow; the repository chips follow (the fixture has no watchdog, gate or clash).
const chipsOf = (page: ReturnType<typeof renderPage>) => page.$('ov-chips').children.slice(2);
const rowsOf = (page: ReturnType<typeof renderPage>) => page.query('#ov-repos-list li');

describe('repository chip and dialog on the overview (#681, independent)', () => {
  it('the markup has a native <dialog> for the repositories that is not open, with a close button', () => {
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES));
    const modal = page.$('ov-repos-modal');
    assert.equal(modal.tagName.toLowerCase(), 'dialog');
    assert.equal(modal.open, false);
    assert.equal(page.$('ov-repos-close').tagName.toLowerCase(), 'button');
    assert.equal(page.$('ov-repos-close').type, 'button');
  });

  it('from five repositories on the only chip is a button with aria-haspopup, an aria-label and no tooltip', () => {
    for (const n of [5, 6, 9]) {
      const names = Array.from({ length: n }, (_, i) => `acme/r${i}`);
      const page = renderPage(DASHBOARD_HTML, stateOf(names));
      const chips = chipsOf(page);
      assert.equal(chips.length, 1, `${n} repositories: one chip`);
      const b = chips[0]!;
      assert.equal(b.tagName.toLowerCase(), 'button');
      assert.equal(b.getAttribute('aria-haspopup'), 'dialog');
      assert.equal(b.getAttribute('aria-label'), `${n} Repositories anzeigen`);
      assert.match(text(b), new RegExp(`${n} Repositories`));
      assert.ok(!b.title, 'no title on the button');
      const all = (n: FakeElement): FakeElement[] => n.children.flatMap((c) => [c, ...all(c)]);
      assert.ok(!all(b).some((c) => c.title), 'no title on a child');
      assert.ok(!b.outerHTML.includes('acme/r0'), 'the names are not in the chip');
    }
  });

  it('the dialog opens only through the chip, with the heading "Repositories · N" and all rows', () => {
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES));
    page.render(stateOf(NAMES));
    page.render(stateOf(NAMES));
    assert.equal(page.$('ov-repos-modal').open, false);
    chipsOf(page)[0]!.click();
    assert.equal(page.$('ov-repos-modal').open, true);
    assert.equal(text(page.$('ov-repos-title')), 'Repositories · 5');
    assert.equal(rowsOf(page).length, 5);
  });

  it('each row shows rank, the owner/name as GitHub link and the number; rows follow repository_order, not the health list', () => {
    const shuffled = order('dashboard', [['acme/three', 3, 0], ['acme/five', 5, 12], ['acme/one', 1, 3], ['acme/four', 4, 1], ['acme/two', 2, 5]]);
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES, { repository_order: shuffled }));
    chipsOf(page)[0]!.click();
    const rows = rowsOf(page);
    assert.deepEqual(rows.map((li) => text(li.querySelector('a')!)), ['acme/one', 'acme/two', 'acme/three', 'acme/four', 'acme/five']);
    const ranks = rows.map((li) => text(li).match(/^\s*(\d+)/)?.[1]);
    assert.deepEqual(ranks, ['1', '2', '3', '4', '5']);
    const counts = rows.map((li) => text(li).match(/(\d+)\s*offen/)?.[1]);
    assert.deepEqual(counts, ['3', '5', '0', '1', '12']);
    for (const li of rows) {
      const a = li.querySelector('a')!;
      assert.equal(a.href, 'https://github.com/' + text(a));
      assert.equal(a.target, '_blank');
      assert.equal(a.rel.split(/\s+/).sort().join(' '), 'noopener noreferrer');
    }
  });

  it('shows the source of the order from repository_order.source and the link "Reihenfolge ändern" to /tasks#task-repos', () => {
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES));
    chipsOf(page)[0]!.click();
    const modalText = text(page.$('ov-repos-modal'));
    assert.match(modalText, /aus \.env/);
    assert.doesNotMatch(modalText, /im Dashboard festgelegt/);
    page.render(stateOf(NAMES, { repository_order: order('dashboard', NAMES.map((n, i) => [n, i + 1, 0] as [string, number, number])) }));
    assert.match(text(page.$('ov-repos-modal')), /im Dashboard festgelegt/);
    assert.doesNotMatch(text(page.$('ov-repos-modal')), /aus \.env/);
    const link = page.query('#ov-repos-modal a').find((a) => text(a) === 'Reihenfolge ändern')!;
    assert.ok(link, 'link "Reihenfolge ändern"');
    assert.match(link.href, /^(https?:\/\/[^/]+)?\/tasks#task-repos$/);
    assert.ok(!link.target, 'same tab');
  });

  it('closes with the close button, a click on the backdrop and Esc (native close); the focus returns to the chip', () => {
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES));
    const modal = page.$('ov-repos-modal');
    const chip = () => page.$('ov-repos-btn');
    for (const how of ['button', 'backdrop', 'esc']) {
      chip().click();
      assert.equal(modal.open, true, how);
      FakeElement.active = null;
      if (how === 'button') page.$('ov-repos-close').click();
      else if (how === 'backdrop') modal.dispatch('click');
      else modal.close();
      assert.equal(modal.open, false, how);
      assert.equal(FakeElement.active, chip(), `${how}: focus on the chip`);
    }
  });

  it('a click on content inside the dialog does not close it', () => {
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES));
    chipsOf(page)[0]!.click();
    rowsOf(page)[0]!.dispatch('click');
    rowsOf(page)[0]!.querySelector('a')!.dispatch('click');
    assert.equal(page.$('ov-repos-modal').open, true);
  });

  it('a poll updates an open dialog: numbers, order, source and the count change; it stays open and keeps the focus', () => {
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES));
    chipsOf(page)[0]!.click();
    const focused = rowsOf(page)[0]!.querySelector('a')!;
    focused.focus();
    const six = [...NAMES, 'acme/six'];
    page.render(stateOf(six, { repository_order: order('dashboard', [['acme/two', 1, 40], ['acme/one', 2, 7], ['acme/three', 3, 0], ['acme/four', 4, 0], ['acme/five', 5, 0], ['acme/six', 6, 2]]) }));
    assert.equal(page.$('ov-repos-modal').open, true);
    assert.equal(FakeElement.active, focused, 'focus kept');
    assert.equal(text(page.$('ov-repos-title')), 'Repositories · 6');
    const rows = rowsOf(page);
    assert.equal(rows.length, 6);
    assert.deepEqual(rows.slice(0, 2).map((li) => [text(li.querySelector('a')!), text(li).match(/(\d+)\s*offen/)?.[1]]), [['acme/two', '40'], ['acme/one', '7']]);
    assert.match(text(page.$('ov-repos-modal')), /im Dashboard festgelegt/);
    // and fewer repositories again
    page.render(stateOf(NAMES));
    assert.equal(rowsOf(page).length, 5);
    assert.equal(page.$('ov-repos-modal').open, true);
  });

  it('after a poll the chip is still there as a button, so a later close can return the focus', () => {
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES));
    chipsOf(page)[0]!.click();
    page.render(stateOf(NAMES, { repository_order: order('env', NAMES.map((n, i) => [n, i + 1, 9] as [string, number, number])) }));
    page.render(stateOf(NAMES));
    FakeElement.active = null;
    page.$('ov-repos-close').click();
    assert.equal(FakeElement.active, page.$('ov-repos-btn'));
    assert.equal(page.$('ov-repos-btn').tagName.toLowerCase(), 'button');
  });

  it('names from the state are inserted as text, not as HTML', () => {
    const evil = 'x/<b id="pwn">y</b>';
    const page = renderPage(DASHBOARD_HTML, stateOf(NAMES, { repository_order: order('env', [[evil, 1, 0], ['acme/two', 2, 0], ['acme/three', 3, 0], ['acme/four', 4, 0], ['acme/five', 5, 0]]) }));
    chipsOf(page)[0]!.click();
    assert.equal(page.query('#pwn').length, 0);
  });

  it('1 to 4 repositories keep one GitHub link chip each, no button and no tooltip list', () => {
    for (const n of [1, 2, 3, 4]) {
      const names = NAMES.slice(0, n);
      const page = renderPage(DASHBOARD_HTML, stateOf(names));
      const chips = chipsOf(page);
      assert.equal(chips.length, n);
      chips.forEach((c, i) => {
        assert.equal(c.tagName.toLowerCase(), 'a');
        assert.equal(c.href, 'https://github.com/' + names[i]);
        assert.equal(c.target, '_blank');
        assert.match(c.rel, /noopener/);
        assert.match(c.rel, /noreferrer/);
      });
      assert.equal(page.query('#ov-chips button').length, 0);
      assert.equal(page.$('ov-repos-modal').open, false);
    }
  });

  it('without a repository list the head shows the neutral chip "alle Repositories", not a button', () => {
    for (const repos of [null, []]) {
      const page = renderPage(DASHBOARD_HTML, dashboardState({ health: { repositories: repos } }));
      const chips = chipsOf(page);
      assert.equal(chips.length, 1);
      assert.equal(text(chips[0]!), 'alle Repositories');
      assert.notEqual(chips[0]!.tagName.toLowerCase(), 'button');
      assert.notEqual(chips[0]!.tagName.toLowerCase(), 'a');
      assert.equal(page.query('#ov-chips button').length, 0);
    }
  });

  it('is usable at 360 px: the dialog gets the alerts-dialog box (width and max-width bound to the viewport), long names wrap', () => {
    const dialogCss = DASHBOARD_HTML.match(/dialog\.alerts-modal\s*\{[^}]*\}/)?.[0] ?? '';
    assert.match(dialogCss, /max-width:\s*calc\(100vw - \d+px\)/, 'alerts dialog max-width bound to the viewport');
    assert.match(DASHBOARD_HTML, /<dialog class="[^"]*\balerts-modal\b[^"]*"[^>]*id="ov-repos-modal"/);
    assert.match(HEAD_CSS, /overflow-wrap:\s*anywhere/);
    assert.match(HEAD_CSS, /minmax\(0,\s*1fr\)/);
    const rowCss = HEAD_CSS.match(/\.ov-rr\s*\{[^}]*\}/)?.[0] ?? '';
    assert.match(rowCss, /min-height:\s*(4\d|[5-9]\d)px/, 'touch target of at least 44px');
  });
});

// ------------------------------------------------------------------------------------------- tasks page anchor

describe('link "Reihenfolge ändern" lands on the block on /tasks (#681, independent)', () => {
  const NAMES3 = ['owner/a', 'owner/b', 'owner/c'];
  const state = (names: string[]) => dashboardState({ repository_order: { source: 'env', repositories: names.map((name, i) => ({ name, rank: i + 1, open_issues: 0 })) } });
  const block = (url: string, names: string[]) => {
    const s = state(names);
    const p = renderPage(TASKS_HTML, s, { url });
    p.render(s);
    return p.$('task-repos') as unknown as { hidden: boolean; open: boolean };
  };

  it('the target block exists with id task-repos', () => {
    assert.match(TASKS_HTML, /<details[^>]*id="task-repos"/);
  });

  it('with #task-repos the block is visible and open from two repositories on', () => {
    for (const names of [NAMES3.slice(0, 2), NAMES3]) {
      const b = block('http://127.0.0.1/tasks#task-repos', names);
      assert.equal(b.hidden, false);
      assert.equal(b.open, true);
    }
  });

  it('without the hash the block is not forced open; another hash does not open it', () => {
    assert.ok(!block('http://127.0.0.1/tasks', NAMES3).open);
    assert.ok(!block('http://127.0.0.1/tasks#other', NAMES3).open);
  });

  it('with one repository the block is visible and opens with the hash (#693)', () => {
    const one = block('http://127.0.0.1/tasks#task-repos', ['owner/a']);
    assert.equal(one.hidden, false);
    assert.equal(one.open, true);
  });
});

// ----------------------------------------------------------------------------------------------- documentation

describe('documentation of #681 (independent)', () => {
  const usage = read('docs/usage.md');

  it('docs/usage.md describes the dialog and the field open_issues', () => {
    assert.match(usage, /Repositories · N/);
    assert.match(usage, /open_issues/);
    assert.match(usage, /task-repos|Reihenfolge ändern/);
  });

  it('screenshots of the new head exist, are PNGs, and the phone one is 360 px wide', () => {
    const shots = fs.readdirSync(path.join(root, 'docs/screenshots')).filter((f) => f.includes('681'));
    assert.ok(shots.length >= 2, 'at least the dialog on desktop and phone');
    for (const f of shots) {
      const buf = fs.readFileSync(path.join(root, 'docs/screenshots', f));
      assert.equal(buf.subarray(1, 4).toString(), 'PNG', f);
    }
    const phone = shots.find((f) => f.includes('360'));
    assert.ok(phone, 'a 360 px screenshot');
    const buf = fs.readFileSync(path.join(root, 'docs/screenshots', phone!));
    assert.equal(buf.readUInt32BE(16), 360);
  });

  it('docs/usage.md references the screenshots that exist', () => {
    for (const m of usage.matchAll(/screenshots\/(681-[\w.-]+\.png)/g)) {
      assert.ok(fs.existsSync(path.join(root, 'docs/screenshots', m[1]!)), String(m[1]));
    }
  });
});
