import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { createGuard, type CheckRecord, type GuardParams } from '../src/orchestrator/guard.ts';
import { WorkspaceManager } from '../src/workspace/manager.ts';
import { baseFront, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #705: the lock of the fast gate (checks/laravel.sh without --full) and the wait for it.
// Real check scripts and real guard; only php, composer and pint are fakes.

const ROOT = process.cwd();
const LARAVEL = path.join(ROOT, 'checks/laravel.sh');
const REPO_SH = path.join(ROOT, 'checks/repo.sh');
const NEW_TEST = 'tests/Feature/NewTest.php';

const GIT_ENV = { PATH: process.env.PATH, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function write(root: string, name: string, content: string, mode = 0o644): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function commitAll(cwd: string, message: string): void {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
}

/** `main` (origin/HEAD) with `base` files on a new bare origin; a pushed branch with `branch` files on top. */
function publish(repo: string, base: Record<string, string>, branch: Record<string, string> = {}): void {
  const origin = path.join(tempDir('symphony-705-origin-'), 'origin.git');
  git(path.dirname(origin), 'init', '-q', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(base)) write(repo, name, content);
  commitAll(repo, 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'symphony/issue-1');
  for (const [name, content] of Object.entries(branch)) write(repo, name, content);
  commitAll(repo, 'branch');
  git(repo, 'push', '-q', '-u', 'origin', 'symphony/issue-1');
}

const APP_FILES = { '.gitignore': 'vendor/\n', artisan: '<?php', 'composer.json': '{}', 'app/Main.php': '<?php' };

// Every process a test starts is its own group, so that cleanup ends exactly what the test started.
const running = new Set<number>();
const releaseFiles = new Set<string>();

afterEach(async () => {
  for (const file of releaseFiles) if (fs.existsSync(path.dirname(file))) fs.writeFileSync(file, '');
  releaseFiles.clear();
  for (const pid of running) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  running.clear();
});

interface Result {
  status: number | null;
  out: string;
  ms: number;
}

interface Run {
  done: Promise<Result>;
  /** What the check wrote to descriptor 3 so far. */
  report: () => string;
  finished: () => boolean;
}

/** Runs a command with a pipe on descriptor 3; after `deadlineMs` its process group is killed (status null). */
function start(cwd: string, env: Record<string, string>, args: string[], deadlineMs = 25_000): Run {
  const started = Date.now();
  const child = spawn('bash', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], detached: true });
  const pid = child.pid as number;
  running.add(pid);
  let out = '';
  let report = '';
  let finished = false;
  child.stdout?.on('data', (data) => (out += data));
  child.stderr?.on('data', (data) => (out += data));
  (child.stdio[3] as Readable).on('data', (data) => (report += data));
  const deadline = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }, deadlineMs);
  const done = new Promise<Result>((resolve) => {
    child.on('close', (status) => {
      clearTimeout(deadline);
      running.delete(pid);
      finished = true;
      resolve({ status, out, ms: Date.now() - started });
    });
  });
  return { done, report: () => report, finished: () => finished };
}

interface FixtureOptions {
  repository?: string;
  /** Shared TMPDIR: the lock files of fixtures with the same one meet. */
  locks: string;
  /** Shared event log, to see the order of runs. */
  events?: string;
  name?: string;
  base?: Record<string, string>;
  branch?: Record<string, string>;
  /** Extra bash lines of the fake `php artisan test`. */
  inTest?: string;
}

