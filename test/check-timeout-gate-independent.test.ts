import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { StartSessionParams } from '../src/agent/types.ts';
import { Logger } from '../src/log.ts';
import { CHECK_TIMEOUT_BASE_DELAY_MS } from '../src/orchestrator/check-backoff.ts';
import { CONTINUATION_DELAY_MS } from '../src/orchestrator/eligibility.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { ToolResult } from '../src/tracker/types.ts';
import { workspaceKey } from '../src/workspace/manager.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, callTool, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

/**
 * Independent tests of #706, group "when does a repeated entry-check timeout pause the issue": the real orchestrator,
 * worker, transition guard and entry-check scripts on git workspaces, driven by scripted sessions.
 */

const ISSUE = '1';
const BOARD = ['Backlog', 'Ready', 'In progress', 'Agent review', 'Blocked', 'In review', 'Done'];
/** Fast checks (pass, busy) stay far below this limit, slow ones sleep far longer. */
const TIMEOUT_MS = 2_500;
const RETRY_DELAYS = [CONTINUATION_DELAY_MS, ...[1, 2, 4, 6].map((factor) => factor * CHECK_TIMEOUT_BASE_DELAY_MS)];

const INIT_REPO = 'git init -q && git config user.name t && git config user.email t@t && git commit -q --allow-empty -m init';

type Mode = 'slow' | 'busy' | 'pass';

interface Harness {
  orchestrator: Orchestrator;
  tracker: FakeTracker;
  runner: FakeRunner;
  timers: ManualTimers;
  clock: ManualClock;
  /** Directory outside the workspace: check scripts, their mode and their run logs (the git tree stays clean). */
  dir: string;
  workspace: string;
  /** Errors thrown inside a session script (they would otherwise only fail the turn). */
  errors: unknown[];
}

/** One turn of a session: what the agent does. */
type Step = (agent: Agent) => Promise<void>;

interface Agent {
  params: StartSessionParams;
  /** Runs the hand-off with the check in `mode` and returns the tool result. */
  handOff(mode: Mode): Promise<ToolResult>;
  /** A new commit in the issue workspace. */
  commit(): void;
}

interface Options {
  /** The developer hands off with report_result instead of set_status. */
  result?: boolean;
  maxTurns?: number;
  /** `checks` section; receives the harness directory. Default: one script for "Agent review". */
  checks?: (dir: string) => Record<string, unknown>;
  afterCreate?: (dir: string) => string;
  results: ToolResult[];
}

/** Writes a check script that logs each run to `<name>.log` and behaves as `<name>.mode` says (default: pass). */
function script(dir: string, name: string): string {
  const file = path.join(dir, `${name}.sh`);
  fs.writeFileSync(
    file,
    [
      `echo run >> '${path.join(dir, `${name}.log`)}'`,
      `case "$(cat '${path.join(dir, `${name}.mode`)}' 2>/dev/null)" in`,
      '  slow) sleep 60 ;;',
      "  busy) echo 'another run holds the lock'; exit 75 ;;",
      'esac',
      'exit 0',
      '',
    ].join('\n'),
  );
  return `bash '${file}'`;
}

const setMode = (h: { dir: string }, name: string, mode: Mode) => fs.writeFileSync(path.join(h.dir, `${name}.mode`), mode);

/** How often the check `name` really ran. */
function runs(h: Harness, name = 'check'): number {
  const log = path.join(h.dir, `${name}.log`);
  return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0;
}

