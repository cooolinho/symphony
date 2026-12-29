import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { runtimeStateFile } from '../src/orchestrator/runtime-state.ts';
import type { ToolResult } from '../src/tracker/types.ts';
import { workspaceKey } from '../src/workspace/manager.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, callTool, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

/**
 * Independent tests of #706, group "restart, lifting the timeout pause, recovery": the real orchestrator, transition
 * guard and entry-check script on git workspaces; scripted sessions. A restart is a second instance on the same board,
 * workspace root and log directory.
 */

const ISSUE = '1';
const IDENTIFIER = 'acme/app#1';
const BOARD = ['Backlog', 'Ready', 'In progress', 'Agent review', 'Blocked', 'In review', 'Done'];
const TIMEOUT_MS = 2_500;
/** CHECK_TIMEOUT_SETTLE_MS and CHECK_TIMEOUT_HEAD_POLL_MS of the public interface. */
const SETTLE_MS = 30_000;
const HEAD_POLL_MS = 60_000;
const INIT_REPO = 'git init -q && git config user.name t && git config user.email t@t && git commit -q --allow-empty -m init';

// ---------------------------------------------------------------------------------------------------------------
// Harness

/** Everything that survives a restart. */
interface World {
  tracker: FakeTracker;
  /** Outside the workspace: check script, its mode and its run logs. */
  dir: string;
  root: string;
  logDir: string;
  clock: ManualClock;
  front: Record<string, unknown>;
  comments: string[];
}

interface WorldOptions {
  maxContinuations?: number;
  /** The developer hands off with report_result. */
  result?: boolean;
  issues?: string[];
}

/** A check that hangs while `mode` says `slow` (the default) and passes otherwise; logs each start and end. */
function checkScript(dir: string): string {
  const file = path.join(dir, 'check.sh');
  fs.writeFileSync(
    file,
    [
      `echo run >> '${path.join(dir, 'check.log')}'`,
      `if [ "$(cat '${path.join(dir, 'mode')}' 2>/dev/null)" != pass ]; then`,
      `  trap 'kill "$sleeper" 2>/dev/null; echo end >> "${path.join(dir, 'check.ended')}"; exit 143' TERM`,
      '  sleep 60 &',
      '  sleeper=$!',
      '  wait "$sleeper"',
      'fi',
      `echo end >> '${path.join(dir, 'check.ended')}'`,
      '',
    ].join('\n'),
  );
  return `bash '${file}'`;
}

function world(options: WorldOptions = {}): World {
  const dir = tempDir('symphony-ctr-');
  const root = tempDir('symphony-ctr-ws-');
  const tracker = new FakeTracker(
    (options.issues ?? [ISSUE]).map((id) =>
      makeIssue({ id, state: 'In progress', updated_at: new Date('2026-01-01T00:00:00Z'), native_ref: { status_updated_at: '2026-01-01T00:00:00.000Z' } }),
    ),
  );
  tracker.statusOptions = async () => BOARD;
  tracker.boardOwner = () => 'board-boss';
  tracker.repositoryLabels.add('needs-human');
  const w: World = { tracker, dir, root, logDir: tempDir('symphony-ctr-log-'), clock: new ManualClock(), front: {}, comments: [] };

  // Like GitHub, a comment and a label change the issue's `updated_at`.
  let boardTime = Date.parse('2026-02-01T00:00:00Z');
  const touch = (id: string) => tracker.set(id, { updated_at: new Date((boardTime += 60_000)) });
  tracker.commentOnIssue = async (issue, body) => {
    await tracker.postComment(issue, body);
    w.comments.push(body);
    touch(issue.id);
  };
  const addLabels = tracker.addLabels.bind(tracker);
  tracker.addLabels = async (issue, names, opts) => {
    const result = await addLabels(issue, names, opts);
    touch(issue.id);
    return result;
  };

  w.front = baseFront(root, {
    tracker: {
      kind: 'github_project',
      provider: { owner: 'acme', project_number: 1, token: 'test-token' },
      active_states: ['Ready', 'In progress', 'Agent review'],
      terminal_states: ['Done'],
    },
    agent: { max_turns: 1, max_continuations: options.maxContinuations ?? 20 },
    roles: {
      developer: {
        states: ['Ready', 'In progress'],
        may_move_to: ['In progress', 'Agent review', 'Blocked'],
        ...(options.result ? { result: 'implementation', on_result: { done: 'Agent review', blocked: 'Blocked' } } : {}),
      },
      reviewer: { states: ['Agent review'], may_move_to: ['In review', 'In progress', 'Blocked'] },
    },
    checks: { timeout_ms: TIMEOUT_MS, on_enter: { 'Agent review': checkScript(dir) } },
    hooks: { after_create: INIT_REPO },
  });
  return w;
}