/** A workspace with a Laravel app (one new test file on the branch) and fake php, composer and pint. */
function fixture(options: FixtureOptions) {
  const repo = tempDir('symphony-705-app-');
  publish(repo, options.base ?? APP_FILES, options.branch ?? { [NEW_TEST]: '<?php' });
  const control = tempDir('symphony-705-control-');
  const bin = tempDir('symphony-705-bin-');
  const name = options.name ?? 'run';
  const events = options.events ?? path.join(control, 'events');
  const calls = path.join(control, 'calls');
  const started = path.join(control, 'started');
  const hold = path.join(control, 'hold');
  const release = path.join(control, 'release');
  releaseFiles.add(release);
  write(
    bin,
    'php',
    `#!/bin/bash
if [ "$1" = artisan ] && [ "$2" = test ]; then
  shift 2
  echo "$*" >> "${calls}"
  echo "${name} start" >> "${events}"
  touch "${started}"
  if [ -e "${hold}" ]; then
    for _ in $(seq 600); do [ -e "${release}" ] && break; sleep 0.05; done
  fi
${options.inTest ?? ''}
  echo "${name} end" >> "${events}"
fi
exit 0
`,
    0o755,
  );
  write(bin, 'composer', '#!/bin/bash\nexit 0\n', 0o755);
  write(repo, 'vendor/autoload.php', '<?php');
  write(repo, 'vendor/bin/pint', '#!/bin/bash\nexit 0\n', 0o755);

  const env = (extra: Record<string, string> = {}): Record<string, string> => ({
    PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    TMPDIR: options.locks,
    SYMPHONY_ISSUE_REPOSITORY: options.repository ?? 'acme/app',
    SYMPHONY_WORKFLOW_DIR: ROOT,
    SYMPHONY_CHECK_LOCK_FD: '3',
    SYMPHONY_CHECK_LOCK_WAIT_S: '20',
    ...extra,
  });

  return {
    repo,
    bin,
    env,
    fast: (extra: Record<string, string> = {}) => start(repo, env(extra), [LARAVEL]),
    underCiLock: (extra: Record<string, string> = {}) => start(repo, env(extra), [REPO_SH, '--lock', 'ci', '--', 'bash', LARAVEL, '--full']),
    hold: () => fs.writeFileSync(hold, ''),
    release: () => fs.writeFileSync(release, ''),
    started: () => fs.existsSync(started),
    /** The arguments of each `php artisan test` call. */
    testCalls: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').split('\n').slice(0, -1) : []),
  };
}

type Fixture = ReturnType<typeof fixture>;

/** Starts a fast gate that stays inside its test call, holding whatever lock it took. */
async function holding(app: Fixture, extra: Record<string, string> = {}): Promise<Run> {
  app.hold();
  const run = app.fast(extra);
  await until(() => app.started() || run.finished(), 10_000, 'the holding run to reach its tests');
  if (run.finished()) assert.fail(`the holding run ended early: ${(await run.done).out}`);
  return run;
}

async function passes(run: Run): Promise<Result> {
  const result = await run.done;
  assert.equal(result.status, 0, result.out);
  return result;
}

const lines = (file: string) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

/** Long enough for a fast gate with these fakes to reach its tests if nothing holds it back. */
const WINDOW_MS = 2_000;

/** Starts `second` while `first` holds: it must not reach its tests before `first` is done. */
async function assertSerialised(first: Fixture, second: Fixture, events: string, env: Record<string, string>): Promise<void> {
  const a = await holding(first, env);
  const b = second.fast(env);
  await sleep(WINDOW_MS);
  assert.equal(second.started(), false, 'the second fast gate ran its tests while the first one held the lock');
  assert.equal(b.finished(), false, 'the second fast gate waits');
  first.release();
  await passes(a);
  await passes(b);
  assert.deepEqual(lines(events), ['first start', 'first end', 'second start', 'second end']);
  assert.deepEqual(second.testCalls().length, 1);
}

const pair = (secondRepository: string) => {
  const locks = tempDir('symphony-705-locks-');
  const events = path.join(tempDir('symphony-705-events-'), 'events');
  return {
    locks,
    events,
    first: fixture({ locks, events, name: 'first' }),
    second: fixture({ locks, events, name: 'second', repository: secondRepository }),
  };
};