function harness(steps: Step[], options: Options): Harness {
  const dir = tempDir('symphony-ctg-');
  const root = tempDir('symphony-ctg-ws-');
  const tracker = new FakeTracker([makeIssue({ id: ISSUE, state: 'In progress', native_ref: { status_updated_at: '2026-01-01T00:00:00.000Z' } })]);
  tracker.statusOptions = async () => BOARD;
  tracker.repositoryLabels.add('needs-human');
  tracker.commentOnIssue = async (issue, body) => {
    await tracker.postComment(issue, body);
  };
  const front = baseFront(root, {
    tracker: {
      kind: 'github_project',
      provider: { owner: 'acme', project_number: 1, token: 'test-token' },
      active_states: ['Ready', 'In progress', 'Agent review'],
      terminal_states: ['Done'],
    },
    agent: { max_turns: options.maxTurns ?? 1, max_continuations: 20 },
    roles: {
      developer: {
        states: ['Ready', 'In progress'],
        may_move_to: ['In progress', 'Agent review', 'Blocked'],
        ...(options.result ? { result: 'implementation', on_result: { done: 'Agent review', blocked: 'Blocked' } } : {}),
      },
      reviewer: { states: ['Agent review'], may_move_to: ['In review', 'In progress', 'Blocked'] },
    },
    checks: options.checks?.(dir) ?? { timeout_ms: TIMEOUT_MS, on_enter: { 'Agent review': script(dir, 'check') } },
    hooks: { after_create: options.afterCreate?.(dir) ?? INIT_REPO },
  });
  const workspace = path.join(root, workspaceKey(tracker.issues.get(ISSUE)!.identifier));
  const errors: unknown[] = [];
  const planned = [...steps];
  const runner = new FakeRunner(async (turn, params) => {
    const step = planned.shift();
    const agent: Agent = {
      params,
      handOff: async (mode) => {
        setMode({ dir }, 'check', mode);
        const result = options.result
          ? await callTool(params, 'report_result', { verdict: 'done', summary: 'Implemented.' })
          : await callTool(params, 'set_status', { status: 'Agent review' });
        options.results.push(result);
        return result;
      },
      commit: () => void execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'more work'], { cwd: params.cwd, stdio: 'ignore' }),
    };
    try {
      await step?.(agent);
    } catch (error) {
      errors.push(error);
    }
    return { ok: true, turnId: String(turn), resultText: 'done' };
  });
  const timers = new ManualTimers();
  const clock = new ManualClock();
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(front)),
    runner,
    logger: Logger.silent(),
    env: {},
    logDir: null,
    clock,
    timers,
    createAdapter: () => tracker,
  });
  return { orchestrator, tracker, runner, timers, clock, dir, workspace, errors };
}

const counts = (h: Harness) => h.orchestrator.snapshot().counts;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls the board and waits until the first session ended. */
async function firstSession(h: Harness): Promise<void> {
  await h.orchestrator.tickNow();
  await until(() => h.runner.sessions.length >= 1 && counts(h).running === 0, 40_000, 'the first session to end');
  assert.deepEqual(h.errors, []);
}

/** Fires the pending continuation and waits until the session it started ended. */
async function nextSession(h: Harness): Promise<void> {
  const before = h.runner.sessions.length;
  await until(
    () => h.orchestrator.snapshot().retrying.length > 0,
    5_000,
    `a continuation after session ${before} (paused: ${counts(h).paused}, claimed: ${counts(h).claimed})`,
  );
  h.clock.advance(31 * 60_000);
  for (const delay of RETRY_DELAYS) h.timers.fire(delay);
  await until(() => h.runner.sessions.length > before && counts(h).running === 0, 40_000, `session ${before + 1}`);
  assert.deepEqual(h.errors, []);
}

/** Lets hours pass: every pending timer fires and the board is polled, several times. */
async function passTime(h: Harness): Promise<void> {
  for (let i = 0; i < 4; i++) {
    h.clock.advance(3_600_000);
    for (const delay of new Set(h.timers.delays())) h.timers.fire(delay);
    await h.orchestrator.tickNow();
    await sleep(150);
    await until(() => counts(h).running === 0, 40_000, 'no session running');
  }
}

function denial(result: ToolResult | undefined): { category: string; message: string } {
  assert.ok(result !== undefined && !result.ok, `expected a denied hand-off, got ${JSON.stringify(result)}`);
  return result.error;
}

