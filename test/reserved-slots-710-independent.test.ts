import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { Logger } from '../src/log.ts';
import { planDispatch, type PlanInput, type PlanItem } from '../src/orchestrator/dispatch-plan.ts';
import { effectiveAgentLimits, limitsJson, NO_LIMIT_OVERRIDE, withAgentLimits, type AgentLimitOverride } from '../src/orchestrator/limits.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import type { Issue } from '../src/tracker/types.ts';
import { resolveConfig, type ServiceConfig } from '../src/workflow/config.ts';
import { loadWorkflowFile } from '../src/workflow/loader.ts';
import { roleFor, roleName, type RoleConfig } from '../src/workflow/roles.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, renderPage, tempDir, until } from './helpers.ts';
import { dashboardState } from './helpers/page-fixtures.ts';

// Independent acceptance tests of #710 (2 agent slots without starved roles), derived from the issue and its added
// criteria. The dispatch plan and the tick are driven with the shipped WORKFLOW.md or with a small one of their own.

const root = path.join(import.meta.dirname, '..');
const shipped = path.join(root, 'WORKFLOW.md');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

async function load(env: NodeJS.ProcessEnv = {}): Promise<ServiceConfig> {
  const { definition } = await loadWorkflowFile(shipped);
  return resolveConfig(definition.config, {
    workflowPath: shipped,
    env: { GITHUB_PROJECT_NUMBER: '1', GITHUB_REPOSITORY: 'acme/app', GITHUB_TOKEN: 't', ...env },
    trackerDefaults,
  });
}

const rolesOf = (config: ServiceConfig): readonly RoleConfig[] => config.roles ?? [];

/** An issue of the shipped workflow that `name` serves, in `command`'s case with its slash command. */
function issueFor(config: ServiceConfig, name: string, id = name, command?: string): Issue {
  const role = rolesOf(config).find((candidate) => candidate.name === name);
  assert.ok(role, `role ${name}`);
  const state = config.tracker.activeStates.find((column) => role.states.includes(column.toLowerCase()));
  assert.ok(state, `column of ${name}`);
  const slash = command ?? role.commands?.[0];
  const issue = makeIssue({ id, state, description: slash === undefined ? 'work' : `/${slash}\nwork` });
  assert.equal(roleName(roleFor(issue, config.roles)), name, `the issue ${id} is one of ${name}`);
  return issue;
}

const running = (config: ServiceConfig, ...names: string[]) => names.map((name) => ({ state: issueFor(config, name).state, role: name }));

function plan(config: ServiceConfig, overrides: Partial<PlanInput>): PlanItem[] {
  return planDispatch({
    config,
    now: new Date('2026-12-29T12:00:00Z'),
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
  });
}

const decisions = (items: PlanItem[]) => items.map((item) => [item.issueId, item.decision, item.reason.code]);

const override = (maxConcurrentAgents: number | null, reserved: Record<string, number> = {}): AgentLimitOverride => ({
  ...NO_LIMIT_OVERRIDE,
  maxConcurrentAgents,
  reservedByRole: new Map(Object.entries(reserved)),
});

