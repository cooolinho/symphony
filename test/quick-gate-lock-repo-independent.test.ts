/**
 * Issue #705, group 2: the repository's own quick script (`.symphony/checks/quick.sh` of the base branch), the lock of
 * the fast gate and the unchanged full suite (`laravel.sh --full`, "In review"). Each test runs the real scripts against
 * a bare origin, clones on pushed feature branches and fake php/composer/pint/phpstan that log their calls. Lock files
 * live in a TMPDIR of the test's own.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { tempDir } from './helpers.ts';

const SCRIPT = path.resolve('checks/laravel.sh');
const WORKFLOW_DIR = path.resolve('.');
const QUICK = '.symphony/checks/quick.sh';

/**
 * Fake php: logs argv and cwd; a test run fails when a test file (the given ones, else all under tests/) contains
 * FAILING_TEST. With BARRIER_LOG, a test run appends `start <id>`, waits until another run has started too (at most
 * BARRIER_MS) and appends `end <id>`: overlapping runs log start,start,end,end, serialised ones start,end,start,end.
 */
const FAKE_PHP = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: ['php', ...args], cwd: process.cwd() }) + '\\n');
if (args[0] !== 'artisan' || args[1] !== 'test') process.exit(0);
const walk = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]) : [];
const given = args.slice(2).filter((arg) => !arg.startsWith('-'));
const failing = (given.length ? given : walk('tests')).some((file) => fs.readFileSync(file, 'utf8').includes('FAILING_TEST'));
const finish = () => { console.log(failing ? 'Tests: 1 failed' : 'Tests: 1 passed'); process.exit(failing ? 1 : 0); };
const log = process.env.BARRIER_LOG;
if (!log) finish();
else {
  const id = process.env.BARRIER_ID;
  fs.appendFileSync(log, 'start ' + id + '\\n');
  const until = Date.now() + Number(process.env.BARRIER_MS);
  const poll = () => {
    const other = fs.readFileSync(log, 'utf8').split('\\n').some((line) => line.startsWith('start ') && line !== 'start ' + id);
    if (!other && Date.now() < until) return setTimeout(poll, 20);
    fs.appendFileSync(log, 'end ' + id + '\\n');
    finish();
  };
  poll();
}
`;

const FAKE_COMPOSER = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: ['composer', ...args], cwd: process.cwd() }) + '\\n');
const scripts = JSON.parse(fs.readFileSync('composer.json', 'utf8')).scripts || {};
if (args[0] === 'run-script' && args[1] === '--list') {
  console.error('scripts:');
  for (const name of Object.keys(scripts)) console.log('  ' + name + '  Runs the ' + name + ' script as defined in composer.json');
}
`;

const FAKE_TOOL = (name: string) => `#!${process.execPath}
require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: ['${name}', ...process.argv.slice(2)], cwd: process.cwd() }) + '\\n');
`;

/** A quick.sh that records that it ran and what it got, then exits with `status`. */
const quickScript = (marker: string, status = 0) => `echo "ran=${marker}" >> "$QUICK_LOG"
{
  echo "cwd=$(pwd -P)"
  echo "base=\${SYMPHONY_BASE_BRANCH-}"
  echo "app=\${SYMPHONY_LARAVEL_APP_PATH-}"
  echo "parallel=\${SYMPHONY_TEST_PARALLEL-}"
  echo "quick=\${SYMPHONY_QUICK_CHECK-}"
  echo "lock=\${SYMPHONY_CHECK_LOCK_FILE-}"
} >> "$QUICK_LOG"
exit ${status}
`;

interface Options {
  /** `.symphony/checks/quick.sh` committed on the base branch `main`. */
  quick?: string;
  appDir?: string;
  scripts?: Record<string, string>;
  laravel?: boolean;
  /** Extra files on `main`, relative to the app. */
  files?: Record<string, string>;
}

