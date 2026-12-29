import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { trackerDefaults } from '../src/tracker/registry.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { loadWorkflowFile } from '../src/workflow/loader.ts';
import { runProcess } from '../src/workspace/hooks.ts';
import { tempDir } from './helpers.ts';

const SCRIPT = path.resolve('checks/laravel.sh');
const REPO_SCRIPT = path.resolve('checks/repo.sh');

/**
 * Fake php: `-l` fails for files containing SYNTAX_ERROR; `artisan test` fails with FAKE_TEST_FAIL, `artisan test <file>`
 * also for a file containing FAILING_TEST. With LOCK_LOG a test run writes its start and end there and takes 0.4 s.
 */
const FAKE_PHP = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['php', ...args]) + '\\n');
if (args[0] === '-l') {
  if (fs.readFileSync(args[1], 'utf8').includes('SYNTAX_ERROR')) { console.log('Parse error in ' + args[1]); process.exit(255); }
  process.exit(0);
}
if (args[1] === 'test' && process.env.FAKE_ENV_LOG) fs.appendFileSync(process.env.FAKE_ENV_LOG, JSON.stringify([process.env.DB_CONNECTION, process.env.DB_DATABASE, process.env.DB_USERNAME, process.env.DB_PASSWORD]) + '\\n');
if (args[1] === 'test' && process.env.FAKE_TEST_FAIL === 'phpunit') {
  console.log('\\x1b[37;41mERRORS!\\x1b[0m\\n1) Tests\\\\Feature\\\\ClubPageTest::test_color\\nQueryException: Data too long for column \\'color\\'\\n');
  for (let i = 0; i < 400; i++) console.log('/app/vendor/laravel/framework/src/Illuminate/Database/Connection.php:' + i);
  console.log('\\x1b[37;41mTests: 3229, Errors: 1.\\x1b[0m');
  process.exit(1);
}
if (args[1] === 'test' && process.env.FAKE_TEST_FAIL) { console.log('Tests: 1 failed'); process.exit(1); }
if (args[1] === 'test' && args[2] && !args[2].startsWith('-') && fs.readFileSync(args[2], 'utf8').includes('FAILING_TEST')) {
  console.log('   FAILED  Tests\\\\' + args[2].replace(/^.*\\/|\\.php$/g, '') + ' > it breaks');
  process.exit(1);
}
if (args[1] === 'test' && args[2]) console.log('PASSED ' + args[2]);
if (args[1] === 'test' && process.env.LOCK_LOG) {
  fs.appendFileSync(process.env.LOCK_LOG, 'start\\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  fs.appendFileSync(process.env.LOCK_LOG, 'end\\n');
}
`;

/** Fake mysql client: logs its arguments and whether the password came in MYSQL_PWD; FAKE_MYSQL_FAIL makes it fail. */
const FAKE_MYSQL = `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['mysql', ...process.argv.slice(2), 'pwd=' + (process.env.MYSQL_PWD || '')]) + '\\n');
if (process.env.FAKE_MYSQL_FAIL) { console.log('ERROR 1045 (28000): Access denied'); process.exit(1); }
const sql = process.argv.slice(2).find((arg) => arg.startsWith('--execute=')) || '';
if (sql.includes('SHOW DATABASES') && process.env.FAKE_MYSQL_SHOW) console.log(['Database (pattern)', ...process.env.FAKE_MYSQL_SHOW.split(',')].join('\\n'));
`;

/**
 * Fake composer: lists the scripts of composer.json like Composer 2 (heading on stderr, one indented line per script
 * on stdout, unknown options rejected); running one logs it and fails with FAKE_FAIL=<name>.
 */
const FAKE_COMPOSER = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['composer', ...args]) + '\\n');
const scripts = JSON.parse(fs.readFileSync('composer.json', 'utf8')).scripts || {};
if (args[0] === 'run-script' && args[1] === '--list') {
  const unknown = args.slice(2).find((arg) => arg !== '--no-ansi');
  if (unknown !== undefined) { console.error('The "' + unknown + '" option does not exist.'); process.exit(1); }
  console.error('scripts:');
  for (const name of Object.keys(scripts)) console.log('  ' + name + '  Runs the ' + name + ' script as defined in composer.json');
  process.exit(0);
}
if (process.env.FAKE_FAIL === args[1]) { console.log(args[1] + ' broke'); process.exit(1); }
`;

const FAKE_TOOL = (name: string) => `#!${process.execPath}
require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(['${name}', ...process.argv.slice(2)]) + '\\n');
if (process.env.FAKE_FAIL === '${name}') { console.log('${name} broke'); process.exit(1); }
`;

interface Fixture {
  repo: string;
  origin: string;
  log: string;
  bin: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args], { cwd, encoding: 'utf8' });
}

function write(root: string, name: string, content: string, mode?: number): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? undefined : { mode });
}

interface FixtureOptions {
  scripts?: Record<string, string | string[]>;
  phpstan?: boolean;
  vendor?: boolean;
  appDir?: string;
  /** Files of the app on `main`, name to content. */
  main?: Record<string, string>;
  /** Files the feature branch adds or changes; `null` deletes one. */
  branch?: Record<string, string | null>;
  /** `.symphony/checks/quick.sh` on `main`, in the root of the repository. */
  quick?: string;
}

/** The changed test file of {@link fixture}s whose fast gate should run a test. */
const NEW_TEST = 'tests/Feature/NewTest.php';
const WITH_TEST = { branch: { [NEW_TEST]: '<?php' } };

/** A Laravel-looking app on a pushed feature branch, with fake php/composer and vendor/bin tools. */
function fixture(options: FixtureOptions = {}): Fixture {
  const base = tempDir('symphony-checks-');
  const origin = path.join(base, 'origin.git');
  const seed = path.join(base, 'seed');
  const repo = path.join(base, 'repo');
  const bin = path.join(base, 'bin');
  const app = (name: string) => (options.appDir === undefined ? name : `${options.appDir}/${name}`);
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(seed);
  git(seed, 'init', '-q', '-b', 'main');
  write(seed, '.gitignore', 'vendor/\n');
  write(seed, app('artisan'), '<?php');
  write(seed, app('app/Old.php'), '<?php');
  write(seed, app('composer.json'), JSON.stringify({ scripts: options.scripts ?? {} }));
  if (options.phpstan) write(seed, app('phpstan.neon'), 'parameters: {}');
  for (const [name, content] of Object.entries(options.main ?? {})) write(seed, app(name), content);
  if (options.quick !== undefined) write(seed, '.symphony/checks/quick.sh', options.quick);
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'init');
  git(seed, 'push', '-q', origin, 'main');
  git(base, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'feature');
  write(repo, app('app/New.php'), '<?php');
  for (const [name, content] of Object.entries(options.branch ?? {})) {
    if (content === null) fs.rmSync(path.join(repo, app(name)));
    else write(repo, app(name), content);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feature');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');

  if (options.vendor !== false) {
    write(repo, app('vendor/autoload.php'), '<?php');
    write(repo, app('vendor/bin/pint'), FAKE_TOOL('pint'), 0o755);
    write(repo, app('vendor/bin/phpstan'), FAKE_TOOL('phpstan'), 0o755);
  }
  write(base, 'bin/php', FAKE_PHP, 0o755);
  write(base, 'bin/composer', FAKE_COMPOSER, 0o755);
  write(base, 'bin/mysql', FAKE_MYSQL, 0o755);
  const log = path.join(base, 'calls.log');
  fs.writeFileSync(log, '');
  return { repo, origin, log, bin };
}

/**
 * The environment for the check scripts: the parent's without the variables they read (SYMPHONY_*, DB_*, DOCKER_*, MYSQL_*).
 * Symphony's agent sessions set e.g. SYMPHONY_BASE_BRANCH=develop, SYMPHONY_TEST_PARALLEL and SYMPHONY_MYSQL_USER, which
 * changed the scripts' behaviour; GitHub Actions sets none of them. Each test sets what it needs itself.
 */
function hermeticEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SYMPHONY_|DB_|DOCKER_|MYSQL_)/.test(key)));
}

function run(f: Fixture, env: NodeJS.ProcessEnv = {}, cwd = f.repo, args: string[] = [], script = SCRIPT) {
  const result = spawnSync('bash', [script, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log, ...env },
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

/** Commits and pushes what the test changed in the workspace. */
function push(f: Fixture, message = 'change'): void {
  git(f.repo, 'add', '-A');
  git(f.repo, 'commit', '-q', '-m', message);
  git(f.repo, 'push', '-q');
}

/** Like {@link run}, without blocking: for checks that run side by side. */
function start(f: Fixture, env: NodeJS.ProcessEnv = {}, script = SCRIPT, args: string[] = []): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('bash', [script, ...args], { cwd: f.repo, env: { ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log, ...env } });
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (status) => resolve({ status, out }));
  });
}