/** A first timeout: the agent may call once more. */
function assertFirstTimeout(result: ToolResult | undefined): void {
  const error = denial(result);
  assert.equal(error.category, 'check_timeout');
  assert.match(error.message, /again once/);
  assert.doesNotMatch(error.message, /timed out again|timed out twice/);
}

/** The timeout that reaches the limit: end the turn, do not call again. */
function assertLimitReached(result: ToolResult | undefined, tool: string): void {
  const error = denial(result);
  assert.equal(error.category, 'check_timeout');
  assert.match(error.message, /timed out again/);
  assert.match(error.message, new RegExp(`do not call ${tool} again`));
}

function assertPaused(h: Harness): void {
  assert.equal(counts(h).paused, 1, 'the issue is paused');
  assert.equal(h.orchestrator.snapshot().paused[0]?.source, 'check_timeout');
}

function assertNotPaused(h: Harness): void {
  assert.equal(counts(h).paused, 0, 'the issue is not paused');
}

/** After the pause: hours pass, and neither a session nor a check run is added. */
async function assertStaysStopped(h: Harness, expected: { sessions: number; runs: number }, name = 'check'): Promise<void> {
  await passTime(h);
  assert.equal(h.runner.sessions.length, expected.sessions, 'no further session');
  assert.equal(runs(h, name), expected.runs, 'no further check run');
  assertPaused(h);
}

describe('#706: the second check_timeout in a row on the same HEAD', { concurrency: 4 }, () => {
  it('report_result: the third call in the same session is refused without running the check, and no session follows', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => {
          await agent.handOff('slow');
          await agent.handOff('slow');
          await agent.handOff('slow');
        },
      ],
      { result: true, results },
    );
    await firstSession(h);

    assert.equal(runs(h), 2, 'no third check run');
    assertPaused(h);
    assertFirstTimeout(results[0]);
    assertLimitReached(results[1], 'report_result');
    assert.equal(denial(results[2]).category, 'check_timeout');
    assert.match(denial(results[2]).message, /already timed out twice on this commit/);
    await assertStaysStopped(h, { sessions: 1, runs: 2 });
  });

  it('timeouts in two different sessions add up: no third session and no third run', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => void (await agent.handOff('slow')),
        async (agent) => {
          await agent.handOff('slow');
          await agent.handOff('slow');
        },
      ],
      { result: true, results },
    );
    await firstSession(h);
    assertNotPaused(h);
    await nextSession(h);

    assert.equal(runs(h), 2, 'no third check run');
    assertPaused(h);
    assertFirstTimeout(results[0]);
    assertLimitReached(results[1], 'report_result');
    assert.match(denial(results[2]).message, /already timed out twice on this commit/);
    await assertStaysStopped(h, { sessions: 2, runs: 2 });
  });
});

