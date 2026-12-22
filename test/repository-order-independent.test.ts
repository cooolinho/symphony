import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PlanInput, PlanRetry } from '../src/orchestrator/dispatch-plan.ts';
import type { Issue } from '../src/tracker/types.ts';
import { baseFront, makeIssue, makeWorkflow, tempDir } from './helpers.ts';

// Independent tests for #675 (repository rank in the dispatch order). The modules are imported inside each test so
// that a missing module or export fails that one test and not the whole file.
const eligibility = () => import('../src/orchestrator/eligibility.ts');
const repositoryOrder = () => import('../src/orchestrator/repository-order.ts');
const dispatchPlan = () => import('../src/orchestrator/dispatch-plan.ts');
const service = () => import('../src/service.ts');

const NOW = new Date('2026-10-03T12:00:00Z');
const ORDER = ['owner/a', 'owner/b'];
const BOARD = ['Ready', 'Design', 'In progress', 'Testing', 'Documentation', 'Agent review', 'Security review'];

const issue = (repo: string, num: number, fields: Partial<Issue> = {}): Issue =>
  makeIssue({ id: `${repo}#${num}`, identifier: `${repo}#${num}`, state: 'Ready', ...fields });
const idsOf = (list: readonly { identifier: string }[]) => list.map((entry) => entry.identifier);

