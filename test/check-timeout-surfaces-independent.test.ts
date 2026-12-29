import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { startHttpServer } from '../src/http/server.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, callTool, makeIssue, makeWorkflow, renderPage, tempDir, until } from './helpers.ts';
import { FakeElement, run, scriptContext } from './helpers/fake-dom.ts';
import { dashboardState, issueDetail, issueRow } from './helpers/page-fixtures.ts';

/**
 * Independent tests of #706, criterion "Dashboard, Tasks page, issue page and alerts name the entry-check timeout as
 * the pause reason, not review rounds or continuations". The page scripts run in the fake DOM: once with fixtures of the
 * public API shape, once with the payloads a real orchestrator serves after two real check timeouts.
 */

type Obj = Record<string, any>;

const TIMEOUT_REASON = /time(d)? ?out|timeout|Zeit(grenze|überschreitung)/i;
const ROUNDS_REASON = /Review-Runde|review[ _-]?round/i;
const CONTINUATION_REASON = /Fortsetzung|continuation/i;

const PLAN_TEXT = 'paused: the entry check timed out twice on the same commit; press Resume, change the issue on the board or push a new commit';
const AGENT_URL = 'http://127.0.0.1/issue?id=acme%2Fapp%231';

const settle = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** `paused` of a row, as `/api/v1/state` reports it for each pause source. */
function pause(source: string, over: Obj = {}): Obj {
  return {
    issue_id: '1',
    issue_identifier: 'acme/app#1',
    issue_url: null,
    state: 'In progress',
    source,
    continuations: source === 'continuations' ? 10 : 0,
    paused_at: '2026-10-30T11:50:00.000Z',
    ...(source === 'check_timeout' ? { check_timeout: { count: 2, target: 'Agent review', check: 'suite-e2e' } } : {}),
    ...over,
  };
}

interface Case {
  paused: Obj | null;
  labels?: string[];
  rounds?: number;
}

/** A paused row of `state.issues`; `n` keeps several rows apart. */
function row({ paused, labels = ['needs-human'], rounds = 0 }: Case, n = 1): Obj {
  const identifier = `acme/app#${n}`;
  return issueRow({
    issue_id: String(n),
    issue_identifier: identifier,
    title: `Issue ${n}`,
    status: 'paused',
    section: 'paused',
    running: null,
    stages: [],
    labels,
    review_rounds: rounds,
    paused: paused && { ...paused, issue_id: String(n), issue_identifier: identifier },
    reason: { code: 'paused', text: paused?.source === 'check_timeout' ? PLAN_TEXT : 'paused' },
  });
}

function stateOf(...rows: Obj[]): Obj {
  const paused = rows.map((r) => r.paused).filter(Boolean);
  return dashboardState({
    issues: rows,
    paused,
    counts: { running: 0, forced: 0, retrying: 0, paused: rows.length, claimed: 0, queued: 0, blocked: 0 },
  });
}

/** The check-timeout pause as it looks with a label, review rounds and earlier continuations, which must not win. */
const TIMEOUT_WITH_HISTORY: Case = { paused: pause('check_timeout', { continuations: 3 }), rounds: 3 };
/** The label could not be written; the pause holds anyway. */
const TIMEOUT_WITHOUT_LABEL: Case = { paused: pause('check_timeout', { check_timeout: { count: 2, target: 'Agent review', check: null } }), labels: [] };
/** A stop after too many review rounds. */
const ROUNDS_STOP: Case = { paused: pause('operator'), rounds: 3 };
const CONTINUATIONS_WITH_ROUNDS: Case = { paused: pause('continuations'), rounds: 3 };

function namesTimeout(text: string, where: string): void {
  assert.match(text, TIMEOUT_REASON, `${where} names the timeout: ${text}`);
  assert.doesNotMatch(text, ROUNDS_REASON, `${where} does not name review rounds: ${text}`);
  assert.doesNotMatch(text, CONTINUATION_REASON, `${where} does not name continuations: ${text}`);
}