describe('#710 2 slots with the shipped WORKFLOW.md', () => {
  it('keeps the shipped reservations of developer and reviewer, so the criteria hold without a change to the file', async () => {
    const config = await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' });
    assert.equal(config.agent.maxConcurrentAgents, 2);
    assert.deepEqual([...config.agent.reservedSlotsByRole], [['developer', 1], ['reviewer', 1]]);
  });

  it('starts every role without a reservation on an idle instance, each command of the command roles included', async () => {
    const config = await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' });
    const unreserved = rolesOf(config).filter((role) => !config.agent.reservedSlotsByRole.has(role.name));
    for (const name of ['issue-analyst', 'architect', 'test-engineer', 'docs', 'security-auditor', 'planner', 'auditor']) {
      assert.ok(unreserved.some((role) => role.name === name), name);
    }
    for (const role of unreserved) {
      for (const command of role.commands ?? [undefined]) {
        const issue = issueFor(config, role.name, role.name, command);
        assert.deepEqual(decisions(plan(config, { candidates: [issue] })), [[role.name, 'start', 'ready']], `${role.name} ${command ?? ''}`);
      }
    }
  });

  it('starts an analyst and a developer from one queue and lets the test engineer wait its turn', async () => {
    const config = await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' });
    const candidates = ['issue-analyst', 'test-engineer', 'developer'].map((name, i) => ({ ...issueFor(config, name), priority: i + 1 }));
    assert.deepEqual(decisions(plan(config, { candidates })), [
      ['issue-analyst', 'start', 'ready'],
      ['test-engineer', 'wait', 'reserved_for_role'],
      ['developer', 'start', 'ready'],
    ]);
  });

  for (const winner of ['developer', 'reviewer']) {
    it(`with a running issue analyst gives the second slot to the ${winner}; a test engineer waits with reserved_for_role`, async () => {
      const config = await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' });
      const busy = running(config, 'issue-analyst');
      const [tester] = plan(config, { running: busy, candidates: [issueFor(config, 'test-engineer')] });
      assert.equal(tester?.decision, 'wait');
      assert.equal(tester?.reason.code, 'reserved_for_role');
      assert.match(tester?.reason.text ?? '', /developer.*reviewer/);
      assert.deepEqual(decisions(plan(config, { running: busy, candidates: [issueFor(config, winner)] })), [[winner, 'start', 'ready']]);
      // In one queue too: the test engineer sorts first and still takes no slot.
      const queue = [{ ...issueFor(config, 'test-engineer'), priority: 1 }, { ...issueFor(config, winner), priority: 2 }];
      assert.deepEqual(decisions(plan(config, { running: busy, candidates: queue })), [
        ['test-engineer', 'wait', 'reserved_for_role'],
        [winner, 'start', 'ready'],
      ]);
    });
  }

  for (const busyRole of ['developer', 'reviewer']) {
    it(`with a running ${busyRole} lets every role take the second slot`, async () => {
      const config = await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' });
      for (const role of rolesOf(config)) {
        const issue = issueFor(config, role.name, `second-${role.name}`);
        const [item] = plan(config, { running: running(config, busyRole), candidates: [issue] });
        assert.equal(item?.decision, 'start', `${role.name} next to a ${busyRole}: ${item?.reason.text}`);
      }
    });
  }

  it('starts nothing at a full instance: the second running session leaves no slot', async () => {
    const config = await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' });
    const busy = running(config, 'issue-analyst', 'developer');
    assert.deepEqual(decisions(plan(config, { running: busy, candidates: [issueFor(config, 'reviewer')] })), [['reviewer', 'wait', 'no_free_slot']]);
  });
});

describe('#710 from 3 slots on the shipped defaults behave as before', () => {
  const pool = ['developer', 'reviewer', 'issue-analyst', 'test-engineer', 'planner'];

  /** All multisets of up to `size` running roles. */
  function occupations(size: number, from = 0): string[][] {
    const out: string[][] = [[]];
    if (size === 0) return out;
    for (let i = from; i < pool.length; i++) {
      for (const rest of occupations(size - 1, i)) out.push([pool[i]!, ...rest]);
    }
    return out;
  }

  /** The dispatch rule as it was before #710 (v1.12.0): every unused reservation of the other roles is held. */
  function before(config: ServiceConfig, busy: readonly { state: string; role: string }[], queue: readonly Issue[]) {
    const sessions = [...busy];
    return queue.map((issue) => {
      const role = roleName(roleFor(issue, config.roles));
      const column = config.agent.maxConcurrentAgentsByState.get(issue.state.toLowerCase());
      if (column !== undefined && sessions.filter((s) => s.state === issue.state).length >= column) return [issue.id, 'wait', 'column_limit'];
      const free = config.agent.maxConcurrentAgents - sessions.length;
      if (free <= 0) return [issue.id, 'wait', 'no_free_slot'];
      let held = 0;
      for (const [name, count] of config.agent.reservedSlotsByRole) {
        if (name !== role) held += Math.max(0, count - sessions.filter((s) => s.role === name).length);
      }
      if (free <= held) return [issue.id, 'wait', 'reserved_for_role'];
      sessions.push({ state: issue.state, role });
      return [issue.id, 'start', 'ready'];
    });
  }

  for (const max of [3, 4, 5]) {
    it(`decides like the old rule with ${max} slots, for every occupation and several queue orders`, async () => {
      const config = await load(max === 3 ? {} : { SYMPHONY_MAX_CONCURRENT_AGENTS: String(max) });
      assert.equal(config.agent.maxConcurrentAgents, max);
      for (const occupation of occupations(max)) {
        const busy = running(config, ...occupation);
        for (let shift = 0; shift < pool.length; shift++) {
          const order = [...pool.slice(shift), ...pool.slice(0, shift)];
          const queue = [...order, ...order].map((name, i) => ({
            ...issueFor(config, name, `${name}-${i}`),
            created_at: new Date(Date.UTC(2026, 0, 1, 0, i)),
          }));
          assert.deepEqual(decisions(plan(config, { running: busy, candidates: queue })), before(config, busy, queue), `running ${occupation.join(', ') || 'nothing'}, queue ${order.join(', ')}`);
        }
      }
    });
  }
});