describe('#705 two fast gates run one after the other, per lock scope', () => {
  it('default (repository) scope: the same repository is serialised, another repository is not', async () => {
    const { locks, events, first, second } = pair('acme/app');
    const other = fixture({ locks, events, name: 'other', repository: 'acme/other' });
    const a = await holding(first);
    const c = other.fast();
    await passes(c);
    assert.equal(a.finished(), false, 'the other repository ran while the first one still held its lock');
    const b = second.fast();
    await sleep(WINDOW_MS);
    assert.equal(second.started(), false, 'the second fast gate of the repository ran its tests beside the first one');
    first.release();
    await passes(a);
    await passes(b);
    assert.deepEqual(lines(events), ['first start', 'other start', 'other end', 'first end', 'second start', 'second end']);
  });

  it('SYMPHONY_CHECK_LOCK_SCOPE=repository, set explicitly, serialises the same repository', async () => {
    const { events, first, second } = pair('acme/app');
    await assertSerialised(first, second, events, { SYMPHONY_CHECK_LOCK_SCOPE: 'repository' });
  });

  it('host scope: fast gates of different repositories are serialised', async () => {
    const { events, first, second } = pair('acme/other');
    await assertSerialised(first, second, events, { SYMPHONY_CHECK_LOCK_SCOPE: 'host' });
  });

  it('host-all scope: fast gates of different repositories are serialised', async () => {
    const { events, first, second } = pair('acme/other');
    await assertSerialised(first, second, events, { SYMPHONY_CHECK_LOCK_SCOPE: 'host-all' });
  });

  for (const { scope, blocks } of [
    { scope: 'host-all', blocks: true },
    { scope: 'host', blocks: false },
    { scope: 'repository', blocks: false },
    { scope: '', blocks: false },
  ]) {
    it(`a check held by repo.sh --lock ci ${blocks ? 'blocks' : 'does not block'} the fast gate with scope ${scope || '(default)'}`, async () => {
      const locks = tempDir('symphony-705-locks-');
      const holder = fixture({ locks });
      const app = fixture({ locks });
      const dir = tempDir('symphony-705-ci-');
      const ready = path.join(dir, 'ready');
      const free = path.join(dir, 'release');
      releaseFiles.add(free);
      const env: Record<string, string> = scope ? { SYMPHONY_CHECK_LOCK_SCOPE: scope } : {};
      const ci = start(holder.repo, holder.env(env), [
        REPO_SH,
        '--lock',
        'ci',
        '--',
        'bash',
        '-c',
        `touch "${ready}"; for _ in $(seq 600); do [ -e "${free}" ] && break; sleep 0.05; done`,
      ]);
      await until(() => fs.existsSync(ready) || ci.finished(), 10_000, 'repo.sh --lock ci to hold');
      assert.equal(fs.existsSync(ready), true, 'repo.sh started its command');
      const result = await app.fast({ ...env, SYMPHONY_CHECK_LOCK_WAIT_S: '1' }).done;
      if (blocks) {
        assert.equal(result.status, 75, result.out);
        assert.deepEqual(app.testCalls(), [], 'no test started');
      } else {
        assert.equal(result.status, 0, result.out);
        assert.equal(app.testCalls().length, 1);
      }
      assert.equal(ci.finished(), false, 'the ci lock was held the whole time');
      fs.writeFileSync(free, '');
      await passes(ci);
    });
  }
});