type Step = (cwd: string, handOff: () => Promise<ToolResult>) => Promise<void>;

/** One hand-off per session: with the slow check, one `check_timeout`. */
const slowOnce: Step = async (_cwd, handOff) => void (await handOff());
const slow = (n: number): Step[] => Array.from({ length: n }, () => slowOnce);

interface Instance {
  orchestrator: Orchestrator;
  runner: FakeRunner;
  timers: ManualTimers;
  logs: string[];
  errors: unknown[];
}

/** One Symphony process on the world. `steps` are the sessions of issue 1 in order; further sessions do nothing. */
function instance(w: World, steps: Step[] = [], front = w.front): Instance {
  const logs: string[] = [];
  const errors: unknown[] = [];
  const planned = [...steps];
  const runner = new FakeRunner(async (turn, params) => {
    const step = params.issue.id === ISSUE ? planned.shift() : undefined;
    try {
      await step?.(params.cwd, () => callTool(params, 'set_status', { status: 'Agent review' }));
    } catch (error) {
      errors.push(error);
    }
    return { ok: true, turnId: String(turn), resultText: 'done' };
  });
  const timers = new ManualTimers();
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(front)),
    runner,
    logger: Logger.create({ sinks: [{ name: 'memory', write: (line) => void logs.push(line) }] }),
    env: {},
    logDir: w.logDir,
    clock: w.clock,
    timers,
    createAdapter: () => w.tracker,
  });
  return { orchestrator, runner, timers, logs, errors };
}

async function restart(w: World, old: Instance, steps: Step[] = [], front = w.front): Promise<Instance> {
  await old.orchestrator.shutdown(1_000);
  return instance(w, steps, front);
}

const counts = (i: Instance) => i.orchestrator.snapshot().counts;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').length : 0);
const runs = (w: World) => lines(path.join(w.dir, 'check.log'));
const ended = (w: World) => lines(path.join(w.dir, 'check.ended'));

const fireAll = (i: Instance) => {
  for (const delay of new Set(i.timers.delays())) i.timers.fire(delay);
};

async function idle(i: Instance): Promise<void> {
  await until(() => counts(i).running === 0, 40_000, 'no session running');
  await sleep(150);
}

/** Lets time pass and fires timers until the instance has started `n` sessions, then waits until the last one ended. */
async function drive(w: World, i: Instance, n: number): Promise<void> {
  for (let round = 0; i.runner.sessions.length < n; round++) {
    assert.ok(round < 40, `session ${n} never started (sessions ${i.runner.sessions.length}, paused ${counts(i).paused}, claimed ${counts(i).claimed})`);
    // The clock only jumps while nothing runs: a running session would otherwise count as stalled on a loaded machine.
    await until(() => counts(i).running === 0, 40_000, 'no session running');
    if (i.runner.sessions.length >= n) break;
    w.clock.advance(31 * 60_000);
    fireAll(i);
    if (i.runner.sessions.length < n) await i.orchestrator.tickNow();
    await sleep(50);
  }
  await idle(i);
  assert.deepEqual(i.errors, []);
}

/** Lets hours pass: every pending timer fires and the board is polled, several times. */
async function passTime(w: World, i: Instance, rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    w.clock.advance(3_600_000);
    fireAll(i);
    await i.orchestrator.tickNow();
    await sleep(120);
    await idle(i);
  }
}

