import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import type { ToolResult } from '../src/tracker/types.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { workspaceKey } from '../src/workspace/manager.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, callTool, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

/**
 * Independent tests of #706, group "what happens when the issue is paused": the label, the single comment, its contents,
 * the mention, failing writes, and that Symphony's own writes neither lift the pause nor repeat the comment. Real
 * orchestrator, transition guard and entry-check scripts on git workspaces; scripted sessions.
 */

const ISSUE = '1';
const OTHER = '2';
const BOARD = ['Backlog', 'Ready', 'In progress', 'Agent review', 'Blocked', 'In review', 'Done'];
const TIMEOUT_MS = 2_500;
/** CHECK_TIMEOUT_SETTLE_MS of the public interface. */
const SETTLE_MS = 30_000;
const INIT_REPO = 'git init -q && git config user.name t && git config user.email t@t && git commit -q --allow-empty -m init';

/** What the check script prints when the guard terminates it, one entry per run (the last one repeats). */
interface Printed {
  load: string;
  cpus: string;
  step: string;
  duration: string;
}

const ALPHA: Printed = { load: '1.11 2.22 3.33', cpus: '8', step: 'alpha-suite', duration: '29m 12s' };
const BRAVO: Printed = { load: '4.44 5.55 6.66', cpus: '16', step: 'bravo-suite', duration: '31m 7s' };

/** A check that hangs; on SIGTERM it prints the `host load` line and the `steps:` block like checks/laravel.sh. */
function reportingCheck(dir: string, name: string, runs: Printed[]): string {
  const file = path.join(dir, `${name}.sh`);
  const log = path.join(dir, `${name}.log`);
  const report = (p: Printed) =>
    [
      `echo 'host load at end (1/5/15 min): ${p.load}, ${p.cpus} CPUs'`,
      "echo 'steps:'",
      "echo '  lint-step  3s  ok'",
      `echo '  ${p.step}  ${p.duration}  timed out (aborted)'`,
    ].join('; ');
  fs.writeFileSync(
    file,
    [
      `echo run >> '${log}'`,
      `n=$(wc -l < '${log}')`,
      'report() {',
      '  kill "$sleeper" 2>/dev/null',
      '  case "$n" in',
      ...runs.slice(0, -1).map((p, i) => `    ${i + 1}) ${report(p)} ;;`),
      `    *) ${report(runs.at(-1)!)} ;;`,
      '  esac',
      '  exit 143',
      '}',
      'trap report TERM',
      'sleep 60 &',
      'sleeper=$!',
      'wait "$sleeper"',
      '',
    ].join('\n'),
  );
  return `bash '${file}'`;
}

/** A check that hangs and prints nothing at all. */
function silentCheck(dir: string, name: string): string {
  const file = path.join(dir, `${name}.sh`);
  fs.writeFileSync(file, `echo run >> '${path.join(dir, `${name}.log`)}'\nsleep 60\n`);
  return `bash '${file}'`;
}

/** A check that runs until the file `release` exists and then passes. */
function heldCheck(dir: string, name: string): string {
  const file = path.join(dir, `${name}.sh`);
  fs.writeFileSync(file, `echo run >> '${path.join(dir, `${name}.log`)}'\nwhile [ ! -f '${path.join(dir, 'release')}' ]; do sleep 0.05; done\n`);
  return `bash '${file}'`;
}

interface WorldOptions {
  checks?: (dir: string) => Record<string, unknown>;
  pipeline?: Record<string, unknown>;
  /** Login `boardOwner()` returns; null = the tracker has no `boardOwner`. Default `board-boss`. */
  owner?: string | null;
  issues?: Array<{ id: string; state: string }>;
}