/** Holds `<TMPDIR>/symphony-checks/<file>` from another process until `release` is called. */
async function holdLock(tmp: string, file: string): Promise<{ release: () => void }> {
  const dir = path.join(tmp, 'symphony-checks');
  fs.mkdirSync(dir, { recursive: true });
  const ready = path.join(tmp, `${file}.held`);
  const holder = spawn('flock', ['-o', path.join(dir, file), 'bash', '-c', `touch "${ready}"; sleep 30`], { stdio: 'ignore' });
  const until = Date.now() + 5_000;
  while (!fs.existsSync(ready)) {
    if (Date.now() > until) throw new Error('the lock holder did not start');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return { release: () => holder.kill('SIGKILL') };
}

/** The arguments of every `php artisan test` call, e.g. `['tests/Feature/NewTest.php']`; `['']` is the full suite. */
function testRuns(f: Fixture): string[] {
  return calls(f).filter((call) => call[0] === 'php' && call[2] === 'test').map((call) => call.slice(3).join(' '));
}

function calls(f: Fixture): string[][] {
  return fs.readFileSync(f.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
}

describe('checks/laravel.sh', () => {
  it('passes on a clean, pushed app with passing tools', () => {
    const f = fixture({ phpstan: true, ...WITH_TEST });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    const names = calls(f).map((c) => c.join(' '));
    assert.ok(names.includes('php -l app/New.php'));
    assert.ok(!names.includes('php -l app/Old.php'), 'only changed files are linted');
    assert.ok(names.includes(`pint --test app/New.php ${NEW_TEST}`));
    assert.ok(names.includes('phpstan analyse --no-progress'));
    assert.deepEqual(testRuns(f), [NEW_TEST], 'only the changed test file runs, not the suite');
  });

  /** The fixture with a `develop` branch ahead of main, and the feature branch on top of develop. */
  function developFixture(): Fixture {
    const f = fixture();
    git(f.repo, 'checkout', '-q', '-b', 'develop', 'origin/main');
    write(f.repo, 'app/Dev.php', '<?php');
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-q', '-m', 'develop');
    git(f.repo, 'push', '-q', 'origin', 'develop');
    git(f.repo, 'checkout', '-q', 'feature');
    git(f.repo, 'merge', '-q', '--no-edit', 'develop');
    git(f.repo, 'push', '-q');
    return f;
  }
  const linted = (f: Fixture) => calls(f).filter((c) => c[0] === 'php' && c[1] === '-l').map((c) => c[2]).sort();

  it('lints only the differences to SYMPHONY_BASE_BRANCH (#709)', () => {
    const f = developFixture();
    const result = run(f, { SYMPHONY_BASE_BRANCH: 'develop' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(linted(f), ['app/New.php']);
  });

  it('lints the differences to origin/HEAD without SYMPHONY_BASE_BRANCH', () => {
    const f = developFixture();
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(linted(f), ['app/Dev.php', 'app/New.php']);
  });

  it('exits 2 and names the branch when origin/<base> does not exist, instead of checking no file (#709)', () => {
    const f = fixture();
    const result = run(f, { SYMPHONY_BASE_BRANCH: 'releases' });
    assert.equal(result.status, 2, result.out);
    assert.match(result.out, /environment: .*origin\/releases/);
    assert.deepEqual(linted(f), []);
  });

  it('prints load lines, the test selection and one step line each last, on success', () => {
    const f = fixture({ phpstan: true, ...WITH_TEST });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /host load at start \(1\/5\/15 min\): .*\d+ CPUs/);
    assert.match(result.out, /host load at end \(1\/5\/15 min\): /);
    assert.match(result.out, /^tests: 1 changed test file\(s\) against origin\/main/m);
    const lines = result.out.trimEnd().split('\n');
    const at = lines.lastIndexOf('steps:');
    assert.ok(at > lines.indexOf('all checks passed'), 'steps come after the verdict');
    assert.deepEqual(lines.slice(at + 1).map((l) => l.replace(/ {2}(\S.*?) {2}\d+s {2}(\S.*)$/, '$1|$2')), ['php -l|ok', 'pint|ok', 'phpstan|ok', 'test selection|1 changed test file(s)', 'php artisan config:clear|ok', 'php artisan test|ok']);
  });

  it('prints the steps last after a failing step, with the output and exit code unchanged', () => {
    const f = fixture({ phpstan: true, ...WITH_TEST });
    const result = run(f, { FAKE_TEST_FAIL: 'phpunit' });
    assert.equal(result.status, 1);
    const lines = result.out.trimEnd().split('\n');
    assert.match(result.out, /php artisan test failed \(exit 1\):/);
    const at = lines.lastIndexOf('steps:');
    assert.ok(at > lines.indexOf('Failed tests:'));
    assert.match(lines[lines.length - 1] ?? '', /^ {2}php artisan test {2}\d+s {2}failed$/);
    assert.match(lines[at - 1] ?? '', /^host load at end/);
    assert.equal(lines.length - at - 1, 6);
  });

  it('prints the steps and the load when the check is terminated, and still drops the MySQL databases', () => {
    const f = fixture();
    write(path.dirname(f.bin), 'bin/php-fake', FAKE_PHP, 0o755);
    write(path.dirname(f.bin), 'bin/php', `#!/bin/sh\n[ "$2" = migrate ] && sleep 30\nexec "${f.bin}/php-fake" "$@"\n`, 0o755);
    const result = spawnSync('bash', ['-c', `set -m; bash "$0" --full & pid=$!; sleep 2; kill -TERM -- -$pid; wait $pid`, SCRIPT], {
      cwd: f.repo,
      encoding: 'utf8',
      env: { ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log, SYMPHONY_CI_DB: 'mysql', SYMPHONY_MYSQL_USER: 'u' },
    });
    assert.equal(result.status, 143, result.stdout + result.stderr);
    const lines = result.stdout.trimEnd().split('\n');
    assert.match(lines[lines.length - 1] ?? '', /^ {2}php artisan migrate {2}\d+s {2}timed out/);
    assert.ok(lines.includes('steps:'));
    assert.ok(calls(f).some((c) => c[0] === 'mysql' && c.some((a) => a.includes('DROP DATABASE IF EXISTS'))));
  });

  it('exits 0 with a message when there is no Laravel app', () => {
    const f = fixture();
    fs.rmSync(path.join(f.repo, 'artisan'));
    const result = run(f);
    assert.equal(result.status, 0);
    assert.match(result.out, /no Laravel app; nothing to check/);
  });

  it('honors SYMPHONY_LARAVEL_APP_PATH', () => {
    const f = fixture();
    const result = run(f, { SYMPHONY_LARAVEL_APP_PATH: path.join(f.repo, 'missing') });
    assert.equal(result.status, 2);
    const empty = tempDir('symphony-checks-empty-');
    assert.match(run(f, { SYMPHONY_LARAVEL_APP_PATH: empty }).out, /no Laravel app/);
  });

  it('finds a single app in a first-level subdirectory', () => {
    const f = fixture({ appDir: 'laravel', ...WITH_TEST });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    const names = calls(f).map((c) => c.join(' '));
    assert.ok(names.includes('php -l app/New.php'), 'changed files are relative to the app');
    assert.deepEqual(testRuns(f), [NEW_TEST]);
  });

  it('exits 2 when several apps are found and none is configured', () => {
    const f = fixture({ appDir: 'laravel' });
    write(f.repo, 'api/artisan', '<?php');
    write(f.repo, 'api/composer.json', '{}');
    const result = run(f);
    assert.equal(result.status, 2);
    assert.match(result.out, /several Laravel apps/);
    assert.match(result.out, /SYMPHONY_LARAVEL_APP_PATH/);
    assert.equal(run(f, { SYMPHONY_LARAVEL_APP_PATH: path.join(f.repo, 'laravel') }).status, 1, 'configured app wins; api/ is untracked');
  });

  it('never treats vendor/ or node_modules/ as the app', () => {
    const f = fixture();
    fs.rmSync(path.join(f.repo, 'artisan'));
    write(f.repo, 'vendor/artisan', '<?php');
    write(f.repo, 'vendor/composer.json', '{}');
    write(f.repo, 'node_modules/artisan', '<?php');
    write(f.repo, 'node_modules/composer.json', '{}');
    const result = run(f);
    assert.equal(result.status, 0);
    assert.match(result.out, /no Laravel app; nothing to check/);
  });

  it('exits 1 on a dirty tree and lists the changes', () => {
    const f = fixture();
    write(f.repo, 'app/Dirty.php', '<?php');
    const result = run(f);
    assert.equal(result.status, 1);
    assert.match(result.out, /not clean/);
    assert.match(result.out, /app\/Dirty\.php/);
  });

  it('exits 1 on an unpushed commit', () => {
    const f = fixture();
    write(f.repo, 'app/Local.php', '<?php');
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-q', '-m', 'local');
    const result = run(f);
    assert.equal(result.status, 1);
    assert.match(result.out, /push the branch/);
  });

  it('exits 1 when the branch has no upstream', () => {
    const f = fixture();
    git(f.repo, 'checkout', '-q', '-b', 'other');
    const result = run(f);
    assert.equal(result.status, 1);
    assert.match(result.out, /push the branch/);
  });

  it('exits 1 on a php -l failure', () => {
    const f = fixture();
    write(f.repo, 'app/Bad.php', '<?php SYNTAX_ERROR');
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-q', '-m', 'bad');
    git(f.repo, 'push', '-q');
    const result = run(f);
    assert.equal(result.status, 1);
    assert.match(result.out, /syntax errors/);
    assert.match(result.out, /app\/Bad\.php/);
  });

  it('exits 1 with the output of failing tests', () => {
    const f = fixture(WITH_TEST);
    const result = run(f, { FAKE_TEST_FAIL: '1' });
    assert.equal(result.status, 1);
    assert.match(result.out, /php artisan test failed/);
    assert.match(result.out, /1 failed/);
  });

  it('lists the failed tests after the tail of a long test output, so they survive the shortening', () => {
    const f = fixture(WITH_TEST);
    const result = run(f, { FAKE_TEST_FAIL: 'phpunit' });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /Tests: 3229, Errors: 1\.\x1b\[0m\n1 of 1 test file\(s\) failed:\n {2}tests\/Feature\/NewTest\.php\n\nFailed tests:\n1\) Tests\\Feature\\ClubPageTest::test_color — QueryException: Data too long for column 'color'\nhost load at end/);
  });

  it('exits 1 on style and static analysis failures', () => {
    const f = fixture({ phpstan: true });
    assert.equal(run(f, { FAKE_FAIL: 'pint' }).status, 1);
    assert.equal(run(f, { FAKE_FAIL: 'phpstan' }).status, 1);
  });

  it('exits 2 without vendor/', () => {
    const f = fixture({ vendor: false });
    const result = run(f);
    assert.equal(result.status, 2);
    assert.match(result.out, /vendor\//);
  });

  it('exits 2 when git fetch fails', () => {
    const f = fixture();
    fs.rmSync(f.origin, { recursive: true });
    const result = run(f);
    assert.equal(result.status, 2);
    assert.match(result.out, /git fetch/);
  });

  it('exits 2 when phpstan is configured but missing', () => {
    const f = fixture({ phpstan: true });
    fs.rmSync(path.join(f.repo, 'vendor/bin/phpstan'));
    assert.equal(run(f).status, 2);
  });

  it('prefers composer scripts over direct tools (the test script only with --full)', () => {
    const f = fixture({ phpstan: true, scripts: { lint: 'x', analyse: 'x', test: 'x' }, ...WITH_TEST });
    const result = run(f, {}, f.repo, ['--full']);
    assert.equal(result.status, 0, result.out);
    const names = calls(f).map((c) => c.join(' '));
    assert.ok(names.includes('composer run-script lint'));
    assert.ok(names.includes('composer run-script analyse'));
    assert.ok(names.includes('composer run-script test'));
    assert.ok(!names.some((n) => n.startsWith('pint') || n.startsWith('phpstan') || n === 'php artisan test'));
    assert.equal(run(f, { FAKE_FAIL: 'test' }, f.repo, ['--full']).status, 1);
  });
});

describe('checks/laravel.sh --full', () => {
  const full = (f: Fixture, env: NodeJS.ProcessEnv = {}) => run(f, env, f.repo, ['--full']);

  it('checks the style of every file, then runs the tests (on the app\'s own database without SYMPHONY_CI_DB)', () => {
    const f = fixture({ phpstan: true });
    const result = full(f);
    assert.equal(result.status, 0, result.out);
    const made = calls(f);
    assert.deepEqual(made.find((call) => call[0] === 'pint'), ['pint', '--test']);
    assert.ok(made.some((call) => call[0] === 'phpstan'));
    assert.ok(made.some((call) => call[0] === 'php' && call[2] === 'test'));
    assert.equal(made.some((call) => call[0] === 'mysql' || call[2] === 'migrate'), false);
  });

  it('runs the tests in parallel with SYMPHONY_CI_PARALLEL when paratest is installed', () => {
    const f = fixture();
    write(f.repo, 'vendor/bin/paratest', FAKE_TOOL('paratest'), 0o755);
    const result = full(f, { SYMPHONY_CI_PARALLEL: '4' });
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /tests in 4 parallel processes/);
    assert.deepEqual(calls(f).find((call) => call[0] === 'php' && call[2] === 'test'), ['php', 'artisan', 'test', '--parallel', '--processes=4', '--drop-databases']);
  });

  it('installs a required but missing paratest when composer.lock is untracked, else runs in one process', () => {
    const f = fixture();
    write(f.repo, 'composer.json', JSON.stringify({ scripts: {}, 'require-dev': { 'brianium/paratest': '^7.8' } }));
    git(f.repo, 'commit', '-qam', 'paratest');
    git(f.repo, 'push', '-q');
    const result = full(f, { SYMPHONY_CI_PARALLEL: '4' });
    assert.equal(result.status, 0, result.out);
    assert.ok(calls(f).some((call) => call.join(' ') === 'composer update brianium/paratest --no-interaction --no-progress --no-scripts'));
    // The fake composer installs nothing: the tests run serially, and say so.
    assert.match(result.out, /no brianium\/paratest: the tests run in one process/);
    assert.deepEqual(calls(f).find((call) => call[0] === 'php' && call[2] === 'test'), ['php', 'artisan', 'test']);

    const plain = fixture();
    const serial = full(plain, { SYMPHONY_CI_PARALLEL: '4' });
    assert.equal(serial.status, 0, serial.out);
    assert.equal(calls(plain).some((call) => call[0] === 'composer' && call[1] === 'update'), false, 'no paratest required: nothing installed');
  });

  it('drops the databases of parallel test processes too, also after failing tests', () => {
    const f = fixture();
    const result = full(f, {
      SYMPHONY_CI_DB: 'mysql',
      SYMPHONY_MYSQL_USER: 'symphony',
      SYMPHONY_WORKSPACE_KEY: 'k',
      FAKE_TEST_FAIL: '1',
      FAKE_MYSQL_SHOW: 'symphony_x_ci_test_1,symphony_x_ci_test_2',
    });
    assert.equal(result.status, 1, result.out);
    const sql = calls(f).filter((call) => call[0] === 'mysql').map((call) => String(call[4]));
    const db = /DROP DATABASE IF EXISTS `(symphony_[0-9a-f]{12}_ci)`; CREATE/.exec(sql[0] ?? '')?.[1] ?? '';
    assert.equal(sql[1], `--execute=SHOW DATABASES LIKE '${db.replaceAll('_', '\\_')}\\_test\\_%'`);
    assert.deepEqual(sql.slice(2), [
      `--execute=DROP DATABASE IF EXISTS \`${db}\``,
      '--execute=DROP DATABASE IF EXISTS `symphony_x_ci_test_1`',
      '--execute=DROP DATABASE IF EXISTS `symphony_x_ci_test_2`',
    ]);
  });

  it('rejects an invalid SYMPHONY_CI_PARALLEL as an environment problem', () => {
    const result = full(fixture(), { SYMPHONY_CI_PARALLEL: 'many' });
    assert.equal(result.status, 2);
    assert.match(result.out, /SYMPHONY_CI_PARALLEL must be a number of processes/);
  });

  it('skips (exit 78) without a Laravel app', () => {
    const f = fixture();
    const empty = tempDir('symphony-no-app-');
    const result = run(f, {}, empty, ['--full']);
    assert.equal(result.status, 78, result.out);
    assert.match(result.out, /no Laravel app/);
  });

  it('with SYMPHONY_CI_DB=mysql: creates a database of its own, migrates, tests against it and drops it', () => {
    const f = fixture();
    const envLog = path.join(path.dirname(f.log), 'env.log');
    const result = full(f, {
      SYMPHONY_CI_DB: 'mysql',
      SYMPHONY_MYSQL_HOST: 'mysql',
      SYMPHONY_MYSQL_USER: 'symphony',
      SYMPHONY_MYSQL_PASSWORD: 's3cret',
      SYMPHONY_WORKSPACE_KEY: 'acme_app_7-abc',
      FAKE_ENV_LOG: envLog,
    });
    assert.equal(result.status, 0, result.out);
    const db = `symphony_${execFileSync('sh', ['-c', "printf %s acme_app_7-abc | sha256sum | cut -c1-12"], { encoding: 'utf8' }).trim()}_ci`;
    assert.match(result.out, new RegExp(`tests against MySQL database ${db}`));
    const made = calls(f);
    const mysql = made.filter((call) => call[0] === 'mysql');
    assert.deepEqual(mysql[0], ['mysql', '--host=mysql', '--port=3306', '--user=symphony', `--execute=DROP DATABASE IF EXISTS \`${db}\`; CREATE DATABASE \`${db}\``, 'pwd=s3cret']);
    assert.equal(mysql[mysql.length - 1]?.[4], `--execute=DROP DATABASE IF EXISTS \`${db}\``, 'dropped at the end');
    const order = made.filter((call) => call[0] === 'php').map((call) => call[2]);
    assert.deepEqual(order.slice(-3), ['config:clear', 'migrate', 'test']);
    assert.deepEqual(JSON.parse(fs.readFileSync(envLog, 'utf8').trim()), ['mysql', db, 'symphony', 's3cret']);
    assert.equal(result.out.includes('s3cret'), false, 'the password never shows up in the output');
  });

  it('drops the database after failing tests too, and exits 2 when MySQL is not usable', () => {
    const f = fixture();
    const env = { SYMPHONY_CI_DB: 'mysql', SYMPHONY_MYSQL_USER: 'symphony', SYMPHONY_WORKSPACE_KEY: 'k' };
    const failing = full(f, { ...env, FAKE_TEST_FAIL: '1' });
    assert.equal(failing.status, 1, failing.out);
    const mysql = calls(f).filter((call) => call[0] === 'mysql');
    assert.match(String(mysql[mysql.length - 1]?.[4]), /^--execute=DROP DATABASE IF EXISTS `symphony_[0-9a-f]{12}_ci`$/);

    assert.equal(full(fixture(), { SYMPHONY_CI_DB: 'mysql' }).status, 2);
    const denied = full(fixture(), { ...env, FAKE_MYSQL_FAIL: '1' });
    assert.equal(denied.status, 2);
    assert.match(denied.out, /environment: cannot create the MySQL database symphony_[0-9a-f]{12}_ci .*Access denied/);
  });
});

describe('checks/repo.sh', () => {
  /** The fixture with `.symphony/checks/<name>.sh` on main (the base branch), optionally changed on the feature branch. */
  function withCheck(name: string, base: string, feature?: string): Fixture {
    const f = fixture();
    const seed = path.join(path.dirname(f.repo), 'seed');
    write(seed, `.symphony/checks/${name}.sh`, base);
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'check');
    git(seed, 'push', '-q', f.origin, 'main');
    git(f.repo, 'fetch', '-q', 'origin');
    git(f.repo, 'merge', '-q', '--no-edit', 'origin/main');
    if (feature !== undefined) {
      write(f.repo, `.symphony/checks/${name}.sh`, feature);
      git(f.repo, 'add', '-A');
      git(f.repo, 'commit', '-q', '-m', 'weaken');
    }
    git(f.repo, 'push', '-q');
    return f;
  }
  const repo = (f: Fixture, args: string[], env: NodeJS.ProcessEnv = {}) => run(f, env, f.repo, args, REPO_SCRIPT);

  it('runs the script of the base branch, not the pull request\'s copy', () => {
    const f = withCheck('prod-smoke', 'echo "base check in $PWD"; exit 1', 'echo weakened; exit 0');
    const result = repo(f, ['prod-smoke']);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /== prod-smoke: \.symphony\/checks\/prod-smoke\.sh from origin\/main/);
    assert.match(result.out, /base check in /);
    assert.equal(result.out.includes('weakened'), false);
  });

  it('runs the fallback without a repository script, and skips (exit 78) without either', () => {
    const f = fixture();
    const fallback = repo(f, ['ci', '--', 'bash', '-c', 'echo fallback ran; exit 0']);
    assert.equal(fallback.status, 0, fallback.out);
    assert.match(fallback.out, /fallback ran/);
    const skipped = repo(f, ['ci']);
    assert.equal(skipped.status, 78, skipped.out);
    assert.match(skipped.out, /no \.symphony\/checks\/ci\.sh on origin\/main; skipped/);
  });

  it('refuses a dirty tree or unpushed commits before running anything', () => {
    const f = withCheck('ci', 'echo ran; exit 0');
    write(f.repo, 'app/Dirty.php', '<?php');
    const result = repo(f, ['ci']);
    assert.equal(result.status, 1);
    assert.match(result.out, /working tree is not clean/);
    assert.equal(result.out.includes('ran'), false);
  });

  it('maps the CI Docker daemon for the script only, with the address of its published ports', () => {
    const f = withCheck('prod-smoke', 'echo "host=$DOCKER_HOST tls=$DOCKER_TLS_VERIFY certs=$DOCKER_CERT_PATH ip=$SYMPHONY_DOCKER_HOST_IP"');
    const result = repo(f, ['prod-smoke'], { SYMPHONY_CI_DOCKER_HOST: 'tcp://localhost:2376', SYMPHONY_CI_DOCKER_CERT_PATH: '/certs/client' });
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /host=tcp:\/\/localhost:2376 tls=1 certs=\/certs\/client ip=127\.0\.0\.1/);
    const without = repo(f, ['prod-smoke']);
    assert.match(without.out, /host= tls= certs= ip=$/m);
  });

  it('--lock runs one check of a name per repository at a time', async () => {
    const f = withCheck('prod-smoke', 'echo "start $$" >> "$LOCK_LOG"; sleep 0.4; echo "end $$" >> "$LOCK_LOG"');
    const lockLog = path.join(path.dirname(f.log), 'lock.log');
    const env = { ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log, LOCK_LOG: lockLog, TMPDIR: tempDir('symphony-locks-'), SYMPHONY_ISSUE_REPOSITORY: 'acme/app' };
    const once = () => new Promise<number | null>((resolve) => spawn('bash', [REPO_SCRIPT, '--lock', 'prod-smoke'], { cwd: f.repo, env, stdio: 'ignore' }).on('exit', resolve));
    assert.deepEqual(await Promise.all([once(), once()]), [0, 0]);
    const lines = fs.readFileSync(lockLog, 'utf8').trim().split('\n').map((line) => line.split(' ')[0]);
    assert.deepEqual(lines, ['start', 'end', 'start', 'end']);
  });

  describe('--lock wait budget', () => {
    const lockEnv = (tmp: string, extra: NodeJS.ProcessEnv = {}) => ({ TMPDIR: tmp, SYMPHONY_ISSUE_REPOSITORY: 'acme/app', ...extra });

    it('exits 75 (busy) without running the check when the lock stays taken for SYMPHONY_CHECK_LOCK_WAIT_S', async () => {
      const f = withCheck('ci', 'echo check ran');
      const tmp = tempDir('symphony-locks-');
      const held = await holdLock(tmp, 'acme_app-ci.lock');
      try {
        const started = Date.now();
        const result = repo(f, ['--lock', 'ci'], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '1' }));
        assert.equal(result.status, 75, result.out);
        assert.match(result.out, /busy: another "ci" check held .*acme_app-ci\.lock for 1s; not run, Symphony retries later/);
        assert.equal(result.out.includes('check ran'), false);
        assert.ok(Date.now() - started >= 900, 'it waited for the lock');
      } finally {
        held.release();
      }
    });

    it('waits at most half of SYMPHONY_CHECK_TIMEOUT_MS, so the run keeps the other half', async () => {
      const f = withCheck('ci', 'echo check ran');
      const tmp = tempDir('symphony-locks-');
      const held = await holdLock(tmp, 'acme_app-ci.lock');
      try {
        const started = Date.now();
        const result = repo(f, ['--lock', 'ci'], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '900', SYMPHONY_CHECK_TIMEOUT_MS: '2000' }));
        assert.equal(result.status, 75, result.out);
        assert.match(result.out, /for 1s; not run/);
        assert.ok(Date.now() - started < 10_000, 'the wait was capped');
      } finally {
        held.release();
      }
    });

    it('runs once the lock is free, and names the wait', async () => {
      const f = withCheck('ci', 'echo check ran');
      const tmp = tempDir('symphony-locks-');
      const held = await holdLock(tmp, 'acme_app-ci.lock');
      setTimeout(() => held.release(), 1_200);
        const env = { ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log, ...lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '20' }) };
      let out = '';
      const status = await new Promise<number | null>((resolve) => {
        const child = spawn('bash', [REPO_SCRIPT, '--lock', 'ci'], { cwd: f.repo, env });
        child.stdout.on('data', (chunk) => (out += chunk));
        child.stderr.on('data', (chunk) => (out += chunk));
        child.on('exit', resolve);
      });
      assert.equal(status, 0, out);
      assert.match(out, /== ci: waited \d+s for .*acme_app-ci\.lock/);
      assert.match(out, /check ran/);
    });

    /** Runs repo.sh like the guard does: through runProcess, which opens the descriptor the lock is reported on. */
    async function guarded(f: Fixture, tmp: string, options: { timeoutMs: number; budgetMs: number }) {
      const env = {
        ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log,
        ...lockEnv(tmp, { SYMPHONY_CHECK_TIMEOUT_MS: String(options.timeoutMs), SYMPHONY_CHECK_WAIT_BUDGET_MS: String(options.budgetMs) }),
      };
      return runProcess('bash', [REPO_SCRIPT, '--lock', 'ci'], { cwd: f.repo, env, timeoutMs: options.timeoutMs, lockExtensionMs: options.budgetMs });
    }

    it('gives a run that waited for the lock its full time limit (#709)', async () => {
      const f = withCheck('ci', 'sleep 2.5; echo check ran');
      const tmp = tempDir('symphony-locks-');
      const held = await holdLock(tmp, 'acme_app-ci.lock');
      setTimeout(() => held.release(), 1_500);
      const result = await guarded(f, tmp, { timeoutMs: 4_000, budgetMs: 30_000 });
      assert.equal(result.timedOut, false, result.output);
      assert.equal(result.exitCode, 0, result.output);
      assert.match(result.output, /check ran/);
      assert.ok(result.durationMs > 3_900, `wait and run: ${result.durationMs}`);
      assert.ok((result.lockWaitMs ?? 0) >= 1_000, `reported wait: ${result.lockWaitMs}`);
    });

    it('waits no longer than SYMPHONY_CHECK_WAIT_BUDGET_MS, then is busy', async () => {
      const f = withCheck('ci', 'echo check ran');
      const tmp = tempDir('symphony-locks-');
      const held = await holdLock(tmp, 'acme_app-ci.lock');
      try {
        for (const budgetMs of [0, 3_000]) {
          const result = await guarded(f, tmp, { timeoutMs: 60_000, budgetMs });
          assert.equal(result.exitCode, 75, result.output);
          assert.doesNotMatch(result.output, /check ran/);
          assert.ok(result.durationMs < 10_000, 'the wait was capped');
          assert.equal(result.lockWaitMs, undefined);
        }
      } finally {
        held.release();
      }
    });

    it('closes the report descriptor for the check command, so it cannot restart its time limit (#709)', async () => {
      const f = withCheck('ci', 'if { echo locked >&3; } 2>/dev/null; then echo descriptor open; else echo descriptor closed; fi; echo "var=[${SYMPHONY_CHECK_LOCK_FD:-}]"');
      const result = await guarded(f, tempDir('symphony-locks-'), { timeoutMs: 20_000, budgetMs: 30_000 });
      assert.equal(result.exitCode, 0, result.output);
      assert.match(result.output, /descriptor closed/);
      assert.match(result.output, /var=\[\]/);
    });

    it('SYMPHONY_CHECK_LOCK_SCOPE=host shares one lock across repositories', async () => {
      const f = withCheck('ci', 'echo check ran');
      const tmp = tempDir('symphony-locks-');
      const held = await holdLock(tmp, 'host-ci.lock');
      try {
        const perRepository = repo(f, ['--lock', 'ci'], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '0' }));
        assert.equal(perRepository.status, 0, perRepository.out);
        const host = repo(f, ['--lock', 'ci'], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '0', SYMPHONY_CHECK_LOCK_SCOPE: 'host' }));
        assert.equal(host.status, 75, host.out);
        assert.match(host.out, /host-ci\.lock/);
      } finally {
        held.release();
      }
    });

    it('SYMPHONY_CHECK_LOCK_SCOPE=host-all shares one lock across check names and repositories', async () => {
      const ci = withCheck('ci', 'echo ci ran');
      const smoke = withCheck('prod-smoke', 'echo smoke ran');
      const tmp = tempDir('symphony-locks-');
      const held = await holdLock(tmp, 'host-all.lock');
      try {
        const host = repo(smoke, ['--lock', 'prod-smoke'], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '0', SYMPHONY_CHECK_LOCK_SCOPE: 'host' }));
        assert.equal(host.status, 0, host.out);
        assert.match(host.out, /smoke ran/);
        for (const [f, name, repository] of [[ci, 'ci', 'acme/app'], [smoke, 'prod-smoke', 'acme/other']] as const) {
          const all = repo(f, ['--lock', name], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '0', SYMPHONY_CHECK_LOCK_SCOPE: 'host-all', SYMPHONY_ISSUE_REPOSITORY: repository }));
          assert.equal(all.status, 75, all.out);
          assert.match(all.out, /host-all\.lock/);
          assert.doesNotMatch(all.out, / ran/);
        }
      } finally {
        held.release();
      }
    });

    it('treats a bad wait or scope as an environment problem (exit 2)', () => {
      const f = withCheck('ci', 'echo check ran');
      const tmp = tempDir('symphony-locks-');
      const wait = repo(f, ['--lock', 'ci'], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '10m' }));
      assert.equal(wait.status, 2, wait.out);
      assert.match(wait.out, /SYMPHONY_CHECK_LOCK_WAIT_S must be whole seconds/);
      const scope = repo(f, ['--lock', 'ci'], lockEnv(tmp, { SYMPHONY_CHECK_LOCK_SCOPE: 'everywhere' }));
      assert.equal(scope.status, 2, scope.out);
      assert.match(scope.out, /SYMPHONY_CHECK_LOCK_SCOPE must be repository, host or host-all/);
    });
  });
});