describe('#706: a timeout on a new HEAD or after a passed check starts at 1', { concurrency: 4 }, () => {
  it('a new commit between two timeouts: one further run is allowed, then the second on the new HEAD pauses', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => void (await agent.handOff('slow')),
        async (agent) => {
          agent.commit();
          await agent.handOff('slow');
        },
        async (agent) => void (await agent.handOff('slow')),
      ],
      { result: true, results },
    );
    await firstSession(h);
    await nextSession(h);
    assertFirstTimeout(results[1]);
    assertNotPaused(h);
    await nextSession(h);

    assert.equal(runs(h), 3);
    assertPaused(h);
    assertLimitReached(results[2], 'report_result');
    await assertStaysStopped(h, { sessions: 3, runs: 3 });
  });

  it('a new commit within one session starts at 1 as well', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => {
          await agent.handOff('slow');
          agent.commit();
          await agent.handOff('slow');
          await agent.handOff('slow');
          await agent.handOff('slow');
        },
      ],
      { results },
    );
    await firstSession(h);

    assert.equal(runs(h), 3, 'one run on the old HEAD, two on the new one');
    assertPaused(h);
    assertFirstTimeout(results[0]);
    assertFirstTimeout(results[1]);
    assertLimitReached(results[2], 'set_status');
    assert.match(denial(results[3]).message, /already timed out twice on this commit/);
  });

  it('a passed gate between two timeouts on the same HEAD and column: the next timeout counts as the first', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => {
          await agent.handOff('slow');
          // An untracked file keeps the pass out of the check cache, so the later runs really run.
          fs.writeFileSync(path.join(agent.params.cwd, 'untracked'), 'x');
          await agent.handOff('pass');
        },
        // The reviewer sends it back (no entry check for "In progress"): same HEAD, same column as before.
        async (agent) => void (await callTool(agent.params, 'set_status', { status: 'In progress' })),
        async (agent) => void (await agent.handOff('slow')),
        async (agent) => void (await agent.handOff('slow')),
      ],
      { results },
    );
    await firstSession(h);
    assert.ok(results[1]?.ok, `the passed gate moves the issue: ${JSON.stringify(results[1])}`);
    await nextSession(h);
    assert.equal(h.tracker.issues.get(ISSUE)?.state, 'In progress');
    await nextSession(h);
    assertFirstTimeout(results[2]);
    assertNotPaused(h);
    await nextSession(h);

    assert.equal(runs(h), 4);
    assertPaused(h);
    assertLimitReached(results[3], 'set_status');
    await assertStaysStopped(h, { sessions: 4, runs: 4 });
  });

  it('a passed gate whose move fails leaves the column as it was, and the next timeout is still the first one', async () => {
    const results: ToolResult[] = [];
    const slow: ToolResult[] = [];
    let pausedAfterFirstNewTimeout: number | null = null;
    let passedRuns = 0;
    const h: Harness = harness(
      [
        async (agent) => {
          slow.push(await agent.handOff('slow'));
          fs.writeFileSync(path.join(agent.params.cwd, 'untracked'), 'x');
          const setStatus = h.tracker.setStatus.bind(h.tracker);
          h.tracker.setStatus = async () => {
            throw new Error('the board is unavailable');
          };
          // The check passes, the move itself fails; the tool may answer with an error or throw.
          await agent.handOff('pass').catch(() => undefined);
          h.tracker.setStatus = setStatus;
          passedRuns = runs(h);
          slow.push(await agent.handOff('slow'));
          pausedAfterFirstNewTimeout = counts(h).paused;
          slow.push(await agent.handOff('slow'));
        },
      ],
      { results },
    );
    await firstSession(h);

    assert.equal(passedRuns, 2, 'the passing check really ran');
    assert.equal(runs(h), 4);
    assertPaused(h);
    assertFirstTimeout(slow[1]);
    assert.equal(pausedAfterFirstNewTimeout, 0);
    assertLimitReached(slow[2], 'set_status');
  });

  it('a timeout in another column counts as the first one', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => void (await agent.handOff('slow')),
        async (agent) => void (await agent.handOff('slow')),
        async (agent) => void (await agent.handOff('slow')),
      ],
      { results },
    );
    await firstSession(h);
    h.tracker.set(ISSUE, { state: 'Ready' });
    await nextSession(h);
    assertFirstTimeout(results[1]);
    assertNotPaused(h);
    await nextSession(h);

    assertPaused(h);
    assertLimitReached(results[2], 'set_status');
  });
});