/** Everything that survives a restart: board, directories, state directory, clock. */
interface World {
  tracker: FakeTracker;
  dir: string;
  root: string;
  logDir: string;
  clock: ManualClock;
  front: Record<string, unknown>;
  /** Bodies of the comments that reached the board, per `commentOnIssue`. */
  comments: Array<{ issueId: string; body: string }>;
  commentCalls: number;
  labelCalls: Array<{ issueId: string; names: string[]; create: boolean | undefined }>;
  failComment: string | null;
  failLabel: string | null;
}

const defaultChecks = (dir: string) => ({
  timeout_ms: TIMEOUT_MS,
  on_enter: { 'Agent review': [{ name: 'suite-e2e', command: reportingCheck(dir, 'suite', [ALPHA, BRAVO]) }] },
});

function world(options: WorldOptions = {}): World {
  const dir = tempDir('symphony-ctn-');
  const root = tempDir('symphony-ctn-ws-');
  const issues = options.issues ?? [{ id: ISSUE, state: 'In progress' }];
  const tracker = new FakeTracker(
    issues.map(({ id, state }) =>
      makeIssue({ id, state, updated_at: new Date('2026-01-01T00:00:00Z'), native_ref: { status_updated_at: '2026-01-01T00:00:00.000Z' } }),
    ),
  );
  tracker.statusOptions = async () => BOARD;
  const owner = options.owner === undefined ? 'board-boss' : options.owner;
  if (owner !== null) tracker.boardOwner = () => owner;

  const w: World = {
    tracker,
    dir,
    root,
    logDir: tempDir('symphony-ctn-log-'),
    clock: new ManualClock(),
    front: {},
    comments: [],
    commentCalls: 0,
    labelCalls: [],
    failComment: null,
    failLabel: null,
  };

  // Like GitHub, a comment and a label change the issue's `updated_at`.
  let boardTime = Date.parse('2026-02-01T00:00:00Z');
  const touch = (id: string) => tracker.set(id, { updated_at: new Date((boardTime += 60_000)) });
  tracker.commentOnIssue = async (issue, body) => {
    w.commentCalls++;
    if (w.failComment !== null) throw new Error(w.failComment);
    await tracker.postComment(issue, body);
    w.comments.push({ issueId: issue.id, body });
    touch(issue.id);
  };
  const addLabels = tracker.addLabels.bind(tracker);
  tracker.addLabels = async (issue, names, opts) => {
    w.labelCalls.push({ issueId: issue.id, names: [...names], create: opts?.create });
    if (w.failLabel !== null) throw new Error(w.failLabel);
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
    agent: { max_turns: 1, max_continuations: 20, max_concurrent_agents: 2 },
    roles: {
      developer: { states: ['Ready', 'In progress'], may_move_to: ['In progress', 'Agent review', 'Blocked'] },
      reviewer: { states: ['Agent review'], may_move_to: ['In review', 'In progress', 'Blocked'] },
    },
    checks: (options.checks ?? defaultChecks)(dir),
    hooks: { after_create: INIT_REPO },
    ...(options.pipeline !== undefined ? { pipeline: options.pipeline } : {}),
  });
  return w;
}

type Step = (handOff: (column?: string) => Promise<ToolResult>) => Promise<void>;

interface Instance {
  orchestrator: Orchestrator;
  runner: FakeRunner;
  timers: ManualTimers;
  logs: string[];
  errors: unknown[];
}