describe('sortForDispatch with repositoryOrder (#675)', () => {
  it('starts an issue of the first repository before an older, higher-priority issue of the second one', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [
      issue('owner/b', 1, { priority: 1, created_at: new Date('2020-01-01') }),
      issue('owner/a', 2, { priority: 4, created_at: new Date('2026-09-01') }),
    ];
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ORDER })), ['owner/a#2', 'owner/b#1']);
    // The reversed rank reverses the result; the input array is not changed.
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ['owner/b', 'owner/a'] })), ['owner/b#1', 'owner/a#2']);
    assert.deepEqual(idsOf(list), ['owner/b#1', 'owner/a#2']);
  });

  it('applies the rank with the priority order set explicitly as well', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [issue('owner/b', 1, { priority: 1 }), issue('owner/a', 2, { priority: 3 })];
    assert.deepEqual(idsOf(sortForDispatch(list, { order: 'priority', repositoryOrder: ORDER })), ['owner/a#2', 'owner/b#1']);
  });

  it('lets the column win with column_first: a b-issue in Agent review before an a-issue in Ready', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [issue('owner/a', 1, { state: 'Ready' }), issue('owner/b', 2, { state: 'Agent review' })];
    assert.deepEqual(idsOf(sortForDispatch(list, { order: 'column_first', activeStates: BOARD, repositoryOrder: ORDER })), ['owner/b#2', 'owner/a#1']);
  });

  it('ranks the repository before priority and age inside one column with column_first', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [
      issue('owner/b', 1, { state: 'Agent review', priority: 1, created_at: new Date('2020-01-01') }),
      issue('owner/a', 2, { state: 'Agent review', priority: 4, created_at: new Date('2026-09-01') }),
      issue('owner/b', 3, { state: 'Ready', priority: 1, created_at: new Date('2020-01-01') }),
      issue('owner/a', 4, { state: 'Ready', priority: 4, created_at: new Date('2026-09-01') }),
    ];
    assert.deepEqual(idsOf(sortForDispatch(list, { order: 'column_first', activeStates: BOARD, repositoryOrder: ORDER })), [
      'owner/a#2',
      'owner/b#1',
      'owner/a#4',
      'owner/b#3',
    ]);
  });

  it('ignores the column without column_first', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [issue('owner/b', 2, { state: 'Agent review' }), issue('owner/a', 1, { state: 'Ready' })];
    assert.deepEqual(idsOf(sortForDispatch(list, { activeStates: BOARD, repositoryOrder: ORDER })), ['owner/a#1', 'owner/b#2']);
  });

  it('keeps priority, then oldest issue, then identifier inside one repository', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [
      issue('owner/a', 9, { priority: 2, created_at: new Date('2026-01-01') }),
      issue('owner/b', 5, { priority: 1 }),
      issue('owner/a', 10, { priority: 2, created_at: new Date('2026-01-01') }),
      issue('owner/a', 3, { priority: 2, created_at: new Date('2025-01-01') }),
      issue('owner/a', 4, { priority: 1, created_at: new Date('2026-06-01') }),
      issue('owner/a', 7, { priority: null, created_at: new Date('2020-01-01') }),
    ];
    // Identifier compares as a string: "owner/a#10" sorts before "owner/a#9".
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ORDER })), [
      'owner/a#4',
      'owner/a#3',
      'owner/a#10',
      'owner/a#9',
      'owner/a#7',
      'owner/b#5',
    ]);
  });

  it('sorts like before without a rank, with an empty list and with a single repository', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [
      issue('owner/b', 1, { priority: 2 }),
      issue('owner/a', 2, { priority: 3 }),
      issue('owner/c', 3, { priority: 1 }),
      issue('owner/a', 4, { priority: 2, created_at: new Date('2025-01-01') }),
    ];
    const expected = ['owner/c#3', 'owner/a#4', 'owner/b#1', 'owner/a#2'];
    assert.deepEqual(idsOf(sortForDispatch(list)), expected);
    assert.deepEqual(idsOf(sortForDispatch(list, {})), expected);
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: [] })), expected);
    // A single repository gives no rank to compare: the old order stays.
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ['owner/a'] })), expected);
  });

  it('puts an issue of an unlisted repository after all listed ones, whatever its priority and age', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [
      issue('owner/x', 1, { priority: 1, created_at: new Date('2000-01-01') }),
      issue('owner/b', 2, { priority: 4, created_at: new Date('2026-09-01') }),
      issue('owner/y', 3, { priority: 2 }),
      issue('owner/a', 4, { priority: null, created_at: null }),
    ];
    // Unlisted repositories share the last rank and keep priority/age/identifier order among themselves.
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ORDER })), ['owner/a#4', 'owner/b#2', 'owner/x#1', 'owner/y#3']);
  });

  it('ignores case: of the issue repository and of repositoryOrder', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [
      issue('Owner/B', 1, { priority: 1, native_ref: { repository: 'Owner/B' } }),
      issue('OWNER/A', 2, { priority: 4, native_ref: { repository: 'OWNER/A' } }),
    ];
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ['owner/a', 'owner/b'] })), ['OWNER/A#2', 'Owner/B#1']);
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ['Owner/B', 'OWNER/A'] })), ['Owner/B#1', 'OWNER/A#2']);
  });

  it('takes the repository of a missing, empty or non-string native_ref.repository from the identifier', async () => {
    const { sortForDispatch } = await eligibility();
    for (const native_ref of [null, {}, { repository: '' }, { repository: 42 }, { repository: null }, { other: 'owner/b' }]) {
      const list = [issue('owner/b', 1, { priority: 1, native_ref }), issue('owner/a', 2, { priority: 4, native_ref })];
      assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ORDER })), ['owner/a#2', 'owner/b#1'], JSON.stringify(native_ref));
    }
  });

  it('prefers native_ref.repository over the prefix of the identifier', async () => {
    const { sortForDispatch } = await eligibility();
    const list = [
      issue('owner/a', 1, { priority: 1, native_ref: { repository: 'owner/b' } }),
      issue('owner/b', 2, { priority: 4, native_ref: { repository: 'owner/a' } }),
    ];
    assert.deepEqual(idsOf(sortForDispatch(list, { repositoryOrder: ORDER })), ['owner/b#2', 'owner/a#1']);
  });
});

