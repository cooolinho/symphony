import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { StartSessionParams } from '../src/agent/types.ts';
import { Logger } from '../src/log.ts';
import { CHECK_TIMEOUT_BASE_DELAY_MS } from '../src/orchestrator/check-backoff.ts';
import { createGuard, type CheckRecord, type GuardDecision, type GuardParams } from '../src/orchestrator/guard.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import { columnCheckMs, columnWaitBudgetMs, checkToolTimeoutMs, resolveConfig } from '../src/workflow/config.ts';
import { parseWorkflow } from '../src/workflow/loader.ts';
import { WorkspaceManager } from '../src/workspace/manager.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, callTool, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #709: the base branch of checks/laravel.sh, and the wait for a check lock beside the time limit.
// Real check scripts, real guard and runner; only php, composer, pint and the board are fakes.

const ROOT = process.cwd();
const LARAVEL = path.join(ROOT, 'checks/laravel.sh');
const REPO_SH = '"$SYMPHONY_WORKFLOW_DIR/checks/repo.sh"';

const GIT_ENV = { PATH: process.env.PATH, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function write(root: string, name: string, content: string, mode = 0o644): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

function commitAll(cwd: string, message: string): void {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
}

/** Turns `repo` into a clone-like repository with `main` (and origin/HEAD) on a new bare origin, on a pushed branch. */
function publish(repo: string, files: Record<string, string>): void {
  const origin = path.join(tempDir('symphony-709-origin-'), 'origin.git');
  git(path.dirname(origin), 'init', '-q', '--bare', '-b', 'main', origin);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [name, content] of Object.entries(files)) write(repo, name, content);
  commitAll(repo, 'init');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'symphony/issue-1');
  git(repo, 'push', '-q', '-u', 'origin', 'symphony/issue-1');
}