/** One Symphony process on the world; a second call is a restart. `steps` are the sessions per issue, in order. */
function instance(w: World, steps: Record<string, Step[]> = {}): Instance {
  const logs: string[] = [];
  const errors: unknown[] = [];
  const planned = new Map(Object.entries(steps).map(([id, list]) => [id, [...list]]));
  const runner = new FakeRunner(async (turn, params) => {
    const step = planned.get(params.issue.id)?.shift();
    try {
      await step?.((column = 'Agent review') => callTool(params, 'set_status', { status: column }));
    } catch (error) {
      errors.push(error);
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
  return { orchestrator, runner, timers, logs, errors };
}

const counts = (i: Instance) => i.orchestrator.snapshot().counts;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const idle = (i: Instance) => until(() => counts(i).running === 0, 40_000, 'no session running');

const twice: Step = async (handOff) => {
  await handOff();
  await handOff();
};
const once: Step = async (handOff) => void (await handOff());

/** Polls the board and waits until the sessions it started ended. */
async function run(i: Instance, sessions = 1): Promise<void> {
  await i.orchestrator.tickNow();
  await until(() => i.runner.sessions.length >= sessions && counts(i).running === 0, 60_000, `${sessions} session(s) to end`);
  assert.deepEqual(i.errors, []);
  await sleep(100);
}

/** Lets time pass: every pending timer fires and the board is polled. */
async function passTime(w: World, i: Instance, ms = SETTLE_MS + 1_000, rounds = 1): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    w.clock.advance(ms);
    for (const delay of new Set(i.timers.delays())) i.timers.fire(delay);
    await i.orchestrator.tickNow();
    await sleep(100);
    await idle(i);
  }
}

function assertPaused(i: Instance, identifiers = 1): void {
  assert.equal(counts(i).paused, identifiers, 'the issue is paused');
  for (const entry of i.orchestrator.snapshot().paused) assert.equal(entry.source, 'check_timeout');
}

/**
 * Waits for `condition` and fires the zero-delay timers meanwhile (real timers would run them at once): the notice is
 * written after the pause, not necessarily within the session that caused it.
 */
async function soon(i: Instance, condition: () => boolean, what: string): Promise<void> {
  await until(
    () => {
      if (condition()) return true;
      i.timers.fire(0);
      return false;
    },
    5_000,
    what,
  );
  await sleep(100);
}

/** Waits for the comment and the label of the pause. */
const noticed = (w: World, i: Instance) => soon(i, () => w.comments.length >= 1 && w.labelCalls.length >= 1, 'the comment and the label');

const commentOf = (w: World, issueId = ISSUE): string => {
  const found = w.comments.filter((c) => c.issueId === issueId);
  assert.equal(found.length, 1, `exactly one comment on issue ${issueId}`);
  return found[0]!.body;
};

interface Row {
  duration: string;
  step: string;
  load: string;
  parallel: string;
}

/** The attempt rows of the comment's Markdown table, by the header of their column. */
function rows(comment: string): Row[] {
  const table = comment
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|'))
    .map((line) => line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim()));
  assert.ok(table.length >= 3, `the comment has a table with attempt rows:\n${comment}`);
  const [header, , ...data] = table as [string[], string[], ...string[][]];
  const column = (pattern: RegExp) => {
    const index = header.findIndex((title) => pattern.test(title));
    assert.ok(index >= 0, `the table has a column ${pattern}: ${header.join(' | ')}`);
    return index;
  };
  const at = { duration: column(/duration|run ?time/i), step: column(/step/i), load: column(/load/i), parallel: column(/parallel|same time/i) };
  return data.map((cells) => ({ duration: cells[at.duration]!, step: cells[at.step]!, load: cells[at.load]!, parallel: cells[at.parallel]! }));
}

/** "2s", "2.5 s", "0m 3s" or "2500 ms" in seconds. */
function seconds(cell: string): number {
  const units: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 };
  const parts = [...cell.matchAll(/(\d+(?:\.\d+)?)\s*(ms|h|m|s)/g)];
  assert.ok(parts.length > 0, `a duration: ${cell}`);
  return parts.reduce((sum, [, value, unit]) => sum + Number(value) * units[unit!]!, 0);
}