describe('checks/laravel.sh process counts', () => {
  const withParatest = (options: FixtureOptions = WITH_TEST) => {
    const f = fixture(options);
    write(f.repo, 'vendor/bin/paratest', FAKE_TOOL('paratest'), 0o755);
    return f;
  };

  it('tests serially in the fast gate, whatever the parallel variables say, and installs nothing', () => {
    for (const env of [{}, { SYMPHONY_TEST_PARALLEL: '4' }, { SYMPHONY_TEST_PARALLEL: 'many' }, { SYMPHONY_CI_PARALLEL: '4' }, { SYMPHONY_CI_PARALLEL: 'many' }]) {
      const f = withParatest();
      const result = run(f, env);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), [NEW_TEST]);
      assert.doesNotMatch(result.out, /parallel|one process/);
      assert.equal(calls(f).some((call) => call[0] === 'composer' && call[1] !== 'run-script'), false);
    }
  });

  it('leaves --full on SYMPHONY_CI_PARALLEL with --drop-databases, unaffected by SYMPHONY_TEST_PARALLEL', () => {
    const f = withParatest();
    const result = run(f, { SYMPHONY_TEST_PARALLEL: 'many', SYMPHONY_CI_PARALLEL: '2' }, f.repo, ['--full']);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['--parallel --processes=2 --drop-databases']);
    const serial = withParatest();
    assert.equal(run(serial, { SYMPHONY_TEST_PARALLEL: '4' }, serial.repo, ['--full']).status, 0);
    assert.deepEqual(testRuns(serial), ['']);
  });

  it('rejects zero processes with --full, also with leading zeros', () => {
    for (const value of ['0', '00', '-1', '1.5', ' ']) {
      const f = withParatest();
      const result = run(f, { SYMPHONY_CI_PARALLEL: value }, f.repo, ['--full']);
      assert.equal(result.status, 2, `'${value}': ${result.out}`);
      assert.deepEqual(testRuns(f), []);
    }
  });
});