/** Polls the board without firing any pending retry. */
async function polls(w: World, i: Instance, rounds: number, ms: number): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    w.clock.advance(ms);
    await i.orchestrator.tickNow();
    await sleep(120);
  }
}

interface StateJson {
  version: number;
  paused_issues?: Array<Record<string, unknown>>;
  issue_counters?: Array<{ issue_id: string; continuations?: number; check_timeouts?: { attempts: unknown[]; heads: string[] } }>;
}

function stateFile(w: World): string {
  const config = makeWorkflow(w.front).config;
  const file = runtimeStateFile(w.logDir, config.tracker, {});
  assert.ok(file !== null);
  return file;
}

const stored = (w: World): StateJson => JSON.parse(fs.readFileSync(stateFile(w), 'utf8')) as StateJson;
const storedPause = (w: World) => (fs.existsSync(stateFile(w)) ? stored(w).paused_issues?.find((p) => p.issue_id === ISSUE) : undefined);
const storedCounter = (w: World) => (fs.existsSync(stateFile(w)) ? stored(w).issue_counters?.find((c) => c.issue_id === ISSUE) : undefined);
const storedTimeouts = (w: World) => storedCounter(w)?.check_timeouts;

function assertTimeoutPaused(i: Instance, what = 'the issue is paused'): void {
  assert.equal(counts(i).paused, 1, what);
  assert.equal(i.orchestrator.snapshot().paused[0]?.source, 'check_timeout');
}

/** Waits until the comment of the pause is written; the settle window of Symphony's own writes then passes. */
async function noticed(w: World, i: Instance): Promise<void> {
  await until(
    () => {
      if (w.comments.length > 0 && w.tracker.issues.get(ISSUE)!.labels.includes('needs-human')) return true;
      i.timers.fire(0);
      return false;
    },
    5_000,
    'the comment and the label',
  );
  await polls(w, i, 2, SETTLE_MS + 1_000);
}

/** Two sessions with one timeout each: the issue is paused. */
async function pauseByTimeouts(w: World, i: Instance): Promise<void> {
  await drive(w, i, i.runner.sessions.length + 1);
  assert.equal(counts(i).paused, 0, 'one timeout does not pause');
  await drive(w, i, i.runner.sessions.length + 1);
  assertTimeoutPaused(i, 'the second timeout pauses');
  await noticed(w, i);
}

/**
 * The pause was just lifted: a session starts, its timeout counts as the first one, and only the next one pauses.
 */
async function assertCountsFromOne(w: World, i: Instance, sessionsBefore: number, runsBefore: number): Promise<void> {
  await until(
    () => {
      if (i.runner.sessions.length > sessionsBefore) return true;
      i.timers.fire(0);
      return false;
    },
    10_000,
    'a session to start after the pause was lifted',
  );
  await idle(i);
  assert.deepEqual(i.errors, []);
  assert.equal(runs(w), runsBefore + 1, 'the check ran again');
  assert.equal(counts(i).paused, 0, 'the first timeout after lifting does not pause');
  assert.equal(storedTimeouts(w)?.attempts.length, 1, 'counting starts at 1');
  await drive(w, i, sessionsBefore + 2);
  assert.equal(runs(w), runsBefore + 2);
  assertTimeoutPaused(i, 'the second timeout after lifting pauses again');
}

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const workspaceOf = (w: World) => path.join(w.root, workspaceKey(IDENTIFIER));
const commit = (w: World) => void git(workspaceOf(w), 'commit', '-q', '--allow-empty', '-m', 'more work');

// ---------------------------------------------------------------------------------------------------------------
// Criterion: continuation and timeout pauses survive a restart; old state files load