interface Fixture {
  root: string;
  seed: string;
  origin: string;
  repo: string;
  bin: string;
  log: string;
  quickLog: string;
  tmp: string;
  appDir: string;
}

/** A test env without the parent's variables that steer the checks, and without the host's git configuration. */
function hermeticEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SYMPHONY_|DB_|DOCKER_|MYSQL_|GIT_)/.test(key)));
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args], {
    cwd,
    encoding: 'utf8',
    env: hermeticEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
}

function put(root: string, name: string, content: string, mode?: number): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? undefined : { mode });
}

function commitAll(cwd: string, message: string): void {
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
}

/** A clone of origin on a pushed feature branch with one changed test file, with vendor/. */
function workspace(f: Pick<Fixture, 'root' | 'origin' | 'appDir'>, name: string, testContent = '<?php // mine\n'): string {
  const repo = path.join(f.root, name);
  git(f.root, 'clone', '-q', f.origin, repo);
  git(repo, 'checkout', '-q', '-b', `feature-${name}`);
  const app = path.join(repo, f.appDir);
  if (fs.existsSync(path.join(app, 'composer.json'))) {
    put(app, 'tests/Feature/MineTest.php', testContent);
    commitAll(repo, 'feature');
  }
  git(repo, 'push', '-q', '-u', 'origin', `feature-${name}`);
  put(app, 'vendor/autoload.php', '<?php\n');
  put(app, 'vendor/bin/pint', FAKE_TOOL('pint'), 0o755);
  put(app, 'vendor/bin/phpstan', FAKE_TOOL('phpstan'), 0o755);
  return repo;
}

function fixture(options: Options = {}): Fixture {
  const root = tempDir('symphony-quick-lock-');
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const bin = path.join(root, 'bin');
  const tmp = path.join(root, 'tmp');
  const appDir = options.appDir ?? '';
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(seed);
  fs.mkdirSync(tmp);
  git(seed, 'init', '-q', '-b', 'main');
  put(seed, '.gitignore', 'vendor/\n');
  const app = path.join(seed, appDir);
  const files: Record<string, string> = {
    'app/Old.php': '<?php // old\n',
    'composer.json': JSON.stringify({ scripts: options.scripts ?? {} }),
    'phpstan.neon': 'parameters: {}\n',
    'tests/Unit/UntouchedTest.php': '<?php // untouched\n',
    ...options.files,
  };
  if (options.laravel !== false) files.artisan = '<?php\n';
  for (const [name, content] of Object.entries(files)) put(app, name, content);
  if (options.quick !== undefined) put(seed, QUICK, options.quick);
  commitAll(seed, 'init');
  git(seed, 'push', '-q', origin, 'main');

  put(bin, 'php', FAKE_PHP, 0o755);
  put(bin, 'composer', FAKE_COMPOSER, 0o755);
  const log = path.join(root, 'calls.log');
  const quickLog = path.join(root, 'quick.log');
  fs.writeFileSync(log, '');
  fs.writeFileSync(quickLog, '');
  const repo = workspace({ root, origin, appDir }, 'repo');
  return { root, seed, origin, repo, bin, log, quickLog, tmp, appDir };
}

/** Commits the given files (paths from the repository root; null deletes) on the feature branch and pushes it. */
function change(f: Fixture, files: Record<string, string | null>): void {
  for (const [name, content] of Object.entries(files)) {
    if (content === null) git(f.repo, 'rm', '-q', name);
    else put(f.repo, name, content);
  }
  commitAll(f.repo, 'change');
  git(f.repo, 'push', '-q');
}

function checkEnv(f: Fixture, env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...hermeticEnv(),
    PATH: `${f.bin}${path.delimiter}${process.env.PATH}`,
    TMPDIR: f.tmp,
    FAKE_LOG: f.log,
    QUICK_LOG: f.quickLog,
    SYMPHONY_ISSUE_REPOSITORY: 'acme/app',
    SYMPHONY_WORKFLOW_DIR: WORKFLOW_DIR,
    ...env,
  };
}