/** The alert cards of the bell in a rendered page. */
const cards = (page: ReturnType<typeof renderPage>) => page.$('am-list').querySelectorAll('a.alert');
const cardText = (card: { querySelector(s: string): { textContent: string } | null }) => card.querySelector('.alert-text')!.textContent;
const cardTitle = (card: { querySelector(s: string): { textContent: string } | null }) => card.querySelector('.alert-title')!.textContent;

function onlyCard(page: ReturnType<typeof renderPage>): string {
  const list = cards(page);
  assert.equal(list.length, 1, 'exactly one alert card');
  return cardText(list[0]!);
}

const openDashboard = (state: Obj) => renderPage(DASHBOARD_HTML, state);

function openTasks(state: Obj) {
  return renderPage(TASKS_HTML, state, { fetch: (url) => (url.includes('/history/') ? { entries: [] } : state) });
}

/** The reason lines of the cards in the "Pausiert" column of the Tasks page. */
const taskReasons = (page: ReturnType<typeof renderPage>): string[] =>
  page.query('section.g')[3]!.querySelectorAll('.task-reason').map((e) => e.textContent);

function openIssue({ paused, labels = ['needs-human'], rounds = 0 }: Case) {
  const detail = issueDetail({
    status: 'paused',
    running: null,
    paused,
    rounds,
    issue: { ...issueDetail().issue, labels },
  });
  return renderPage(AGENT_HTML, { detail }, { url: AGENT_URL });
}

const alertsContext = scriptContext(BASE_JS, ALERTS_JS);

/** `alerts(state)` rendered by `renderAlerts` into a bell; returns the texts of the cards. */
function alertTexts(state: Obj): string[] {
  const ui = { bell: new FakeElement('button'), badge: new FakeElement('span'), title: new FakeElement('h3'), list: new FakeElement('ul'), active: new FakeElement('section'), empty: new FakeElement('p'), wait: new FakeElement('p') };
  alertsContext.__s = state;
  alertsContext.__u = ui;
  run(alertsContext, 'renderAlerts(alerts(__s, null), __u)');
  return ui.list.querySelectorAll('a.alert').map(cardText);
}

describe('#706 pause reason on the dashboard', () => {
  it('the alert of a check-timeout pause names the timeout, although the issue has review rounds and continuations', () => {
    namesTimeout(onlyCard(openDashboard(stateOf(row(TIMEOUT_WITH_HISTORY)))), 'dashboard');
  });

  it('a check-timeout pause whose label could not be written is still named a timeout', () => {
    namesTimeout(onlyCard(openDashboard(stateOf(row(TIMEOUT_WITHOUT_LABEL)))), 'dashboard');
  });

  it('control: a review-round stop and a continuations pause with rounds keep the review-round text', () => {
    for (const control of [ROUNDS_STOP, CONTINUATIONS_WITH_ROUNDS]) {
      const text = onlyCard(openDashboard(stateOf(row(control))));
      assert.match(text, /Nach 3 Review-Runden an dich übergeben\./);
      assert.doesNotMatch(text, TIMEOUT_REASON);
    }
  });
});

describe('#706 pause reason on the Tasks page', () => {
  it('the card of a check-timeout pause names the timeout, not review rounds or continuations', () => {
    const reasons = taskReasons(openTasks(stateOf(row(TIMEOUT_WITH_HISTORY))));
    assert.equal(reasons.length, 1);
    namesTimeout(reasons[0]!, 'Tasks page');
  });

  it('a check-timeout pause without the label is still named a timeout', () => {
    const reasons = taskReasons(openTasks(stateOf(row(TIMEOUT_WITHOUT_LABEL))));
    assert.equal(reasons.length, 1);
    namesTimeout(reasons[0]!, 'Tasks page');
  });

  it('control: a continuations pause names the continuations', () => {
    const reasons = taskReasons(openTasks(stateOf(row({ paused: pause('continuations'), labels: [] }))));
    assert.equal(reasons.length, 1);
    assert.match(reasons[0]!, /10 Fortsetzungen/);
    assert.doesNotMatch(reasons[0]!, TIMEOUT_REASON);
  });

  it('control: a review-round stop names the review rounds', () => {
    const reasons = taskReasons(openTasks(stateOf(row(ROUNDS_STOP))));
    assert.deepEqual(reasons, ['needs-human nach 3 Review-Runden']);
  });
});