describe('#706: exit 75 (busy)', { concurrency: 4 }, () => {
  it('never pauses the issue, however often it happens (guard case: also holds without the change)', async () => {
    const results: ToolResult[] = [];
    const busy: Step = async (agent) => {
      await agent.handOff('busy');
      await agent.handOff('busy');
    };
    const h = harness([busy, busy, busy], { result: true, results });
    await firstSession(h);
    await nextSession(h);
    await nextSession(h);

    assert.equal(runs(h), 6, 'every call ran the check');
    for (const result of results) assert.match(denial(result).message, /did not run: another run held its lock/);
    assertNotPaused(h);
    assert.equal(h.orchestrator.snapshot().retrying.length, 1, 'the issue is continued');
  });

  it('busy runs before the first timeout do not count', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => {
          await agent.handOff('busy');
          await agent.handOff('busy');
          await agent.handOff('busy');
        },
        async (agent) => void (await agent.handOff('slow')),
        async (agent) => void (await agent.handOff('slow')),
      ],
      { result: true, results },
    );
    await firstSession(h);
    assertNotPaused(h);
    await nextSession(h);
    assertFirstTimeout(results[3]);
    assertNotPaused(h);
    await nextSession(h);

    assert.equal(runs(h), 5);
    assertPaused(h);
    assertLimitReached(results[4], 'report_result');
    await assertStaysStopped(h, { sessions: 3, runs: 5 });
  });

  it('between two timeouts it neither counts nor resets: the next timeout is the second', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => void (await agent.handOff('slow')),
        async (agent) => void (await agent.handOff('busy')),
        async (agent) => void (await agent.handOff('slow')),
      ],
      { result: true, results },
    );
    await firstSession(h);
    await nextSession(h);
    assert.match(denial(results[1]).message, /did not run: another run held its lock/);
    assert.doesNotMatch(denial(results[1]).message, /timed out again|timed out twice/);
    assertNotPaused(h);
    await nextSession(h);

    assert.equal(runs(h), 3, 'busy did not count: the third run still ran');
    assertPaused(h);
    assertLimitReached(results[2], 'report_result');
    await assertStaysStopped(h, { sessions: 3, runs: 3 });
  });

  it('within one session: timeout, busy, timeout pauses, and a fourth call runs nothing', async () => {
    const results: ToolResult[] = [];
    const h = harness(
      [
        async (agent) => {
          await agent.handOff('slow');
          await agent.handOff('busy');
          await agent.handOff('slow');
          await agent.handOff('pass');
        },
      ],
      { results },
    );
    await firstSession(h);

    assert.equal(runs(h), 3);
    assertPaused(h);
    assertLimitReached(results[2], 'set_status');
    assert.match(denial(results[3]).message, /already timed out twice on this commit/);
  });
});

describe('#706: the merge commit of checks.integrate_base', { concurrency: 4 }, () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

  /** An origin whose `main` moves whenever `land` is called; the workspace is a clone on the issue branch. */
  function setup(steps: (land: () => void) => Step[], results: ToolResult[]) {
    const repos = tempDir('symphony-ctg-origin-');
    const origin = path.join(repos, 'origin.git');
    const seed = path.join(repos, 'seed');
    fs.mkdirSync(seed);
    git(repos, 'init', '-q', '--bare', '-b', 'main', origin);
    git(seed, 'init', '-q', '-b', 'main');
    git(seed, 'commit', '-q', '--allow-empty', '-m', 'one');
    git(seed, 'remote', 'add', 'origin', origin);
    git(seed, 'push', '-q', 'origin', 'main');
    let landed = 0;
    const land = () => {
      landed++;
      fs.writeFileSync(path.join(seed, `base-${landed}.txt`), 'x');
      git(seed, 'add', '.');
      git(seed, 'commit', '-qm', `base ${landed}`);
      git(seed, 'push', '-q', 'origin', 'main');
    };
    return harness(steps(land), {
      results,
      checks: (dir) => ({ timeout_ms: TIMEOUT_MS, integrate_base: ['Agent review'], on_enter: { 'Agent review': script(dir, 'check') } }),
      afterCreate: () =>
        `git clone -q '${origin}' . && git config user.name t && git config user.email t@t && git switch -q -c symphony/issue-1 && git push -q -u origin symphony/issue-1`,
    });
  }

  const merges = (h: Harness) => Number(git(h.workspace, 'rev-list', '--merges', '--count', 'HEAD'));

  it('is no new HEAD: two timeouts with a merge before each pause, and a moved base allows no third run', async () => {
    const results: ToolResult[] = [];
    const h = setup(
      (land) => [
        async (agent) => {
          land();
          await agent.handOff('slow');
        },
        async (agent) => {
          land();
          await agent.handOff('slow');
          land();
          await agent.handOff('slow');
        },
      ],
      results,
    );
    await firstSession(h);
    assert.equal(merges(h), 1, 'Symphony merged the base before the first check run');
    await nextSession(h);

    assert.ok(merges(h) >= 2, 'Symphony merged the base again before the second check run');
    assert.equal(runs(h), 2, 'the merge commit allowed no third run');
    assertPaused(h);
    assertLimitReached(results[1], 'set_status');
    assert.match(denial(results[2]).message, /already timed out twice on this commit/);
    await assertStaysStopped(h, { sessions: 2, runs: 2 });
  });

  it('a merge before only the second run does not reset the count either', async () => {
    const results: ToolResult[] = [];
    const h = setup(
      (land) => [
        async (agent) => {
          await agent.handOff('slow');
          land();
          await agent.handOff('slow');
        },
      ],
      results,
    );
    await firstSession(h);

    assert.equal(merges(h), 1);
    assert.equal(runs(h), 2);
    assertPaused(h);
    assertLimitReached(results[1], 'set_status');
    await assertStaysStopped(h, { sessions: 1, runs: 2 });
  });
});