/** Holds `<tmp>/symphony-checks/<file>` from another process group until `release`. */
async function holdLock(tmp: string, file: string): Promise<{ release: () => void }> {
  const dir = path.join(tmp, 'symphony-checks');
  fs.mkdirSync(dir, { recursive: true });
  const ready = path.join(tempDir('symphony-709-held-'), 'ready');
  const holder = spawn('flock', [path.join(dir, file), 'bash', '-c', `touch "${ready}"; sleep 40`], { stdio: 'ignore', detached: true });
  let released = false;
  const release = () => {
    if (released || holder.pid === undefined) return;
    released = true;
    try {
      process.kill(-holder.pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  };
  await until(() => fs.existsSync(ready), 5_000, 'the lock holder');
  return { release };
}

// ---------------------------------------------------------------------------------------------------------------
// checks/laravel.sh and the base branch

const LOG_CALL = (name: string) => `#!${process.execPath}
require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(['${name}', ...process.argv.slice(2)]) + '\\n');
`;
const FAKE_PHP = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['php', ...args]) + '\\n');
if (args[0] === '-l' && fs.readFileSync(args[1], 'utf8').includes('SYNTAX_ERROR')) { console.log('Parse error in ' + args[1]); process.exit(255); }
`;

const APP_FILES = { '.gitignore': 'vendor/\n', artisan: '<?php', 'composer.json': '{}', 'app/Main.php': '<?php' };

/**
 * main -> develop (adds app/OnlyDevelop.php, with a syntax error) -> feature branch (adds app/Feature.php), then
 * develop moves on (app/Later.php) without the feature branch taking it.
 */
function laravelFixture() {
  const repo = tempDir('symphony-709-app-');
  publish(repo, APP_FILES);
  git(repo, 'checkout', '-q', '-b', 'develop', 'main');
  write(repo, 'app/OnlyDevelop.php', '<?php SYNTAX_ERROR');
  commitAll(repo, 'develop');
  git(repo, 'push', '-q', '-u', 'origin', 'develop');
  git(repo, 'checkout', '-q', '-b', 'feature');
  write(repo, 'app/Feature.php', '<?php');
  commitAll(repo, 'feature');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');
  git(repo, 'checkout', '-q', 'develop');
  write(repo, 'app/Later.php', '<?php');
  commitAll(repo, 'develop moves on');
  git(repo, 'push', '-q');
  git(repo, 'checkout', '-q', 'feature');

  const bin = tempDir('symphony-709-bin-');
  write(bin, 'php', FAKE_PHP, 0o755);
  write(bin, 'composer', LOG_CALL('composer'), 0o755);
  write(repo, 'vendor/autoload.php', '<?php');
  write(repo, 'vendor/bin/pint', LOG_CALL('pint'), 0o755);
  const log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');

  const run = (extra: Record<string, string> = {}, args: string[] = []) => {
    fs.writeFileSync(log, '');
    let status = 0;
    let out = '';
    try {
      out = execFileSync('bash', [LARAVEL, ...args], {
        cwd: repo,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: log, ...extra },
      });
    } catch (error) {
      const failed = error as { status: number; stdout: string; stderr: string };
      status = failed.status;
      out = failed.stdout + failed.stderr;
    }
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
    return {
      status,
      out,
      linted: calls.filter((call) => call[0] === 'php' && call[1] === '-l').map((call) => call[2]).sort(),
      pint: calls.filter((call) => call[0] === 'pint').map((call) => call.slice(1)),
      calls,
    };
  };
  return { repo, run };
}

describe('#709 checks/laravel.sh compares with the base branch', () => {
  it('with SYMPHONY_BASE_BRANCH=develop, php -l and the fast Pint see only the branch', () => {
    const result = laravelFixture().run({ SYMPHONY_BASE_BRANCH: 'develop' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(result.linted, ['app/Feature.php']);
    assert.deepEqual(result.pint, [['--test', 'app/Feature.php']]);
  });

  it('with SYMPHONY_BASE_BRANCH=develop, the --full gate lints only the branch too', () => {
    const result = laravelFixture().run({ SYMPHONY_BASE_BRANCH: 'develop' }, ['--full']);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(result.linted, ['app/Feature.php']);
  });

  it('without the variable, or with an empty one, compares with origin/HEAD as before', () => {
    const fixture = laravelFixture();
    for (const env of [{}, { SYMPHONY_BASE_BRANCH: '' }] as Array<Record<string, string>>) {
      const result = fixture.run(env);
      // origin/HEAD is main: develop's broken file is part of the difference and is linted.
      assert.equal(result.status, 1, result.out);
      assert.deepEqual(result.linted, ['app/Feature.php', 'app/OnlyDevelop.php']);
      assert.match(result.out, /Parse error in app\/OnlyDevelop\.php/);
    }
  });

  it('without the variable, follows origin/HEAD when the default branch is develop', () => {
    const fixture = laravelFixture();
    git(fixture.repo, 'remote', 'set-head', 'origin', 'develop');
    const result = fixture.run();
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(result.linted, ['app/Feature.php']);
  });

  it('exits 2 and names the branch when origin/<base> is missing, also with --full and with a local branch of that name', () => {
    const fixture = laravelFixture();
    git(fixture.repo, 'branch', 'release/9.x', 'main');
    for (const args of [[], ['--full']]) {
      const result = fixture.run({ SYMPHONY_BASE_BRANCH: 'release/9.x' }, args);
      assert.equal(result.status, 2, result.out);
      assert.match(result.out, /environment: [^\n]*origin\/release\/9\.x/);
      assert.deepEqual(result.calls, [], 'nothing was checked and nothing passed');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The guard with real checks/repo.sh: waiting for the lock beside the time limit

interface Check {
  name: string;
  command: string;
  timeoutMs: number;
}

/** A guard for "In review" whose column has `budgetMs` of waiting time beside its checks' own limits. */
function gate(checks: Check[], budgetMs: number, scripts: Record<string, string> = {}) {
  const repo = tempDir('symphony-709-ws-');
  publish(repo, Object.fromEntries(Object.entries(scripts).map(([name, body]) => [`.symphony/checks/${name}.sh`, body])));
  const locks = tempDir('symphony-709-locks-');
  const turnTimeoutMs = checks.reduce((sum, check) => sum + check.timeoutMs, 0) + 60_000 + budgetMs;
  const config = makeWorkflow(
    baseFront(path.dirname(repo), {
      claude: { turn_timeout_ms: turnTimeoutMs },
      checks: { on_enter: { 'In review': checks.map((check) => ({ name: check.name, command: check.command, timeout_ms: check.timeoutMs })) } },
    }),
  ).config;
  const manager = new WorkspaceManager(
    { root: path.dirname(repo), hooks: config.hooks, workflowDir: ROOT },
    { PATH: process.env.PATH, TMPDIR: locks, SYMPHONY_ISSUE_REPOSITORY: 'acme/app' },
    Logger.silent(),
  );
  const timedOut: CheckRecord[] = [];
  const params: GuardParams = {
    role: null,
    config,
    workspace: { path: repo, key: path.basename(repo), createdNow: false },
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
  const move = async (): Promise<{ decision: GuardDecision; ms: number }> => {
    const started = Date.now();
    const decision = await createGuard(params)('In review');
    return { decision, ms: Date.now() - started };
  };
  return { repo, locks, move, timedOut, config, turnTimeoutMs };
}

const message = (decision: GuardDecision) => (decision.allow ? '' : decision.message);
const locked = (name: string) => `bash ${REPO_SH} --lock ${name}`;

describe('#709 a run that waited for the lock', () => {
  it('gets its full time limit: wait plus run may exceed timeout_ms', async () => {
    const h = gate([{ name: 'ci', command: locked('ci'), timeoutMs: 6_000 }], 30_000, { ci: 'sleep 5\necho done' });
    const held = await holdLock(h.locks, 'acme_app-ci.lock');
    const release = setTimeout(held.release, 2_000);
    try {
      const { decision, ms } = await h.move();
      assert.equal(decision.allow, true, message(decision));
      assert.ok(ms > 6_200, `waited and ran past its own limit: ${ms}ms`);
      assert.equal(h.timedOut.length, 0);
    } finally {
      clearTimeout(release);
      held.release();
    }
  });

  it('does not start when the column has no waiting time left and the lock is taken (busy)', async () => {
    const marker = path.join(tempDir(), 'ran');
    const h = gate([{ name: 'ci', command: locked('ci'), timeoutMs: 20_000 }], 0, { ci: `touch ${marker}` });
    const held = await holdLock(h.locks, 'acme_app-ci.lock');
    try {
      const { decision, ms } = await h.move();
      assert.equal(decision.allow, false);
      assert.ok(ms < 5_000, `did not wait: ${ms}ms`);
      assert.equal(fs.existsSync(marker), false, 'the check did not run');
      assert.equal(h.timedOut.length, 0, 'busy is not counted as a timeout');
    } finally {
      held.release();
    }
  });

  it('still runs without waiting time when the lock is free', async () => {
    const marker = path.join(tempDir(), 'ran');
    const h = gate([{ name: 'ci', command: locked('ci'), timeoutMs: 20_000 }], 0, { ci: `touch ${marker}` });
    const { decision } = await h.move();
    assert.equal(decision.allow, true, message(decision));
    assert.equal(fs.existsSync(marker), true);
  });

  it('shares the waiting time of the column: what ci used is gone for prod-smoke', async () => {
    const marker = path.join(tempDir(), 'smoke-ran');
    const h = gate(
      [
        { name: 'ci', command: locked('ci'), timeoutMs: 20_000 },
        { name: 'prod-smoke', command: locked('prod-smoke'), timeoutMs: 20_000 },
      ],
      5_000,
      { ci: 'echo ci', 'prod-smoke': `touch ${marker}` },
    );
    const ci = await holdLock(h.locks, 'acme_app-ci.lock');
    const smoke = await holdLock(h.locks, 'acme_app-prod-smoke.lock');
    // ci gets its lock after about 2.5 s; prod-smoke would get its own after 6.5 s: within 5 s of its own, not of the rest.
    const releases = [setTimeout(ci.release, 2_500), setTimeout(smoke.release, 6_500)];
    try {
      const { decision, ms } = await h.move();
      assert.equal(decision.allow, false, 'prod-smoke was busy');
      assert.equal(fs.existsSync(marker), false, 'prod-smoke did not run');
      assert.ok(ms < 5_000 + 1_500, `the column waited at most its budget: ${ms}ms`);
    } finally {
      releases.forEach(clearTimeout);
      ci.release();
      smoke.release();
    }
  });

  it('never gets more than the budget on top: an exhausted budget leaves the next check only its own limit', async () => {
    const report = '{ echo locked >&3; } 2>/dev/null';
    const h = gate(
      [
        { name: 'ci', command: `sleep 2.2; ${report}; true`, timeoutMs: 3_000 },
        { name: 'prod-smoke', command: `sleep 2; ${report}; sleep 20`, timeoutMs: 3_000 },
      ],
      2_000,
    );
    const { decision, ms } = await h.move();
    assert.equal(decision.allow, false);
    assert.match(message(decision), /time/i);
    assert.deepEqual(h.timedOut.map((record) => record.name), ['prod-smoke']);
    // 2.2 s for ci, 3 s for prod-smoke: below the 8 s of limits plus budget. A second budget would give 7.2 s.
    assert.ok(ms < 6_500, `column took ${ms}ms`);
  });
});

describe('#709 the check command cannot restart its time limit', () => {
  const ATTEMPT = [
    'sleep 1.5',
    'if { echo locked >&3; } 2>/dev/null; then echo descriptor open; fi',
    '{ echo locked >&"${SYMPHONY_CHECK_LOCK_FD:-3}"; } 2>/dev/null',
    'sleep 20',
  ].join('\n');

  for (const flags of ['--lock ci', 'ci']) {
    it(`repo.sh ${flags}: the repository's script reports on descriptor 3 in vain`, async () => {
      const h = gate([{ name: 'ci', command: `bash ${REPO_SH} ${flags}`, timeoutMs: 2_500 }], 30_000, { ci: ATTEMPT });
      const { decision, ms } = await h.move();
      assert.equal(decision.allow, false);
      assert.equal(h.timedOut.length, 1, message(decision));
      assert.doesNotMatch(message(decision), /descriptor open/);
      assert.ok(ms < 3_700, `ended at its limit, not 1.5 s later: ${ms}ms`);
    });
  }

  it('laravel.sh: the tests of the project report on descriptor 3 in vain', async () => {
    const bin = tempDir('symphony-709-bin-');
    write(
      bin,
      'php',
      `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === 'artisan' && process.argv[3] === 'test') {
  setTimeout(() => {
    try { fs.writeSync(3, 'locked\\n'); } catch {}
    setTimeout(() => {}, 20000);
  }, 1500);
}
`,
      0o755,
    );
    // PATH is set inside the command: the login shell of the runner rebuilds it from /etc/profile.
    const h = gate([{ name: 'fast', command: `PATH="${bin}:$PATH" bash "$SYMPHONY_WORKFLOW_DIR/checks/laravel.sh"`, timeoutMs: 2_800 }], 30_000);
    for (const [name, content] of Object.entries(APP_FILES)) write(h.repo, name, content);
    write(h.repo, 'tests/Unit/MainTest.php', '<?php'); // the fast gate runs only changed test files (#705)
    commitAll(h.repo, 'app');
    git(h.repo, 'push', '-q');
    write(h.repo, 'vendor/autoload.php', '<?php');
    const { decision, ms } = await h.move();
    assert.equal(decision.allow, false);
    assert.equal(h.timedOut.length, 1, message(decision));
    assert.ok(ms < 4_000, `ended at its limit, not 1.5 s later: ${ms}ms`);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The column below claude.turn_timeout_ms, and the limit of the tool call

const shipped = parseWorkflow(fs.readFileSync(path.join(ROOT, 'WORKFLOW.md'), 'utf8'));
const shippedConfig = (env: Record<string, string> = {}) =>
  resolveConfig(shipped.config, { workflowPath: path.join(ROOT, 'WORKFLOW.md'), env: { GITHUB_TOKEN: 't', ...env }, trackerDefaults });

describe('#709 a column stays below claude.turn_timeout_ms', () => {
  it('shipped WORKFLOW.md: limits plus the whole waiting budget fit, and the tool call covers them', () => {
    const variants: Array<Record<string, string>> = [
      {},
      { SYMPHONY_CI_TIMEOUT_MS: '600000' },
      { SYMPHONY_CI_TIMEOUT_MS: '2100000', SYMPHONY_SMOKE_TIMEOUT_MS: '1200000' },
      // Less than the 60 s margin is left.
      { SYMPHONY_CI_TIMEOUT_MS: '1799000' },
    ];
    for (const env of variants) {
      const config = shippedConfig(env);
      const turn = config.claude.turnTimeoutMs;
      const tool = checkToolTimeoutMs(config.checks, turn);
      assert.ok(config.checks.onEnter.size >= 3);
      for (const [column, checks] of config.checks.onEnter) {
        const total = columnCheckMs(checks) + columnWaitBudgetMs(checks, turn);
        assert.ok(total < turn, `${column} ${JSON.stringify(env)}: ${total} < ${turn}`);
        assert.ok(columnWaitBudgetMs(checks, turn) >= 0);
        assert.ok(tool > total, `${column} ${JSON.stringify(env)}: tool limit ${tool} covers ${total}`);
      }
    }
  });

  it('docs/configuration.md names the waiting budget of the shipped limits and no longer asks to size timeout_ms for the wait', () => {
    const config = shippedConfig();
    const inReview = config.checks.onEnter.get('in review') ?? [];
    const seconds = columnWaitBudgetMs(inReview, config.claude.turnTimeoutMs) / 1000;
    const configuration = fs.readFileSync(path.join(ROOT, 'docs/configuration.md'), 'utf8');
    assert.ok(configuration.includes(`${seconds} s`), `${seconds} s`);
    assert.ok(configuration.includes('SYMPHONY_CHECK_WAIT_BUDGET_MS'));
    assert.doesNotMatch(configuration, /size it for wait plus run/);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The real orchestrator: the tool call limit of a session, and the pause after repeated timeouts

const BOARD = ['Ready', 'In progress', 'Agent review', 'Blocked', 'In review', 'Done'];

function bench(options: { checks: Record<string, unknown>; claude?: Record<string, unknown>; beforeHandOff?: (locks: string) => Promise<void> }) {
  const root = tempDir('symphony-709-root-');
  const logDir = tempDir('symphony-709-logs-');
  const locks = tempDir('symphony-709-locks-');
  const tracker = new FakeTracker([
    makeIssue({ id: '1', state: 'In progress', updated_at: new Date('2026-01-01T00:00:00Z'), native_ref: { status_updated_at: '2026-01-01T00:00:00.000Z' } }),
  ]);
  tracker.statusOptions = async () => BOARD;
  tracker.boardOwner = () => 'acme';
  tracker.commentOnIssue = async (issue, body) => {
    await tracker.postComment(issue, body);
  };
  const denials: string[] = [];
  const toolLimits: Array<number | undefined> = [];
  const runner = new FakeRunner(async (turn, params: StartSessionParams) => {
    toolLimits.push(params.toolTimeoutMs);
    if (!fs.existsSync(path.join(params.cwd, '.git'))) publish(params.cwd, { '.symphony/checks/ci.sh': 'echo started\nsleep 30\n' });
    await options.beforeHandOff?.(locks);
    const result = await callTool(params, 'report_result', { verdict: 'done', summary: 'Implemented.' });
    if (!result.ok) denials.push(JSON.stringify(result.error));
    return { ok: true, turnId: String(turn), resultText: 'done' };
  });
  const timers = new ManualTimers();
  const front = baseFront(root, {
    tracker: {
      kind: 'github_project',
      provider: { owner: 'acme', project_number: 1, token: 'test-token', repositories: 'acme/app' },
      active_states: ['Ready', 'In progress'],
      terminal_states: ['Done'],
    },
    agent: { max_turns: 4, max_continuations: 5 },
    roles: {
      developer: {
        states: ['Ready', 'In progress'],
        may_move_to: ['In progress', 'Agent review', 'Blocked'],
        result: 'implementation',
        on_result: { done: 'Agent review', blocked: 'Blocked' },
      },
    },
    ...(options.claude !== undefined ? { claude: options.claude } : {}),
    checks: options.checks,
  });
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(front, { dir: ROOT })),
    runner,
    logger: Logger.silent(),
    env: { GITHUB_REPOSITORY: 'acme/app', PATH: process.env.PATH, TMPDIR: locks },
    logDir,
    clock: new ManualClock(),
    timers,
    createAdapter: () => tracker,
  });
  const counts = () => orchestrator.snapshot().counts;
  const resting = () => counts().running === 0 && (counts().retrying === 1 || counts().claimed === 0 || counts().paused === 1);
  const counted = (): number => {
    const file = path.join(logDir, 'state', 'acme_app.json');
    const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    return state.issue_counters?.[0]?.check_timeouts?.attempts.length ?? 0;
  };
  const tick = async () => {
    await orchestrator.tickNow();
    await until(resting, 20_000, 'the issue to rest');
  };
  const retry = async () => {
    const sessions = runner.sessions.length;
    assert.ok(timers.delays().includes(CHECK_TIMEOUT_BASE_DELAY_MS), `pending: ${timers.delays().join(', ')}`);
    timers.fire(CHECK_TIMEOUT_BASE_DELAY_MS);
    await until(() => runner.sessions.length > sessions, 20_000, 'the retry');
    await until(resting, 20_000, 'the issue to rest');
  };
  return { orchestrator, tick, retry, counts, counted, denials, toolLimits };
}

describe('#709 in the orchestrator', () => {
  it('a session gets a tool call limit that covers the column and its whole waiting budget', async () => {
    const turn = 10_000_000;
    const h = bench({
      claude: { turn_timeout_ms: turn },
      checks: {
        timeout_ms: 1_000,
        on_enter: { 'Agent review': [{ name: 'ci', command: 'true', timeout_ms: 100_000 }, { name: 'prod-smoke', command: 'true', timeout_ms: 200_000 }] },
      },
    });
    await h.tick();
    const limit = h.toolLimits[0];
    // Limits (300 s) plus the budget (turn - 300 s - 60 s) are turn - 60 s; the call adds time for the work around them.
    assert.ok(limit !== undefined && limit > turn - 60_000, `tool call limit ${limit}`);
    await h.orchestrator.shutdown(1_000);
  });

  it('two runs that got the lock late and then exceeded timeout_ms pause the issue', async () => {
    const releases: Array<() => void> = [];
    const h = bench({
      checks: { timeout_ms: 5_000, on_enter: { 'Agent review': `SYMPHONY_CHECK_LOCK_SCOPE=host bash ${REPO_SH} --lock ci` } },
      beforeHandOff: async (locks) => {
        const held = await holdLock(locks, 'host-ci.lock');
        setTimeout(held.release, 1_200);
        releases.push(held.release);
      },
    });
    try {
      await h.tick();
      assert.equal(h.counted(), 1, h.denials.join('\n'));
      await h.retry();
      assert.equal(h.counts().paused, 1, h.denials.join('\n'));
      assert.equal(h.orchestrator.snapshot().paused[0]?.source, 'check_timeout');
      // Both runs did start the repository's check: they were no busy runs.
      for (const denial of h.denials) assert.doesNotMatch(denial, /\(busy\)/);
    } finally {
      releases.forEach((release) => release());
      await h.orchestrator.shutdown(1_000);
    }
  });

  it('runs that end busy (exit 75) after waiting are not counted and never pause', async () => {
    const releases: Array<() => void> = [];
    const h = bench({
      checks: { timeout_ms: 4_000, on_enter: { 'Agent review': `SYMPHONY_CHECK_LOCK_SCOPE=host bash ${REPO_SH} --lock ci` } },
      beforeHandOff: async (locks) => {
        // Taken once and held for the whole test: both runs find it busy.
        if (releases.length === 0) releases.push((await holdLock(locks, 'host-ci.lock')).release);
      },
    });
    try {
      await h.tick();
      await h.retry();
      assert.equal(h.denials.length, 2);
      for (const denial of h.denials) assert.match(denial, /did not run: another run held its lock[^\n]*\(busy\)/);
      assert.equal(h.counted(), 0);
      assert.equal(h.counts().paused, 0);
    } finally {
      releases.forEach((release) => release());
      await h.orchestrator.shutdown(1_000);
    }
  });
});