describe('checks/laravel.sh parallel tests with a composer test script (#704)', () => {
  const STANDARD = ['@php artisan config:clear --ansi', '@php artisan test'];
  /** Only --full runs the script (#705). */
  const EXTRA = ['--parallel', '--processes=2', '--drop-databases'];
  const go = (f: Fixture, env: NodeJS.ProcessEnv = {}) => run(f, { SYMPHONY_CI_PARALLEL: '2', ...env }, f.repo, ['--full']);
  const app = (test: string | string[], paratest = true) => {
    const f = fixture({ scripts: { test } });
    if (paratest) write(f.repo, 'vendor/bin/paratest', FAKE_TOOL('paratest'), 0o755);
    return f;
  };
  /** The calls that run the tests or a step before them: composer run-script test and php artisan. */
  const testRuns = (f: Fixture) =>
    calls(f)
      .filter((call) => (call[0] === 'composer' && call[2] === 'test') || (call[0] === 'php' && call[1] === 'artisan'))
      .map((call) => call.join(' '));

  it('hands the arguments to a script that only runs artisan test', () => {
    for (const script of [
      '@php artisan test',
      ['Composer\\Config::disableProcessTimeout', '@php artisan test'],
      ['@php artisan config:clear @no_additional_args', 'npm run build @no_additional_args', '@php artisan test --compact'],
    ]) {
      const f = app(script);
      const result = go(f);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), [`composer run-script test -- ${EXTRA.join(' ')}`]);
      assert.match(result.out, /tests in 2 parallel processes/);
      assert.match(result.out, /^tests: 2 process\(es\), database sqlite$/m);
    }
  });

  it("runs the steps of Laravel's default script itself, config:clear without the arguments", () => {
    const f = app(STANDARD);
    const result = go(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['php artisan config:clear --ansi', `php artisan test ${EXTRA.join(' ')}`]);
    assert.match(result.out, /tests in 2 parallel processes/);
  });

  it('keeps the options of the script and reports failing tests', () => {
    const f = app(['@php artisan config:clear --ansi', '@php artisan test --testsuite Unit']);
    const result = go(f, { FAKE_TEST_FAIL: '1' });
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /composer test failed/);
    assert.equal(testRuns(f).at(-1), 'php artisan test --testsuite Unit --parallel --processes=2 --drop-databases');
  });

  it('stops with exit 1 and runs no tests when a step before artisan test fails', () => {
    const f = app(STANDARD);
    write(path.dirname(f.bin), 'bin/php', FAKE_PHP + "if (args[1] === 'config:clear') process.exit(1);\n", 0o755);
    const result = go(f);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /config:clear failed/);
    assert.deepEqual(testRuns(f), ['php artisan config:clear --ansi']);
  });

  const IGNORED: [string | string[], RegExp][] = [
    ['@php artisan test --parallel', /sets the parallelism itself/],
    ['@php artisan test -p', /sets the parallelism itself/],
    [['@php artisan config:clear', '@php artisan test --processes=4'], /sets the parallelism itself/],
    ['vendor/bin/pest --parallel', /sets the parallelism itself/],
    ['vendor/bin/pest', /does not end in @php artisan test/],
    ['phpunit', /does not end in @php artisan test/],
    [['@php artisan test', '@php artisan about'], /does not end in @php artisan test/],
    [['@lint', '@php artisan test'], /runs other commands before artisan test/],
    [['@putenv APP_ENV=testing', '@php artisan test'], /runs other commands before artisan test/],
    [['@php artisan config:clear && rm -f x', '@php artisan test'], /runs other commands before artisan test/],
    ['@php artisan test && echo done', /uses shell syntax/],
    ['@php artisan test --filter="a b"', /uses shell syntax/],
    ['@php artisan test -- --colors', /passes arguments after --/],
    ['@php artisan test @no_additional_args', /takes no additional arguments/],
  ];

  it('runs any other script unchanged and names the variable and the reason', () => {
    for (const [script, reason] of IGNORED) {
      const f = app(script);
      const result = go(f);
      const label = JSON.stringify(script) + ': ' + result.out;
      assert.equal(result.status, 0, label);
      assert.deepEqual(testRuns(f), ['composer run-script test'], label);
      assert.match(result.out, /^SYMPHONY_CI_PARALLEL is ignored: /m, label);
      assert.match(result.out, reason, label);
      assert.match(result.out, /^tests: composer script test, database sqlite$/m, label);
      assert.doesNotMatch(result.out, /parallel processes|process\(es\)/, label);
    }
  });

  it('leaves the call unchanged without the variable and names no process count', () => {
    const f = app(STANDARD);
    const result = run(f, {}, f.repo, ['--full']);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['composer run-script test']);
    assert.doesNotMatch(result.out, /ignored|parallel processes|process\(es\)/);
  });
});

