import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { PlanInput, PlanRetry } from '../src/orchestrator/dispatch-plan.ts';
import type { Issue } from '../src/tracker/types.ts';
import { baseFront, makeIssue, makeWorkflow, tempDir } from './helpers.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueRow } from './helpers/page-fixtures.ts';

// #690 group 2 (independent): repository_hold in the dispatch plan, on the tasks page, in the forecast and in the docs.

const NOW = new Date('2026-10-03T12:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);
const PAUSED = 'acme/held';
const REASON_TEXT = 'repository acme/held paused by the operator';

type Obj = Record<string, any>;

function input(overrides: Partial<PlanInput> = {}, front: Record<string, unknown> = {}): PlanInput {
  return {
    config: makeWorkflow(baseFront(tempDir(), front)).config,
    now: NOW,
    running: [],
    retries: [],
    paused: [],
    candidates: [],
    holds: new Map(),
    gate: null,
    waitingForSubIssues: () => [],
    repositoryOrder: [],
    pausedRepositories: new Set(),
    ...overrides,
  };
}

const heldIssue = (id: string, extra: Partial<Issue> = {}) => makeIssue({ id, identifier: `${PAUSED}#${id}`, ...extra });
const freeIssue = (id: string, extra: Partial<Issue> = {}) => makeIssue({ id, identifier: `acme/free#${id}`, ...extra });
const retryOf = (issue: Issue, kind: PlanRetry['kind'], options: Partial<PlanRetry> = {}): PlanRetry => ({ issue, kind, attempt: 1, dueAt: at(-1), due: true, limit: null, ...options });

async function plan(i: PlanInput) {
  const { planDispatch } = await import('../src/orchestrator/dispatch-plan.ts');
  return planDispatch(i);
}
const byId = (items: Awaited<ReturnType<typeof plan>>) => new Map(items.map((item) => [item.issueId, item]));

describe('dispatch plan: repository_hold (#690)', () => {
  it('a new candidate of a paused repository waits with repository_hold and the exact text', async () => {
    const items = await plan(input({ pausedRepositories: new Set([PAUSED]), candidates: [heldIssue('1')] }));
    assert.equal(items.length, 1);
    assert.equal(items[0]?.decision, 'wait');
    assert.deepEqual(items[0]?.reason, { code: 'repository_hold', text: REASON_TEXT });
  });

  it('a due retry and a continuation of a paused repository start no session', async () => {
    const items = byId(
      await plan(
        input({
          pausedRepositories: new Set([PAUSED]),
          retries: [retryOf(heldIssue('cont'), 'continuation'), retryOf(heldIssue('fail'), 'failure'), retryOf(heldIssue('limit'), 'session_limit')],
        }),
      ),
    );
    for (const id of ['cont', 'fail', 'limit']) {
      assert.equal(items.get(id)?.decision, 'wait', id);
      assert.deepEqual(items.get(id)?.reason, { code: 'repository_hold', text: REASON_TEXT }, id);
    }
  });

  it('a waiting retry (not yet due) of a paused repository shows repository_hold instead of the backoff', async () => {
    const waitingRetry = retryOf(heldIssue('later'), 'failure', { due: false, dueAt: at(600_000) });
    const [item] = await plan(input({ pausedRepositories: new Set([PAUSED]), retries: [waitingRetry] }));
    assert.equal(item?.decision, 'wait');
    assert.equal(item?.reason.code, 'repository_hold');
    assert.equal(item?.reason.text, REASON_TEXT);
    // Control: without the pause the same retry waits for its backoff.
    const [free] = await plan(input({ retries: [waitingRetry] }));
    assert.equal(free?.reason.code, 'backoff');
  });

  it('inactive keeps precedence over repository_hold for a waiting retry', async () => {
    const gone = retryOf(heldIssue('gone', { state: 'Human Review' }), 'failure', { due: false, dueAt: at(600_000) });
    const [item] = await plan(input({ pausedRepositories: new Set([PAUSED]), retries: [gone] }));
    assert.equal(item?.reason.code, 'inactive');
  });

  it('takes no slot: with one slot the other repository still starts, even against a better priority', async () => {
    const items = byId(
      await plan(
        input(
          {
            pausedRepositories: new Set([PAUSED]),
            retries: [retryOf(heldIssue('cont', { priority: 1 }), 'continuation'), retryOf(heldIssue('retry', { priority: 1 }), 'failure')],
            candidates: [heldIssue('new', { priority: 1 }), freeIssue('free', { priority: 4 })],
          },
          { agent: { max_concurrent_agents: 1 } },
        ),
      ),
    );
    assert.equal(items.get('free')?.decision, 'start');
    assert.equal(items.get('free')?.reason.code, 'ready');
    for (const id of ['cont', 'retry', 'new']) assert.equal(items.get(id)?.reason.code, 'repository_hold', id);
  });

  it('is decided before model hold and the session gate', async () => {
    const items = byId(
      await plan(
        input({
          pausedRepositories: new Set([PAUSED]),
          holds: new Map([['fable', { until: at(6 * 3600_000) }]]),
          gate: { until: at(3600_000), window: 'five_hour' },
          candidates: [heldIssue('model', { labels: ['model: fable'] }), heldIssue('plain'), freeIssue('free-model', { labels: ['model: fable'] }), freeIssue('free-plain')],
        }),
      ),
    );
    assert.equal(items.get('model')?.reason.code, 'repository_hold');
    assert.equal(items.get('plain')?.reason.code, 'repository_hold');
    // The free repository still meets the model hold and the gate.
    assert.equal(items.get('free-model')?.reason.code, 'model_hold');
    assert.equal(items.get('free-plain')?.reason.code, 'session_limit');
  });

  it('blocked and missing_label stay in front of repository_hold for new candidates', async () => {
    const items = byId(
      await plan(
        input(
          {
            pausedRepositories: new Set([PAUSED]),
            candidates: [heldIssue('blocked', { labels: ['ai'], dispatchable: false }), heldIssue('unlabeled', { labels: [] }), heldIssue('ok', { labels: ['ai'] })],
          },
          { tracker: { kind: 'github_project', required_labels: ['ai'], provider: { owner: 'acme', project_number: 1, token: 't' } } },
        ),
      ),
    );
    assert.equal(items.get('blocked')?.reason.code, 'blocked');
    assert.equal(items.get('unlabeled')?.reason.code, 'missing_label');
    assert.equal(items.get('ok')?.reason.code, 'repository_hold');
  });

  it('does not touch running entries: they keep their slots and never appear in the plan', async () => {
    const items = await plan(
      input(
        {
          pausedRepositories: new Set([PAUSED]),
          running: [{ state: 'Todo' }],
          candidates: [heldIssue('new'), freeIssue('free-1'), freeIssue('free-2')],
        },
        { agent: { max_concurrent_agents: 2 } },
      ),
    );
    assert.equal(items.length, 3);
    const map = byId(items);
    assert.equal(map.get('free-1')?.decision, 'start');
    assert.equal(map.get('free-2')?.reason.code, 'no_free_slot', 'the running agent still holds one of the two slots');
    assert.equal(map.get('new')?.reason.code, 'repository_hold');
  });

  it('issues of non-paused repositories behave as before; an empty set changes nothing', async () => {
    const shared = () => ({
      retries: [retryOf(freeIssue('r', { priority: 2 }), 'failure'), retryOf(heldIssue('hr'), 'failure', { due: false, dueAt: at(60_000) })],
      candidates: [freeIssue('a', { priority: 1 }), heldIssue('b', { priority: 3 })],
    });
    const front = { agent: { max_concurrent_agents: 5 } };
    const empty = await plan(input({ ...shared(), pausedRepositories: new Set() }, front));
    const other = await plan(input({ ...shared(), pausedRepositories: new Set(['someone/else']) }, front));
    assert.deepEqual(empty, other);
    assert.ok(empty.every((item) => item.reason.code !== 'repository_hold'));
    // Pausing the held repository changes only the held issues.
    const paused = await plan(input({ ...shared(), pausedRepositories: new Set([PAUSED]) }, front));
    const before = byId(empty);
    for (const item of paused) {
      if (item.identifier.startsWith(PAUSED)) assert.equal(item.reason.code, 'repository_hold', item.issueId);
      else assert.deepEqual(item.reason, before.get(item.issueId)?.reason, item.issueId);
    }
  });
});

describe('tasks page: repository_hold (#690)', () => {
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };
  const text = (n: { textContent: string }) => n.textContent;
  const queued = (n: number, section: string, over: Obj = {}): Obj =>
    issueRow({
      issue_id: String(n),
      issue_identifier: `acme/held#${n}`,
      title: `Titel ${n}`,
      section,
      status: 'queued',
      running: null,
      stages: [],
      reason: { code: 'repository_hold', text: REASON_TEXT },
      ...over,
    });

  it('labels the reason code "Repository pausiert"', async () => {
    const { REASON_LABELS } = await import('../src/http/tasks-page.ts');
    assert.equal((REASON_LABELS as Obj).repository_hold, 'Repository pausiert');
  });

  it('puts a held new candidate into the Wartet column, labelled, without a "Jetzt starten" button', async () => {
    const { TASKS_HTML } = await import('../src/http/tasks-page.ts');
    const state = dashboardState({ issues: [queued(1, 'next', { position: 1 })], blocked: [] });
    const p = renderPage(TASKS_HTML, state);
    await settle();
    p.render(state);
    assert.equal(p.query('#col-next .task-card').length, 0, 'not in Als Naechstes');
    assert.equal(p.query('#col-waiting .task-card').length, 1, 'in Wartet');
    assert.match(p.query('#col-waiting .task-reason').map(text).join(' | '), /Repository pausiert/);
    assert.ok(!p.query('.tasks-grid button').map(text).includes('Jetzt starten'));
  });

  it('shows a held waiting retry in Wartet with the same label and no force button', async () => {
    const { TASKS_HTML } = await import('../src/http/tasks-page.ts');
    const retry = { attempt: 1, due_in_ms: 60000, due_at: '2026-10-30T14:05:00Z', kind: 'failure', limit: null };
    const state = dashboardState({ issues: [queued(2, 'waiting', { retry })], blocked: [] });
    const p = renderPage(TASKS_HTML, state);
    await settle();
    p.render(state);
    assert.equal(p.query('#col-waiting .task-card').length, 1);
    assert.match(p.query('#col-waiting .task-reason').map(text).join(' | '), /Repository pausiert/);
    assert.ok(!p.query('.tasks-grid button').map(text).includes('Jetzt starten'));
  });

  it('control: a ready first-place card still offers "Jetzt starten"', async () => {
    const { TASKS_HTML } = await import('../src/http/tasks-page.ts');
    const state = dashboardState({ issues: [queued(3, 'next', { position: 1, reason: { code: 'ready', text: 'x' } })], blocked: [] });
    const p = renderPage(TASKS_HTML, state);
    await settle();
    p.render(state);
    assert.deepEqual(p.query('#col-next button').map(text), ['Jetzt starten']);
  });
});

describe('duration forecast: repository_hold (#690)', () => {
  it('maps the plan reason code repository_hold to the same hold as a paused issue', async () => {
    const { planCodeHold } = await import('../src/history/duration-forecast.ts');
    assert.equal(planCodeHold('paused'), 'paused');
    assert.equal(planCodeHold('repository_hold'), planCodeHold('paused'));
    assert.notEqual(planCodeHold('repository_hold'), null, 'a paused-repository issue gets no finish time');
  });
});

describe('docs (#690)', () => {
  const doc = (name: string) => readFileSync(new URL(`../docs/${name}`, import.meta.url), 'utf8');

  it('docs/configuration.md describes the new state file fields', () => {
    const text = doc('configuration.md');
    for (const field of ['repositories_added', 'repositories_removed', 'repositories_paused', 'repositories_env']) assert.ok(text.includes(field), field);
  });

  it('docs/usage.md lists the waiting reason repository_hold', () => {
    assert.ok(doc('usage.md').includes('repository_hold'));
  });
});
