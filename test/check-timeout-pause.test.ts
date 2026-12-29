import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { StartSessionParams } from '../src/agent/types.ts';
import { Logger } from '../src/log.ts';
import { CHECK_TIMEOUT_BASE_DELAY_MS } from '../src/orchestrator/check-backoff.ts';
import { CHECK_TIMEOUT_HEAD_POLL_MS, CHECK_TIMEOUT_SETTLE_MS, CHECK_TIMEOUT_SETTLE_TICK_MS } from '../src/orchestrator/check-timeouts.ts';
import { CONTINUATION_DELAY_MS } from '../src/orchestrator/eligibility.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { ToolResult } from '../src/tracker/types.ts';
import { workspaceKey } from '../src/workspace/manager.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, callTool, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Two entry-check timeouts in a row on the same commit pause the issue and notify the operator (#706): the real
// orchestrator, worker, guard and check scripts on an in-memory board; a restart is a second instance on the same logDir.

const ISSUE = '1';
const BOARD = ['Ready', 'In progress', 'Agent review', 'Blocked', 'In review', 'Done'];
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (cwd: string) => {
  git(cwd, 'commit', '-q', '--allow-empty', '-m', 'work');
  return git(cwd, 'rev-parse', 'HEAD');
};

type Mode = 'slow' | 'busy' | 'pass';

/** For scenarios with a check that must finish in time on a loaded machine. */
const ROOMY = { timeout_ms: 1_500 };

interface Options {
  /** What a session does in a turn; default: hand the issue on once in every turn. */
  session?: (context: { turn: number; params: StartSessionParams; handOff: () => Promise<ToolResult> }) => Promise<void>;
  /** The developer has no `result`: it moves the issue with `set_status`. */
  statusOnly?: boolean;
  checks?: Record<string, unknown>;
  agent?: Record<string, unknown>;
  tracker?: FakeTracker;
  root?: string;
  logDir?: string;
}

interface Bench {
  orchestrator: Orchestrator;
  tracker: FakeTracker;
  runner: FakeRunner;
  timers: ManualTimers;
  clock: ManualClock;
  root: string;
  logDir: string;
  logs: string[];
  reports: ToolResult[];
}

/** An issue whose label and comment writes change `updated_at`, like GitHub's do. */
function board(): FakeTracker {
  const tracker = new FakeTracker([
    makeIssue({ id: ISSUE, state: 'In progress', updated_at: new Date('2026-01-01T00:00:00Z'), native_ref: { status_updated_at: '2026-01-01T00:00:00.000Z' } }),
  ]);
  tracker.statusOptions = async () => BOARD;
  tracker.boardOwner = () => 'acme';
  const addLabels = tracker.addLabels.bind(tracker);
  tracker.addLabels = async (issue, names, options) => {
    const result = await addLabels(issue, names, options);
    touchBoard(tracker);
    return result;
  };
  tracker.commentOnIssue = async (issue, body) => {
    await tracker.postComment(issue, body);
    touchBoard(tracker);
  };
  return tracker;
}

function touchBoard(tracker: FakeTracker): void {
  tracker.set(ISSUE, { updated_at: new Date((tracker.issues.get(ISSUE)?.updated_at?.getTime() ?? 0) + 1_000) });
}

/** Logs every run and behaves as `<root>/mode` says; a slow run prints its steps and host load first. */
const script = (root: string, name = 'gate') =>
  `echo ${name} >> ${root}/checks.log; case "$(cat ${root}/mode-${name} 2>/dev/null || cat ${root}/mode)" in ` +
  `slow) printf 'host load at end (1/5/15 min): 9.5 8.25 7.0, 4 CPUs\\nsteps:\\n  lint   3s  ok\\n  tests  29m 12s  timed out (aborted)\\n'; sleep 5;; ` +
  'busy) exit 75;; esac';