describe('#705 a lock that stays taken ends the fast gate busy (exit 75) without tests', () => {
  async function busy(env: Record<string, string>): Promise<{ result: Result; app: Fixture; report: string }> {
    const locks = tempDir('symphony-705-locks-');
    const holder = fixture({ locks });
    const app = fixture({ locks });
    const a = await holding(holder);
    const run = app.fast(env);
    const result = await run.done;
    assert.equal(a.finished(), false, 'the lock was held the whole time');
    holder.release();
    await passes(a);
    return { result, app, report: run.report() };
  }

  function assertBusy({ result, app }: { result: Result; app: Fixture }): void {
    assert.equal(result.status, 75, `status ${result.status} after ${result.ms}ms\n${result.out}`);
    assert.deepEqual(app.testCalls(), [], 'no test started');
  }

  it('after SYMPHONY_CHECK_LOCK_WAIT_S', async () => {
    const outcome = await busy({ SYMPHONY_CHECK_LOCK_WAIT_S: '2' });
    assertBusy(outcome);
    assert.ok(outcome.result.ms >= 1_500, `it waited: ${outcome.result.ms}ms`);
    assert.ok(outcome.result.ms < 8_000, `it stopped waiting: ${outcome.result.ms}ms`);
    assert.equal(outcome.report, '', 'no lock was taken, so none is reported');
  });

  it('with the wait capped by the check time limit (SYMPHONY_CHECK_TIMEOUT_MS)', async () => {
    const outcome = await busy({ SYMPHONY_CHECK_LOCK_WAIT_S: '900', SYMPHONY_CHECK_TIMEOUT_MS: '10000' });
    assertBusy(outcome);
    // At most half of the 10 s limit, not the 900 s asked for.
    assert.ok(outcome.result.ms >= 800, `it waited: ${outcome.result.ms}ms`);
    assert.ok(outcome.result.ms < 9_500, `it stopped waiting before its time limit: ${outcome.result.ms}ms`);
  });

  it('with the wait capped by what is left of the waiting budget (SYMPHONY_CHECK_WAIT_BUDGET_MS)', async () => {
    // check_lock subtracts bash's SECONDS, which can be 1 after a few ms and 2 on a busy host: 5 s leave 2 s to wait.
    const outcome = await busy({ SYMPHONY_CHECK_LOCK_WAIT_S: '900', SYMPHONY_CHECK_TIMEOUT_MS: '600000', SYMPHONY_CHECK_WAIT_BUDGET_MS: '5000' });
    assertBusy(outcome);
    assert.ok(outcome.result.ms >= 800, `it waited: ${outcome.result.ms}ms`);
    assert.ok(outcome.result.ms < 8_000, `it stopped waiting: ${outcome.result.ms}ms`);
  });

  it('at once when no waiting budget is left', async () => {
    const outcome = await busy({ SYMPHONY_CHECK_LOCK_WAIT_S: '900', SYMPHONY_CHECK_WAIT_BUDGET_MS: '0' });
    assertBusy(outcome);
    assert.ok(outcome.result.ms < 4_000, `it did not wait: ${outcome.result.ms}ms`);
  });

  it("without starting the repository's quick.sh", async () => {
    const locks = tempDir('symphony-705-locks-');
    const marker = path.join(tempDir('symphony-705-marker-'), 'quick-ran');
    const holder = fixture({ locks });
    const app = fixture({ locks, base: { ...APP_FILES, '.symphony/checks/quick.sh': `echo ran >> "${marker}"\n` } });
    const a = await holding(holder);
    const result = await app.fast({ SYMPHONY_CHECK_LOCK_WAIT_S: '1' }).done;
    assert.equal(result.status, 75, result.out);
    assert.equal(fs.existsSync(marker), false, 'quick.sh did not start');
    assert.deepEqual(app.testCalls(), []);
    holder.release();
    await passes(a);
    // With the lock free the same workspace does run its quick.sh.
    await passes(app.fast());
    assert.equal(fs.existsSync(marker), true);
  });
});

describe('#705 laravel.sh --full under repo.sh --lock ci takes no second lock', () => {
  const fullSuiteRan = (app: Fixture) => {
    const calls = app.testCalls();
    assert.ok(calls.length >= 1, 'the suite ran');
    for (const call of calls) assert.doesNotMatch(call, /Test\.php/, 'the whole suite, not single files');
  };

  it('runs through with host-all, while that ci lock keeps a fast gate out', async () => {
    const locks = tempDir('symphony-705-locks-');
    const full = fixture({ locks });
    const fast = fixture({ locks });
    const env = { SYMPHONY_CHECK_LOCK_SCOPE: 'host-all', SYMPHONY_CHECK_LOCK_WAIT_S: '1' };
    full.hold();
    const ci = full.underCiLock(env);
    await until(() => full.started() || ci.finished(), 15_000, 'the full suite to start');
    assert.equal(full.started(), true, 'the full suite started');
    const second = await fast.fast(env).done;
    assert.equal(second.status, 75, second.out);
    assert.deepEqual(fast.testCalls(), []);
    full.release();
    const result = await passes(ci);
    fullSuiteRan(full);
    assert.equal(ci.report(), 'locked\n', `one lock was reported: ${result.out}`);
  });

  it('does not take the lock of the fast gate either: it runs while a fast gate holds that one', async () => {
    const locks = tempDir('symphony-705-locks-');
    const holder = fixture({ locks });
    const full = fixture({ locks });
    const probe = fixture({ locks });
    const a = await holding(holder);
    const busyProbe = await probe.fast({ SYMPHONY_CHECK_LOCK_WAIT_S: '1' }).done;
    assert.equal(busyProbe.status, 75, `the holder has the fast gate's lock\n${busyProbe.out}`);
    const ci = full.underCiLock({ SYMPHONY_CHECK_LOCK_WAIT_S: '1' });
    await passes(ci);
    fullSuiteRan(full);
    assert.equal(a.finished(), false, "the fast gate's lock was held the whole time");
    holder.release();
    await passes(a);
  });
});