interface Result {
  status: number | null;
  out: string;
}

interface Running {
  done: Promise<Result>;
  /** Kills the whole process group of this run, like Symphony does at a check timeout. */
  kill: (signal?: NodeJS.Signals) => void;
}

/** Starts `bash <args>` in its own process group, with a hard time limit. */
function start(cwd: string, env: NodeJS.ProcessEnv, args: string[], limitMs = 60_000): Running {
  const child = spawn('bash', args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk) => (out += chunk));
  child.stderr.on('data', (chunk) => (out += chunk));
  let closed = false;
  const kill = (signal: NodeJS.Signals = 'SIGKILL') => {
    if (child.pid === undefined || closed) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      // the group is gone already
    }
  };
  const timer = setTimeout(() => kill(), limitMs);
  const done = new Promise<Result>((resolve) =>
    child.on('close', (status) => {
      closed = true;
      clearTimeout(timer);
      resolve({ status, out });
    }),
  );
  return { done, kill };
}

/** Runs the fast gate (or `laravel.sh` with `args`) to its end. */
async function gate(f: Fixture, env: NodeJS.ProcessEnv = {}, args: string[] = [], cwd = f.repo): Promise<Result> {
  const running = start(cwd, checkEnv(f, env), [SCRIPT, ...args]);
  try {
    return await running.done;
  } finally {
    running.kill();
  }
}

/** The command of the "In review" check `ci`, taken from WORKFLOW.md. */
function inReviewCommand(): string {
  const text = fs.readFileSync(path.join(WORKFLOW_DIR, 'WORKFLOW.md'), 'utf8');
  const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  const checks = (parse(frontMatter) as { checks: { on_enter: Record<string, { name: string; command: string }[]> } }).checks;
  const ci = checks.on_enter['In review']?.find((check) => check.name === 'ci');
  assert.ok(ci, 'WORKFLOW.md has no "ci" check for "In review"');
  return ci.command;
}

async function inReview(f: Fixture, env: NodeJS.ProcessEnv = {}): Promise<Result> {
  const running = start(f.repo, checkEnv(f, env), ['-c', inReviewCommand()]);
  try {
    return await running.done;
  } finally {
    running.kill();
  }
}