describe('#706: pauses survive a restart', { concurrency: 4 }, () => {
  it('a timeout pause stays after a restart: no session, no check run, no second comment', async () => {
    const w = world();
    const first = instance(w, slow(2));
    await pauseByTimeouts(w, first);
    const before = first.orchestrator.snapshot().paused[0]!;
    assert.equal(storedPause(w)?.source, 'check_timeout', 'the pause is in the state file');

    const second = await restart(w, first, slow(2));
    assertTimeoutPaused(second, 'paused right after the restart');
    await passTime(w, second);
    const third = await restart(w, second, slow(2));
    await passTime(w, third);

    assert.equal(second.runner.sessions.length + third.runner.sessions.length, 0, 'no session after the restarts');
    assert.equal(runs(w), 2, 'no further check run');
    assertTimeoutPaused(third);
    const after = third.orchestrator.snapshot().paused[0] as { check_timeout?: unknown; issue_identifier?: string };
    assert.equal(after.issue_identifier, before.issue_identifier);
    assert.deepEqual(after.check_timeout, (before as { check_timeout?: unknown }).check_timeout);
    assert.equal((after.check_timeout as { count?: number } | undefined)?.count, 2);
    assert.equal(w.comments.length, 1, 'one comment per pause');
  });

  it('a continuation pause stays after a restart (the observed bug), also after a second restart', async () => {
    const w = world({ maxContinuations: 1 });
    const first = instance(w);
    await drive(w, first, 2);
    await passTime(w, first, 2);
    assert.equal(counts(first).paused, 1);
    assert.equal(first.orchestrator.snapshot().paused[0]?.source, 'continuations');

    const second = await restart(w, first);
    assert.equal(counts(second).paused, 1, 'paused right after the restart');
    await passTime(w, second);
    const third = await restart(w, second);
    await passTime(w, third);

    assert.equal(second.runner.sessions.length + third.runner.sessions.length, 0, 'no session after the restarts');
    assert.equal(counts(third).paused, 1);
    assert.equal(third.orchestrator.snapshot().paused[0]?.source, 'continuations');
    assert.equal(third.orchestrator.snapshot().paused[0]?.continuations, 1);
  });

  it('a restored continuation pause is lifted by a board change, and the counter starts over', async () => {
    const w = world({ maxContinuations: 1 });
    const first = instance(w);
    await drive(w, first, 2);
    await passTime(w, first, 2);
    assert.equal(counts(first).paused, 1);

    const second = await restart(w, first);
    await polls(w, second, 2, SETTLE_MS + 1_000);
    assert.equal(counts(second).paused, 1, 'unchanged board: still paused');
    w.tracker.set(ISSUE, { updated_at: new Date('2026-10-04T08:00:00Z') });
    await second.orchestrator.tickNow();
    await drive(w, second, 2);
    await passTime(w, second, 2);

    assert.equal(second.runner.sessions.length, 2, 'the full continuation budget again: two sessions, then paused');
    assert.equal(counts(second).paused, 1);
  });

  it('a restored continuation pause is lifted when agent.max_continuations is raised', async () => {
    const w = world({ maxContinuations: 1 });
    const first = instance(w);
    await drive(w, first, 2);
    await passTime(w, first, 2);
    assert.equal(counts(first).paused, 1);

    const same = await restart(w, first);
    await polls(w, same, 2, SETTLE_MS + 1_000);
    assert.equal(counts(same).paused, 1, 'same limit: still paused');
    assert.equal(same.runner.sessions.length, 0);
    const raised = { ...w.front, agent: { max_turns: 1, max_continuations: 5 } };
    const second = await restart(w, same, [], raised);
    await drive(w, second, 1);
    assert.equal(counts(second).paused, 0);
  });

  /** A state file as written before the change: only operator pauses, without `source`, no `issue_counters`. */
  const oldPause = (id: string) => ({ issue_id: id, issue_identifier: `acme/app#${id}`, issue_url: null, since: '2026-09-01T10:00:00.000Z' });
  const writeState = (w: World, json: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(stateFile(w)), { recursive: true });
    fs.writeFileSync(stateFile(w), JSON.stringify(json));
  };

  it('an old state file loads without error and stays an operator pause (guard: also holds without the change)', async () => {
    const w = world();
    writeState(w, { version: 1, model_holds: [], paused_issues: [oldPause(ISSUE)] });
    const i = instance(w);
    assert.equal(counts(i).paused, 1);
    await i.orchestrator.tickNow();
    w.tracker.set(ISSUE, { updated_at: new Date('2026-10-04T08:00:00Z'), state: 'Ready' });
    await passTime(w, i, 2);

    assert.equal(i.runner.sessions.length, 0);
    assert.equal(i.orchestrator.snapshot().paused[0]?.source, 'operator', 'a board change does not lift it');
    assert.deepEqual(i.logs.filter((line) => /runtime state|level=error/i.test(line)), []);
    assert.equal((await i.orchestrator.resumeIssue(IDENTIFIER)).ok, true);
    await drive(w, i, 1);
    assert.equal(counts(i).paused, 0);
  });

  it('an entry with an unknown source is dropped without a crash; the other pauses load', async () => {
    const w = world({ issues: [ISSUE, '2'] });
    writeState(w, {
      version: 1,
      model_holds: [],
      paused_issues: [{ ...oldPause(ISSUE), source: 'something-newer' }, oldPause('2')],
    });
    const i = instance(w);
    await i.orchestrator.tickNow();
    await until(() => i.runner.sessions.length >= 1, 10_000, 'the issue with the unknown pause to start');
    await idle(i);

    assert.deepEqual([...new Set(i.runner.sessions.map((s) => s.params.issue.id))], [ISSUE]);
    assert.deepEqual(i.orchestrator.snapshot().paused.map((p) => p.issue_identifier), ['acme/app#2']);
  });

  for (const [label, counters] of [
    ['not a list', 'nonsense'],
    ['a list of broken entries', [null, 5, {}, { issue_id: 7 }, { issue_id: ISSUE, issue_identifier: IDENTIFIER, continuations: 'many', check_timeouts: { column: 3, heads: 'x', attempts: {} } }]],
  ] as const) {
    it(`broken issue_counters (${label}) do not crash and count as nothing (guard: also holds without the change)`, async () => {
      const w = world();
      writeState(w, { version: 1, model_holds: [], issue_counters: counters });
      const i = instance(w, slow(1));
      await drive(w, i, 1);

      assert.equal(runs(w), 1);
      assert.equal(counts(i).paused, 0, 'the first real timeout is the first one');
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Criterion: counters of a not yet paused issue survive a restart

describe('#706: counters of a not yet paused issue survive a restart', { concurrency: 4 }, () => {
  it('one timeout before the restart, the second after it pauses', async () => {
    const w = world();
    const first = instance(w, slow(1));
    await drive(w, first, 1);
    assert.equal(counts(first).paused, 0);
    await first.orchestrator.shutdown(1_000);
    assert.equal(storedTimeouts(w)?.attempts.length, 1, 'the timeout counter is in the state file');

    const second = instance(w, slow(2));
    await drive(w, second, 1);
    assert.equal(runs(w), 2);
    assertTimeoutPaused(second, 'the second timeout in total pauses');
    await passTime(w, second);
    assert.equal(runs(w), 2, 'no third check run');
    assert.equal(second.runner.sessions.length, 1);
  });

  it('the timeout counter survives two restarts without a session in between', async () => {
    const w = world();
    const first = instance(w, slow(1));
    await drive(w, first, 1);
    const idleRestart = await restart(w, first);
    const last = await restart(w, idleRestart, slow(2));
    await drive(w, last, 1);

    assert.equal(runs(w), 2);
    assertTimeoutPaused(last);
  });

  it('the continuation counter reaches max_continuations in total, not from zero', async () => {
    const w = world({ maxContinuations: 3 });
    const first = instance(w);
    await drive(w, first, 3);
    assert.equal(counts(first).paused, 0);
    assert.equal(first.orchestrator.issueDetail(IDENTIFIER)?.attempts.continuations, 2);

    const second = await restart(w, first);
    assert.equal(storedCounter(w)?.continuations, 2, 'the continuation counter is in the state file');
    await drive(w, second, 1);
    assert.equal(second.orchestrator.issueDetail(IDENTIFIER)?.attempts.continuations, 2, 'restored, not zero');
    await passTime(w, second, 5);

    assert.equal(counts(second).paused, 1, 'paused');
    assert.equal(second.orchestrator.snapshot().paused[0]?.source, 'continuations');
    assert.equal(second.orchestrator.snapshot().paused[0]?.continuations, 3);
    // The first dispatch after the restart is no continuation; one continuation was left. From zero it would be four.
    assert.equal(second.runner.sessions.length, 2);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Criterion: a changed HEAD of the issue branch lifts the timeout pause, counting starts at 1

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function withPullRequest(w: World): { head: string; reads: number } {
  const pr = { head: SHA_A, reads: 0 };
  w.tracker.branchPullRequest = async () => {
    pr.reads++;
    return { number: 5, url: 'https://github.com/acme/app/pull/5', base: 'main', head_sha: pr.head, checks: { state: 'none', failing: [], pending: [] } };
  };
  return pr;
}

describe('#706: a changed HEAD lifts the timeout pause', { concurrency: 4 }, () => {
  for (const restarted of [false, true]) {
    const when = restarted ? 'after a restart' : 'in the running instance';

    for (const source of ['workspace commit', 'pull request head'] as const) {
      it(`a new ${source} lifts the pause ${when}; counting starts at 1`, async () => {
        const w = world();
        const pr = withPullRequest(w);
        let i = instance(w, slow(restarted ? 2 : 4));
        await pauseByTimeouts(w, i);
        if (restarted) i = await restart(w, i, slow(2));
        const sessions = i.runner.sessions.length;

        // Unchanged heads over many polls keep the pause.
        await polls(w, i, 3, HEAD_POLL_MS + 1_000);
        assertTimeoutPaused(i, 'unchanged heads keep the pause');
        assert.equal(i.runner.sessions.length, sessions);
        assert.equal(runs(w), 2);

        if (source === 'workspace commit') commit(w);
        else pr.head = SHA_B;
        for (let round = 0; round < 4 && counts(i).paused > 0; round++) await polls(w, i, 1, HEAD_POLL_MS + 1_000);
        assert.equal(counts(i).paused, 0, `the new ${source} lifts the pause`);
        assert.equal(storedPause(w), undefined);
        await assertCountsFromOne(w, i, sessions, 2);
      });
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Criterion: Resume, Retry now, Start now and a board change lift the pause and reset the counter

const ACTIONS: Array<[string, (w: World, i: Instance) => Promise<void>]> = [
  ['Resume', async (_w, i) => assert.equal((await i.orchestrator.resumeIssue(IDENTIFIER)).ok, true)],
  ['Retry now', async (_w, i) => assert.equal((await i.orchestrator.restartWorker(IDENTIFIER)).ok, true)],
  ['Start now', async (_w, i) => assert.equal((await i.orchestrator.forceStart(IDENTIFIER)).ok, true)],
  [
    'a column change on the board',
    async (w, i) => {
      w.tracker.set(ISSUE, { state: 'Ready' });
      await i.orchestrator.tickNow();
    },
  ],
  [
    'another change on the board (updated_at)',
    async (w, i) => {
      w.tracker.set(ISSUE, { updated_at: new Date('2026-10-04T08:00:00Z') });
      await i.orchestrator.tickNow();
    },
  ],
];

describe('#706: operator actions and board changes lift the timeout pause and reset the counter', { concurrency: 4 }, () => {
  for (const restarted of [false, true]) {
    for (const [name, act] of ACTIONS) {
      it(`${name}${restarted ? ' after a restart' : ''}`, async () => {
        const w = world();
        let i = instance(w, slow(restarted ? 2 : 4));
        await pauseByTimeouts(w, i);
        if (restarted) i = await restart(w, i, slow(2));
        assertTimeoutPaused(i, 'paused before the action');
        const sessions = i.runner.sessions.length;

        await act(w, i);
        assert.equal(counts(i).paused, 0, 'the pause is lifted');
        assert.equal(storedPause(w), undefined, 'no pause in the state file');
        assert.equal(storedTimeouts(w), undefined, 'no timeout count in the state file');
        await assertCountsFromOne(w, i, sessions, 2);
      });
    }
  }

  it('a board change made while Symphony was down lifts the restored pause on the first polls', async () => {
    const w = world();
    const first = instance(w, slow(2));
    await pauseByTimeouts(w, first);
    await first.orchestrator.shutdown(1_000);
    w.tracker.set(ISSUE, { state: 'Ready' });
    w.clock.advance(3_600_000);
    assert.equal(storedPause(w)?.source, 'check_timeout');

    const second = instance(w, slow(2));
    assertTimeoutPaused(second);
    await second.orchestrator.tickNow();
    assert.equal(counts(second).paused, 0);
    await assertCountsFromOne(w, second, 0, 2);
  });

  it('after Resume the pause does not come back with a restart, and the old count is gone', async () => {
    const w = world();
    const first = instance(w, slow(2));
    await pauseByTimeouts(w, first);
    assert.equal((await first.orchestrator.resumeIssue(IDENTIFIER)).ok, true);
    // Restart before the resumed session runs.
    const second = await restart(w, first, slow(2));
    assert.equal(counts(second).paused, 0, 'not paused after the restart');
    await second.orchestrator.tickNow();
    await assertCountsFromOne(w, second, 0, 2);
  });

  it('Resume of a restored continuation pause resets the counter and it stays lifted', async () => {
    const w = world({ maxContinuations: 1 });
    const first = instance(w);
    await drive(w, first, 2);
    await passTime(w, first, 2);
    assert.equal(counts(first).paused, 1);
    const second = await restart(w, first);
    assert.equal(counts(second).paused, 1);
    assert.equal((await second.orchestrator.resumeIssue(IDENTIFIER)).ok, true);

    const third = await restart(w, second);
    assert.equal(counts(third).paused, 0, 'not paused after the restart');
    await drive(w, third, 2);
    await passTime(w, third, 2);
    assert.equal(third.runner.sessions.length, 2, 'the full continuation budget again');
    assert.equal(counts(third).paused, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Criterion: timeouts during the recovery of an interrupted transition count and pause

/**
 * The developer's result is recorded after a passed check, but the move fails; from then on the check hangs. Symphony
 * completes the hand-off itself by running the entry check again.
 */
async function interrupted(w: World): Promise<Instance> {
  const move = w.tracker.setStatus.bind(w.tracker);
  const reports: ToolResult[] = [];
  const logs: string[] = [];
  const errors: unknown[] = [];
  let session = 0;
  const runner = new FakeRunner(async (turn, params) => {
    if (++session === 1) {
      try {
        fs.writeFileSync(path.join(w.dir, 'mode'), 'pass');
        // An untracked file keeps the passed check out of the check cache.
        fs.writeFileSync(path.join(params.cwd, 'untracked'), 'x');
        w.tracker.setStatus = async () => {
          throw new Error('Resource not accessible by integration');
        };
        reports.push(await callTool(params, 'report_result', { verdict: 'done', summary: 'Implemented.' }));
      } catch (error) {
        errors.push(error);
      } finally {
        w.tracker.setStatus = move;
        fs.writeFileSync(path.join(w.dir, 'mode'), 'slow');
      }
    }
    return { ok: true, turnId: String(turn), resultText: 'done' };
  });
  const timers = new ManualTimers();
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(w.front)),
    runner,
    logger: Logger.create({ sinks: [{ name: 'memory', write: (line) => void logs.push(line) }] }),
    env: {},
    logDir: w.logDir,
    clock: w.clock,
    timers,
    createAdapter: () => w.tracker,
  });
  const i: Instance = { orchestrator, runner, timers, logs, errors };
  await orchestrator.tickNow();
  await until(() => runner.sessions.length === 1 && counts(i).running === 0, 20_000, 'the developer session');
  await sleep(150);
  assert.deepEqual(errors, []);
  assert.equal(reports[0]?.ok, false);
  assert.equal(reports[0]?.ok === false && reports[0].error.category, 'status_failed');
  assert.equal(runs(w), 1, 'the passing check of the hand-off');
  assert.equal(w.tracker.issues.get(ISSUE)?.state, 'In progress');
  return i;
}

/** Fires what is pending until the recovery ran the check for the `n`th time, and waits until it was dealt with. */
async function recovery(w: World, i: Instance, n: number): Promise<void> {
  for (let round = 0; runs(w) < n; round++) {
    assert.ok(round < 40, `check run ${n} never started (paused ${counts(i).paused}, claimed ${counts(i).claimed})`);
    w.clock.advance(31 * 60_000);
    fireAll(i);
    if (runs(w) < n) await i.orchestrator.tickNow();
    await sleep(100);
  }
  await until(() => ended(w) >= n && (counts(i).paused > 0 || i.orchestrator.snapshot().retrying.length === 1), 20_000, `the recovery of check run ${n}`);
  await sleep(400);
  assert.equal(runs(w), n);
}

describe('#706: timeouts while recovering an interrupted transition', { concurrency: 4 }, () => {
  it('the second timeout pauses instead of another attempt', async () => {
    const w = world({ result: true });
    const i = await interrupted(w);
    await recovery(w, i, 2);
    assert.equal(counts(i).paused, 0, 'one timeout does not pause');
    await recovery(w, i, 3);
    assertTimeoutPaused(i, 'the second timeout of the recovery pauses');
    await noticed(w, i);
    await passTime(w, i);

    assert.equal(runs(w), 3, 'no further check run');
    assert.equal(i.runner.sessions.length, 1, 'no further session');
    assert.equal(w.comments.filter((body) => body.includes('@board-boss')).length, 1);
    assert.ok(w.tracker.issues.get(ISSUE)!.labels.includes('needs-human'));
    assertTimeoutPaused(i);

    const second = await restart(w, i, []);
    await passTime(w, second);
    assert.equal(runs(w), 3, 'no check run after a restart');
    assert.equal(second.runner.sessions.length, 0);
    assertTimeoutPaused(second);
  });

  it('a recovery timeout before a restart and one after it add up to the pause', async () => {
    const w = world({ result: true });
    const first = await interrupted(w);
    await recovery(w, first, 2);
    assert.equal(counts(first).paused, 0);
    const second = await restart(w, first);
    assert.equal(storedTimeouts(w)?.attempts.length, 1);
    await recovery(w, second, 3);

    assertTimeoutPaused(second, 'paused after the second recovery timeout');
    await passTime(w, second);
    assert.equal(runs(w), 3);
    assert.equal(second.runner.sessions.length, 0, 'no session instead of the recovery');
  });

  it('after Resume of a pause from the recovery, counting starts at 1 again', async () => {
    const w = world({ result: true });
    const i = await interrupted(w);
    await recovery(w, i, 2);
    await recovery(w, i, 3);
    assertTimeoutPaused(i);
    await noticed(w, i);

    assert.equal((await i.orchestrator.resumeIssue(IDENTIFIER)).ok, true);
    await recovery(w, i, 4);
    assert.equal(counts(i).paused, 0, 'the first timeout after Resume does not pause');
    await recovery(w, i, 5);
    assertTimeoutPaused(i, 'the second one does');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Edge case: the process dies without a shutdown, between the second timeout and the pause

describe('#706: a crash right after the second timeout', () => {
  it('the next process starts no session and pauses the issue, although the first one never shut down', async () => {
    const w = world();
    let die: () => void = () => undefined;
    const crashed = new Promise<void>((resolve) => (die = resolve));
    let handedOff = 0;
    const first = instance(w, [
      async (_cwd, handOff) => {
        await handOff();
        await handOff();
        handedOff = 2;
        await crashed; // the session is still running: nothing was paused yet
      },
    ]);
    await first.orchestrator.tickNow();
    await until(() => handedOff === 2, 40_000, 'two timed out hand-offs');
    assert.equal(runs(w), 2);
    assert.equal(counts(first).paused, 0, 'the session still runs, so the issue is not paused yet');

    const second = instance(w);
    try {
      await second.orchestrator.tickNow();
      await passTime(w, second, 2);
      assert.equal(second.runner.sessions.length, 0, 'no session for the issue');
      assert.equal(runs(w), 2, 'no third check run');
      assertTimeoutPaused(second);
    } finally {
      die();
      await first.orchestrator.shutdown(1_000);
      await second.orchestrator.shutdown(1_000);
    }
  });
});