function assertRow(row: Row | undefined, printed: Printed, parallel: string): void {
  assert.ok(row, 'a row for the attempt');
  const spent = seconds(row.duration);
  assert.ok(spent >= 2 && spent < 30, `the run time of the attempt (limit ${TIMEOUT_MS} ms): ${row.duration}`);
  assert.ok(row.step.includes(printed.step), `the aborted step: ${row.step}`);
  assert.match(row.step, /timed out/);
  assert.ok(!row.step.includes('lint-step'), `not the step that passed: ${row.step}`);
  for (const value of printed.load.split(' ')) assert.ok(row.load.includes(value), `host load ${value}: ${row.load}`);
  assert.match(row.load, new RegExp(`\\b${printed.cpus}\\b`), 'the CPU count');
  assert.equal(row.parallel, parallel, 'checks running at the same time');
}

const headOf = (w: World, issueId = ISSUE) =>
  execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(w.root, workspaceKey(w.tracker.issues.get(issueId)!.identifier)), encoding: 'utf8' }).trim();

describe('#706 notice: label and one comment with the facts of the attempts', { concurrency: 4 }, () => {
  it('pauses, labels needs-human and writes exactly one comment with run time, step, host load, parallel checks and mention', async () => {
    const w = world();
    const i = instance(w, { [ISSUE]: [twice] });
    await run(i);

    assertPaused(i);
    await noticed(w, i);
    assert.ok(w.tracker.issues.get(ISSUE)!.labels.includes('needs-human'), 'the label needs-human');
    assert.deepEqual(w.labelCalls, [{ issueId: ISSUE, names: ['needs-human'], create: true }]);
    const comment = commentOf(w);
    assert.match(comment, /@board-boss\b/);
    const attempts = rows(comment);
    assert.equal(attempts.length, 2);
    assertRow(attempts[0], ALPHA, '1');
    assertRow(attempts[1], BRAVO, '1');

    await passTime(w, i, 3_600_000, 2);
    assert.equal(w.commentCalls, 1);
    assert.equal(i.runner.sessions.length, 1);
  });

  it('names column, check, commit and each attempt of two sessions, and says how to resume', async () => {
    const w = world();
    const i = instance(w, { [ISSUE]: [once, once] });
    await run(i);
    assert.equal(w.commentCalls, 0, 'nothing is written after the first timeout');
    assert.equal(w.labelCalls.length, 0);
    w.clock.advance(3_600_000);
    for (const delay of new Set(i.timers.delays())) i.timers.fire(delay);
    await run(i, 2);

    assertPaused(i);
    await noticed(w, i);
    const comment = commentOf(w);
    const attempts = rows(comment);
    assert.equal(attempts.length, 2);
    assertRow(attempts[0], ALPHA, '1');
    assertRow(attempts[1], BRAVO, '1');
    const prose = comment.split('\n').filter((line) => !line.trim().startsWith('|')).join('\n');
    assert.match(prose, /Agent review/, 'the column');
    assert.match(prose, /suite-e2e/, 'the check');
    assert.ok(prose.includes(headOf(w).slice(0, 7)), 'the commit');
    assert.match(prose, /resume/i);
    assert.match(prose, /board/i);
    assert.match(prose, /commit|push/i);
    assert.match(prose, /timeout_ms/);
  });

  it('a restart between the two timeouts: the comment still lists both attempts', async () => {
    const w = world();
    const first = instance(w, { [ISSUE]: [once] });
    await run(first);
    await first.orchestrator.shutdown(1_000);

    const second = instance(w, { [ISSUE]: [once] });
    w.clock.advance(3_600_000);
    await run(second);

    assertPaused(second);
    await noticed(w, second);
    const attempts = rows(commentOf(w));
    assert.equal(attempts.length, 2, 'one row per attempt, also the one before the restart');
    assertRow(attempts[0], ALPHA, '1');
    assertRow(attempts[1], BRAVO, '1');
  });

  it('writes "unknown" for step and host load of a check that prints nothing', async () => {
    const w = world({
      checks: (dir) => ({ timeout_ms: TIMEOUT_MS, on_enter: { 'Agent review': [{ name: 'mute', command: silentCheck(dir, 'mute') }] } }),
    });
    const i = instance(w, { [ISSUE]: [twice] });
    await run(i);

    assertPaused(i);
    await noticed(w, i);
    const comment = commentOf(w);
    const attempts = rows(comment);
    assert.equal(attempts.length, 2);
    for (const row of attempts) {
      assert.match(row.step, /^unknown$/);
      assert.match(row.load, /unknown/);
      assert.doesNotMatch(row.load, /\d+\.\d+/);
      const spent = seconds(row.duration);
      assert.ok(spent >= 2 && spent < 30, row.duration);
      assert.equal(row.parallel, '1');
    }
    assert.doesNotMatch(comment, /\b(null|undefined|NaN)\b/);
  });

  it('writes "unknown" for a host load the script could not read, and keeps the CPU count', async () => {
    const noLoad: Printed = { ...ALPHA, load: 'unknown' };
    const w = world({
      checks: (dir) => ({ timeout_ms: TIMEOUT_MS, on_enter: { 'Agent review': [{ name: 'suite-e2e', command: reportingCheck(dir, 'suite', [noLoad]) }] } }),
    });
    const i = instance(w, { [ISSUE]: [twice] });
    await run(i);

    assertPaused(i);
    await noticed(w, i);
    const attempts = rows(commentOf(w));
    assert.equal(attempts.length, 2);
    for (const row of attempts) {
      assert.match(row.load, /unknown/);
      assert.match(row.load, /\b8\b/);
      assert.ok(row.step.includes('alpha-suite'), row.step);
    }
  });

  it('renderCheckTimeoutComment: every missing value reads "unknown", never null, and no mention without a login', async () => {
    const { renderCheckTimeoutComment } = await import('../src/orchestrator/check-timeouts.ts');
    const attempt = {
      target: 'Agent review',
      name: null,
      role: 'developer',
      sha: null,
      durationMs: 1_800_000,
      step: null,
      load: { '1m': null, '5m': null, '15m': null, cpus: null },
      parallel: 1,
      at: new Date('2026-10-03T12:00:00Z'),
    };
    const comment = renderCheckTimeoutComment({ mention: null, column: 'Agent review', attempts: [attempt, { ...attempt, load: null }], head: null });

    assert.doesNotMatch(comment, /@/);
    assert.doesNotMatch(comment, /\b(null|undefined|NaN)\b/);
    assert.match(comment, /unknown/);
    const attempts = rows(comment);
    assert.equal(attempts.length, 2);
    for (const row of attempts) {
      assert.match(row.step, /unknown/);
      assert.match(row.load, /unknown/);
    }
  });

  it('reports 2 checks at the same time while the check of another issue runs', async () => {
    const w = world({
      issues: [{ id: ISSUE, state: 'In progress' }, { id: OTHER, state: 'Agent review' }],
      checks: (dir) => ({
        timeout_ms: TIMEOUT_MS,
        on_enter: {
          'Agent review': [{ name: 'suite-e2e', command: reportingCheck(dir, 'suite', [ALPHA, BRAVO]) }],
          'In review': [{ name: 'held', command: heldCheck(dir, 'held'), timeout_ms: 60_000 }],
        },
      }),
    });
    let held: ToolResult | undefined;
    const i = instance(w, {
      [ISSUE]: [
        async (handOff) => {
          // The other check brackets both attempts: it started before the first and ends after the second.
          await until(() => fs.existsSync(path.join(w.dir, 'held.log')), 30_000, 'the other check to start');
          await handOff();
          await handOff();
          fs.writeFileSync(path.join(w.dir, 'release'), '');
        },
      ],
      [OTHER]: [async (handOff) => void (held = await handOff('In review'))],
    });
    await run(i, 2);

    assert.ok(held?.ok, `the other check passed: ${JSON.stringify(held)}`);
    assertPaused(i);
    await noticed(w, i);
    const attempts = rows(commentOf(w));
    assert.equal(attempts.length, 2);
    assertRow(attempts[0], ALPHA, '2');
    assertRow(attempts[1], BRAVO, '2');
    assert.equal(w.comments.length, 1, 'only the timed-out issue gets a comment');
  });

  it('adds the configured pipeline.limit_label', async () => {
    const w = world({ pipeline: { limit_label: 'wait-for-human' } });
    w.tracker.repositoryLabels.add('wait-for-human');
    const i = instance(w, { [ISSUE]: [twice] });
    await run(i);

    assertPaused(i);
    await noticed(w, i);
    assert.deepEqual(w.labelCalls.map((call) => call.names), [['wait-for-human']]);
    assert.ok(w.tracker.issues.get(ISSUE)!.labels.includes('wait-for-human'));
    assert.ok(!w.tracker.issues.get(ISSUE)!.labels.includes('needs-human'));
  });
});