function bench(options: Options = {}): Bench {
  const root = options.root ?? tempDir();
  const logDir = options.logDir ?? tempDir();
  const tracker = options.tracker ?? board();
  if (options.root === undefined) fs.writeFileSync(path.join(root, 'mode'), 'slow');
  const reports: ToolResult[] = [];
  const logs: string[] = [];
  const runner = new FakeRunner(async (turn, params) => {
    if (!fs.existsSync(path.join(params.cwd, '.git'))) {
      git(params.cwd, 'init', '-q', '-b', 'symphony/issue-1');
      commit(params.cwd);
    }
    const handOff = async () => {
      const result = options.statusOnly
        ? await callTool(params, 'set_status', { status: 'Agent review' })
        : await callTool(params, 'report_result', { verdict: 'done', summary: 'Implemented.' });
      reports.push(result);
      return result;
    };
    if (options.session !== undefined) await options.session({ turn, params, handOff });
    else await handOff();
    return { ok: true, turnId: String(turn), resultText: 'done' };
  });
  const timers = new ManualTimers();
  const clock = new ManualClock();
  const front = baseFront(root, {
    tracker: {
      kind: 'github_project',
      provider: { owner: 'acme', project_number: 1, token: 'test-token', repositories: 'acme/app' },
      active_states: ['Ready', 'In progress'],
      terminal_states: ['Done'],
    },
    agent: { max_turns: 4, max_continuations: 5, ...options.agent },
    roles: {
      developer: {
        states: ['Ready', 'In progress'],
        may_move_to: ['In progress', 'Agent review', 'Blocked'],
        ...(options.statusOnly ? {} : { result: 'implementation', on_result: { done: 'Agent review', blocked: 'Blocked' } }),
      },
    },
    checks: { timeout_ms: 250, on_enter: { 'Agent review': script(root) }, ...options.checks },
  });
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(front)),
    runner,
    logger: Logger.create({ sinks: [{ name: 'test', write: (line) => void logs.push(line) }] }),
    env: { GITHUB_REPOSITORY: 'acme/app' },
    logDir,
    clock,
    timers,
    createAdapter: () => tracker,
  });
  return { orchestrator, tracker, runner, timers, clock, root, logDir, logs, reports };
}

/** Another instance on the same board, workspaces and runtime state file, after a clean stop of the first. */
async function restart(h: Bench, options: Options = {}): Promise<Bench> {
  await h.orchestrator.shutdown(1_000);
  return bench({ ...options, tracker: h.tracker, root: h.root, logDir: h.logDir });
}