describe('SYMPHONY_TEST_PARALLEL documentation', () => {
  it('is described in the script header, docs/configuration.md and docs/environment.md', () => {
    for (const file of ['checks/laravel.sh', 'docs/configuration.md', 'docs/environment.md']) {
      assert.match(fs.readFileSync(file, 'utf8'), /SYMPHONY_TEST_PARALLEL/, file);
    }
    const docs = fs.readFileSync('docs/configuration.md', 'utf8');
    assert.match(docs.slice(docs.indexOf('SYMPHONY_TEST_PARALLEL') - 1500, docs.indexOf('SYMPHONY_TEST_PARALLEL') + 1500), /paratest/);
  });
});

describe('checks/laravel.sh step lines and host load', () => {
  // The container may set these; every test below states what it needs.
  const CLEAN: NodeJS.ProcessEnv = {
    SYMPHONY_TEST_PARALLEL: undefined,
    SYMPHONY_CI_PARALLEL: undefined,
    SYMPHONY_CI_DB: undefined,
    SYMPHONY_MYSQL_USER: undefined,
    SYMPHONY_MYSQL_HOST: undefined,
    SYMPHONY_MYSQL_PORT: undefined,
    SYMPHONY_MYSQL_PASSWORD: undefined,
    SYMPHONY_LARAVEL_APP_PATH: undefined,
    SYMPHONY_BASE_BRANCH: undefined,
  };
  const go = (f: Fixture, env: NodeJS.ProcessEnv = {}, args: string[] = []) => run(f, { ...CLEAN, ...env }, f.repo, args);

  /** The lines after the last `steps:` line, parsed to [name, duration, result]. */
  function steps(out: string): Array<[string, string, string]> {
    const lines = out.trimEnd().split('\n');
    const at = lines.lastIndexOf('steps:');
    assert.notEqual(at, -1, `no steps: block in\n${out}`);
    return lines.slice(at + 1).map((line) => {
      const m = /^ {2}(\S.*?) {2}(\d+m \d+s|\d+s) {2}(\S.*)$/.exec(line);
      assert.ok(m, `not a step line: '${line}'`);
      return [m[1] as string, m[2] as string, m[3] as string];
    });
  }

  it('ends the output with the steps block, one line per step, in order (fast gate with composer scripts)', () => {
    const f = fixture({ scripts: { lint: 'x', analyse: 'x', test: 'x' }, ...WITH_TEST });
    const result = go(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(steps(result.out).map(([name, , res]) => [name, res]), [
      ['php -l', 'ok'],
      ['composer lint', 'ok'],
      ['composer analyse', 'ok'],
      ['test selection', '1 changed test file(s)'],
      ['php artisan config:clear', 'ok'],
      ['php artisan test', 'ok'],
    ]);
    assert.ok(result.out.indexOf('all checks passed') < result.out.lastIndexOf('steps:'));
  });

  it('lists php -l as a step even when no PHP file changed', () => {
    const f = fixture();
    git(f.repo, 'checkout', '-q', 'main');
    const result = go(f);
    assert.equal(result.status, 0, result.out);
    assert.equal(calls(f).some((c) => c[0] === 'php' && c[1] === '-l'), false);
    assert.equal(steps(result.out)[0]?.[0], 'php -l');
    assert.equal(steps(result.out)[0]?.[2], 'ok');
  });

  it('lists every --full step with MySQL: config:clear, migrate and the tests with process count and database', () => {
    const f = fixture({ phpstan: true });
    write(f.repo, 'vendor/bin/paratest', FAKE_TOOL('paratest'), 0o755);
    const result = go(f, { SYMPHONY_CI_DB: 'mysql', SYMPHONY_MYSQL_USER: 'u', SYMPHONY_CI_PARALLEL: '4' }, ['--full']);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(steps(result.out).map(([name, , res]) => [name, res]), [
      ['php -l', 'ok'],
      ['pint', 'ok'],
      ['phpstan', 'ok'],
      ['php artisan config:clear', 'ok'],
      ['php artisan migrate', 'ok'],
      ['php artisan test', 'ok'],
    ]);
    assert.match(result.out, /^tests: 4 process\(es\), database mysql$/m);
    const lines = result.out.split('\n');
    assert.ok(lines.indexOf(lines.find((l) => l.startsWith('tests: 4')) ?? '') < lines.indexOf('all checks passed'));
    assert.ok(calls(f).some((c) => c[0] === 'mysql' && c.some((a) => a.includes('DROP DATABASE IF EXISTS'))), 'databases dropped');
  });

  it('names the process count and the sqlite default with --full, one process when paratest is missing', () => {
    const f = fixture();
    assert.match(go(f, {}, ['--full']).out, /^tests: 1 process\(es\), database sqlite$/m);
    assert.match(go(f, { SYMPHONY_CI_PARALLEL: '5' }, ['--full']).out, /^tests: 1 process\(es\), database sqlite$/m);
    write(f.repo, 'vendor/bin/paratest', FAKE_TOOL('paratest'), 0o755);
    assert.match(go(f, { SYMPHONY_CI_PARALLEL: '3' }, ['--full']).out, /^tests: 3 process\(es\), database sqlite$/m);
  });

  it('prints the host load and CPU count first and last, the end line right before the steps', () => {
    const f = fixture();
    const result = go(f);
    const lines = result.out.trimEnd().split('\n');
    const start = lines.findIndex((l) => l.startsWith('host load at start'));
    const end = lines.findIndex((l) => l.startsWith('host load at end'));
    assert.ok(start >= 0 && end > start, result.out);
    assert.match(lines[start] as string, /^host load at start \(1\/5\/15 min\): \d+\.\d+ \d+\.\d+ \d+\.\d+, \d+ CPUs$/);
    assert.match(lines[end] as string, /^host load at end \(1\/5\/15 min\): \d+\.\d+ \d+\.\d+ \d+\.\d+, \d+ CPUs$/);
    assert.equal(lines[end + 1], 'steps:');
    assert.ok(start < lines.indexOf('all checks passed'));
  });

  it('does not abort when the load or the CPU count cannot be read', () => {
    const f = fixture();
    write(path.dirname(f.bin), 'bin/nproc', '#!/bin/sh\nexit 1\n', 0o755);
    const result = go(f);
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /host load at start .*, unknown CPUs$/m);
    assert.match(result.out, /host load at end .*, unknown CPUs$/m);
    assert.equal(steps(result.out).length, 3);
  });

  it('measures the duration of each step', () => {
    const f = fixture(WITH_TEST);
    write(path.dirname(f.bin), 'bin/php', `#!/bin/sh\n[ "$2" = test ] && sleep 2\nexec "${f.bin}/php-fake" "$@"\n`, 0o755);
    write(path.dirname(f.bin), 'bin/php-fake', FAKE_PHP, 0o755);
    const result = go(f);
    assert.equal(result.status, 0, result.out);
    const byName = new Map(steps(result.out).map(([name, dur]) => [name, dur]));
    const [, min, sec] = /^(?:(\d+)m )?(\d+)s$/.exec(byName.get('php artisan test') ?? '') ?? [];
    assert.ok(Number(min ?? 0) * 60 + Number(sec) >= 2, `duration ${byName.get('php artisan test')}`);
  });

  it('prints the steps last after a failing php -l, a failing style step and a failing tool, with the exit code 1', () => {
    const syntax = fixture();
    write(syntax.repo, 'app/Bad.php', 'SYNTAX_ERROR');
    git(syntax.repo, 'add', '-A');
    git(syntax.repo, 'commit', '-qm', 'bad');
    git(syntax.repo, 'push', '-q');
    const s = go(syntax);
    assert.equal(s.status, 1);
    assert.match(s.out, /PHP syntax errors:\nParse error in app\/Bad\.php/);
    assert.deepEqual(steps(s.out).map(([name, , res]) => [name, res]), [['php -l', 'failed']]);

    const style = fixture({ phpstan: true });
    const p = go(style, { FAKE_FAIL: 'pint' });
    assert.equal(p.status, 1);
    assert.match(p.out, /pint failed \(exit 1\):\npint broke/);
    assert.deepEqual(steps(p.out).map(([name, , res]) => [name, res]), [['php -l', 'ok'], ['pint', 'failed']]);
    assert.match(p.out.trimEnd().split('\n').pop() as string, /^ {2}pint {2}\d+s {2}failed$/);

    const analysis = fixture({ phpstan: true });
    const a = go(analysis, { FAKE_FAIL: 'phpstan' });
    assert.equal(a.status, 1);
    assert.deepEqual(steps(a.out).map(([name, , res]) => [name, res]), [['php -l', 'ok'], ['pint', 'ok'], ['phpstan', 'failed']]);
  });

  it('prints the steps last after a failing migration with MySQL and still drops the databases', () => {
    const f = fixture();
    write(path.dirname(f.bin), 'bin/php', `#!/bin/sh\nif [ "$2" = migrate ]; then echo migrate exploded; exit 1; fi\nexec "${f.bin}/php-fake" "$@"\n`, 0o755);
    write(path.dirname(f.bin), 'bin/php-fake', FAKE_PHP, 0o755);
    const result = go(f, { SYMPHONY_CI_DB: 'mysql', SYMPHONY_MYSQL_USER: 'u' }, ['--full']);
    assert.equal(result.status, 1, result.out);
    assert.match(result.out, /php artisan migrate failed \(exit 1\):\nmigrate exploded/);
    assert.deepEqual(steps(result.out).map(([name, , res]) => [name, res]), [
      ['php -l', 'ok'],
      ['pint', 'ok'],
      ['php artisan config:clear', 'ok'],
      ['php artisan migrate', 'failed'],
    ]);
    assert.ok(calls(f).some((c) => c[0] === 'mysql' && c.some((a) => a.includes('DROP DATABASE IF EXISTS'))));
    assert.equal(calls(f).some((c) => c[0] === 'php' && c[2] === 'test'), false, 'tests did not run');
  });

  it('keeps the failed tests list and the tail of the failure before the load and steps lines', () => {
    const f = fixture(WITH_TEST);
    const result = go(f, { FAKE_TEST_FAIL: 'phpunit' });
    assert.equal(result.status, 1);
    const lines = result.out.trimEnd().split('\n');
    const failedAt = lines.indexOf('Failed tests:');
    assert.ok(failedAt > 0);
    assert.ok(lines.findIndex((l) => l.startsWith('host load at end')) > failedAt);
    assert.match(result.out, /Tests: 3229, Errors: 1\./);
    assert.deepEqual(steps(result.out).map(([name, , res]) => [name, res]), [
      ['php -l', 'ok'],
      ['pint', 'ok'],
      ['test selection', '1 changed test file(s)'],
      ['php artisan config:clear', 'ok'],
      ['php artisan test', 'failed'],
    ]);
  });

  it('keeps the exit code 2 of an environment problem after the steps began, with its message', () => {
    const f = fixture();
    const result = go(f, { SYMPHONY_CI_PARALLEL: 'many' }, ['--full']);
    assert.equal(result.status, 2, result.out);
    assert.match(result.out, /environment: SYMPHONY_CI_PARALLEL must be a number of processes/);
  });

  it('prints neither steps nor load when there is no Laravel app', () => {
    const f = fixture();
    fs.rmSync(path.join(f.repo, 'artisan'));
    git(f.repo, 'commit', '-qam', 'no artisan');
    const fast = go(f);
    assert.equal(fast.status, 0, fast.out);
    assert.equal(fast.out.trim(), 'no Laravel app; nothing to check');
    const full = go(f, {}, ['--full']);
    assert.equal(full.status, 78, full.out);
    assert.equal(full.out.trim(), 'no Laravel app; nothing to check');
  });

  it('prints the steps and the load when the process group is terminated during a step, and exits 143', () => {
    const f = fixture(WITH_TEST);
    const started = path.join(path.dirname(f.bin), 'test-started');
    write(path.dirname(f.bin), 'bin/php', `#!/bin/sh\nif [ "$2" = test ]; then touch "${started}"; exec sleep 30; fi\nexec "${f.bin}/php-fake" "$@"\n`, 0o755);
    write(path.dirname(f.bin), 'bin/php-fake', FAKE_PHP, 0o755);
    // Terminate once the test step runs (not after a fixed time, which a loaded host can miss) and has run for a second.
    const wait = `i=0; while [ ! -e "${started}" ] && [ $i -lt 600 ]; do sleep 0.1; i=$((i+1)); done; sleep 1.2`;
    const result = spawnSync('bash', ['-c', `set -m; bash "$0" & pid=$!; ${wait}; kill -TERM -- -$pid; wait $pid`, SCRIPT], {
      cwd: f.repo,
      encoding: 'utf8',
      env: { ...hermeticEnv(), ...CLEAN, PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log },
    });
    assert.equal(result.status, 143, result.stdout + result.stderr);
    const out = result.stdout;
    assert.deepEqual(steps(out).map(([name, , res]) => [name, res.startsWith('timed out') ? 'timed out' : res]), [
      ['php -l', 'ok'],
      ['pint', 'ok'],
      ['test selection', '1 changed test file(s)'],
      ['php artisan config:clear', 'ok'],
      ['php artisan test', 'timed out'],
    ]);
    const lines = out.trimEnd().split('\n');
    assert.match(lines[lines.lastIndexOf('steps:') - 1] as string, /^host load at end/);
    assert.equal(out.includes('all checks passed'), false);
    assert.match(steps(out)[4]?.[1] ?? '', /^[1-9]\d*s$/, 'the running step has its elapsed time');
  });
});