/** A genuine change on the board, later than anything Symphony wrote. */
const humanEdit = (w: World) => w.tracker.set(ISSUE, { updated_at: new Date('2026-05-01T00:00:00Z') });

async function assertHumanChangeLifts(w: World, i: Instance): Promise<void> {
  const before = i.runner.sessions.length;
  humanEdit(w);
  await i.orchestrator.tickNow();
  await until(() => i.runner.sessions.length > before, 5_000, 'a session after the human change');
  await idle(i);
  assert.equal(counts(i).paused, 0, 'a genuine change on the board lifts the pause');
}

describe('#706 notice: the own comment and label do not lift the pause', { concurrency: 4 }, () => {
  it('stays paused on the next reconcile, after the settle window and after a restart; a human change then lifts it', async () => {
    const w = world();
    const first = instance(w, { [ISSUE]: [twice] });
    await run(first);
    assertPaused(first);
    await noticed(w, first);
    assert.ok(w.tracker.issues.get(ISSUE)!.updated_at! > new Date('2026-01-01T00:00:00Z'), 'the fake board stamped the own writes');

    await first.orchestrator.tickNow();
    assertPaused(first);
    await passTime(w, first);
    assertPaused(first);
    await passTime(w, first, 3_600_000, 2);
    assertPaused(first);
    assert.equal(first.runner.sessions.length, 1);
    await first.orchestrator.shutdown(1_000);

    const second = instance(w);
    assertPaused(second);
    await second.orchestrator.tickNow();
    assertPaused(second);
    await passTime(w, second, SETTLE_MS + 1_000, 2);
    assertPaused(second);
    assert.equal(second.runner.sessions.length, 0, 'no session after the restart');

    await assertHumanChangeLifts(w, second);
  });

  it('stays paused when Symphony restarts right after the notice, before any reconcile', async () => {
    const w = world();
    const first = instance(w, { [ISSUE]: [twice] });
    await run(first);
    assertPaused(first);
    await noticed(w, first);
    await first.orchestrator.shutdown(1_000);

    const second = instance(w);
    assertPaused(second);
    await second.orchestrator.tickNow();
    assertPaused(second);
    await passTime(w, second);
    assertPaused(second);
    await passTime(w, second, 3_600_000, 2);
    assertPaused(second);
    assert.equal(second.runner.sessions.length, 0, 'no session after the restart');

    await assertHumanChangeLifts(w, second);
  });
});