function read(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

const calls = (f: Fixture) => read(f.log).map((line) => JSON.parse(line) as { cmd: string[]; cwd: string });

/** The `php artisan test ...` and `composer run-script test` calls, as command lines. */
const testCalls = (f: Fixture) =>
  calls(f)
    .map((c) => c.cmd.join(' '))
    .filter((c) => c.startsWith('php artisan test') || c === 'composer run-script test');

const quickRuns = (f: Fixture) => read(f.quickLog).filter((line) => line.startsWith('ran=')).map((line) => line.slice(4));

/** What the quick script recorded about its environment. */
function quickSaw(f: Fixture): Record<string, string> {
  return Object.fromEntries(read(f.quickLog).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

async function until(condition: () => boolean, what: string, limitMs = 30_000): Promise<void> {
  const end = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds `<TMPDIR>/symphony-checks/<file>` from another process group until `release` is called. */
async function holdLock(f: Fixture, file: string): Promise<{ file: string; release: () => void }> {
  const dir = path.join(f.tmp, 'symphony-checks');
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, file);
  const ready = path.join(f.tmp, `${file}.held`);
  const holder = start(f.tmp, hermeticEnv(), ['-c', 'exec flock "$1" bash -c \'touch "$0"; exec sleep 60\' "$2"', 'hold', lock, ready]);
  try {
    await until(() => fs.existsSync(ready), 'the lock holder', 10_000);
  } catch (error) {
    holder.kill();
    throw error;
  }
  return { file: lock, release: () => holder.kill() };
}

const barrier = (f: Fixture, id: string, ms: number): NodeJS.ProcessEnv => ({
  BARRIER_LOG: path.join(f.root, 'barrier.log'),
  BARRIER_ID: id,
  BARRIER_MS: String(ms),
});

const events = (f: Fixture) => read(path.join(f.root, 'barrier.log'));

interface Contender {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Arguments of bash; default: the fast gate. */
  args?: string[];
}

/** Starts both checks at the same time and returns the kinds of the test step events in order. */
async function race(f: Fixture, barrierMs: number, contenders: [Contender, Contender]): Promise<string[]> {
  const running = contenders.map((c, i) =>
    start(c.cwd, checkEnv(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '60', ...barrier(f, `run${i}`, barrierMs), ...c.env }), c.args ?? [SCRIPT], 90_000),
  );
  try {
    for (const result of await Promise.all(running.map((r) => r.done))) assert.equal(result.status, 0, result.out);
  } finally {
    for (const r of running) r.kill();
  }
  return events(f).map((line) => line.split(' ')[0] as string);
}

const SERIAL = ['start', 'end', 'start', 'end'];
const OVERLAP = ['start', 'start', 'end', 'end'];
/** How long a test step waits for the other one where they must not overlap. */
const ALONE_MS = 5_000;
/** How long it waits where they may overlap; it ends as soon as the other one started. */
const MEET_MS = 30_000;

const busy = (file: string, seconds: number) => `busy: another "quick" check held ${file} for ${seconds}s; not run, Symphony retries later`;

describe('A: "In review" still runs the full suite', () => {
  it('the WORKFLOW.md command of "In review" runs the whole suite, also when no test file changed', async () => {
    const f = fixture();
    change(f, { 'tests/Feature/MineTest.php': null, 'app/New.php': '<?php // new\n' });
    const result = await inReview(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testCalls(f), ['php artisan test']);
  });

  it('runs the whole suite, not quick.sh, although the base branch has a quick.sh', async () => {
    const f = fixture({ quick: quickScript('base') });
    const result = await inReview(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testCalls(f), ['php artisan test']);
    assert.deepEqual(quickRuns(f), []);
  });

  it('laravel.sh --full run directly runs the whole suite of an app in a subfolder, not quick.sh', async () => {
    const f = fixture({ appDir: 'laravel', quick: quickScript('base') });
    const result = await gate(f, {}, ['--full']);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testCalls(f), ['php artisan test']);
    assert.deepEqual(quickRuns(f), []);
  });

  it('laravel.sh --full keeps running the composer test script', async () => {
    const f = fixture({ scripts: { test: 'vendor/bin/pest' } });
    const result = await gate(f, {}, ['--full']);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testCalls(f), ['composer run-script test']);
  });

  it('a broken test in an unchanged file passes the fast gate and fails "In review"', async () => {
    const f = fixture({ files: { 'tests/Unit/BrokenTest.php': '<?php // FAILING_TEST\n' } });
    const fast = await gate(f);
    assert.equal(fast.status, 0, fast.out);
    assert.deepEqual(testCalls(f), ['php artisan test tests/Feature/MineTest.php']);
    const full = await inReview(f);
    assert.equal(full.status, 1, full.out);
    assert.equal(testCalls(f).at(-1), 'php artisan test');
  });
});