const counts = (h: Bench) => h.orchestrator.snapshot().counts;
const paused = (h: Bench) => h.orchestrator.snapshot().paused[0];
const issue = (h: Bench) => h.tracker.issues.get(ISSUE)!;
const mode = (h: Bench, value: Mode, name?: string) => fs.writeFileSync(path.join(h.root, name === undefined ? 'mode' : `mode-${name}`), value);
const workspace = (h: Bench) => path.join(h.root, workspaceKey(issue(h).identifier));
const checkRuns = (h: Bench) => (fs.existsSync(path.join(h.root, 'checks.log')) ? fs.readFileSync(path.join(h.root, 'checks.log'), 'utf8').trim().split('\n') : []);
const notices = (h: Bench) => (h.tracker.comments.get(ISSUE) ?? []).map((comment) => comment.body).filter((body) => body.includes('Symphony: paused'));
const denial = (result: ToolResult | undefined) => (result?.ok === false ? result.error : null);
const state = (h: Bench) => {
  const file = path.join(h.logDir, 'state', 'acme_app.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
};
/** Timeouts counted for the issue, as the runtime state file has them. */
const counted = (h: Bench): number => state(h).issue_counters?.[0]?.check_timeouts?.attempts.length ?? 0;

const resting = (h: Bench) => counts(h).running === 0 && (counts(h).retrying === 1 || counts(h).claimed === 0 || counts(h).paused === 1);

async function tick(h: Bench): Promise<void> {
  await h.orchestrator.tickNow();
  await until(() => resting(h), 10_000, 'the issue to rest');
}

/** Fires the retry after a timed-out check and waits until its session (or the pause) is over. */
async function next(h: Bench, delayMs: number = CHECK_TIMEOUT_BASE_DELAY_MS): Promise<void> {
  assert.ok(h.timers.delays().includes(delayMs), `a ${delayMs}ms retry is pending (pending: ${h.timers.delays().join(', ')})`);
  const sessions = h.runner.sessions.length;
  h.timers.fire(delayMs);
  await until(() => h.runner.sessions.length > sessions || counts(h).paused === 1, 10_000, 'the retry');
  await until(() => resting(h), 10_000, 'the issue to rest');
}

/** Ticks until the pause wrote its label and comment. */
async function notified(h: Bench): Promise<void> {
  await h.orchestrator.tickNow();
  await until(() => state(h).paused_issues?.[0]?.notified === true, 5_000, 'the comment');
}

/** Two sessions whose check times out on the same commit, and the notice. */
async function pausedBench(options: Options = {}): Promise<Bench> {
  const h = bench(options);
  await tick(h);
  await next(h);
  assert.equal(paused(h)?.source, 'check_timeout');
  await notified(h);
  return h;
}

describe('two entry-check timeouts in a row on the same commit', () => {
  it('pause the issue: no third check run and no further session', async () => {
    const h = bench();
    await tick(h);
    assert.equal(counts(h).paused, 0, 'one timeout does not pause');
    assert.equal(counted(h), 1);
    await next(h);

    assert.equal(paused(h)?.source, 'check_timeout');
    assert.deepEqual(paused(h)?.check_timeout, { count: 2, target: 'Agent review', check: null });
    assert.equal(h.runner.sessions.length, 2);
    assert.equal(checkRuns(h).length, 2);
    assert.equal(counts(h).retrying, 0);
    await notified(h);
    for (const wait of [0, 1_000, CHECK_TIMEOUT_SETTLE_MS + 1_000, CHECK_TIMEOUT_HEAD_POLL_MS, 3_600_000]) {
      h.clock.advance(wait);
      await h.orchestrator.tickNow();
    }
    assert.equal(paused(h)?.source, 'check_timeout', 'own label and comment do not lift the pause');
    assert.equal(h.runner.sessions.length, 2);
    assert.equal(checkRuns(h).length, 2);
    assert.equal(notices(h).length, 1);
    const events = h.orchestrator.issueTimeline(ISSUE)?.events ?? [];
    assert.deepEqual(events.filter((event) => event.event === 'check_timeout_counted').map((event) => event.detail?.count), [1, 2]);
    assert.equal(events.find((event) => event.event === 'issue_paused')?.detail?.source, 'check_timeout');
  });

  it('also inside one session: the third call runs no check, and no further turn follows', async () => {
    const h = bench({
      session: async ({ handOff }) => {
        for (let call = 0; call < 3; call++) await handOff();
      },
    });
    await tick(h);
    assert.equal(paused(h)?.source, 'check_timeout');
    assert.equal(checkRuns(h).length, 2, 'the third call ran no check');
    assert.equal(h.runner.sessions.length, 1);
    assert.equal(h.runner.sessions[0]?.turns.length, 1);
    assert.deepEqual(h.reports.map((report) => denial(report)?.category), ['check_timeout', 'check_timeout', 'check_timeout']);
    assert.match(denial(h.reports[0])?.message ?? '', /Call report_result again once/);
    assert.match(denial(h.reports[1])?.message ?? '', /timed out again[\s\S]*do not call report_result again[\s\S]*Symphony pauses the issue/);
    assert.match(denial(h.reports[2])?.message ?? '', /already timed out twice on this commit/);
  });

  it('pause a role without `result` (set_status) the same way', async () => {
    const h = bench({ statusOnly: true });
    await tick(h);
    // Such a session takes another turn after the first timeout, and none after the second.
    assert.equal(paused(h)?.source, 'check_timeout');
    assert.equal(h.runner.sessions.length, 1);
    assert.equal(h.runner.sessions[0]?.turns.length, 2, 'no further turn after the second timeout');
    assert.equal(checkRuns(h).length, 2);
    await notified(h);
    assert.equal(notices(h).length, 1);
    assert.deepEqual(h.tracker.statusCalls, []);
  });

  it('count for a gate with several checks: the first passes, the second times out twice', async () => {
    const root = tempDir();
    fs.writeFileSync(path.join(root, 'mode'), 'slow');
    fs.writeFileSync(path.join(root, 'mode-lint'), 'pass');
    const h = await pausedBench({
      root,
      checks: { ...ROOMY, on_enter: { 'Agent review': [{ name: 'lint', command: script(root, 'lint') }, { name: 'tests', command: script(root, 'tests') }] } },
    });
    assert.equal(checkRuns(h).filter((name) => name === 'tests').length, 2);
    assert.equal(paused(h)?.check_timeout?.check, 'tests');
    assert.match(notices(h)[0] ?? '', /- Check: `tests`/);
  });

  it('count during the recovery of an interrupted transition: pause instead of another retry', async () => {
    const h = bench({ checks: ROOMY });
    mode(h, 'pass');
    const move = h.tracker.setStatus.bind(h.tracker);
    h.tracker.setStatus = async () => {
      throw new Error('Resource not accessible by integration');
    };
    await tick(h);
    assert.equal(denial(h.reports[0])?.category, 'status_failed');
    h.tracker.setStatus = move;
    const before = checkRuns(h).length;
    mode(h, 'slow');
    h.timers.fire(CONTINUATION_DELAY_MS);
    await until(() => counted(h) === 1 && counts(h).retrying === 1, 10_000, 'the first recovery');
    for (const ms of h.timers.delays().filter((delay) => delay >= 10_000)) h.timers.fire(ms);
    await until(() => counts(h).paused === 1, 10_000, 'the pause after the second recovery');
    assert.equal(paused(h)?.source, 'check_timeout');
    assert.equal(checkRuns(h).length - before, 2, 'the recovery ran the check twice, not a third time');
    assert.equal(h.runner.sessions.length, 1, 'no session of its own');
    await notified(h);
    assert.equal(notices(h).length, 1);
  });
});

describe('the notice of a check_timeout pause (#706)', () => {
  it('sets needs-human and writes one comment with column, check, attempts, load, parallel checks and mention', async () => {
    const h = await pausedBench();
    assert.deepEqual(issue(h).labels, ['needs-human']);
    assert.equal(notices(h).length, 1);
    const body = notices(h)[0] ?? '';
    assert.match(body, /^@acme: /m, 'the board owner by default');
    assert.match(body, /- Column: `In progress`, move to `Agent review`/);
    assert.match(body, /- Check: the check script \(no name\)/);
    assert.ok(body.includes(git(workspace(h), 'rev-parse', 'HEAD')));
    assert.match(body, /\| Attempt \| Ended \| Duration \| Aborted step \| Host load 1\/5\/15 min \| Entry checks at the same time \|/);
    const rows = body.split('\n').filter((line) => /^\| \d/.test(line));
    assert.equal(rows.length, 2);
    for (const row of rows) assert.match(row, /\| \d+s \| `tests \(29m12s, timed out \(aborted\)\)` \| 9\.5 \/ 8\.25 \/ 7 \(4 CPUs\) \| 1 \|$/);
    assert.match(body, /To resume:[\s\S]*Resume[\s\S]*change the issue on the board[\s\S]*push a new commit/);
  });

  it('mentions checks.timeout_mention instead of the board owner', async () => {
    const h = await pausedBench({ checks: { timeout_mention: '@acme/ops' } });
    assert.match(notices(h)[0] ?? '', /^@acme\/ops: /m);
    assert.doesNotMatch(notices(h)[0] ?? '', /@acme:/);
  });

  it('a failing label and a failing comment are logged, and the pause stays', async () => {
    const tracker = board();
    let attempts = 0;
    tracker.addLabels = async () => {
      throw new Error('label refused');
    };
    tracker.commentOnIssue = async () => {
      attempts++;
      throw new Error('comment refused');
    };
    const h = bench({ tracker });
    await tick(h);
    await next(h);
    await h.orchestrator.tickNow();
    await until(() => h.logs.some((line) => line.includes('comment refused')), 5_000, 'the logged failure');
    assert.ok(h.logs.some((line) => line.includes('label refused') && line.includes('acme/app#1')));
    h.clock.advance(CHECK_TIMEOUT_SETTLE_MS + CHECK_TIMEOUT_HEAD_POLL_MS);
    await h.orchestrator.tickNow();
    await h.orchestrator.tickNow();
    assert.equal(paused(h)?.source, 'check_timeout');
    assert.equal(h.runner.sessions.length, 2);
    assert.equal(attempts, 1, 'one attempt per process');
  });

  it('one failing half does not stop the other: the comment is written without the label', async () => {
    const tracker = board();
    tracker.addLabels = async () => {
      throw new Error('label refused');
    };
    const h = await pausedBench({ tracker });
    assert.equal(notices(h).length, 1);
    assert.ok(h.logs.some((line) => line.includes('label refused')));
  });
});

describe('what counts as a timeout in a row (#706)', () => {
  it('a timeout on a new HEAD starts at 1', async () => {
    const h = bench({
      session: async ({ params, handOff }) => {
        commit(params.cwd);
        await handOff();
      },
    });
    await tick(h);
    await next(h);
    assert.equal(counts(h).paused, 0);
    assert.equal(counted(h), 1);
    assert.equal(checkRuns(h).length, 2);
  });

  it('a timeout after a passed check starts at 1', async () => {
    const tracker = board();
    // The check passes but the move fails, so the issue stays in its column.
    tracker.setStatus = async () => {
      throw new Error('GitHub is down');
    };
    const h = bench({
      tracker,
      checks: ROOMY,
      statusOnly: true,
      session: async ({ turn, params, handOff }) => {
        if (turn > 2) return;
        // Uncommitted work: the passed check is not taken from the cache.
        fs.writeFileSync(path.join(params.cwd, 'dirty.txt'), String(turn));
        if (turn === 2) mode(h, 'pass');
        await handOff().catch(() => undefined);
        if (turn !== 2) return;
        mode(h, 'slow');
        await handOff();
      },
    });
    await tick(h);
    assert.equal(checkRuns(h).length, 3);
    assert.equal(counts(h).paused, 0, 'timeout, passed, timeout is no pause');
    assert.equal(counted(h), 1);
  });

  it('exit 75 never pauses, and between two timeouts it neither counts nor resets', async () => {
    const h = bench({ checks: ROOMY });
    mode(h, 'busy');
    await tick(h);
    await next(h);
    assert.equal(counts(h).paused, 0);
    assert.equal(counted(h), 0);
    mode(h, 'slow');
    await next(h, h.timers.delays().find((ms) => ms > CHECK_TIMEOUT_BASE_DELAY_MS));
    assert.equal(counted(h), 1);
    mode(h, 'busy');
    await next(h, h.timers.delays().find((ms) => ms > CHECK_TIMEOUT_BASE_DELAY_MS));
    assert.equal(counts(h).paused, 0);
    assert.equal(counted(h), 1);
    mode(h, 'slow');
    await next(h, h.timers.delays().find((ms) => ms > CHECK_TIMEOUT_BASE_DELAY_MS));
    assert.equal(paused(h)?.source, 'check_timeout');
  });

  it('the merge commit of checks.integrate_base is no new HEAD', async () => {
    const origin = path.join(tempDir(), 'origin.git');
    const seed = tempDir();
    git(seed, 'init', '-q', '--bare', '-b', 'develop', origin);
    git(seed, 'init', '-q', '-b', 'develop');
    commit(seed);
    git(seed, 'remote', 'add', 'origin', origin);
    git(seed, 'push', '-q', 'origin', 'develop');
    const heads: string[] = [];
    const root = tempDir();
    fs.writeFileSync(path.join(root, 'mode'), 'slow');
    fs.mkdirSync(path.join(root, workspaceKey('acme/app#1')));
    git(path.join(root, workspaceKey('acme/app#1')), 'clone', '-q', '-b', 'develop', origin, '.');
    git(path.join(root, workspaceKey('acme/app#1')), 'switch', '-q', '-c', 'symphony/issue-1');
    for (const [key, value] of [['user.name', 't'], ['user.email', 't@t']] as const) git(path.join(root, workspaceKey('acme/app#1')), 'config', key, value);
    const tracker = board();
    tracker.set(ISSUE, { native_ref: { status_updated_at: '2026-01-01T00:00:00.000Z', base_branch: 'develop' } });
    const h = bench({
      root,
      tracker,
      checks: { integrate_base: ['Agent review'], on_enter: { 'Agent review': script(root) } },
      session: async ({ params, handOff }) => {
        // Before each hand-off the base moved on, so each one merges it first.
        commit(seed);
        git(seed, 'push', '-q', 'origin', 'develop');
        if (heads.length === 0) commit(params.cwd);
        await handOff();
        heads.push(git(params.cwd, 'rev-parse', 'HEAD'));
      },
    });
    await tick(h);
    assert.equal(counted(h), 1);
    await next(h);
    assert.equal(heads.length, 2);
    assert.notEqual(heads[0], heads[1], 'the second hand-off made a merge commit');
    assert.equal(paused(h)?.source, 'check_timeout');
    assert.equal(checkRuns(h).length, 2);
  });
});

describe('lifting a check_timeout pause (#706)', () => {
  /** The next session's check times out again: one of two, so the issue is not paused. */
  async function startsAtOne(h: Bench): Promise<void> {
    await until(() => h.runner.sessions.length === 3 && resting(h), 10_000, 'the session after the pause');
    assert.equal(checkRuns(h).length, 3);
    assert.equal(counts(h).paused, 0);
    assert.equal(counted(h), 1);
  }

  it('Resume', async () => {
    const h = await pausedBench();
    assert.equal((await h.orchestrator.resumeIssue(ISSUE)).ok, true);
    assert.equal(counted(h), 0);
    h.timers.fire(0);
    await startsAtOne(h);
  });

  it('Retry now', async () => {
    const h = await pausedBench();
    assert.equal((await h.orchestrator.restartWorker(ISSUE)).ok, true);
    h.timers.fire(0);
    await startsAtOne(h);
  });

  it('Start now', async () => {
    const h = await pausedBench();
    assert.equal((await h.orchestrator.forceStart(ISSUE)).ok, true);
    await startsAtOne(h);
  });

  it('Retry now of an issue that waits after its first timeout also resets the count', async () => {
    const h = bench();
    await tick(h);
    assert.equal(counted(h), 1);
    assert.equal((await h.orchestrator.restartWorker(ISSUE)).ok, true);
    assert.equal(counted(h), 0);
  });

  it('a comment or label on the board, once Symphony\'s own writes have settled', async () => {
    const h = await pausedBench();
    h.clock.advance(CHECK_TIMEOUT_SETTLE_MS + 1_000);
    await h.orchestrator.tickNow();
    assert.equal(counts(h).paused, 1);
    touchBoard(h.tracker);
    await h.orchestrator.tickNow();
    await startsAtOne(h);
  });

  it('a move to another active column, at once', async () => {
    const h = await pausedBench();
    h.tracker.set(ISSUE, { state: 'Ready' });
    await h.orchestrator.tickNow();
    await startsAtOne(h);
  });

  it('a new commit in the workspace', async () => {
    const h = await pausedBench();
    commit(workspace(h));
    h.clock.advance(CHECK_TIMEOUT_HEAD_POLL_MS);
    await h.orchestrator.tickNow();
    await startsAtOne(h);
  });

  it('the settle window ends with its own refresh, not with a later poll', async () => {
    const h = await pausedBench();
    h.clock.advance(CHECK_TIMEOUT_SETTLE_TICK_MS);
    const settled = () => state(h).paused_issues?.[0]?.updated_at;
    assert.equal(settled() ?? null, null);
    await until(() => h.timers.fire(CHECK_TIMEOUT_SETTLE_TICK_MS) === 1, 5_000, 'the settle timer');
    h.timers.fire(0);
    await until(() => typeof settled() === 'string', 5_000, 'the end of the window');
    touchBoard(h.tracker);
    await h.orchestrator.tickNow();
    await startsAtOne(h);
  });

  it('a commit pushed to the pull request while the second check runs', async () => {
    const tracker = board();
    let head = 'a'.repeat(40);
    tracker.branchPullRequest = async () => ({ number: 7, url: null, base: 'develop', head_sha: head, checks: { state: 'none', failing: [], pending: [] } });
    const h = bench({ tracker });
    await tick(h);
    head = 'b'.repeat(40);
    await next(h);
    assert.equal(paused(h)?.source, 'check_timeout');
    await h.orchestrator.tickNow();
    await startsAtOne(h);
    assert.equal(notices(h).length, 0);
  });

  it('a push of the counted commit itself is no new commit', async () => {
    const tracker = board();
    let head = 'a'.repeat(40);
    tracker.branchPullRequest = async () => ({ number: 7, url: null, base: 'develop', head_sha: head, checks: { state: 'none', failing: [], pending: [] } });
    const h = await pausedBench({ tracker });
    head = git(workspace(h), 'rev-parse', 'HEAD');
    h.clock.advance(CHECK_TIMEOUT_HEAD_POLL_MS);
    await h.orchestrator.tickNow();
    assert.equal(counts(h).paused, 1);
  });

  it('a new commit on the pull request', async () => {
    const tracker = board();
    let head = 'a'.repeat(40);
    tracker.branchPullRequest = async () => ({ number: 7, url: null, base: 'develop', head_sha: head, checks: { state: 'none', failing: [], pending: [] } });
    const h = await pausedBench({ tracker });
    h.clock.advance(CHECK_TIMEOUT_HEAD_POLL_MS);
    await h.orchestrator.tickNow();
    assert.equal(counts(h).paused, 1, 'the same commit keeps the pause');
    head = 'b'.repeat(40);
    h.clock.advance(CHECK_TIMEOUT_HEAD_POLL_MS);
    await h.orchestrator.tickNow();
    await startsAtOne(h);
  });
});

describe('pauses and counters across a restart (#706)', () => {
  it('a check_timeout pause survives, without a second comment, and Resume starts at 1', async () => {
    const first = await pausedBench();
    const second = await restart(first);
    assert.equal(paused(second)?.source, 'check_timeout');
    assert.deepEqual(paused(second)?.check_timeout, { count: 2, target: 'Agent review', check: null });
    for (const wait of [0, 1_000, CHECK_TIMEOUT_SETTLE_MS + 1_000, CHECK_TIMEOUT_HEAD_POLL_MS]) {
      second.clock.advance(wait);
      await second.orchestrator.tickNow();
    }
    assert.equal(paused(second)?.source, 'check_timeout');
    assert.equal(second.runner.sessions.length, 0);
    assert.equal(notices(second).length, 1);
    assert.equal(checkRuns(second).length, 2);

    await second.orchestrator.resumeIssue(ISSUE);
    second.timers.fire(0);
    await until(() => second.runner.sessions.length === 1 && resting(second), 10_000, 'the resumed session');
    assert.equal(counts(second).paused, 0);
    assert.equal(counted(second), 1);
  });

  it('a pause that restarts before its comment writes exactly one', async () => {
    const first = bench();
    await tick(first);
    await next(first);
    assert.equal(notices(first).length, 0, 'not ticked yet');
    const second = await restart(first);
    await notified(second);
    second.clock.advance(CHECK_TIMEOUT_SETTLE_MS + 1_000);
    await second.orchestrator.tickNow();
    await second.orchestrator.tickNow();
    assert.equal(notices(second).length, 1);
    assert.deepEqual(issue(second).labels, ['needs-human']);
    assert.equal(paused(second)?.source, 'check_timeout');

    const third = await restart(second);
    await third.orchestrator.tickNow();
    assert.equal(notices(third).length, 1);
    assert.equal(counts(third).paused, 1);
  });

  it('a board change after the restart lifts the pause', async () => {
    const first = await pausedBench();
    first.clock.advance(CHECK_TIMEOUT_SETTLE_MS + 1_000);
    await first.orchestrator.tickNow();
    const second = await restart(first);
    touchBoard(second.tracker);
    await second.orchestrator.tickNow();
    await until(() => second.runner.sessions.length === 1 && resting(second), 10_000, 'the session');
    assert.equal(counted(second), 1);
  });

  it('a board change while Symphony is down lifts the pause, also when it stopped right after the comment', async () => {
    const first = await pausedBench();
    const second = await restart(first);
    second.tracker.set(ISSUE, { updated_at: new Date(first.clock.now().getTime() + CHECK_TIMEOUT_SETTLE_MS + 1_000) });
    await second.orchestrator.tickNow();
    await until(() => second.runner.sessions.length === 1 && resting(second), 10_000, 'the session');
    assert.equal(counted(second), 1);
  });

  it('a commit pushed while Symphony is down, before the first reconcile of the pause, lifts it', async () => {
    const tracker = board();
    let head = 'a'.repeat(40);
    tracker.branchPullRequest = async () => ({ number: 7, url: null, base: 'develop', head_sha: head, checks: { state: 'none', failing: [], pending: [] } });
    const first = bench({ tracker });
    await tick(first);
    await next(first);
    const second = await restart(first);
    head = 'b'.repeat(40);
    await second.orchestrator.tickNow();
    await until(() => second.runner.sessions.length === 1 && resting(second), 10_000, 'the session');
    assert.equal(counted(second), 1);
    assert.equal(notices(second).length, 0);
  });

  it('the count of an issue that is not paused yet survives: the next timeout pauses it', async () => {
    const first = bench();
    await tick(first);
    assert.equal(counted(first), 1);
    const second = await restart(first);
    assert.equal(counts(second).paused, 0);
    await tick(second);
    assert.equal(second.runner.sessions.length, 1);
    assert.equal(paused(second)?.source, 'check_timeout');
    assert.equal(checkRuns(second).length, 2);
  });

  it('a stop while the check runs keeps the count', async () => {
    const first = bench();
    await tick(first);
    first.timers.fire(CHECK_TIMEOUT_BASE_DELAY_MS);
    await until(() => first.runner.sessions.length === 2, 5_000, 'the second session');
    const second = await restart(first);
    const kept = state(second).issue_counters?.[0]?.check_timeouts?.attempts.length ?? 0;
    assert.ok(kept >= 1, 'the first timeout is still counted');
  });

  it('a continuation pause survives with its count', async () => {
    const idle: Options = { agent: { max_turns: 1, max_continuations: 1 }, session: async () => undefined, statusOnly: true };
    const first = bench(idle);
    await tick(first);
    await next(first, CONTINUATION_DELAY_MS);
    if (counts(first).paused === 0) await next(first, CONTINUATION_DELAY_MS);
    assert.equal(paused(first)?.source, 'continuations');
    const sessions = first.runner.sessions.length;
    assert.equal(sessions, 2);

    const second = await restart(first, idle);
    assert.equal(paused(second)?.source, 'continuations');
    assert.equal(paused(second)?.continuations, 1);
    await second.orchestrator.tickNow();
    await second.orchestrator.tickNow();
    assert.equal(second.runner.sessions.length, 0, 'still paused');
    assert.equal(counts(second).paused, 1);
    touchBoard(second.tracker);
    await second.orchestrator.tickNow();
    await until(() => second.runner.sessions.length === 1, 5_000, 'the session after the board change');
  });

  it('the continuation count of an issue that is not paused yet survives', async () => {
    const idle: Options = { agent: { max_turns: 1, max_continuations: 2 }, session: async () => undefined, statusOnly: true };
    const first = bench(idle);
    await tick(first);
    await next(first, CONTINUATION_DELAY_MS);
    assert.equal(counts(first).paused, 0);
    assert.equal(state(first).issue_counters[0].continuations, 1);
    const second = await restart(first, idle);
    await tick(second);
    assert.equal(counts(second).paused, 0);
    await next(second, CONTINUATION_DELAY_MS);
    if (counts(second).paused === 0) await next(second, CONTINUATION_DELAY_MS);
    assert.equal(paused(second)?.source, 'continuations');
    assert.equal(paused(second)?.continuations, 2);
    assert.equal(first.runner.sessions.length + second.runner.sessions.length, 4, 'one continuation before, one after the restart');
  });

  it('a state file of an older version loads: its pauses are the operator\'s', () => {
    const logDir = tempDir();
    fs.mkdirSync(path.join(logDir, 'state'));
    fs.writeFileSync(
      path.join(logDir, 'state', 'acme_app.json'),
      JSON.stringify({ version: 1, model_holds: [], paused_issues: [{ issue_id: ISSUE, issue_identifier: 'acme/app#1', issue_url: null, since: '2026-01-01T00:00:00.000Z' }] }),
    );
    const h = bench({ logDir });
    assert.equal(paused(h)?.source, 'operator');
    assert.ok(!h.logs.some((line) => /level=(warn|error)/.test(line)), h.logs.join('\n'));
  });
});