describe('#706 notice: no second comment for the same pause', { concurrency: 4 }, () => {
  it('neither further reconciles nor two restarts write the comment or the label again', async () => {
    const w = world();
    const first = instance(w, { [ISSUE]: [twice] });
    await run(first);
    assertPaused(first);
    await noticed(w, first);
    await first.orchestrator.tickNow();
    await passTime(w, first, 3_600_000, 3);
    await first.orchestrator.shutdown(1_000);

    for (let restart = 0; restart < 2; restart++) {
      const next = instance(w);
      await next.orchestrator.tickNow();
      await passTime(w, next, 3_600_000, 3);
      assertPaused(next);
      await next.orchestrator.shutdown(1_000);
    }
    assert.equal(w.commentCalls, 1);
    assert.equal(w.comments.length, 1);
    assert.equal(w.labelCalls.length, 1);
  });

  it('a restart before the notice was written: the next process writes it exactly once', async () => {
    const w = world();
    const first = instance(w, { [ISSUE]: [twice] });
    await run(first);
    assertPaused(first);
    await first.orchestrator.shutdown(1_000);

    const second = instance(w);
    await second.orchestrator.tickNow();
    await noticed(w, second);
    await passTime(w, second, 3_600_000, 3);
    assertPaused(second);
    assert.equal(second.runner.sessions.length, 0, 'no session after the restart');
    assert.equal(w.comments.length, 1);
    assert.equal(w.commentCalls, 1);
    assert.equal(rows(commentOf(w)).length, 2);
  });

  it('a comment that failed is tried once more after a restart, and then never again', async () => {
    const w = world();
    w.failComment = 'comment-refused-once';
    const first = instance(w, { [ISSUE]: [twice] });
    await run(first);
    assertPaused(first);
    await soon(first, () => w.commentCalls === 1, 'the comment attempt');
    await first.orchestrator.shutdown(1_000);
    w.failComment = null;

    const second = instance(w);
    await second.orchestrator.tickNow();
    await soon(second, () => w.comments.length === 1, 'the comment after the restart');
    await passTime(w, second, 3_600_000, 2);
    assertPaused(second);
    await second.orchestrator.shutdown(1_000);

    const third = instance(w);
    await third.orchestrator.tickNow();
    await passTime(w, third, 3_600_000, 2);
    assertPaused(third);
    assert.equal(w.comments.length, 1);
    assert.equal(w.commentCalls, 2);
    assert.equal(rows(commentOf(w)).length, 2, 'the retried comment still has both attempts');
  });
});