describe('#705 without a Laravel app the fast gate stays a no-op', () => {
  const PROJECTS: Array<{ project: string; base: Record<string, string>; branch: Record<string, string> }> = [
    { project: 'a repository without PHP', base: { 'README.md': 'x' }, branch: { 'notes.md': 'y' } },
    { project: 'a Composer package without artisan', base: { '.gitignore': 'vendor/\n', 'composer.json': '{}' }, branch: { [NEW_TEST]: '<?php' } },
  ];

  for (const { project, base, branch } of PROJECTS) {
    it(`${project}: exit 0 at once, although the lock a Laravel app would wait for is taken`, async () => {
      const locks = tempDir('symphony-705-locks-');
      const holder = fixture({ locks });
      const app = fixture({ locks });
      const none = fixture({ locks, base, branch });
      const env = { SYMPHONY_CHECK_LOCK_SCOPE: 'host-all' };
      const a = await holding(holder, env);
      const blocked = await app.fast({ ...env, SYMPHONY_CHECK_LOCK_WAIT_S: '1' }).done;
      assert.equal(blocked.status, 75, `the lock is taken\n${blocked.out}`);
      const result = await none.fast({ ...env, SYMPHONY_CHECK_LOCK_WAIT_S: '20' }).done;
      assert.equal(result.status, 0, result.out);
      assert.ok(result.ms < 5_000, `did not wait for the lock: ${result.ms}ms`);
      assert.deepEqual(none.testCalls(), []);
      assert.equal(a.finished(), false, 'the lock was still held');
      holder.release();
      await passes(a);
    });
  }
});

describe('#705 the lock report on descriptor 3', () => {
  for (const scope of ['repository', 'host', 'host-all']) {
    it(`${scope} scope: written exactly once, after the wait for the lock`, async () => {
      const locks = tempDir('symphony-705-locks-');
      const holder = fixture({ locks });
      const app = fixture({ locks });
      const env = { SYMPHONY_CHECK_LOCK_SCOPE: scope };
      const a = await holding(holder, env);
      assert.equal(a.report(), 'locked\n', 'a free lock is reported too');
      const b = app.fast(env);
      await sleep(1_500);
      assert.equal(b.report(), '', 'nothing is reported while waiting');
      holder.release();
      await passes(a);
      await passes(b);
      assert.equal(b.report(), 'locked\n');
    });
  }

  const FORGE = (attempted: string) =>
    [
      '{ echo forged >&3; } 2>/dev/null',
      '{ echo locked >&3; } 2>/dev/null',
      '{ echo locked >&"${SYMPHONY_CHECK_LOCK_FD:-3}"; } 2>/dev/null',
      `touch "${attempted}"`,
    ].join('\n');

  it("the project's test calls cannot write to it", async () => {
    const attempted = path.join(tempDir('symphony-705-marker-'), 'attempted');
    const app = fixture({ locks: tempDir('symphony-705-locks-'), inTest: FORGE(attempted) });
    const run = app.fast();
    await passes(run);
    assert.equal(fs.existsSync(attempted), true, 'the test call tried');
    assert.equal(run.report(), 'locked\n');
  });

  it("the repository's quick.sh cannot write to it", async () => {
    const attempted = path.join(tempDir('symphony-705-marker-'), 'attempted');
    const app = fixture({
      locks: tempDir('symphony-705-locks-'),
      base: { ...APP_FILES, '.symphony/checks/quick.sh': `${FORGE(attempted)}\nexit 0\n` },
    });
    const run = app.fast();
    await passes(run);
    assert.equal(fs.existsSync(attempted), true, 'quick.sh ran and tried');
    assert.equal(run.report(), 'locked\n');
  });
});