describe('#710 no configuration keeps a role from starting, so no variables are needed', () => {
  const reservedRoles = ['developer', 'reviewer', 'test-engineer'];

  /** Every combination of 0 to `top` reserved slots for the three roles. */
  function reservations(top: number): Record<string, number>[] {
    return reservedRoles.reduce<Record<string, number>[]>(
      (sets, role) => sets.flatMap((set) => Array.from({ length: top + 1 }, (_, count) => ({ ...set, [role]: count }))),
      [{}],
    );
  }

  it('gives every role a slot on an idle instance for limits 1 to 6, and names no slot problem', async () => {
    const base = await load();
    const issues = rolesOf(base).map((role) => issueFor(base, role.name));
    for (let max = 1; max <= 6; max++) {
      for (const reserved of reservations(max + 1)) {
        const dashboard = override(max, reserved);
        const config = withAgentLimits(base, dashboard);
        const label = `${max} slots, ${JSON.stringify(reserved)}`;
        for (const issue of issues) {
          const [item] = plan(config, { candidates: [issue] });
          assert.equal(item?.decision, 'start', `${issue.id} at ${label}: ${item?.reason.text}`);
        }
        assert.deepEqual(limitsJson(base, dashboard).slot_problems, [], label);
      }
    }
  });

  it('keeps one slot open to every role while the running sessions stay within their reservations', async () => {
    const base = await load();
    for (let max = 1; max <= 5; max++) {
      for (const reserved of reservations(max)) {
        const config = withAgentLimits(base, override(max, reserved));
        const active = [...config.agent.reservedSlotsByRole];
        const total = active.reduce((sum, [, count]) => sum + count, 0);
        if (total > max) continue; // ignored reservations: covered by the idle case and by `reservation_problem`
        // Fill the reservations of one role after the other, keeping one slot free. Reviews are limited to 2 per column
        // and test runs to 1 in the shipped file, so the occupation stays inside those limits.
        const busy: string[] = [];
        for (const [role, count] of active) {
          const column = config.agent.maxConcurrentAgentsByState.get(issueFor(base, role).state.toLowerCase()) ?? max;
          for (let i = 0; i < Math.min(count, column) && busy.length < max - 1; i++) busy.push(role);
        }
        for (const role of rolesOf(config)) {
          const issue = issueFor(base, role.name, `next-${role.name}`);
          const [item] = plan(config, { running: running(base, ...busy), candidates: [issue] });
          if (item?.reason.code === 'column_limit') continue;
          assert.equal(item?.decision, 'start', `${role.name} at ${max} slots, ${JSON.stringify(reserved)}, running ${busy.join(', ')}: ${item?.reason.text}`);
        }
      }
    }
  });
});