describe('#706 notice: a failing comment or label', { concurrency: 4 }, () => {
  const LABEL_ERROR = 'label-write-refused-503';
  const COMMENT_ERROR = 'comment-write-refused-502';

  for (const [title, fail] of [
    ['the label fails', { label: true, comment: false }],
    ['the comment fails', { label: false, comment: true }],
    ['both fail', { label: true, comment: true }],
  ] as const) {
    it(`${title}: the issue stays paused and the error is logged once`, async () => {
      const w = world();
      w.failLabel = fail.label ? LABEL_ERROR : null;
      w.failComment = fail.comment ? COMMENT_ERROR : null;
      const i = instance(w, { [ISSUE]: [twice] });
      await run(i);
      assertPaused(i);
      await soon(i, () => w.commentCalls >= 1 && w.labelCalls.length >= 1, 'both writes to be attempted');

      await i.orchestrator.tickNow();
      await passTime(w, i);
      await passTime(w, i, 3_600_000, 2);

      assertPaused(i);
      assert.equal(i.runner.sessions.length, 1, 'no further session');
      assert.equal(w.comments.length, fail.comment ? 0 : 1);
      assert.equal(w.tracker.issues.get(ISSUE)!.labels.includes('needs-human'), !fail.label);
      assert.equal(w.commentCalls, 1, 'the comment is not repeated on each tick');
      assert.equal(w.labelCalls.length, 1, 'the label is not repeated on each tick');
      for (const [failed, message] of [[fail.label, LABEL_ERROR], [fail.comment, COMMENT_ERROR]] as const) {
        const lines = i.logs.filter((line) => line.includes(message));
        assert.equal(lines.length, failed ? 1 : 0, `log lines naming ${message}:\n${lines.join('\n')}`);
        if (failed) assert.match(lines[0]!, /level=(warn|error)/);
      }
    });
  }
});