describe('#706 pause reason on the issue page', () => {
  it('the pause notice names the timeout, the check and the column, not review rounds or continuations', () => {
    const notice = openIssue(TIMEOUT_WITH_HISTORY).$('alert');
    assert.equal(notice.hidden, false);
    namesTimeout(notice.textContent, 'issue page');
    assert.match(notice.textContent, /suite-e2e/);
    assert.match(notice.textContent, /Agent review/);
    assert.ok(notice.querySelectorAll('button').some((b) => /Resume|Fortsetzen/.test(b.textContent)), 'the pause can be resumed here');
  });

  it('a timeout pause without check name and label is still named a timeout, without "null"', () => {
    const text = openIssue(TIMEOUT_WITHOUT_LABEL).$('alert').textContent;
    namesTimeout(text, 'issue page');
    assert.doesNotMatch(text, /null|undefined/);
  });

  it('control: a continuations pause names the continuations', () => {
    const text = openIssue({ paused: pause('continuations'), labels: [] }).$('alert').textContent;
    assert.match(text, /10 continuation session/);
    assert.doesNotMatch(text, TIMEOUT_REASON);
  });

  it('control: an operator pause after review rounds is not called a timeout', () => {
    const text = openIssue(ROUNDS_STOP).$('alert').textContent;
    assert.match(text, /Paused by operator/);
    assert.doesNotMatch(text, TIMEOUT_REASON);
  });
});

describe('#706 pause reason in the alerts', () => {
  it('the needs-human card of a check-timeout pause names the timeout', () => {
    for (const paused of [TIMEOUT_WITH_HISTORY, TIMEOUT_WITHOUT_LABEL]) {
      const texts = alertTexts(stateOf(row(paused)));
      assert.equal(texts.length, 1);
      namesTimeout(texts[0]!, 'alert card');
    }
  });

  it('each card names its own reason when a timeout pause and a review-round stop are active together', () => {
    const page = openDashboard(stateOf(row(TIMEOUT_WITH_HISTORY, 1), row(ROUNDS_STOP, 2)));
    const list = cards(page);
    assert.equal(list.length, 2);
    const of = (title: string) => cardText(list.find((card) => cardTitle(card).includes(title))!);
    namesTimeout(of('acme/app#1'), 'card of the timeout pause');
    assert.match(of('acme/app#2'), ROUNDS_REASON);
    assert.doesNotMatch(of('acme/app#2'), TIMEOUT_REASON);
  });

  for (const [name, html, url] of [['Tasks page', TASKS_HTML, 'http://127.0.0.1/tasks'], ['issue page', AGENT_HTML, AGENT_URL]] as const) {
    it(`the bell of the ${name} names the timeout too`, async () => {
      const state = stateOf(row(TIMEOUT_WITH_HISTORY));
      const page = renderPage(html, undefined, {
        url,
        fetch: (target) => {
          if (target === '/api/v1/state') return state;
          if (target === '/api/v1/budget') return { generated_at: '2026-10-30T12:00:00.000Z', five_hour: null, seven_day: null };
          return { __status: 404 };
        },
      });
      await settle();
      namesTimeout(onlyCard(page), `bell of the ${name}`);
    });
  }

  it('control: a review-round stop and a pause without the label raise the same alerts as before', () => {
    assert.deepEqual(alertTexts(stateOf(row(ROUNDS_STOP))), ['Nach 3 Review-Runden an dich übergeben.']);
    assert.deepEqual(alertTexts(stateOf(row({ paused: pause('continuations'), labels: [] }))), []);
  });
});

const INIT_REPO = 'git init -q && git config user.name t && git config user.email t@t && git commit -q --allow-empty -m init';