describe('#710 the dashboard override keeps precedence', () => {
  it('applies the rule to the overridden limit: 2 set over the default 3, and 4 set over 2', async () => {
    const three = withAgentLimits(await load(), override(2));
    assert.equal(three.agent.maxConcurrentAgents, 2);
    assert.equal(plan(three, { candidates: [issueFor(three, 'test-engineer')] })[0]?.decision, 'start');
    assert.equal(plan(three, { running: running(three, 'issue-analyst'), candidates: [issueFor(three, 'test-engineer')] })[0]?.reason.code, 'reserved_for_role');

    const two = withAgentLimits(await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' }), override(4));
    const busy = running(two, 'issue-analyst', 'planner');
    // Both reservations are held again beside two other sessions.
    assert.equal(plan(two, { running: busy, candidates: [issueFor(two, 'test-engineer')] })[0]?.reason.code, 'reserved_for_role');
  });

  it('applies the overridden reservations: 0 frees the second slot, a larger one holds it from the others', async () => {
    const base = await load({ SYMPHONY_MAX_CONCURRENT_AGENTS: '2' });
    const tester = issueFor(base, 'test-engineer');
    const busy = running(base, 'issue-analyst');
    const freed = withAgentLimits(base, override(null, { developer: 0, reviewer: 0 }));
    assert.equal(plan(freed, { running: busy, candidates: [tester] })[0]?.decision, 'start');

    const pinned = withAgentLimits(base, override(null, { developer: 0, reviewer: 0, 'test-engineer': 1 }));
    assert.equal(plan(pinned, { running: busy, candidates: [tester] })[0]?.decision, 'start');
    assert.deepEqual(decisions(plan(pinned, { running: busy, candidates: [issueFor(base, 'developer')] })), [['developer', 'wait', 'reserved_for_role']]);
    assert.deepEqual([...effectiveAgentLimits(base, override(null, { developer: 0, reviewer: 0, 'test-engineer': 1 })).reservedSlotsByRole], [['test-engineer', 1]]);
  });
});

describe('#710 the tick decides as the dispatch plan', () => {
  const columns: Record<string, string> = {
    'issue-analyst': 'Analysis',
    developer: 'In progress',
    reviewer: 'Agent review',
    'test-engineer': 'Testing',
    docs: 'Documentation',
  };
  const names = Object.keys(columns);
  const front = (agent: Record<string, unknown>) => ({
    agent: { max_concurrent_agents: 2, reserved_slots_by_role: { developer: 1, reviewer: 1 }, ...agent },
    tracker: {
      kind: 'github_project',
      provider: { owner: 'acme', project_number: 1, token: 'test-token' },
      active_states: Object.values(columns),
      terminal_states: ['Done'],
    },
    roles: Object.fromEntries(names.map((name) => [name, { states: [columns[name]], ...(name === 'developer' ? {} : { read_only: true }) }])),
  });
  const issue = (name: string, priority = 1) => makeIssue({ id: name, state: columns[name]!, priority });
  const hanging = () =>
    new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

  function setup(agent: Record<string, unknown>, issues: Issue[]) {
    const definition = baseFront(tempDir(), front(agent));
    const tracker = new FakeTracker(issues);
    const runner = hanging();
    const orchestrator = new Orchestrator({
      workflow: new StaticWorkflow(makeWorkflow(definition)),
      runner,
      logger: Logger.silent(),
      env: {},
      logDir: null,
      clock: new ManualClock(),
      timers: new ManualTimers(),
      createAdapter: () => tracker,
    });
    const started = () => orchestrator.snapshot().running.map((row) => row.issue_id).sort();
    const reasonOf = (id: string) => orchestrator.snapshot().queue.find((item) => item.issue_id === id)?.reason?.code;
    return { orchestrator, tracker, runner, started, reasonOf, config: makeWorkflow(definition).config };
  }

  it('starts developer next to the running analyst and keeps the test engineer waiting, tick by tick', async () => {
    const s = setup({}, [issue('issue-analyst')]);
    await s.orchestrator.tickNow();
    await until(() => s.runner.sessions.length === 1, 3_000, 'analyst');

    s.tracker.issues.set('test-engineer', issue('test-engineer'));
    await s.orchestrator.tickNow();
    assert.equal(s.runner.sessions.length, 1, 'the second slot is held for developer and reviewer');
    assert.equal(s.reasonOf('test-engineer'), 'reserved_for_role');

    s.tracker.issues.set('developer', issue('developer', 2));
    await s.orchestrator.tickNow();
    await until(() => s.runner.sessions.length === 2, 3_000, 'developer');
    assert.deepEqual(s.started(), ['developer', 'issue-analyst']);
    assert.deepEqual(s.orchestrator.snapshot().limits.slot_problems, []);
    await s.orchestrator.shutdown(1_000);
  });

  for (const max of [1, 2, 3]) {
    it(`starts exactly what the plan starts with ${max} slot(s), for every ordered pick of three roles`, async () => {
      for (const first of names) {
        for (const second of names.filter((name) => name !== first)) {
          for (const third of names.filter((name) => name !== first && name !== second)) {
            const queue = [issue(first, 1), issue(second, 2), issue(third, 3)];
            const s = setup({ max_concurrent_agents: max }, queue);
            const planned = plan(s.config, { candidates: queue });
            const starts = planned.filter((item) => item.decision === 'start').map((item) => item.issueId).sort();
            await s.orchestrator.tickNow();
            await until(() => s.runner.sessions.length >= starts.length, 3_000, `${first}, ${second}, ${third}`);
            await s.orchestrator.tickNow();
            const label = `${max} slots: ${first}, ${second}, ${third}`;
            assert.deepEqual(s.started(), starts, label);
            for (const item of planned.filter((entry) => entry.decision === 'wait')) {
              // With the planned sessions running, the reason may turn into a full instance.
              const code = s.reasonOf(item.issueId);
              assert.ok(code === item.reason.code || (code === 'no_free_slot' && starts.length === max), `${label}: ${item.issueId} waits with ${code}, the plan said ${item.reason.code}`);
            }
            await s.orchestrator.shutdown(1_000);
          }
        }
      }
    });
  }

  it('lets the limit set on the dashboard win over WORKFLOW.md in the tick', async () => {
    const s = setup({ max_concurrent_agents: 3 }, []);
    assert.equal((await s.orchestrator.updateAgentSettings({ max_concurrent_agents: 2 })).ok, true);
    s.tracker.issues.set('issue-analyst', issue('issue-analyst'));
    await s.orchestrator.tickNow();
    await until(() => s.runner.sessions.length === 1, 3_000, 'analyst');
    s.tracker.issues.set('test-engineer', issue('test-engineer'));
    s.tracker.issues.set('docs', issue('docs'));
    await s.orchestrator.tickNow();
    // With 3 slots one of the two would take the open slot beside the two reservations; with 2 it is held.
    assert.equal(s.runner.sessions.length, 1);
    assert.equal(s.reasonOf('docs'), 'reserved_for_role');
    await s.orchestrator.shutdown(1_000);
  });
});

describe('#710 the Tasks page', () => {
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
  };

  async function notes(dashboard: AgentLimitOverride): Promise<string> {
    const config = await load();
    const state = dashboardState({ limits: limitsJson(config, dashboard) });
    const page = renderPage(TASKS_HTML, state, { fetch: () => ({ entries: [] }) });
    await settle();
    page.render(state);
    assert.match(page.$('task-slots').textContent, /developer reserviert/, 'the slot controls rendered');
    return page.$('task-slot-notes').textContent + ' ' + page.$('task-slots').textContent;
  }

  it('does not say that roles start only with more slots, when the reservations take the whole limit', async () => {
    for (const dashboard of [override(2), override(1, { developer: 1, reviewer: 0 }), override(3, { developer: 2, reviewer: 1 })]) {
      assert.doesNotMatch(await notes(dashboard), /Alle Slots reserviert|nur mit mehr Slots/);
    }
  });

  it('still shows the note for a limit of 0', async () => {
    assert.match(await notes(override(0)), /Limit 0: neue Starts pausiert/);
  });
});