describe('#706 notice: whom the comment mentions', { concurrency: 4 }, () => {
  const withMention = (mention: string) => (dir: string) => ({ ...defaultChecks(dir), timeout_mention: mention });

  async function paused(options: WorldOptions): Promise<string> {
    const w = world(options);
    const i = instance(w, { [ISSUE]: [twice] });
    await run(i);
    assertPaused(i);
    await noticed(w, i);
    return commentOf(w);
  }

  const mentions = (comment: string) => comment.match(/@[\w/-]+/g) ?? [];

  for (const [title, options, expected] of [
    ['the configured login instead of the board owner', { checks: withMention('ops-lead') }, ['@ops-lead']],
    ['a configured login written with @, mentioned with a single @', { checks: withMention('@ops-lead') }, ['@ops-lead']],
    ['a configured team', { checks: withMention('acme/platform') }, ['@acme/platform']],
    ['the board owner without a setting', {}, ['@board-boss']],
    ['the board owner when the setting is empty', { checks: withMention('') }, ['@board-boss']],
    ['nobody when there is neither a setting nor a board owner', { owner: null }, []],
  ] as Array<[string, WorldOptions, string[]]>) {
    it(`mentions ${title}`, async () => {
      const comment = await paused(options);
      assert.deepEqual(mentions(comment), expected);
      assert.doesNotMatch(comment, /@@|@null|@undefined/);
    });
  }

  const resolve = (checks: Record<string, unknown>, env: NodeJS.ProcessEnv = {}) =>
    resolveConfig(
      { tracker: { kind: 'github_project' }, checks: { on_enter: { 'Agent review': 'true' }, ...checks } },
      { workflowPath: '/srv/flows/WORKFLOW.md', env, trackerDefaults },
    ).checks;
  /** The resolved mention; null = not set. */
  const mentionOf = (value: unknown, env?: NodeJS.ProcessEnv) =>
    (resolve(value === undefined ? {} : { timeout_mention: value }, env) as unknown as { timeoutMention?: string | null }).timeoutMention ?? null;

  it('config: accepts a login or org/team, strips a leading @ and treats empty or unset as not set', () => {
    assert.equal(mentionOf(undefined), null);
    assert.equal(mentionOf(''), null);
    assert.equal(mentionOf('octo-cat'), 'octo-cat');
    assert.equal(mentionOf('@octo-cat'), 'octo-cat');
    assert.equal(mentionOf('acme/platform-team'), 'acme/platform-team');
    assert.equal(mentionOf('@acme/platform'), 'acme/platform');
  });

  it('config: reads the variable SYMPHONY_CHECK_TIMEOUT_MENTION through the shipped WORKFLOW.md line', () => {
    const text = fs.readFileSync(path.join(import.meta.dirname, '..', 'WORKFLOW.md'), 'utf8');
    assert.match(text, /^ {2}timeout_mention: \$\{SYMPHONY_CHECK_TIMEOUT_MENTION:-\}/m);
    const line = '${SYMPHONY_CHECK_TIMEOUT_MENTION:-}';
    assert.equal(mentionOf(line, { SYMPHONY_CHECK_TIMEOUT_MENTION: '@ops-lead' }), 'ops-lead');
    assert.equal(mentionOf(line, {}), null);
  });

  for (const value of ['two words', 'a/b/c', 'under_score', 'ops.lead', 'a,b', 'someone@example.com', '<octo>']) {
    it(`config: refuses timeout_mention ${JSON.stringify(value)}`, () => {
      assert.throws(() => resolve({ timeout_mention: value }), /timeout_mention/);
    });
  }

  for (const owner of ['acme', 'other-org']) {
    it(`the GitHub adapter reports the configured owner ${owner} as the owner of the board`, () => {
      const adapter = githubProjectFactory.create({
        provider: { owner, project_number: 1, token: 'test-token' },
        activeStates: ['Todo'],
        terminalStates: ['Done'],
        env: {},
        logger: Logger.silent(),
      });
      assert.equal(adapter.boardOwner?.(), owner);
    });
  }
});