describe('issueRepositoryKey (#675)', () => {
  it('returns native_ref.repository, lower-cased, when it is a non-empty string', async () => {
    const { issueRepositoryKey } = await eligibility();
    assert.equal(issueRepositoryKey({ identifier: 'owner/a#1', native_ref: { repository: 'Other/Repo' } }), 'other/repo');
  });

  it('falls back to the identifier part before "#", lower-cased', async () => {
    const { issueRepositoryKey } = await eligibility();
    assert.equal(issueRepositoryKey({ identifier: 'Owner/A#12' }), 'owner/a');
    assert.equal(issueRepositoryKey({ identifier: 'Owner/A#12', native_ref: null }), 'owner/a');
    assert.equal(issueRepositoryKey({ identifier: 'Owner/A#12', native_ref: { repository: '' } }), 'owner/a');
    assert.equal(issueRepositoryKey({ identifier: 'Owner/A#12', native_ref: { repository: 7 } }), 'owner/a');
    assert.equal(issueRepositoryKey({ identifier: 'Owner/A#12', native_ref: {} }), 'owner/a');
  });

  it('uses the part before the last "#" and an empty key for an identifier without "#"', async () => {
    const { issueRepositoryKey } = await eligibility();
    assert.equal(issueRepositoryKey({ identifier: 'a/b#c#5' }), 'a/b#c');
    assert.equal(issueRepositoryKey({ identifier: 'no-hash' }), '');
  });
});