describe('the check tests do not depend on the environment of the test process (#551)', () => {
  /** Variables Symphony's agent sessions set and the scripts read; GitHub Actions sets none of them. */
  const LEAKED: Record<string, string> = {
    SYMPHONY_BASE_BRANCH: 'develop',
    SYMPHONY_TEST_PARALLEL: '4',
    SYMPHONY_CI_DOCKER_HOST: 'tcp://docker:2376',
    SYMPHONY_CI_DOCKER_CERT_PATH: '/certs/leaked',
    SYMPHONY_MYSQL_USER: 'leaked',
    SYMPHONY_MYSQL_HOST: 'leaked-host',
    SYMPHONY_MYSQL_PORT: '3399',
    SYMPHONY_MYSQL_PASSWORD: 'leaked-secret',
    DOCKER_HOST: 'tcp://leaked:2375',
    DB_CONNECTION: 'leaked',
  };

  function withLeakedEnv<T>(body: () => T): T {
    const saved = Object.fromEntries(Object.keys(LEAKED).map((key) => [key, process.env[key]]));
    Object.assign(process.env, LEAKED);
    try {
      return body();
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('repo.sh uses origin/main and no Docker daemon of the parent, whatever the parent sets', () => {
    const f = fixture();
    const seed = path.join(path.dirname(f.repo), 'seed');
    write(seed, '.symphony/checks/prod-smoke.sh', 'echo "host=[$DOCKER_HOST] certs=[$DOCKER_CERT_PATH]"');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'check');
    git(seed, 'push', '-q', f.origin, 'main');
    git(f.repo, 'fetch', '-q', 'origin');
    git(f.repo, 'merge', '-q', '--no-edit', 'origin/main');
    git(f.repo, 'push', '-q');
    const result = withLeakedEnv(() => run(f, {}, f.repo, ['prod-smoke'], path.resolve('checks/repo.sh')));
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /from origin\/main/);
    assert.match(result.out, /host=\[\] certs=\[\]/);
  });

  it('laravel.sh compares with origin/main, runs plain serially and without MySQL credentials of the parent', () => {
    const f = fixture(WITH_TEST);
    write(f.repo, 'vendor/bin/paratest', FAKE_TOOL('paratest'), 0o755);
    const serial = withLeakedEnv(() => run(f));
    assert.equal(serial.status, 0, serial.out);
    assert.deepEqual(testRuns(f), [NEW_TEST]);
    assert.doesNotMatch(serial.out, /parallel|one process/);

    const mysql = withLeakedEnv(() => run(fixture(), { SYMPHONY_CI_DB: 'mysql' }, undefined, ['--full']));
    assert.equal(mysql.status, 2, mysql.out);
    assert.equal(mysql.out.includes('leaked'), false, 'nothing of the parent environment shows up');
  });
});

/** The first lines of a `quick.sh` that says what it got. */
const QUICK = 'echo "quick ran in $PWD: base=$SYMPHONY_BASE_BRANCH app=$SYMPHONY_LARAVEL_APP_PATH quick=$SYMPHONY_QUICK_CHECK"\n';
const selectionLine = (out: string): string | undefined => /^ {2}test selection {2}0s {2}(.*)$/m.exec(out.slice(out.lastIndexOf('steps:')))?.[1];

