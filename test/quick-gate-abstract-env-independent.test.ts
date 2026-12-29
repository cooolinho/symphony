/**
 * Fast gate (`checks/laravel.sh` without `--full`), issue #705: changed abstract base test classes are named but not run,
 * and the variables meant for the full CI run do not change what the fast gate does. Each test runs the real script
 * against a bare origin, a clone on a pushed feature branch and fake php/composer/pint/phpstan/mysql that log their calls.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

const SCRIPT = path.resolve('checks/laravel.sh');

/** Fake php: logs argv; `artisan test <file>` fails on a missing file, on an abstract test class and on FAILING_TEST. */
const FAKE_PHP = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['php', ...args]) + '\\n');
if (args[0] === 'artisan' && args[1] === 'test') {
  for (const file of args.slice(2).filter((arg) => !arg.startsWith('-'))) {
    if (!fs.existsSync(path.resolve(file))) { console.log('Test file not found'); process.exit(2); }
    const code = fs.readFileSync(path.resolve(file), 'utf8');
    if (new RegExp('^abstract class ' + path.basename(file, '.php') + '\\\\b', 'm').test(code)) { console.log('Class is abstract'); process.exit(2); }
    if (code.includes('FAILING_TEST')) { console.log('Tests: 1 failed'); process.exit(1); }
  }
  console.log('Tests: 1 passed');
}
`;

const logging = (name: string) => `#!${process.execPath}
require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify(['${name}', ...process.argv.slice(2)]) + '\\n');
`;

const FAKE_COMPOSER = `${logging('composer')}const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'run-script' && args[1] === '--list') {
  console.error('scripts:');
  for (const name of Object.keys(JSON.parse(fs.readFileSync('composer.json', 'utf8')).scripts || {})) console.log('  ' + name + '  Runs ' + name);
}
`;

/** A test env without the parent's variables that steer the checks, and without the host's git configuration. */
function hermeticEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SYMPHONY_|DB_|DOCKER_|MYSQL_|GIT_)/.test(key)));
  return { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args], {
    cwd,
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

/**
 * A repository with a Laravel app in `appDir`, cloned on a feature branch that adds `changed` (paths relative to the
 * app) and is pushed. Runs the fast gate there.
 */
function gate(changed: Record<string, string>, options: { appDir?: string; scripts?: Record<string, unknown>; env?: NodeJS.ProcessEnv } = {}) {
  const root = tempDir('symphony-quick-abstract-');
  const [origin, seed, repo, bin, tmp] = ['origin.git', 'seed', 'repo', 'bin', 'tmp'].map((name) => path.join(root, name)) as [string, string, string, string, string];
  const appDir = options.appDir ?? '';
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(seed);
  fs.mkdirSync(tmp);
  git(seed, 'init', '-q', '-b', 'main');
  put(seed, '.gitignore', 'vendor/\n');
  const files = {
    artisan: '<?php\n',
    'composer.json': JSON.stringify({ scripts: options.scripts ?? {} }),
    'composer.lock': '{"packages":[]}\n',
    'phpunit.xml': '<?xml version="1.0"?>\n<phpunit>\n  <testsuites>\n    <testsuite name="Feature">\n      <directory>tests/Feature</directory>\n    </testsuite>\n  </testsuites>\n</phpunit>\n',
    'phpstan.neon': 'parameters: {}\n',
    'tests/Feature/UntouchedTest.php': "<?php\nit('is untouched', fn () => expect(1)->toBe(1));\n",
  };
  for (const [name, content] of Object.entries(files)) put(path.join(seed, appDir), name, content);
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'init');
  git(seed, 'push', '-q', origin, 'main');
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'feature');
  const app = path.join(repo, appDir);
  for (const [name, content] of Object.entries(changed)) put(app, name, content);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feature');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');

  put(app, 'vendor/autoload.php', '<?php\n');
  for (const tool of ['pint', 'phpstan', 'paratest']) put(app, `vendor/bin/${tool}`, logging(tool), 0o755);
  put(bin, 'php', FAKE_PHP, 0o755);
  put(bin, 'composer', FAKE_COMPOSER, 0o755);
  for (const client of ['mysql', 'mariadb', 'mysqladmin', 'mariadb-admin']) put(bin, client, logging(client), 0o755);
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(log, '');

  const result = spawnSync('bash', [SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...hermeticEnv(), PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: tmp, FAKE_LOG: log, ...options.env },
  });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[]);
  /** The arguments of each `php artisan test` call. */
  const testRuns = calls.filter((c) => c[0] === 'php' && c[1] === 'artisan' && c[2] === 'test').map((c) => c.slice(3));
  return { status: result.status, out: result.stdout + result.stderr, calls, testRuns };
}

const BASE = "<?php\n\nnamespace Tests\\Feature;\n\nuse Tests\\TestCase;\n\nabstract class BaseTest extends TestCase\n{\n}\n";
const real = (body: string) => `<?php\nit('works', fn () => expect('${body}')->toBeString());\n`;
const HEADER = 'tests: 1 changed test file(s) against origin/main, one "php artisan test <file>" call per file:';

/** The file is named on a line that says "not run", or listed (indented) below such a line. */
function assertNamedAsNotRun(out: string, file: string): void {
  const lines = out.split('\n');
  const named = lines.some((line, at) => {
    if (!line.includes(file)) return false;
    let head = at;
    while (head > 0 && /^\s/.test(lines[head] as string)) head--;
    return /not run/i.test(line) || /not run/i.test(lines[head] as string);
  });
  assert.ok(named, `${file} is not named as not run in:\n${out}`);
}

describe('fast gate: a changed abstract base test class is named, not run', () => {
  for (const { appDir, body, status } of [
    { appDir: '', body: 'passes', status: 0 },
    { appDir: 'laravel', body: 'FAILING_TEST', status: 1 },
  ]) {
    it(`runs only the real test beside it, exit ${status} as that test says (app in "${appDir || '.'}")`, () => {
      const result = gate({ 'tests/Feature/BaseTest.php': BASE, 'tests/Feature/RealTest.php': real(body) }, { appDir });
      assert.deepEqual(result.testRuns, [['tests/Feature/RealTest.php']], result.out);
      assert.equal(result.status, status, result.out);
      assert.ok(result.out.split('\n').includes(HEADER), `missing "${HEADER}" in:\n${result.out}`);
      assertNamedAsNotRun(result.out, 'tests/Feature/BaseTest.php');
    });
  }

  for (const appDir of ['', 'laravel']) {
    it(`runs no test and exits 0 when only the base class changed, without claiming no test file changed (app in "${appDir || '.'}")`, () => {
      const result = gate({ 'tests/Feature/BaseTest.php': BASE }, { appDir, scripts: { test: '@php artisan test' } });
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.testRuns, [], result.out);
      assert.ok(!result.calls.some((c) => c[0] === 'composer' && c.includes('test')), JSON.stringify(result.calls));
      assertNamedAsNotRun(result.out, 'tests/Feature/BaseTest.php');
      assert.doesNotMatch(result.out, /no test file changed/);
    });
  }

  it('still runs a test file whose abstract class is only a helper with a similar name', () => {
    const shape =
      "<?php\n\nabstract class ShapeTestCase\n{\n}\n\nclass ShapeTest extends ShapeTestCase\n{\n    public function test_area(): void { $this->assertSame('FAILING_TEST', 'x'); }\n}\n";
    const result = gate({ 'tests/Feature/ShapeTest.php': shape });
    assert.deepEqual(result.testRuns, [['tests/Feature/ShapeTest.php']], result.out);
    assert.equal(result.status, 1, result.out);
  });
});

describe('fast gate: the variables of the full CI run do not change it', () => {
  it('runs only the changed test file with SYMPHONY_CI_PARALLEL, SYMPHONY_CI_DB=mysql and SYMPHONY_TEST_PARALLEL set', () => {
    const result = gate(
      { 'tests/Feature/RealTest.php': real('passes') },
      {
        scripts: { test: ['@php artisan config:clear --ansi', '@php artisan test'] },
        env: {
          SYMPHONY_CI_PARALLEL: '4',
          SYMPHONY_CI_DB: 'mysql',
          SYMPHONY_TEST_PARALLEL: '4',
          SYMPHONY_MYSQL_HOST: '127.0.0.1',
          SYMPHONY_MYSQL_PORT: '3306',
          SYMPHONY_MYSQL_USER: 'symphony',
          SYMPHONY_MYSQL_PASSWORD: 'secret',
        },
      },
    );
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(result.testRuns, [['tests/Feature/RealTest.php']], result.out);
    const made = result.calls.map((c) => c.join(' '));
    const forbidden = result.calls.filter(
      (c) =>
        /^(mysql|mariadb|paratest)/.test(c[0] as string) ||
        (c[0] === 'composer' && (c[1] === 'test' || (c[1] === 'run-script' && c[2] === 'test'))) ||
        c.some((arg) => arg === 'migrate' || arg.startsWith('--parallel') || arg.startsWith('--processes')),
    );
    assert.deepEqual(forbidden, [], made.join('\n'));
  });
});