/** One session hands off twice into a column whose check never ends; returns what the HTTP API serves afterwards. */
async function realTimeoutPause(): Promise<Record<string, Obj>> {
  const tracker = new FakeTracker([
    makeIssue({ id: '1', state: 'In progress', updated_at: new Date('2026-01-01T00:00:00Z'), native_ref: { status_updated_at: '2026-01-01T00:00:00.000Z' } }),
  ]);
  tracker.statusOptions = async () => ['Backlog', 'Ready', 'In progress', 'Agent review', 'Blocked', 'In review', 'Done'];
  tracker.boardOwner = () => 'board-boss';
  tracker.commentOnIssue = async (issue, body) => void (await tracker.postComment(issue, body));
  const front = baseFront(tempDir('symphony-cts-ws-'), {
    tracker: {
      kind: 'github_project',
      provider: { owner: 'acme', project_number: 1, token: 'test-token' },
      active_states: ['Ready', 'In progress', 'Agent review'],
      terminal_states: ['Done'],
    },
    agent: { max_turns: 1, max_continuations: 20 },
    roles: {
      developer: { states: ['Ready', 'In progress'], may_move_to: ['In progress', 'Agent review', 'Blocked'] },
      reviewer: { states: ['Agent review'], may_move_to: ['In review', 'In progress', 'Blocked'] },
    },
    checks: { timeout_ms: 1_500, on_enter: { 'Agent review': [{ name: 'suite-e2e', command: 'sleep 60' }] } },
    hooks: { after_create: INIT_REPO },
  });
  let handedOff = false;
  const runner = new FakeRunner(async (turn, params) => {
    if (!handedOff) {
      handedOff = true;
      await callTool(params, 'set_status', { status: 'Agent review' });
      await callTool(params, 'set_status', { status: 'Agent review' });
    }
    return { ok: true, turnId: String(turn), resultText: 'done' };
  });
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(front)),
    runner,
    logger: Logger.silent(),
    env: {},
    logDir: tempDir('symphony-cts-log-'),
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => tracker,
  });
  const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
  try {
    await orchestrator.tickNow();
    await until(() => runner.sessions.length >= 1 && orchestrator.snapshot().counts.running === 0, 40_000, 'the session to end');
    // the next poll reads the label Symphony wrote
    await new Promise((resolve) => setTimeout(resolve, 300));
    await orchestrator.tickNow();
    assert.deepEqual(orchestrator.snapshot().paused.map((entry) => entry.source), ['check_timeout'], 'paused after two check timeouts');

    const id = `/api/v1/${encodeURIComponent('acme/app#1')}`;
    const payloads: Record<string, Obj> = {};
    for (const url of ['/api/v1/state', id, `${id}/timeline`, `${id}/team`]) {
      const response = await fetch(`http://127.0.0.1:${server.port}${url}`);
      assert.equal(response.status, 200, url);
      payloads[url] = (await response.json()) as Obj;
    }
    return payloads;
  } finally {
    await orchestrator.shutdown(1_000);
    await server.close();
  }
}

describe('#706 pause reason with the payloads of a real check-timeout pause', () => {
  let real: Promise<Record<string, Obj>> | undefined;

  async function load(html: string, url: string) {
    const payloads = await (real ??= realTimeoutPause());
    const page = renderPage(html, undefined, {
      url,
      fetch: (target) => {
        const name = target.split('?')[0]!;
        if (name === '/api/v1/budget') return { generated_at: '2026-10-30T12:00:00.000Z', five_hour: null, seven_day: null };
        return payloads[name] ?? { __status: 404 };
      },
    });
    await settle();
    return page;
  }

  it('dashboard: the alert card names the timeout', async () => {
    namesTimeout(onlyCard(await load(DASHBOARD_HTML, 'http://127.0.0.1/')), 'dashboard');
  });

  it('Tasks page: the paused card and the bell name the timeout', async () => {
    const page = await load(TASKS_HTML, 'http://127.0.0.1/tasks');
    const reasons = taskReasons(page);
    assert.equal(reasons.length, 1);
    namesTimeout(reasons[0]!, 'Tasks page');
    namesTimeout(onlyCard(page), 'bell of the Tasks page');
  });

  it('issue page: the pause notice and the bell name the timeout', async () => {
    const page = await load(AGENT_HTML, AGENT_URL);
    namesTimeout(page.$('alert').textContent, 'issue page');
    assert.match(page.$('alert').textContent, /suite-e2e/);
    namesTimeout(onlyCard(page), 'bell of the issue page');
  });
});