describe('checks/laravel.sh test selection of the fast gate (#705)', () => {
  it('runs exactly the new and changed test files, one call each, and names them', () => {
    const f = fixture({
      main: { 'tests/Feature/ChangedTest.php': '<?php', 'tests/Feature/UntouchedTest.php': '<?php', 'tests/Feature/DeletedTest.php': '<?php', 'tests/Unit/OldNameTest.php': '<?php // a file long enough to be a rename' },
      branch: {
        'tests/Feature/ChangedTest.php': '<?php // changed',
        [NEW_TEST]: '<?php',
        'tests/Feature/Größe mit LeerzeichenTest.php': '<?php',
        'tests/Feature/DeletedTest.php': null,
        'tests/Unit/OldNameTest.php': null,
        'tests/Unit/NewNameTest.php': '<?php // a file long enough to be a rename',
        'tests/Support/Helper.php': '<?php',
      },
    });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    const expected = ['tests/Feature/ChangedTest.php', 'tests/Feature/Größe mit LeerzeichenTest.php', NEW_TEST, 'tests/Unit/NewNameTest.php'];
    assert.deepEqual(testRuns(f).sort(), [...expected].sort());
    assert.match(result.out, /^tests: 4 changed test file\(s\) against origin\/main, one "php artisan test <file>" call per file:$/m);
    for (const file of expected) assert.ok(result.out.includes(`\n  ${file}\n`), file);
    assert.equal(selectionLine(result.out), '4 changed test file(s)');
    assert.doesNotMatch(result.out, /DeletedTest|UntouchedTest/);
  });

  it('does the same with the app in a subfolder and a composer test script', () => {
    const f = fixture({ appDir: 'laravel', scripts: { test: 'x' }, ...WITH_TEST });
    write(f.repo, 'tests/OutsideTheAppTest.php', '<?php');
    push(f);
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), [NEW_TEST]);
    assert.equal(calls(f).some((call) => call[0] === 'composer' && call[2] === 'test'), false);
  });

  it('runs no test without a changed test file, says so and passes', () => {
    const f = fixture({ main: { 'tests/Feature/DeletedTest.php': '<?php' }, branch: { 'tests/Feature/DeletedTest.php': null } });
    const result = run(f, { FAKE_TEST_FAIL: '1' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), []);
    assert.match(result.out, /^tests: none, no test file changed against origin\/main$/m);
    assert.equal(selectionLine(result.out), 'none (no changed test file)');
  });

  it('runs every selected file after a failure and lists the failed ones', () => {
    const f = fixture({ branch: { 'tests/Feature/ARedTest.php': '<?php // FAILING_TEST', 'tests/Feature/BGreenTest.php': '<?php', 'tests/Feature/CRedTest.php': '<?php // FAILING_TEST' } });
    const result = run(f);
    assert.equal(result.status, 1, result.out);
    assert.equal(testRuns(f).length, 3);
    assert.match(result.out, /== tests\/Feature\/ARedTest\.php \(exit 1\)/);
    assert.match(result.out, /2 of 3 test file\(s\) failed:\n {2}tests\/Feature\/ARedTest\.php\n {2}tests\/Feature\/CRedTest\.php\n/);
    assert.match(result.out, /Failed tests:\nFAILED {2}Tests\\ARedTest > it breaks\nFAILED {2}Tests\\CRedTest > it breaks\n/);
    assert.doesNotMatch(result.out, /PASSED/);
  });

  it('shortens a long list of files, but runs them all', () => {
    const f = fixture({ branch: Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`tests/Unit/T${i}Test.php`, '<?php'])) });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.equal(testRuns(f).length, 32);
    assert.match(result.out, /^ {2}\.\.\. and 2 more$/m);
  });

  it('takes the test suites of phpunit.xml and names the changed test files outside them', () => {
    const phpunit = `<phpunit>
  <!-- <testsuite name="Browser"><directory>tests/Browser</directory></testsuite> -->
  <testsuites>
    <testsuite name="Unit"><directory suffix="Test.php">./tests/Unit</directory><exclude>tests/Unit/Slow</exclude></testsuite>
    <testsuite name="Modules"><directory>modules/*/tests/</directory><file>tests/SingleTest.php</file></testsuite>
  </testsuites>
  <source><include><directory>app</directory></include></source>
</phpunit>`;
    const files = ['tests/Unit/ATest.php', 'tests/Unit/Slow/BTest.php', 'modules/shop/tests/CTest.php', 'tests/SingleTest.php', 'tests/Browser/DTest.php', 'app/ETest.php'];
    const f = fixture({ main: { 'phpunit.xml': phpunit }, branch: Object.fromEntries(files.map((file) => [file, '<?php'])) });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f).sort(), ['modules/shop/tests/CTest.php', 'tests/SingleTest.php', 'tests/Unit/ATest.php']);
    assert.match(result.out, /note: 3 changed \*Test\.php file\(s\) not run \(outside the test suites of phpunit\.xml, or an abstract test class\):/);
    assert.equal(selectionLine(result.out), '3 changed test file(s), 3 not run');
    for (const file of ['tests/Browser/DTest.php', 'tests/Unit/Slow/BTest.php', 'app/ETest.php']) assert.ok(result.out.includes(`\n  ${file}\n`), file);
  });

  it('matches a pattern in a suite path per directory level, like PHPUnit', () => {
    const cases: [string, string[], string[]][] = [
      ['<directory>modules/*/tests</directory>', ['modules/Blog/tests/ATest.php', 'modules/Blog/tests/Unit/BTest.php'], ['modules/Blog/stubs/tests/CTest.php', 'modules/tests/DTest.php']],
      ['<directory>tests</directory><exclude>tests/*/Slow</exclude>', ['tests/Feature/Api/Slow/ATest.php', 'tests/Slow/BTest.php'], ['tests/Feature/Slow/CTest.php']],
      ['<directory>modules/**/tests</directory>', ['modules/tests/ATest.php', 'modules/Blog/tests/BTest.php', 'modules/Blog/Api/tests/CTest.php'], ['modules/Blog/DTest.php']],
      ['<directory>tests/Unit</directory>', ['tests/Unit/ATest.php'], ['tests/UnitOld/BTest.php', 'packages/tests/Unit/CTest.php']],
    ];
    for (const [entries, runs, leftOut] of cases) {
      const phpunit = `<phpunit><testsuites><testsuite name="All">${entries}</testsuite></testsuites></phpunit>`;
      const f = fixture({ main: { 'phpunit.xml': phpunit }, branch: Object.fromEntries([...runs, ...leftOut].map((file) => [file, '<?php'])) });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f).sort(), [...runs].sort(), entries);
      for (const file of leftOut) assert.ok(result.out.includes(`\n  ${file}\n`), file);
    }
  });

  it('applies a wildcard <exclude> to directories only, and no <exclude> to a <file>, like PHPUnit', () => {
    const cases: [string, string[], string[]][] = [
      ['<directory>tests</directory><exclude>tests/Unit/Slow?Test.php</exclude><exclude>tests/Unit/Ap?</exclude>', ['tests/Unit/Slow1Test.php'], ['tests/Unit/Api/ATest.php']],
      ['<directory>.</directory><exclude>**</exclude>', ['RootTest.php'], ['tests/ATest.php']],
      ['<file>tests/Slow/KeptTest.php</file><directory>tests</directory><exclude>tests/*</exclude>', ['tests/ATest.php', 'tests/Slow/KeptTest.php'], ['tests/Slow/BTest.php']],
    ];
    for (const [entries, runs, leftOut] of cases) {
      const phpunit = `<phpunit><testsuites><testsuite name="All">${entries}</testsuite></testsuites></phpunit>`;
      const f = fixture({ main: { 'phpunit.xml': phpunit }, branch: Object.fromEntries([...runs, ...leftOut].map((file) => [file, '<?php'])) });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f).sort(), [...runs].sort(), entries);
      for (const file of leftOut) assert.ok(result.out.includes(`\n  ${file}\n`), file);
    }
  });

  it('reads the first of phpunit.xml, phpunit.dist.xml and phpunit.xml.dist, like PHPUnit', () => {
    const suite = (dir: string) => `<phpunit><testsuites><testsuite name="All"><directory>${dir}</directory></testsuite></testsuites></phpunit>`;
    const configs = { 'phpunit.xml': suite('a'), 'phpunit.dist.xml': suite('b'), 'phpunit.xml.dist': suite('c') };
    const branch = { 'a/ATest.php': '<?php', 'b/BTest.php': '<?php', 'c/CTest.php': '<?php' };
    Object.keys(branch).forEach((expected, i) => {
      const f = fixture({ main: Object.fromEntries(Object.entries(configs).slice(i)), branch });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), [expected]);
    });
  });

  it('reads suite paths with a ">" in an attribute, the app root and doubled slashes', () => {
    const suite = (entry: string) => `<phpunit><testsuites><testsuite name="All">${entry}</testsuite></testsuites></phpunit>`;
    for (const entry of [
      '<directory suffix="Test.php" phpVersion="8.1" phpVersionOperator=">=">tests</directory>',
      "<directory phpVersion='8.1' phpVersionOperator='>='>tests</directory>",
      '<file phpVersion="8.1" phpVersionOperator=">=">tests/Feature/NewTest.php</file>',
      '<directory>./</directory>',
      '<directory>.</directory>',
      '<directory>.//tests//Feature/</directory>',
    ]) {
      const f = fixture({ main: { 'phpunit.xml': suite(entry) }, ...WITH_TEST });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), [NEW_TEST], entry);
    }
  });

  it('does not claim that no test file changed when all changed ones are left out: outside the suites or abstract', () => {
    const f = fixture({ branch: { 'modules/shop/ATest.php': '<?php', 'tests/BaseApiTest.php': '<?php\nabstract class BaseApiTest extends TestCase {}' } });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), []);
    assert.doesNotMatch(result.out, /no test file changed|no changed test file/);
    assert.match(result.out, /^tests: none of the 2 changed test file\(s\) against origin\/main can run here$/m);
    assert.equal(selectionLine(result.out), 'none, 2 changed test file(s) not run');
  });

  it('leaves out an abstract class only when the file is named after it', () => {
    const cases: [string, string, boolean][] = [
      ['BaseTest.php', 'abstract class BaseTest extends TestCase {}', false],
      ['BaseTest.php', '  abstract  class basetest\r\n{}', false],
      ['BaseTest.php', 'abstract class BaseTest{}', false],
      ['ÜberTest.php', 'abstract class ÜberTest {}', false],
      ['ShapeTest.php', 'abstract class AbstractShape {}\nclass ShapeTest extends TestCase {}', true],
      ['ShapeTest.php', 'abstract class ShapeTestCase {}\nclass ShapeTest extends ShapeTestCase {}', true],
      ["It's [v2] Test.php", 'abstract class Test {}', true],
      ['.*Test.php', 'abstract class AnyTest {}', true],
    ];
    for (const [name, code, runs] of cases) {
      const f = fixture({ branch: { [`tests/Unit/${name}`]: `<?php\n${code}\n` } });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assert.equal(testRuns(f).length, runs ? 1 : 0, `${name}: ${code}\n${result.out}`);
    }
  });

  it('names a changed global file, and still runs only the selected tests', () => {
    for (const file of ['composer.lock', 'phpunit.xml', 'phpunit.dist.xml', 'phpunit.xml.dist', 'tests/TestCase.php', 'tests/Pest.php']) {
      const f = fixture({ main: { [file]: '<?php' }, branch: { [file]: '<?php // changed', [NEW_TEST]: '<?php' } });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), [NEW_TEST], file);
      assert.ok(result.out.includes(`tests: note: ${file} changed against origin/main: they can affect every test`), result.out);
      assert.match(result.out, /the full suite runs in the ci check before the merge/);
      assert.equal(selectionLine(result.out), '1 changed test file(s), global files changed');
    }
    const only = fixture({ branch: { 'composer.lock': '{}' } });
    const result = run(only);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(only), []);
    assert.equal(selectionLine(result.out), 'none (no changed test file), global files changed');
  });

  describe('against the base branch', () => {
    /** `develop` holds a test, a style and a syntax problem that `main` lacks; the feature branch starts from it. */
    const onDevelop = () => {
      const f = fixture();
      git(f.repo, 'checkout', '-q', '-b', 'develop', 'origin/main');
      write(f.repo, 'app/Develop.php', '<?php SYNTAX_ERROR');
      write(f.repo, 'tests/Feature/DevelopTest.php', '<?php // FAILING_TEST');
      git(f.repo, 'add', '-A');
      git(f.repo, 'commit', '-q', '-m', 'develop');
      git(f.repo, 'push', '-q', '-u', 'origin', 'develop');
      git(f.repo, 'checkout', '-q', '-b', 'feature-2');
      write(f.repo, 'app/Mine.php', '<?php');
      write(f.repo, NEW_TEST, '<?php');
      git(f.repo, 'add', '-A');
      git(f.repo, 'commit', '-q', '-m', 'feature 2');
      git(f.repo, 'push', '-q', '-u', 'origin', 'feature-2');
      return f;
    };

    it('compares selection, style and syntax with SYMPHONY_BASE_BRANCH', () => {
      const f = onDevelop();
      const result = run(f, { SYMPHONY_BASE_BRANCH: 'develop' });
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), [NEW_TEST]);
      assert.ok(calls(f).some((call) => call.join(' ') === `pint --test app/Mine.php ${NEW_TEST}`));
      assert.deepEqual(calls(f).filter((call) => call[1] === '-l').map((call) => call[2]), ['app/Mine.php', NEW_TEST]);
      assert.match(result.out, /against origin\/develop/);
    });

    it('compares with origin/HEAD without it', () => {
      const f = onDevelop();
      const result = run(f);
      assert.equal(result.status, 1, result.out);
      assert.match(result.out, /PHP syntax errors:/);
    });

    it('exits 2 when it cannot compare, instead of passing without a test', () => {
      const missing = fixture(WITH_TEST);
      const noBranch = run(missing, { SYMPHONY_BASE_BRANCH: 'gone' });
      assert.equal(noBranch.status, 2, noBranch.out);
      assert.match(noBranch.out, /environment: cannot compare with origin\/gone: no such branch/);
      assert.deepEqual(testRuns(missing), []);

      const unrelated = fixture(WITH_TEST);
      git(unrelated.repo, 'checkout', '-q', '--orphan', 'island');
      git(unrelated.repo, 'commit', '-q', '-m', 'island');
      git(unrelated.repo, 'push', '-q', '-u', 'origin', 'island');
      for (const args of [[], ['--full']]) {
        const noMergeBase = run(unrelated, {}, unrelated.repo, args);
        assert.equal(noMergeBase.status, 2, noMergeBase.out);
        assert.match(noMergeBase.out, /environment: cannot compare with origin\/main: .*no merge base/);
      }
      assert.deepEqual(testRuns(unrelated), []);
    });
  });
});