describe('#710 configuration and documentation', () => {
  /** A file as running text: comment markers and line breaks folded away. */
  const flat = (file: string) => read(file).replace(/\n[ \t]*#?[ \t]*/g, ' ');

  for (const file of ['WORKFLOW.md', 'docs/environment.md', 'docs/usage.md', 'docs/getting-started.md']) {
    it(`${file} does not claim that the analyst or the test engineer never start with 2 slots, and says what 2 slots do`, () => {
      const text = flat(file);
      assert.doesNotMatch(text, /(analyst|test engineer)[^.]{0,120}\bnever starts?\b/i);
      assert.doesNotMatch(text, /\b2 (agent )?slots\b[^.]{0,120}(never|wait until|no issue|would start)/i);
      assert.doesNotMatch(text, /(needs|allow) (at least )?3 (agent )?slots|no issue ever starts/i);
      assert.match(text, /\b(With 2\b|2 slots)[^.]{0,120}\b(every (role|stage)|enough)/i);
    });
  }

  it('docs/configuration.md describes the max − 1 rule and no starved role', () => {
    const text = flat('docs/configuration.md');
    assert.match(text, /at most `max_concurrent_agents − 1` slots/);
    assert.match(text, /with 2 slots every stage gets its turn/i);
    assert.doesNotMatch(text, /(test engineer never starts\b|without a reservation never start\b|a role never starts\b|stage that never starts|no issue in `Ready` would start|at least 3 agent slots)/i);
  });

  it('.env.example says at SYMPHONY_MAX_CONCURRENT_AGENTS what 2 and 3 slots mean', () => {
    const lines = read('.env.example').split('\n');
    const at = lines.findIndex((line) => line.startsWith('# SYMPHONY_MAX_CONCURRENT_AGENTS='));
    assert.ok(at > 0);
    assert.match(lines[at - 1] ?? '', /2: every role gets a turn; 3\+: developer beside reviewer/);
  });
});