describe('#706: a gate with several checks, the first passes and the second times out twice', { concurrency: 4 }, () => {
  const gate = (lint: (dir: string) => string) => (dir: string) => ({
    timeout_ms: TIMEOUT_MS,
    on_enter: {
      'Agent review': [
        { name: 'lint', command: lint(dir) },
        { name: 'tests', command: script(dir, 'check') },
      ],
    },
  });

  for (const [label, lint] of [
    ['the passed check is reused from the cache', (dir: string) => script(dir, 'lint')],
    // The untracked file keeps the tree dirty, so lint really runs and passes again before the second timeout.
    ['the passed check runs again', (dir: string) => `touch untracked; ${script(dir, 'lint')}`],
  ] as const) {
    it(`pauses when ${label}`, async () => {
      const results: ToolResult[] = [];
      const h = harness(
        [
          async (agent) => void (await agent.handOff('slow')),
          async (agent) => {
            await agent.handOff('slow');
            await agent.handOff('slow');
          },
        ],
        { result: true, results, checks: gate(lint) },
      );
      await firstSession(h);
      await nextSession(h);

      assert.ok(runs(h, 'lint') >= 1, 'the first check ran and passed');
      assert.equal(runs(h), 2, 'the second check ran twice only');
      assertPaused(h);
      assertFirstTimeout(results[0]);
      assertLimitReached(results[1], 'report_result');
      assert.match(denial(results[2]).message, /already timed out twice on this commit/);
      await assertStaysStopped(h, { sessions: 2, runs: 2 });
    });
  }
});

describe('#706: roles without `result` (hand-off by set_status)', { concurrency: 4 }, () => {
  it('pauses after the second timeout across continuation turns of one session and starts no third run', async () => {
    const results: ToolResult[] = [];
    const call: Step = async (agent) => void (await agent.handOff('slow'));
    const h = harness([call, call, call, call], { maxTurns: 4, results });
    await firstSession(h);

    assert.equal(runs(h), 2, 'no third check run, also not in the same session');
    assertPaused(h);
    assertFirstTimeout(results[0]);
    assertLimitReached(results[1], 'set_status');
    assert.equal(h.tracker.issues.get(ISSUE)?.state, 'In progress');
    assert.deepEqual(h.tracker.statusCalls, []);
    await assertStaysStopped(h, { sessions: 1, runs: 2 });
  });

  it('pauses after timeouts in two sessions and starts no third session', async () => {
    const results: ToolResult[] = [];
    const call: Step = async (agent) => void (await agent.handOff('slow'));
    const h = harness([call, call, call], { results });
    await firstSession(h);
    assertNotPaused(h);
    await nextSession(h);

    assertPaused(h);
    assertLimitReached(results[1], 'set_status');
    await assertStaysStopped(h, { sessions: 2, runs: 2 });
  });
});