describe("B: the repository's quick.sh of the base branch takes precedence", () => {
  it('replaces only the test step: style and analysis still run, and the output names it', async () => {
    const f = fixture({ quick: quickScript('base'), scripts: { test: 'vendor/bin/pest' } });
    const result = await gate(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(quickRuns(f), ['base']);
    assert.deepEqual(testCalls(f), [], 'neither the changed test files nor composer test run');
    const made = calls(f).map((c) => c.cmd[0]);
    assert.ok(made.includes('pint'), 'style still runs');
    assert.ok(made.includes('phpstan'), 'static analysis still runs');
    const lines = result.out.split('\n');
    assert.ok(lines.includes(`tests: ${QUICK} from origin/main`), result.out);
    const steps = lines.slice(lines.lastIndexOf('steps:') + 1);
    assert.ok(steps.some((line) => /^ {2}test selection {2}\d+s {2}\.symphony\/checks\/quick\.sh from origin\/main$/.test(line)), result.out);
    assert.ok(steps.some((line) => /^ {2}\.symphony\/checks\/quick\.sh {2}.*\d+s {2}ok$/.test(line)), result.out);
  });

  it('runs even when the branch changed no test file', async () => {
    const f = fixture({ quick: quickScript('base') });
    change(f, { 'tests/Feature/MineTest.php': null });
    const result = await gate(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(quickRuns(f), ['base']);
  });

  it('runs in the repository root with the base branch, the app path, the check env and the held lock', async () => {
    const f = fixture({ appDir: 'laravel', quick: quickScript('base') });
    const result = await gate(f, { SYMPHONY_TEST_PARALLEL: '3' });
    assert.equal(result.status, 0, result.out);
    const saw = quickSaw(f);
    assert.equal(saw.cwd, fs.realpathSync(f.repo));
    assert.equal(saw.base, 'main');
    assert.ok(path.isAbsolute(saw.app ?? ''), `app path "${saw.app}"`);
    assert.equal(fs.realpathSync(saw.app as string), fs.realpathSync(path.join(f.repo, 'laravel')));
    assert.equal(saw.parallel, '3');
    assert.equal(saw.quick, '1');
    assert.equal(saw.lock, path.join(f.tmp, 'symphony-checks', 'acme_app-quick.lock'));
  });

  it('gets an absolute app path also when SYMPHONY_LARAVEL_APP_PATH is relative', async () => {
    const f = fixture({ appDir: 'laravel', quick: quickScript('base') });
    const result = await gate(f, { SYMPHONY_LARAVEL_APP_PATH: 'laravel' });
    assert.equal(result.status, 0, result.out);
    const saw = quickSaw(f);
    assert.equal(saw.cwd, fs.realpathSync(f.repo));
    assert.ok(path.isAbsolute(saw.app ?? ''), `app path "${saw.app}"`);
    assert.equal(fs.realpathSync(saw.app as string), fs.realpathSync(path.join(f.repo, 'laravel')));
  });

  it('is read from SYMPHONY_BASE_BRANCH, not from the default branch', async () => {
    const f = fixture({ quick: quickScript('main') });
    git(f.seed, 'checkout', '-q', '-b', 'develop');
    put(f.seed, QUICK, quickScript('develop'));
    commitAll(f.seed, 'develop quick');
    git(f.seed, 'push', '-q', f.origin, 'develop');
    const result = await gate(f, { SYMPHONY_BASE_BRANCH: 'develop' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(quickRuns(f), ['develop']);
    assert.equal(quickSaw(f).base, 'develop');
    assert.ok(result.out.split('\n').includes(`tests: ${QUICK} from origin/develop`), result.out);
  });

  const exits: [number, number][] = [[0, 0], [78, 0], [1, 1], [2, 2], [75, 75], [3, 1], [124, 1], [127, 1]];
  for (const [from, to] of exits) {
    it(`turns exit ${from} of quick.sh into exit ${to}`, async () => {
      const f = fixture({ quick: quickScript('base', from) });
      const result = await gate(f);
      assert.deepEqual(quickRuns(f), ['base'], result.out);
      assert.equal(result.status, to, result.out);
    });
  }

  it('shows the end of the output of a failing quick.sh', async () => {
    const f = fixture({ quick: 'for i in $(seq 1 2000); do echo "noise line $i"; done\necho "THE REAL REASON"\nexit 1\n' });
    const result = await gate(f);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /THE REAL REASON/);
  });

  it('may call laravel.sh --full under SYMPHONY_CHECK_LOCK_SCOPE=host-all without a deadlock', async () => {
    const f = fixture({ quick: 'echo "ran=nested" >> "$QUICK_LOG"\nbash "$SYMPHONY_WORKFLOW_DIR/checks/laravel.sh" --full\n' });
    const result = await gate(f, { SYMPHONY_CHECK_LOCK_SCOPE: 'host-all', SYMPHONY_CHECK_LOCK_WAIT_S: '10' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testCalls(f), ['php artisan test']);
    assert.deepEqual(quickRuns(f), ['nested']);
  });

  it('may call laravel.sh only with --full: a nested fast gate is exit 2 and runs no test', async () => {
    const f = fixture({ quick: 'bash "$SYMPHONY_WORKFLOW_DIR/checks/laravel.sh"\n' });
    const result = await gate(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '10' });
    assert.equal(result.status, 2, result.out);
    assert.match(result.out, /--full/);
    assert.deepEqual(testCalls(f), []);
  });

  it('is not run in a repository without a Laravel app', async () => {
    const f = fixture({ laravel: false, quick: quickScript('base', 1) });
    const result = await gate(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(quickRuns(f), []);
  });
});

describe("C: only the base branch's quick.sh counts", () => {
  it('ignores a quick.sh that only the pull request branch adds', async () => {
    const f = fixture();
    change(f, { [QUICK]: quickScript('branch') });
    const result = await gate(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(quickRuns(f), []);
    assert.deepEqual(testCalls(f), ['php artisan test tests/Feature/MineTest.php']);
  });

  it('runs the base version although the pull request branch weakens it', async () => {
    const f = fixture({ quick: quickScript('base', 1) });
    change(f, { [QUICK]: quickScript('branch', 0) });
    const result = await gate(f);
    assert.equal(result.status, 1, result.out);
    assert.deepEqual(quickRuns(f), ['base']);
  });

  it('runs the base version although the pull request branch deletes it', async () => {
    const f = fixture({ quick: quickScript('base') });
    change(f, { [QUICK]: null });
    const result = await gate(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(quickRuns(f), ['base']);
    assert.deepEqual(testCalls(f), []);
  });

  it('runs the version origin has now, not the one of the time of the clone', async () => {
    const f = fixture({ quick: quickScript('old') });
    put(f.seed, QUICK, quickScript('new'));
    commitAll(f.seed, 'new quick');
    git(f.seed, 'push', '-q', f.origin, 'main');
    const result = await gate(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(quickRuns(f), ['new']);
  });
});

describe('D: two fast gates of one lock scope run one after the other', () => {
  it('default scope (repository): two workspaces of one repository', async () => {
    const f = fixture();
    const second = workspace(f, 'second');
    assert.deepEqual(await race(f, ALONE_MS, [{ cwd: f.repo }, { cwd: second }]), SERIAL);
  });

  it('default scope: also when the test step is the quick.sh of the repository', async () => {
    const f = fixture({ quick: 'cd "$SYMPHONY_LARAVEL_APP_PATH" && php artisan test\n' });
    const second = workspace(f, 'second');
    assert.deepEqual(await race(f, ALONE_MS, [{ cwd: f.repo }, { cwd: second }]), SERIAL);
  });

  it('counter case: different repositories may overlap under scope repository', async () => {
    const f = fixture();
    const second = workspace(f, 'second');
    const order = await race(f, MEET_MS, [{ cwd: f.repo }, { cwd: second, env: { SYMPHONY_ISSUE_REPOSITORY: 'acme/other' } }]);
    assert.deepEqual(order, OVERLAP);
  });

  it('scope host: different repositories run one after the other', async () => {
    const f = fixture();
    const second = workspace(f, 'second');
    const env = { SYMPHONY_CHECK_LOCK_SCOPE: 'host' };
    const order = await race(f, ALONE_MS, [{ cwd: f.repo, env }, { cwd: second, env: { ...env, SYMPHONY_ISSUE_REPOSITORY: 'acme/other' } }]);
    assert.deepEqual(order, SERIAL);
  });

  it('counter case: under scope host a fast gate and a ci check may overlap', async () => {
    const f = fixture();
    const second = workspace(f, 'second');
    const env = { SYMPHONY_CHECK_LOCK_SCOPE: 'host' };
    const order = await race(f, MEET_MS, [{ cwd: f.repo, env }, { cwd: second, env, args: ['-c', inReviewCommand()] }]);
    assert.deepEqual(order, OVERLAP);
  });

  it('scope host-all: a fast gate and the "In review" ci check of another repository run one after the other', async () => {
    const f = fixture();
    const second = workspace(f, 'second');
    const env = { SYMPHONY_CHECK_LOCK_SCOPE: 'host-all' };
    const order = await race(f, ALONE_MS, [
      { cwd: f.repo, env },
      { cwd: second, env: { ...env, SYMPHONY_ISSUE_REPOSITORY: 'acme/other' }, args: ['-c', inReviewCommand()] },
    ]);
    assert.deepEqual(order, SERIAL);
  });

  it('a failing fast gate releases the lock for the one that waits', async () => {
    const f = fixture();
    const failing = workspace(f, 'failing', '<?php // FAILING_TEST\n');
    const env = (id: string) => checkEnv(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '60', ...barrier(f, id, ALONE_MS) });
    const first = start(failing, env('failing'), [SCRIPT]);
    let next: Running | undefined;
    try {
      await until(() => events(f).includes('start failing'), 'the first test step');
      next = start(f.repo, env('next'), [SCRIPT]);
      const [a, b] = await Promise.all([first.done, next.done]);
      assert.equal(a.status, 1, a.out);
      assert.equal(b.status, 0, b.out);
      assert.deepEqual(events(f), ['start failing', 'end failing', 'start next', 'end next']);
    } finally {
      first.kill();
      next?.kill();
    }
  });

  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    it(`a fast gate aborted with ${signal} holds the lock while it runs and does not leave it stuck`, async () => {
      const f = fixture();
      const second = workspace(f, 'second');
      const first = start(f.repo, checkEnv(f, barrier(f, 'hanging', 60_000)), [SCRIPT]);
      try {
        await until(() => events(f).includes('start hanging'), 'the hanging test step');
        const meanwhile = await gate(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '1' }, [], second);
        assert.equal(meanwhile.status, 75, meanwhile.out);
        first.kill(signal);
        await first.done;
        const after = await gate(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '10' }, [], second);
        assert.equal(after.status, 0, after.out);
      } finally {
        first.kill();
      }
    });
  }
});

describe('E: a lock held longer than the wait ends the fast gate with exit 75, without tests', () => {
  const scopes: [string | undefined, string][] = [
    [undefined, 'acme_app-quick.lock'],
    ['repository', 'acme_app-quick.lock'],
    ['host', 'host-quick.lock'],
    ['host-all', 'host-all.lock'],
  ];
  for (const [scope, file] of scopes) {
    it(`scope ${scope ?? '(default)'}: ${file}`, async () => {
      const f = fixture();
      const held = await holdLock(f, file);
      try {
        const env = scope === undefined ? {} : { SYMPHONY_CHECK_LOCK_SCOPE: scope };
        const started = Date.now();
        const result = await gate(f, { ...env, SYMPHONY_CHECK_LOCK_WAIT_S: '1' });
        assert.equal(result.status, 75, result.out);
        assert.ok(Date.now() - started >= 900, 'it waited for the lock');
        assert.ok(result.out.split('\n').includes(busy(held.file, 1)), result.out);
        assert.deepEqual(testCalls(f), []);
      } finally {
        held.release();
      }
    });
  }

  it('does not start quick.sh either', async () => {
    const f = fixture({ quick: quickScript('base') });
    const held = await holdLock(f, 'acme_app-quick.lock');
    try {
      const result = await gate(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '0' });
      assert.equal(result.status, 75, result.out);
      assert.deepEqual(quickRuns(f), []);
      assert.deepEqual(testCalls(f), []);
    } finally {
      held.release();
    }
  });

  it('waits at most half of SYMPHONY_CHECK_TIMEOUT_MS', async () => {
    const f = fixture();
    const held = await holdLock(f, 'acme_app-quick.lock');
    try {
      const result = await gate(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '900', SYMPHONY_CHECK_TIMEOUT_MS: '4000' });
      assert.equal(result.status, 75, result.out);
      assert.ok(result.out.split('\n').includes(busy(held.file, 2)), result.out);
      assert.deepEqual(testCalls(f), []);
    } finally {
      held.release();
    }
  });

  it('caps the default wait by the check timeout too', async () => {
    const f = fixture();
    const held = await holdLock(f, 'acme_app-quick.lock');
    try {
      const result = await gate(f, { SYMPHONY_CHECK_TIMEOUT_MS: '2000' });
      assert.equal(result.status, 75, result.out);
      assert.ok(result.out.split('\n').includes(busy(held.file, 1)), result.out);
    } finally {
      held.release();
    }
  });

  it('runs no test while the lock is held, and runs them once it is free', async () => {
    const f = fixture();
    const held = await holdLock(f, 'acme_app-quick.lock');
    const running = start(f.repo, checkEnv(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '45' }), [SCRIPT]);
    try {
      await sleep(3_000);
      assert.deepEqual(testCalls(f), [], 'no test while another check holds the lock');
      held.release();
      const result = await running.done;
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testCalls(f), ['php artisan test tests/Feature/MineTest.php']);
    } finally {
      running.kill();
      held.release();
    }
  });

  it('treats an unknown SYMPHONY_CHECK_LOCK_SCOPE as an environment problem (exit 2), without tests', async () => {
    const f = fixture();
    const result = await gate(f, { SYMPHONY_CHECK_LOCK_SCOPE: 'everywhere' });
    assert.equal(result.status, 2, result.out);
    assert.deepEqual(testCalls(f), []);
  });
});