describe('#705 with the real guard', () => {
  /** A guard whose "Agent review" entry check is the fast gate, with a test call that takes `testSeconds`. */
  function gate(options: { timeoutMs: number; testSeconds: number; locks: string }) {
    const app = fixture({ locks: options.locks, inTest: `  sleep ${options.testSeconds}` });
    // PATH is set inside the command: the login shell of the runner rebuilds it from /etc/profile.
    const command = `PATH="${app.bin}:$PATH" bash "$SYMPHONY_WORKFLOW_DIR/checks/laravel.sh"`;
    const config = makeWorkflow(
      baseFront(path.dirname(app.repo), {
        claude: { turn_timeout_ms: options.timeoutMs + 90_000 },
        checks: { on_enter: { 'Agent review': [{ name: 'fast', command, timeout_ms: options.timeoutMs }] } },
      }),
    ).config;
    const manager = new WorkspaceManager(
      { root: path.dirname(app.repo), hooks: config.hooks, workflowDir: ROOT },
      { PATH: process.env.PATH, TMPDIR: options.locks, SYMPHONY_ISSUE_REPOSITORY: 'acme/app' },
      Logger.silent(),
    );
    const timedOut: CheckRecord[] = [];
    const params: GuardParams = {
      role: null,
      config,
      workspace: { path: app.repo, key: path.basename(app.repo), createdNow: false },
      issue: () => ({ id: '1', identifier: 'acme/app#1' }),
      manager,
      signal: new AbortController().signal,
      timeouts: {
        head: async () => 'abc',
        blocked: () => false,
        started: () => undefined,
        timedOut: (record) => (timedOut.push(record), false),
        passed: () => undefined,
        integrated: () => undefined,
        reached: () => false,
      },
    };
    return { app, timedOut, move: () => createGuard(params)('Agent review') };
  }

  it('a fast gate that waited for the lock still has its full time limit', async () => {
    const locks = tempDir('symphony-705-locks-');
    const holder = fixture({ locks });
    // 15 s limit, 11 s of tests, 5 s of waiting (below half the limit): together over the limit, each well below it.
    const h = gate({ timeoutMs: 15_000, testSeconds: 11, locks });
    const a = await holding(holder);
    const release = setTimeout(holder.release, 5_000);
    try {
      const started = Date.now();
      const decision = await h.move();
      const ms = Date.now() - started;
      assert.equal(decision.allow, true, decision.allow ? '' : decision.message);
      assert.ok(ms > 15_200, `waited and ran past its own limit: ${ms}ms`);
      assert.equal(h.timedOut.length, 0);
      assert.equal(h.app.testCalls().length, 1);
    } finally {
      clearTimeout(release);
      holder.release();
    }
    await passes(a);
  });

  it('a fast gate that finds the lock taken and has no time to get it is busy, not a timeout', async () => {
    const locks = tempDir('symphony-705-locks-');
    const holder = fixture({ locks });
    const h = gate({ timeoutMs: 6_000, testSeconds: 0, locks });
    const a = await holding(holder);
    const decision = await h.move();
    assert.equal(decision.allow, false, 'the lock was never free');
    assert.match(decision.allow ? '' : decision.message, /busy/);
    assert.equal(h.timedOut.length, 0, 'busy is not counted as a timeout');
    assert.deepEqual(h.app.testCalls(), []);
    holder.release();
    await passes(a);
  });
});
