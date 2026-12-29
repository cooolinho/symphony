import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planDispatch, planTime, type PlanInput, type PlanRetry } from '../src/orchestrator/dispatch-plan.ts';
import { limitsJson, NO_LIMIT_OVERRIDE } from '../src/orchestrator/limits.ts';
import type { Issue } from '../src/tracker/types.ts';
import { baseFront, makeIssue, makeWorkflow, tempDir } from './helpers.ts';

const NOW = new Date('2026-10-03T12:00:00Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);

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

function retry(issue: Issue, kind: PlanRetry['kind'], options: Partial<PlanRetry> = {}): PlanRetry {
  return { issue, kind, attempt: 1, dueAt: at(-1), due: true, limit: null, ...options };
}

/** [position, id, group, decision, reason code] per item: the shape most tests compare. */
const rows = (plan: ReturnType<typeof planDispatch>) => plan.map((item) => [item.position, item.issueId, item.group, item.decision, item.reason.code]);

describe('dispatch plan', () => {
  it('orders work in flight first: continuations, then due retries, then new candidates, each by priority', () => {
    const plan = planDispatch(
      input(
        {
          retries: [
            retry(makeIssue({ id: 'retry-p2', priority: 2 }), 'failure'),
            retry(makeIssue({ id: 'cont-p3', priority: 3 }), 'continuation', { dueAt: at(1_000) }),
            retry(makeIssue({ id: 'limit-p1', priority: 1 }), 'session_limit'),
            retry(makeIssue({ id: 'cont-p1', priority: 1 }), 'continuation', { dueAt: at(1_000) }),
          ],
          candidates: [makeIssue({ id: 'new-p4', priority: 4 }), makeIssue({ id: 'new-p1', priority: 1 })],
        },
        { agent: { max_concurrent_agents: 10 } },
      ),
    );
    assert.deepEqual(
      plan.map((item) => [item.position, item.issueId, item.kind]),
      [
        [1, 'cont-p1', 'continuation'],
        [2, 'cont-p3', 'continuation'],
        [3, 'limit-p1', 'session_limit'],
        [4, 'retry-p2', 'failure'],
        [5, 'new-p1', 'new'],
        [6, 'new-p4', 'new'],
      ],
    );
    assert.ok(plan.every((item) => item.decision === 'start' && item.reason.code === 'ready'));
    assert.deepEqual(plan.map((item) => item.reason.text).slice(0, 3), ['continues its session', 'continues its session', 'retry 1 starts now']);
    assert.equal(plan.at(-1)?.reason.text, 'starts at the next poll');
  });

  it('gives the slot of a continuation to the continuation, not to a new candidate with a higher priority', () => {
    const plan = planDispatch(
      input(
        {
          running: [{ state: 'Todo' }],
          retries: [retry(makeIssue({ id: 'cont', priority: 4 }), 'continuation', { dueAt: at(1_000) })],
          candidates: [makeIssue({ id: 'new', priority: 1 })],
        },
        { agent: { max_concurrent_agents: 2 } },
      ),
    );
    assert.deepEqual(rows(plan), [
      [1, 'cont', 'next', 'start', 'ready'],
      [2, 'new', 'next', 'wait', 'no_free_slot'],
    ]);
    assert.equal(plan[1]?.reason.text, 'waiting for a free slot (2/2 busy)');
  });

  it('hands out free slots in plan order and names the column limit', () => {
    const plan = planDispatch(
      input(
        {
          running: [{ state: 'Agent review' }],
          candidates: [
            makeIssue({ id: 'review', state: 'Agent review', priority: 1 }),
            makeIssue({ id: 'todo-1', priority: 2 }),
            makeIssue({ id: 'todo-2', priority: 3 }),
            makeIssue({ id: 'todo-3', priority: 4 }),
          ],
        },
        { agent: { max_concurrent_agents: 3, max_concurrent_agents_by_state: { 'agent review': 1 } }, tracker: { kind: 'github_project', active_states: ['Todo', 'Agent review'], provider: { owner: 'acme', project_number: 1, token: 't' } } },
      ),
    );
    assert.deepEqual(rows(plan), [
      [1, 'review', 'next', 'wait', 'column_limit'],
      [2, 'todo-1', 'next', 'start', 'ready'],
      [3, 'todo-2', 'next', 'start', 'ready'],
      [4, 'todo-3', 'next', 'wait', 'no_free_slot'],
    ]);
    assert.equal(plan[0]?.reason.text, 'Agent review limit 1/1');
    assert.equal(plan[3]?.reason.text, 'waiting for a free slot (3/3 busy)');
  });

  it('counts the column of a continuation against the column limit', () => {
    const plan = planDispatch(
      input(
        {
          retries: [retry(makeIssue({ id: 'cont', priority: 4 }), 'continuation')],
          candidates: [makeIssue({ id: 'new', priority: 1 })],
        },
        { agent: { max_concurrent_agents: 5, max_concurrent_agents_by_state: { todo: 1 } } },
      ),
    );
    assert.deepEqual(rows(plan), [
      [1, 'cont', 'next', 'start', 'ready'],
      [2, 'new', 'next', 'wait', 'column_limit'],
    ]);
    assert.equal(plan[1]?.reason.text, 'Todo limit 1/1');
  });

  it('holds versioned fable labels (fable-5-1, fable-5-2) with the fable family', () => {
    const plan = planDispatch(
      input(
        {
          candidates: [
            makeIssue({ id: 'old', priority: 1, labels: ['model: fable-5-1'] }),
            makeIssue({ id: 'new', priority: 2, labels: ['model: fable-5-2'] }),
          ],
          holds: new Map([['fable', { until: at(6 * 3600_000) }]]),
        },
        { agent: { max_concurrent_agents: 2 } },
      ),
    );
    assert.deepEqual(rows(plan), [
      [1, 'old', 'next', 'wait', 'model_hold'],
      [2, 'new', 'next', 'wait', 'model_hold'],
    ]);
    assert.equal(plan[0]?.model, 'claude-fable-5-1');
    assert.equal(plan[1]?.model, 'claude-fable-5-2');
  });

  it('names model holds, sub-issues and the dispatch gate; such an issue takes no slot', () => {
    const plan = planDispatch(
      input(
        {
          candidates: [
            makeIssue({ id: 'fable', priority: 1, labels: ['model: fable'] }),
            makeIssue({ id: 'wave', priority: 2 }),
            makeIssue({ id: 'plain', priority: 3 }),
          ],
          holds: new Map([['fable', { until: at(6 * 3600_000) }]]),
          waitingForSubIssues: (issue) => (issue.id === 'wave' ? ['acme/app#7', 'acme/app#8'] : []),
        },
        { agent: { max_concurrent_agents: 1 } },
      ),
    );
    assert.deepEqual(rows(plan), [
      [1, 'fable', 'next', 'wait', 'model_hold'],
      [2, 'wave', 'next', 'wait', 'waiting_for_sub_issues'],
      [3, 'plain', 'next', 'start', 'ready'],
    ]);
    assert.equal(plan[0]?.reason.text, 'model fable on hold until 2026-10-03 18:00 UTC');
    assert.equal(plan[0]?.model, 'fable');
    assert.equal(plan[1]?.reason.text, 'waiting for sub-issues acme/app#7, acme/app#8');

    // An ended hold no longer counts; the gate holds back new candidates only.
    const gated = planDispatch(
      input({
        candidates: [makeIssue({ id: 'fable', labels: ['model: fable'] })],
        retries: [retry(makeIssue({ id: 'retry' }), 'failure')],
        holds: new Map([['fable', { until: at(-1) }]]),
        gate: { until: at(3600_000), window: 'five_hour' },
      }),
    );
    assert.deepEqual(rows(gated), [
      [1, 'retry', 'next', 'start', 'ready'],
      [2, 'fable', 'next', 'wait', 'session_limit'],
    ]);
    assert.equal(gated[1]?.reason.text, 'new sessions paused until 2026-10-03 13:00 UTC: session limit (five hour)');
  });

  it('lists retries before their due time as waiting, soonest first, with backoff and session limit reasons', () => {
    const limit = { window: 'five_hour', scope: 'account' as const, model: null, waiting: true, hits: 4, maxRetries: 3 };
    const plan = planDispatch(
      input({
        retries: [
          retry(makeIssue({ id: 'reset' }), 'session_limit', { due: false, dueAt: at(2 * 3600_000), limit }),
          retry(makeIssue({ id: 'backoff' }), 'failure', { due: false, dueAt: at(20_000), attempt: 2 }),
          retry(makeIssue({ id: 'quick' }), 'session_limit', { due: false, dueAt: at(10_000), limit: { ...limit, waiting: false, hits: 1 } }),
          retry(makeIssue({ id: 'fable', labels: ['model: fable'] }), 'session_limit', {
            due: false,
            dueAt: at(3600_000),
            limit: { ...limit, scope: 'model', model: 'fable', window: 'seven_day_fable' },
          }),
        ],
      }),
    );
    assert.deepEqual(rows(plan), [
      [null, 'quick', 'waiting', 'wait', 'session_limit'],
      [null, 'backoff', 'waiting', 'wait', 'backoff'],
      [null, 'fable', 'waiting', 'wait', 'model_hold'],
      [null, 'reset', 'waiting', 'wait', 'session_limit'],
    ]);
    assert.deepEqual(
      plan.map((item) => item.reason.text),
      [
        'session limit: retry 1 of 3 at 2026-10-03 12:00 UTC',
        'retry 2 after a failure at 2026-10-03 12:00 UTC',
        'model fable on hold until 2026-10-03 13:00 UTC',
        'session limit (five hour): retry after the reset at 2026-10-03 14:00 UTC',
      ],
    );
    assert.deepEqual(plan[1]?.dueAt, at(20_000));
  });

  it('keeps a retry of an issue that left the active columns out of the slots', () => {
    const plan = planDispatch(
      input(
        {
          retries: [retry(makeIssue({ id: 'gone', state: 'Human Review' }), 'continuation', { dueAt: at(1_000) })],
          candidates: [makeIssue({ id: 'new' })],
        },
        { agent: { max_concurrent_agents: 1 } },
      ),
    );
    assert.deepEqual(rows(plan), [
      [1, 'new', 'next', 'start', 'ready'],
      [null, 'gone', 'waiting', 'wait', 'inactive'],
    ]);
    assert.equal(plan[1]?.reason.text, 'left the active columns ("Human Review"); released at 2026-10-03 12:00 UTC');
  });

  it('lists paused issues, then candidates that are blocked or miss a required label', () => {
    const plan = planDispatch(
      input(
        {
          paused: [{ issue: makeIssue({ id: 'paused', labels: ['ai'] }), source: 'continuations', continuations: 3 }],
          candidates: [
            makeIssue({ id: 'partly', labels: ['AI'] }),
            makeIssue({ id: 'unlabeled', labels: ['bug'] }),
            makeIssue({ id: 'blocked', labels: ['ai'], dispatchable: false, native_ref: { dispatch_note: 'blocked by acme/app#9' } }),
            makeIssue({ id: 'assigned', labels: ['ai'], dispatchable: false }),
            makeIssue({ id: 'done', labels: ['ai'], state: 'Done' }),
          ],
        },
        { tracker: { kind: 'github_project', required_labels: ['ai', 'ready'], provider: { owner: 'acme', project_number: 1, token: 't' } } },
      ),
    );
    // Same priority and age: the identifier decides; a candidate outside the active columns is not listed.
    assert.deepEqual(
      plan.map((item) => [item.issueId, item.group, item.reason.code, item.reason.text]),
      [
        ['paused', 'paused', 'paused', 'paused after 3 continuation sessions; change the issue on the board to resume'],
        ['assigned', 'blocked', 'blocked', 'not dispatchable'],
        ['blocked', 'blocked', 'blocked', 'blocked by acme/app#9'],
        ['partly', 'blocked', 'missing_label', 'missing required label ready'],
        ['unlabeled', 'blocked', 'missing_label', 'missing required labels ai, ready'],
      ],
    );
    assert.ok(plan.every((item) => item.position === null && item.decision === 'wait'));
  });

  describe('reserved slots by role', () => {
    const front = (agent: Record<string, unknown>) => ({
      agent: { max_concurrent_agents: 3, reserved_slots_by_role: { developer: 1, reviewer: 1 }, ...agent },
      tracker: { kind: 'github_project', active_states: ['Ready', 'In progress', 'Agent review'], provider: { owner: 'acme', project_number: 1, token: 't' } },
      roles: {
        developer: { states: ['Ready', 'In progress'] },
        reviewer: { states: ['Agent review'], read_only: true },
        planner: { states: ['Ready', 'In progress'], commands: ['plan'], read_only: true },
      },
    });
    const ready = (count: number) => Array.from({ length: count }, (_, i) => makeIssue({ id: `dev-${i + 1}`, state: 'Ready', priority: 2 }));

    it('keeps the reviewer slot free: two developers start and one slot stays empty', () => {
      const plan = planDispatch(input({ candidates: ready(5) }, front({})));
      assert.deepEqual(rows(plan), [
        [1, 'dev-1', 'next', 'start', 'ready'],
        [2, 'dev-2', 'next', 'start', 'ready'],
        [3, 'dev-3', 'next', 'wait', 'reserved_for_role'],
        [4, 'dev-4', 'next', 'wait', 'reserved_for_role'],
        [5, 'dev-5', 'next', 'wait', 'reserved_for_role'],
      ]);
      assert.equal(plan[2]?.reason.text, 'the free slot is reserved for reviewer');
    });

    it('starts a reviewer in the reserved slot while both developers keep running', () => {
      const running = [{ state: 'In progress', role: 'developer' }, { state: 'In progress', role: 'developer' }];
      const plan = planDispatch(
        input({ running, candidates: [...ready(2), makeIssue({ id: 'review', state: 'Agent review', priority: 3 })] }, front({})),
      );
      assert.deepEqual(rows(plan), [
        [1, 'dev-1', 'next', 'wait', 'reserved_for_role'],
        [2, 'dev-2', 'next', 'wait', 'reserved_for_role'],
        [3, 'review', 'next', 'start', 'ready'],
      ]);
    });

    it('gives a reviewer the reserved slot ahead of a continuation of a third developer', () => {
      const running = [{ state: 'In progress', role: 'developer' }, { state: 'In progress', role: 'developer' }];
      const plan = planDispatch(
        input(
          { running, retries: [retry(makeIssue({ id: 'cont', state: 'In progress' }), 'continuation')], candidates: [makeIssue({ id: 'review', state: 'Agent review' })] },
          front({}),
        ),
      );
      assert.deepEqual(rows(plan), [
        [1, 'cont', 'next', 'wait', 'reserved_for_role'],
        [2, 'review', 'next', 'start', 'ready'],
      ]);
    });

    it('keeps the developer reservation from a /plan issue: command roles count as their own role', () => {
      const plan = (id: string, priority: number) => makeIssue({ id, state: 'Ready', priority, description: '/plan\nitems' });
      const result = planDispatch(input({ candidates: [plan('plan-1', 1), plan('plan-2', 1), ...ready(1)] }, front({})));
      assert.deepEqual(rows(result), [
        [1, 'plan-1', 'next', 'start', 'ready'],
        [2, 'plan-2', 'next', 'wait', 'reserved_for_role'],
        [3, 'dev-1', 'next', 'start', 'ready'],
      ]);
      assert.equal(result[1]?.reason.text, 'the 2 free slots are reserved for developer, reviewer');

      // With a planner and a reviewer running, the last slot stays the developer's.
      const busy = planDispatch(
        input({ running: [{ state: 'Ready', role: 'planner' }, { state: 'Agent review', role: 'reviewer' }], candidates: [plan('plan-3', 1)] }, front({})),
      );
      assert.deepEqual(rows(busy), [[1, 'plan-3', 'next', 'wait', 'reserved_for_role']]);
      assert.equal(busy[0]?.reason.text, 'the free slot is reserved for developer');
    });

    it('still applies the Agent review column limit to reviewers', () => {
      const reviews = [makeIssue({ id: 'review-1', state: 'Agent review', priority: 1 }), makeIssue({ id: 'review-2', state: 'Agent review', priority: 1 })];
      const plan = planDispatch(input({ candidates: [...reviews, ...ready(2)] }, front({ max_concurrent_agents_by_state: { 'agent review': 1 } })));
      assert.deepEqual(rows(plan), [
        [1, 'review-1', 'next', 'start', 'ready'],
        [2, 'review-2', 'next', 'wait', 'column_limit'],
        [3, 'dev-1', 'next', 'start', 'ready'],
        [4, 'dev-2', 'next', 'start', 'ready'],
      ]);
    });

    describe('with 2 slots, one stays open to every role (#710)', () => {
      const two = () => {
        const base = front({ max_concurrent_agents: 2 });
        return {
          ...base,
          tracker: { ...base.tracker, active_states: ['Ready', 'In progress', 'Analysis', 'Testing', 'Agent review'] },
          roles: { ...base.roles, 'issue-analyst': { states: ['Analysis'], read_only: true }, 'test-engineer': { states: ['Testing'] } },
        };
      };
      const candidates: Record<string, Issue> = {
        developer: makeIssue({ id: 'developer', state: 'Ready' }),
        reviewer: makeIssue({ id: 'reviewer', state: 'Agent review' }),
        'issue-analyst': makeIssue({ id: 'issue-analyst', state: 'Analysis' }),
        'test-engineer': makeIssue({ id: 'test-engineer', state: 'Testing' }),
        planner: makeIssue({ id: 'planner', state: 'Ready', description: '/plan\nitems' }),
      };

      for (const role of ['developer', 'reviewer']) {
        it(`gives the second slot next to the issue analyst to the ${role}, not to the test engineer`, () => {
          const running = [{ state: 'Analysis', role: 'issue-analyst' }];
          const waiting = planDispatch(input({ running, candidates: [candidates['test-engineer']!] }, two()));
          assert.deepEqual(rows(waiting), [[1, 'test-engineer', 'next', 'wait', 'reserved_for_role']]);
          assert.equal(waiting[0]?.reason.text, 'the free slot is reserved for developer, reviewer');
          const plan = planDispatch(input({ running, candidates: [candidates[role]!] }, two()));
          assert.deepEqual(rows(plan), [[1, role, 'next', 'start', 'ready']]);
        });

        it(`gives the second slot next to a running ${role} to every role`, () => {
          const running = [{ state: role === 'developer' ? 'In progress' : 'Agent review', role }];
          for (const [id, issue] of Object.entries(candidates)) {
            const plan = planDispatch(input({ running, candidates: [issue] }, two()));
            assert.deepEqual(rows(plan), [[1, id, 'next', 'start', 'ready']]);
          }
        });
      }

      it('starts every role on an idle instance, for any limit and any reservations', () => {
        for (let max = 1; max <= 6; max++) {
          for (let developer = 0; developer <= 6; developer++) {
            for (let reviewer = 0; reviewer <= 6; reviewer++) {
              const config = makeWorkflow(baseFront(tempDir(), { ...two(), agent: { max_concurrent_agents: max, reserved_slots_by_role: { developer, reviewer } } })).config;
              for (const [id, issue] of Object.entries(candidates)) {
                const [item] = planDispatch({ ...input({ candidates: [issue] }), config });
                assert.equal(item?.decision, 'start', `${id} at ${max} slots, reserved ${developer}/${reviewer}`);
              }
              assert.deepEqual(limitsJson(config, NO_LIMIT_OVERRIDE).slot_problems, []);
            }
          }
        }
      });
    });

    it('ignores reservations that add up to more than the limit', () => {
      const plan = planDispatch(input({ candidates: ready(3) }, front({ max_concurrent_agents: 1 })));
      assert.deepEqual(rows(plan), [
        [1, 'dev-1', 'next', 'start', 'ready'],
        [2, 'dev-2', 'next', 'wait', 'no_free_slot'],
        [3, 'dev-3', 'next', 'wait', 'no_free_slot'],
      ]);
    });
  });

  describe('repository rank (#675)', () => {
    const repoIssue = (repo: string, id: string, fields: Partial<Issue> = {}) => makeIssue({ id, identifier: `${repo}#${id}`, state: 'Todo', ...fields });

    it('gives the only slot to the repository ranked first, even against an older p1 issue', () => {
      const candidates = [
        repoIssue('owner/a', 'a-old-p1', { priority: 1, created_at: new Date('2025-01-01') }),
        repoIssue('owner/b', 'b-new-p4', { priority: 4, created_at: new Date('2026-09-01') }),
      ];
      const plan = planDispatch(input({ candidates, repositoryOrder: ['owner/b', 'owner/a'] }, { agent: { max_concurrent_agents: 1 } }));
      assert.deepEqual(rows(plan), [
        [1, 'b-new-p4', 'next', 'start', 'ready'],
        [2, 'a-old-p1', 'next', 'wait', 'no_free_slot'],
      ]);
      const envOrder = planDispatch(input({ candidates, repositoryOrder: ['owner/a', 'owner/b'] }, { agent: { max_concurrent_agents: 1 } }));
      assert.deepEqual(rows(envOrder).map((row) => row[1]), ['a-old-p1', 'b-new-p4']);
    });

    it('keeps continuations and due retries ahead of a new candidate with a better rank', () => {
      const plan = planDispatch(
        input(
          {
            retries: [retry(repoIssue('owner/a', 'a-retry'), 'failure'), retry(repoIssue('owner/a', 'a-cont'), 'continuation')],
            candidates: [repoIssue('owner/b', 'b-new', { priority: 1 })],
            repositoryOrder: ['owner/b', 'owner/a'],
          },
          { agent: { max_concurrent_agents: 2 } },
        ),
      );
      assert.deepEqual(rows(plan), [
        [1, 'a-cont', 'next', 'start', 'ready'],
        [2, 'a-retry', 'next', 'start', 'ready'],
        [3, 'b-new', 'next', 'wait', 'no_free_slot'],
      ]);
    });
  });

  it('formats reason times in UTC', () => {

    assert.equal(planTime(new Date('2026-10-03T18:00:59Z')), '2026-10-03 18:00 UTC');
  });
});

describe('dispatch plan: paused repositories (#690)', () => {
  const held = new Set(['acme/held']);
  const heldIssue = (id: string, extra: Partial<Issue> = {}) => makeIssue({ id, identifier: `acme/held#${id}`, ...extra });

  it('new candidates, continuations and due retries of a paused repository wait with repository_hold and take no slot', () => {
    const plan = planDispatch(
      input(
        {
          pausedRepositories: held,
          retries: [retry(heldIssue('cont', { priority: 1 }), 'continuation', { dueAt: at(1_000) }), retry(heldIssue('retry', { priority: 1 }), 'failure')],
          candidates: [heldIssue('new', { priority: 1 }), makeIssue({ id: 'free', priority: 4 })],
        },
        { agent: { max_concurrent_agents: 1 } },
      ),
    );
    const byId = new Map(plan.map((item) => [item.issueId, item]));
    for (const id of ['cont', 'retry', 'new']) {
      assert.equal(byId.get(id)?.decision, 'wait', id);
      assert.equal(byId.get(id)?.reason.code, 'repository_hold', id);
      assert.equal(byId.get(id)?.reason.text, 'repository acme/held paused by the operator', id);
    }
    assert.equal(byId.get('free')?.decision, 'start', 'the only slot goes to the issue of the free repository');
    assert.equal(byId.get('free')?.reason.code, 'ready');
  });

  it('blocked and missing_label come before repository_hold; inactive wins for a waiting retry', () => {
    const plan = planDispatch(
      input(
        {
          pausedRepositories: held,
          retries: [retry(heldIssue('gone', { state: 'Human Review' }), 'continuation', { dueAt: at(1_000) })],
          candidates: [heldIssue('blocked', { labels: ['ai'], dispatchable: false }), heldIssue('unlabeled', { labels: [] }), heldIssue('ok', { labels: ['ai'] })],
        },
        { tracker: { kind: 'github_project', required_labels: ['ai'], provider: { owner: 'acme', project_number: 1, token: 't' } } },
      ),
    );
    const codes = Object.fromEntries(plan.map((item) => [item.issueId, item.reason.code]));
    assert.deepEqual(codes, { blocked: 'blocked', unlabeled: 'missing_label', ok: 'repository_hold', gone: 'inactive' });
  });

  it('without paused repositories nothing waits with repository_hold', () => {
    const plan = planDispatch(input({ candidates: [heldIssue('new')] }));
    assert.equal(plan[0]?.reason.code, 'ready');
  });
});

describe('dispatch plan: issues paused after entry-check timeouts (#706)', () => {
  it('names the timeout, not continuations, as the reason', () => {
    const plan = planDispatch(input({ paused: [{ issue: makeIssue({ id: 'slow' }), source: 'check_timeout', continuations: 2 }] }));
    assert.equal(plan[0]?.group, 'paused');
    assert.equal(plan[0]?.reason.text, 'paused: the entry check timed out twice on the same commit; press Resume, change the issue on the board or push a new commit');
  });
});