describe('checks/laravel.sh with .symphony/checks/quick.sh (#705)', () => {
  it('runs the script of the base branch instead of the selection, from the repository root with its variables', () => {
    const f = fixture({ appDir: 'laravel', quick: QUICK, ...WITH_TEST });
    const result = run(f, { FAKE_TEST_FAIL: '1' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), []);
    assert.match(result.out, /^tests: \.symphony\/checks\/quick\.sh from origin\/main$/m);
    assert.equal(selectionLine(result.out), '.symphony/checks/quick.sh from origin/main');
    assert.match(result.out, /^ {2}\.symphony\/checks\/quick\.sh {2}\d+s {2}ok$/m);

    const failing = fixture({ appDir: 'laravel', quick: `${QUICK}exit 1` });
    const output = run(failing).out;
    const repo = fs.realpathSync(failing.repo);
    assert.ok(output.includes(`quick ran in ${repo}: base=main app=${repo}/laravel quick=1`), output);
  });

  it('still runs style and static analysis before it', () => {
    const f = fixture({ phpstan: true, quick: QUICK });
    assert.equal(run(f, { FAKE_FAIL: 'phpstan' }).status, 1);
    assert.equal(run(f, { FAKE_FAIL: 'pint' }).status, 1);
    assert.equal(run(f).status, 0);
  });

  it('ignores a quick.sh the pull request adds, changes or deletes', () => {
    const added = fixture({ branch: { '.symphony/checks/quick.sh': 'exit 0', [NEW_TEST]: '<?php // FAILING_TEST' } });
    const own = run(added);
    assert.equal(own.status, 1, own.out);
    assert.deepEqual(testRuns(added), [NEW_TEST]);

    for (const content of ['exit 0', null]) {
      const changed = fixture({ quick: 'echo base script; exit 1', branch: { '.symphony/checks/quick.sh': content } });
      const result = run(changed);
      assert.equal(result.status, 1, result.out);
      assert.match(result.out, /base script/);
    }
  });

  it('maps its exit codes: 1 and others fail, 2 environment, 75 busy, 78 passes', () => {
    for (const [code, status, state] of [[1, 1, 'failed'], [7, 1, 'failed'], [2, 2, 'failed'], [75, 75, 'failed'], [78, 0, 'skipped (exit 78)']] as const) {
      const f = fixture({ quick: `echo said ${code}; exit ${code}` });
      const result = run(f);
      assert.equal(result.status, status, result.out);
      if (status !== 0) assert.match(result.out, new RegExp(`said ${code}`));
      assert.ok(new RegExp(`^ {2}\\.symphony/checks/quick\\.sh {2}\\d+s {2}${state.replace(/[()]/g, '\\$&')}$`, 'm').test(result.out), result.out);
    }
  });

  it('refuses to call the fast gate from quick.sh, and allows --full', () => {
    const f = fixture({ quick: `bash "${SCRIPT}"` });
    const nested = run(f);
    assert.equal(nested.status, 2, nested.out);
    assert.match(nested.out, /quick\.sh may call laravel\.sh only with --full/);
    const full = fixture({ quick: `bash "${SCRIPT}" --full` });
    const result = run(full);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(full), ['']);
  });

  it('is not used by --full', () => {
    const f = fixture({ quick: 'exit 1' });
    const result = run(f, {}, f.repo, ['--full']);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['']);
  });
});

describe('checks/laravel.sh lock of the fast gate (#705)', () => {
  const lockEnv = (tmp: string, extra: NodeJS.ProcessEnv = {}) => ({ TMPDIR: tmp, SYMPHONY_ISSUE_REPOSITORY: 'acme/app', ...extra });

  for (const [scope, repositories, file] of [
    [undefined, ['acme/app', 'acme/app'], 'acme_app-quick.lock'],
    ['host', ['acme/app', 'acme/other'], 'host-quick.lock'],
    ['host-all', ['acme/app', 'acme/other'], 'host-all.lock'],
  ] as const) {
    it(`runs two concurrent fast gates one after the other (scope ${scope ?? 'repository'})`, async () => {
      const tmp = tempDir('symphony-locks-');
      const log = path.join(tmp, 'order');
      const results = await Promise.all(
        repositories.map((repository) => start(fixture(WITH_TEST), lockEnv(tmp, { SYMPHONY_ISSUE_REPOSITORY: repository, SYMPHONY_CHECK_LOCK_SCOPE: scope, LOCK_LOG: log }))),
      );
      for (const result of results) assert.equal(result.status, 0, result.out);
      assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['start', 'end', 'start', 'end']);
      assert.ok(fs.existsSync(path.join(tmp, 'symphony-checks', file)));
    });
  }

  it('exits 75 without starting anything when the lock stays taken', async () => {
    const f = fixture({ phpstan: true, ...WITH_TEST });
    const tmp = tempDir('symphony-locks-');
    const held = await holdLock(tmp, 'acme_app-quick.lock');
    try {
      const result = run(f, lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '1' }));
      assert.equal(result.status, 75, result.out);
      assert.match(result.out, /busy: another "quick" check held .*acme_app-quick\.lock for 1s; not run, Symphony retries later/);
      assert.deepEqual(calls(f), []);
      assert.equal(run(f, lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '0', SYMPHONY_ISSUE_REPOSITORY: 'acme/other' })).status, 0, 'another repository does not wait');
      const full = run(f, lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '0' }), f.repo, ['--full']);
      assert.equal(full.status, 0, full.out);
    } finally {
      held.release();
    }
  });

  it('takes no second lock under repo.sh --lock ci, also with SYMPHONY_CHECK_LOCK_SCOPE=host-all', () => {
    for (const scope of ['repository', 'host', 'host-all']) {
      for (const mode of [['--full'], []]) {
        const f = fixture(WITH_TEST);
        const tmp = tempDir('symphony-locks-');
        const env = lockEnv(tmp, { SYMPHONY_CHECK_LOCK_SCOPE: scope, SYMPHONY_CHECK_LOCK_WAIT_S: '0' });
        const result = run(f, env, f.repo, ['--lock', 'ci', '--', 'bash', SCRIPT, ...mode], REPO_SCRIPT);
        assert.equal(result.status, 0, result.out);
        assert.deepEqual(testRuns(f), mode.length > 0 ? [''] : [NEW_TEST]);
        if (mode.length > 0) assert.equal(fs.readdirSync(path.join(tmp, 'symphony-checks')).length, 1, 'only the lock of ci');
      }
    }
  });

  /** Runs the fast gate like the guard does: through runProcess, which opens the descriptor the lock is reported on. */
  function guarded(f: Fixture, tmp: string, options: { timeoutMs: number; budgetMs: number }) {
    const env = {
      ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG: f.log,
      ...lockEnv(tmp, { SYMPHONY_CHECK_TIMEOUT_MS: String(options.timeoutMs), SYMPHONY_CHECK_WAIT_BUDGET_MS: String(options.budgetMs) }),
    };
    return runProcess('bash', [SCRIPT], { cwd: f.repo, env, timeoutMs: options.timeoutMs, lockExtensionMs: options.budgetMs });
  }

  it('has its full time limit after waiting for the lock, and quick.sh cannot restart it', async () => {
    const f = fixture({ quick: 'sleep 6\n{ echo locked >&3; } 2>/dev/null && exit 1\n[ -z "${SYMPHONY_CHECK_LOCK_FD:-}" ] || exit 1\n' });
    const tmp = tempDir('symphony-locks-');
    const held = await holdLock(tmp, 'acme_app-quick.lock');
    setTimeout(() => held.release(), 2_500);
    const result = await guarded(f, tmp, { timeoutMs: 8_000, budgetMs: 30_000 });
    assert.equal(result.timedOut, false, result.output);
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(result.durationMs > 8_000, `wait and run: ${result.durationMs}`);
    assert.ok((result.lockWaitMs ?? 0) >= 2_000, `reported wait: ${result.lockWaitMs}`);
  });

  it('waits no longer than the waiting budget of the column, then is busy', async () => {
    const f = fixture(WITH_TEST);
    const tmp = tempDir('symphony-locks-');
    const held = await holdLock(tmp, 'acme_app-quick.lock');
    try {
      for (const budgetMs of [0, 3_000]) {
        const result = await guarded(f, tmp, { timeoutMs: 60_000, budgetMs });
        assert.equal(result.exitCode, 75, result.output);
        assert.ok(result.durationMs < 15_000, 'the wait was capped');
        assert.equal(result.lockWaitMs, undefined);
        assert.deepEqual(calls(f), []);
      }
    } finally {
      held.release();
    }
  });

  it('neither waits nor locks without a Laravel app', async () => {
    const f = fixture();
    fs.rmSync(path.join(f.repo, 'artisan'));
    const tmp = tempDir('symphony-locks-');
    const held = await holdLock(tmp, 'acme_app-quick.lock');
    try {
      const result = run(f, lockEnv(tmp, { SYMPHONY_CHECK_LOCK_WAIT_S: '0' }));
      assert.equal(result.status, 0, result.out);
      assert.match(result.out, /no Laravel app; nothing to check/);
    } finally {
      held.release();
    }
  });
});

describe('fast gate and full suite in the shipped files (#705)', () => {
  const root = path.join(import.meta.dirname, '..');
  const read = (name: string): string => fs.readFileSync(path.join(root, name), 'utf8');

  it('WORKFLOW.md runs the fast gate before Testing and Agent review, and the full suite as ci before In review', async () => {
    const { definition } = await loadWorkflowFile(path.join(root, 'WORKFLOW.md'));
    const { onEnter } = resolveConfig(definition.config, { workflowPath: path.join(root, 'WORKFLOW.md'), env: {}, trackerDefaults }).checks;
    const commands = (state: string): string[] => (onEnter.get(state.toLowerCase()) ?? []).map((check) => check.command);
    for (const state of ['Testing', 'Agent review']) {
      assert.equal(commands(state).length, 1, state);
      assert.match(commands(state)[0] ?? '', /checks\/laravel\.sh"?$/, state);
    }
    assert.ok(commands('In review').some((command) => /--lock ci -- .*checks\/laravel\.sh" --full$/.test(command)));
  });

  it('the docs describe the selection, the repository\'s own script and the lock', () => {
    for (const name of ['docs/configuration.md', 'docs/environment.md', 'docs/laravel-repositories.md']) {
      const text = read(name);
      for (const topic of [/changed test files?/i, /\.symphony\/checks\/quick\.sh/, /SYMPHONY_CHECK_LOCK_SCOPE/]) assert.ok(topic.test(text), `${name}: ${topic}`);
    }
  });
});