describe('configuredRepositoryOrder (#675)', () => {
  const trackerOf = (repositories: unknown, env: NodeJS.ProcessEnv = {}) =>
    makeWorkflow(
      baseFront(tempDir(), { tracker: { kind: 'github_project', provider: { owner: 'acme', project_number: 1, token: 't', repositories } } }),
      { env },
    ).config.tracker;

  it('lists the configured repositories in .env order, first spelling kept, without duplicates', async () => {
    const { configuredRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(configuredRepositoryOrder(trackerOf('Owner/B, owner/a OWNER/b'), {}), ['Owner/B', 'owner/a']);
    assert.deepEqual(configuredRepositoryOrder(trackerOf(['Owner/B', 'owner/a']), {}), ['Owner/B', 'owner/a']);
  });

  it('reads the list from the environment variable the setting refers to', async () => {
    const { configuredRepositoryOrder } = await repositoryOrder();
    const env = { GITHUB_REPOSITORY: 'Owner/C,owner/a' };
    assert.deepEqual(configuredRepositoryOrder(trackerOf('${GITHUB_REPOSITORY}', env), env), ['Owner/C', 'owner/a']);
  });

  it('is empty when no repository is configured', async () => {
    const { configuredRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(configuredRepositoryOrder(trackerOf(undefined), {}), []);
  });
});

describe('effectiveRepositoryOrder (#675)', () => {
  it('is the configured order without an override', async () => {
    const { effectiveRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(effectiveRepositoryOrder(['owner/a', 'owner/b', 'owner/c'], null), ['owner/a', 'owner/b', 'owner/c']);
    assert.deepEqual(effectiveRepositoryOrder([], null), []);
  });

  it('applies the override', async () => {
    const { effectiveRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(effectiveRepositoryOrder(['owner/a', 'owner/b', 'owner/c'], ['owner/c', 'owner/a', 'owner/b']), ['owner/c', 'owner/a', 'owner/b']);
  });

  it('appends a repository added to .env behind the override, in .env order', async () => {
    const { effectiveRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(effectiveRepositoryOrder(['owner/a', 'owner/b', 'owner/c', 'owner/d'], ['owner/b', 'owner/a']), ['owner/b', 'owner/a', 'owner/c', 'owner/d']);
  });

  it('drops a repository removed from .env without a message', async () => {
    const { effectiveRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(effectiveRepositoryOrder(['owner/a', 'owner/b'], ['owner/x', 'owner/b', 'owner/gone', 'owner/a']), ['owner/b', 'owner/a']);
  });

  it('adds and removes at once, and never lists a repository twice', async () => {
    const { effectiveRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(effectiveRepositoryOrder(['owner/a', 'owner/b', 'owner/c'], ['owner/b', 'owner/b', 'owner/x', 'owner/a', 'owner/b']), ['owner/b', 'owner/a', 'owner/c']);
  });

  it('matches case-insensitively and keeps the spelling of the configured list', async () => {
    const { effectiveRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(effectiveRepositoryOrder(['Owner/A', 'Owner/B'], ['owner/b', 'OWNER/A', 'owner/b']), ['Owner/B', 'Owner/A']);
  });

  it('falls back to the configured order for an override without a configured repository', async () => {
    const { effectiveRepositoryOrder } = await repositoryOrder();
    assert.deepEqual(effectiveRepositoryOrder(['owner/a', 'owner/b'], ['owner/x']), ['owner/a', 'owner/b']);
    assert.deepEqual(effectiveRepositoryOrder(['owner/a', 'owner/b'], []), ['owner/a', 'owner/b']);
  });
});

describe('repositoryOrderJson (#675)', () => {
  it('reports source "env" without an override and ranks from 1', async () => {
    const { repositoryOrderJson } = await repositoryOrder();
    assert.deepEqual(repositoryOrderJson(['owner/a', 'owner/b'], { added: [], removed: [], paused: [], order: null }), {
      source: 'env',
      customized: false,
      repositories: [
        { name: 'owner/a', rank: 1, paused: false, source: 'env' },
        { name: 'owner/b', rank: 2, paused: false, source: 'env' },
      ],
    });
  });

  it('reports source "dashboard" with an override and lists the effective order', async () => {
    const { repositoryOrderJson } = await repositoryOrder();
    assert.deepEqual(repositoryOrderJson(['owner/a', 'owner/b', 'owner/c'], { added: [], removed: [], paused: [], order: ['owner/c', 'owner/gone', 'owner/a'] }), {
      source: 'dashboard',
      customized: true,
      repositories: [
        { name: 'owner/c', rank: 1, paused: false, source: 'env' },
        { name: 'owner/a', rank: 2, paused: false, source: 'env' },
        { name: 'owner/b', rank: 3, paused: false, source: 'env' },
      ],
    });
  });

  it('reports "dashboard" for every override that is not null, also an empty one', async () => {
    const { repositoryOrderJson } = await repositoryOrder();
    const json = repositoryOrderJson(['owner/a', 'owner/b'], { added: [], removed: [], paused: [], order: [] });
    assert.equal(json.source, 'dashboard');
    assert.deepEqual(json.repositories.map((entry) => entry.name), ['owner/a', 'owner/b']);
  });
});

describe('applyRepositoryOrderUpdate (#675)', () => {
  const CONFIGURED = ['owner/a', 'owner/b', 'owner/c'];

  it('accepts every permutation of the configured repositories', async () => {
    const { applyRepositoryOrderUpdate } = await repositoryOrder();
    for (const order of [
      ['owner/a', 'owner/b', 'owner/c'],
      ['owner/c', 'owner/b', 'owner/a'],
      ['owner/b', 'owner/c', 'owner/a'],
    ]) {
      assert.deepEqual(applyRepositoryOrderUpdate({ order }, CONFIGURED), { ok: true, order });
    }
  });

  it('ignores case on both sides and returns the order lower-cased', async () => {
    const { applyRepositoryOrderUpdate } = await repositoryOrder();
    assert.deepEqual(applyRepositoryOrderUpdate({ order: ['OWNER/C', 'Owner/A', 'owner/B'] }, CONFIGURED), { ok: true, order: ['owner/c', 'owner/a', 'owner/b'] });
    assert.deepEqual(applyRepositoryOrderUpdate({ order: ['owner/b', 'owner/a'] }, ['Owner/A', 'OWNER/B']), { ok: true, order: ['owner/b', 'owner/a'] });
  });

  const rejected: Array<[string, unknown]> = [
    ['an unknown repository', { order: ['owner/a', 'owner/b', 'owner/x'] }],
    ['an extra repository', { order: ['owner/a', 'owner/b', 'owner/c', 'owner/d'] }],
    ['a duplicate', { order: ['owner/a', 'owner/b', 'owner/a'] }],
    ['a duplicate in another case', { order: ['owner/a', 'owner/b', 'OWNER/A'] }],
    ['a duplicate that replaces a missing repository', { order: ['owner/a', 'owner/a', 'owner/c'] }],
    ['a missing repository', { order: ['owner/a', 'owner/b'] }],
    ['an empty order', { order: [] }],
    ['no body', undefined],
    ['null', null],
    ['a string body', 'owner/a'],
    ['a number body', 42],
    ['an array body', ['owner/a', 'owner/b', 'owner/c']],
    ['no order field', {}],
    ['an order that is a string', { order: 'owner/a,owner/b,owner/c' }],
    ['an order that is an object', { order: { 0: 'owner/a' } }],
    ['an order with a non-string entry', { order: ['owner/a', 'owner/b', 3] }],
    ['an order with a null entry', { order: ['owner/a', 'owner/b', null] }],
    ['an unknown extra field', { order: ['owner/a', 'owner/b', 'owner/c'], extra: true }],
  ];
  for (const [name, body] of rejected) {
    it(`rejects ${name} with a message`, async () => {
      const { applyRepositoryOrderUpdate } = await repositoryOrder();
      const result = applyRepositoryOrderUpdate(body, CONFIGURED);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(typeof result.message, 'string');
        assert.notEqual(result.message.trim(), '');
      }
    });
  }
});

describe('repositoryOrderOf (#675)', () => {
  it('reads an array of non-empty strings, trimmed and lower-cased', async () => {
    const { repositoryOrderOf } = await repositoryOrder();
    assert.deepEqual(repositoryOrderOf(['Owner/A', '  owner/b  ', 'OWNER/C']), ['owner/a', 'owner/b', 'owner/c']);
  });

  it('drops duplicates, keeping the first, case-insensitive', async () => {
    const { repositoryOrderOf } = await repositoryOrder();
    assert.deepEqual(repositoryOrderOf(['owner/b', 'Owner/A', 'OWNER/B', ' owner/a']), ['owner/b', 'owner/a']);
  });

  it('returns null for anything but an array of non-empty strings', async () => {
    const { repositoryOrderOf } = await repositoryOrder();
    for (const value of [undefined, null, 'owner/a', 5, true, {}, { order: ['owner/a'] }, ['owner/a', 1], ['owner/a', null], ['owner/a', ''], ['owner/a', '   '], [['owner/a']]]) {
      assert.equal(repositoryOrderOf(value), null, JSON.stringify(value));
    }
  });
});

describe('planDispatch with repositoryOrder (#675)', () => {
  function input(overrides: Partial<PlanInput> = {}, agent: Record<string, unknown> = {}): PlanInput {
    return {
      config: makeWorkflow(baseFront(tempDir(), { agent })).config,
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
  const todo = (repo: string, name: string, fields: Partial<Issue> = {}) => makeIssue({ id: name, identifier: `${repo}#${name}`, state: 'Todo', ...fields });
  const retry = (entry: Issue, kind: PlanRetry['kind']): PlanRetry => ({ issue: entry, kind, attempt: 1, dueAt: new Date(NOW.getTime() - 1), due: true, limit: null });
  const startsAndWaits = (plan: ReadonlyArray<{ issueId: string; decision: string }>) => plan.map((item) => `${item.issueId}:${item.decision}`);

  it('gives the only slot to the repository ranked first, not to the older p1 issue of the other one', async () => {
    const { planDispatch } = await dispatchPlan();
    const candidates = [
      todo('owner/b', 'b-old-p1', { priority: 1, created_at: new Date('2020-01-01') }),
      todo('owner/a', 'a-new-p4', { priority: 4, created_at: new Date('2026-09-01') }),
    ];
    const plan = planDispatch(input({ candidates, repositoryOrder: ORDER }, { max_concurrent_agents: 1 }));
    assert.deepEqual(startsAndWaits(plan), ['a-new-p4:start', 'b-old-p1:wait']);
    assert.deepEqual(plan.map((item) => item.position), [1, 2]);
    const swapped = planDispatch(input({ candidates, repositoryOrder: ['owner/b', 'owner/a'] }, { max_concurrent_agents: 1 }));
    assert.deepEqual(startsAndWaits(swapped), ['b-old-p1:start', 'a-new-p4:wait']);
  });

  it('plans by priority and age as before with an empty repositoryOrder', async () => {
    const { planDispatch } = await dispatchPlan();
    const candidates = [todo('owner/a', 'a-p4', { priority: 4 }), todo('owner/b', 'b-p1', { priority: 1 })];
    const plan = planDispatch(input({ candidates, repositoryOrder: [] }, { max_concurrent_agents: 1 }));
    assert.deepEqual(startsAndWaits(plan), ['b-p1:start', 'a-p4:wait']);
  });

  it('keeps a continuation ahead of a new candidate that has the better repository rank', async () => {
    const { planDispatch } = await dispatchPlan();
    const plan = planDispatch(
      input(
        {
          retries: [retry(todo('owner/b', 'b-cont', { priority: 4 }), 'continuation')],
          candidates: [todo('owner/a', 'a-new', { priority: 1 })],
          repositoryOrder: ORDER,
        },
        { max_concurrent_agents: 1 },
      ),
    );
    assert.deepEqual(startsAndWaits(plan), ['b-cont:start', 'a-new:wait']);
  });

  it('keeps a due retry ahead of a new candidate that has the better repository rank', async () => {
    const { planDispatch } = await dispatchPlan();
    const plan = planDispatch(
      input(
        {
          retries: [retry(todo('owner/b', 'b-retry', { priority: 4 }), 'failure')],
          candidates: [todo('owner/a', 'a-new', { priority: 1 })],
          repositoryOrder: ORDER,
        },
        { max_concurrent_agents: 1 },
      ),
    );
    assert.deepEqual(startsAndWaits(plan), ['b-retry:start', 'a-new:wait']);
  });

  it('keeps work in flight ahead even when a repository rank puts the other repository first', async () => {
    const { planDispatch } = await dispatchPlan();
    const plan = planDispatch(
      input(
        {
          retries: [retry(todo('owner/b', 'b-retry'), 'failure'), retry(todo('owner/b', 'b-cont'), 'continuation')],
          candidates: [todo('owner/a', 'a-new-1'), todo('owner/a', 'a-new-2')],
          repositoryOrder: ORDER,
        },
        { max_concurrent_agents: 10 },
      ),
    );
    assert.deepEqual(plan.map((item) => item.issueId), ['b-cont', 'b-retry', 'a-new-1', 'a-new-2']);
  });
});

describe('dryRunPlan with repositoryOrder (#675)', () => {
  const config = () => makeWorkflow(baseFront(tempDir(), { agent: { max_concurrent_agents: 1 } })).config;
  const board = () => [
    makeIssue({ id: 'b1', identifier: 'owner/b#1', state: 'Todo', priority: 1, created_at: new Date('2020-01-01') }),
    makeIssue({ id: 'a2', identifier: 'owner/a#2', state: 'Todo', priority: 4, created_at: new Date('2026-09-01') }),
  ];

  it('plans with the repository order it is given', async () => {
    const { dryRunPlan } = await service();
    const plan = dryRunPlan(board(), config(), {}, new Map(), NOW, new Set(), ORDER);
    assert.deepEqual(plan.map((item) => [item.issueId, item.decision]), [
      ['a2', 'start'],
      ['b1', 'wait'],
    ]);
    const swapped = dryRunPlan(board(), config(), {}, new Map(), NOW, new Set(), ['owner/b', 'owner/a']);
    assert.deepEqual(swapped.map((item) => item.issueId), ['b1', 'a2']);
  });

  it('plans without a rank by default', async () => {
    const { dryRunPlan } = await service();
    const plan = dryRunPlan(board(), config(), {}, new Map(), NOW);
    assert.deepEqual(plan.map((item) => item.issueId), ['b1', 'a2']);
  });
});