describe('F: laravel.sh --full takes no lock of its own', () => {
  it('"In review" (repo.sh --lock ci) passes with SYMPHONY_CHECK_LOCK_SCOPE=host-all', async () => {
    const f = fixture();
    const result = await inReview(f, { SYMPHONY_CHECK_LOCK_SCOPE: 'host-all', SYMPHONY_CHECK_LOCK_WAIT_S: '5' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testCalls(f), ['php artisan test']);
  });

  for (const scope of ['repository', 'host', 'host-all']) {
    it(`run directly it does not wait for any check lock (scope ${scope})`, async () => {
      const f = fixture();
      const locks = ['acme_app-quick.lock', 'acme_app-ci.lock', 'host-quick.lock', 'host-ci.lock', 'host-all.lock'];
      const held: { release: () => void }[] = [];
      try {
        for (const file of locks) held.push(await holdLock(f, file));
        const result = await gate(f, { SYMPHONY_CHECK_LOCK_SCOPE: scope, SYMPHONY_CHECK_LOCK_WAIT_S: '1' }, ['--full']);
        assert.equal(result.status, 0, result.out);
        assert.deepEqual(testCalls(f), ['php artisan test']);
      } finally {
        for (const lock of held) lock.release();
      }
    });
  }

  it('"In review" still waits for a held ci lock (exit 75, no test)', async () => {
    const f = fixture();
    const held = await holdLock(f, 'acme_app-ci.lock');
    try {
      const result = await inReview(f, { SYMPHONY_CHECK_LOCK_WAIT_S: '1' });
      assert.equal(result.status, 75, result.out);
      assert.match(result.out, /busy: another "ci" check held /);
      assert.deepEqual(testCalls(f), []);
    } finally {
      held.release();
    }
  });
});
