/**
 * Test selection of the fast gate (`checks/laravel.sh` without `--full`), issue #705: style, static analysis and only
 * the test files the branch changed. Each test runs the real script against a bare origin, a clone on a pushed feature
 * branch and fake php/composer/pint/phpstan that log their calls.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parse } from 'yaml';
import { tempDir } from './helpers.ts';

const SCRIPT = path.resolve('checks/laravel.sh');
const GLOBAL_FILES = ['composer.lock', 'phpunit.xml', 'tests/TestCase.php', 'tests/Pest.php'];

/** Fake php: logs argv (`php`) and, for `artisan test`, the cwd; a test file containing FAILING_TEST fails. */
const FAKE_PHP = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: ['php', ...args], cwd: process.cwd() }) + '\\n');
if (args[0] === '-l') process.exit(0);
if (args[0] === 'artisan' && args[1] === 'test') {
  const files = args.slice(2).filter((arg) => !arg.startsWith('-'));
  for (const file of files) {
    if (!fs.existsSync(path.resolve(file))) { console.log('Test file not found'); process.exit(2); }
    if (fs.readFileSync(path.resolve(file), 'utf8').includes('FAILING_TEST')) { console.log('Tests: 1 failed'); process.exit(1); }
  }
  console.log('Tests: 1 passed');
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

interface Change {
  write?: Record<string, string>;
  remove?: string[];
  rename?: [string, string][];
}

interface Fixture {
  root: string;
  seed: string;
  origin: string;
  repo: string;
  app: string;
  bin: string;
  log: string;
  tmp: string;
  appDir: string;
}

interface Options {
  appDir?: string;
  scripts?: Record<string, string>;
  laravel?: boolean;
  /** Extra commit on a branch `develop` of origin (the default branch stays `main`); the feature branch starts there. */
  develop?: Change;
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

/** A PHP file with distinct content, so git's rename detection pairs only what was really renamed. */
function php(label: string): string {
  return `<?php\n// ${label}\nit('${label.replaceAll("'", '')}', fn () => expect('${label.replaceAll("'", '')}')->toBeString());\n`;
}

/** Applies a change (paths relative to the app) and commits it. */
function commit(root: string, appDir: string, change: Change, message: string): void {
  const app = path.join(root, appDir);
  for (const [from, to] of change.rename ?? []) {
    fs.mkdirSync(path.dirname(path.join(app, to)), { recursive: true });
    git(app, 'mv', from, to);
  }
  for (const name of change.remove ?? []) git(app, 'rm', '-q', name);
  for (const [name, content] of Object.entries(change.write ?? {})) put(app, name, content);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
}

function fixture(options: Options = {}): Fixture {
  const root = tempDir('symphony-quick-select-');
  const origin = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  const tmp = path.join(root, 'tmp');
  const appDir = options.appDir ?? '';
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(seed);
  fs.mkdirSync(tmp);
  git(seed, 'init', '-q', '-b', 'main');
  put(seed, '.gitignore', 'vendor/\n');
  const files: Record<string, string> = {
    'app/Old.php': php('old'),
    'composer.json': JSON.stringify({ scripts: options.scripts ?? {} }),
    'composer.lock': '{"packages":[]}\n',
    'phpunit.xml': `<?xml version="1.0" encoding="UTF-8"?>
<phpunit>
    <testsuites>
        <testsuite name="Unit">
            <directory>tests/Unit</directory>
        </testsuite>
        <testsuite name="Feature">
            <directory>tests/Feature</directory>
        </testsuite>
    </testsuites>
</phpunit>
`,
    'phpstan.neon': 'parameters: {}\n',
    'tests/TestCase.php': php('base test case'),
    'tests/Pest.php': php('pest bootstrap'),
    'tests/Unit/UntouchedTest.php': php('untouched'),
    'tests/Unit/ChangedTest.php': php('changed before'),
    'tests/Unit/DeletedTest.php': php('to be deleted'),
    'tests/Feature/RenameMeTest.php': php('to be renamed'),
  };
  if (options.laravel !== false) files.artisan = '<?php\n';
  for (const [name, content] of Object.entries(files)) put(path.join(seed, appDir), name, content);
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'init');
  git(seed, 'push', '-q', origin, 'main');
  if (options.develop) {
    git(seed, 'checkout', '-q', '-b', 'develop');
    commit(seed, appDir, options.develop, 'develop');
    git(seed, 'push', '-q', origin, 'develop');
  }
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '--no-track', '-b', 'feature', options.develop ? 'origin/develop' : 'origin/main');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');

  const app = path.join(repo, appDir);
  put(app, 'vendor/autoload.php', '<?php\n');
  put(app, 'vendor/bin/pint', FAKE_TOOL('pint'), 0o755);
  put(app, 'vendor/bin/phpstan', FAKE_TOOL('phpstan'), 0o755);
  put(bin, 'php', FAKE_PHP, 0o755);
  put(bin, 'composer', FAKE_COMPOSER, 0o755);
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(log, '');
  return { root, seed, origin, repo, app, bin, log, tmp, appDir };
}

/** Commits a change on the feature branch and pushes it. */
function change(f: Fixture, what: Change): void {
  commit(f.repo, f.appDir, what, 'feature');
  git(f.repo, 'push', '-q');
}

function run(f: Fixture, env: NodeJS.ProcessEnv = {}) {
  const result = spawnSync('bash', [SCRIPT], {
    cwd: f.repo,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...hermeticEnv(), PATH: `${f.bin}${path.delimiter}${process.env.PATH}`, TMPDIR: f.tmp, FAKE_LOG: f.log, ...env },
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

function calls(f: Fixture): { cmd: string[]; cwd: string }[] {
  return fs.readFileSync(f.log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { cmd: string[]; cwd: string });
}

/**
 * The test runs: one entry per `php artisan test ...` call, as the file relative to the app. A call without exactly one
 * file argument (e.g. the whole suite) is reported as such, and composer's `test` script shows up too.
 */
function testRuns(f: Fixture): string[] {
  const app = fs.realpathSync(f.app);
  const runs: string[] = [];
  for (const { cmd, cwd } of calls(f)) {
    if (cmd[0] === 'composer' && cmd[1] === 'run-script' && cmd[2] === 'test') runs.push('(composer run-script test)');
    if (cmd[0] !== 'php' || cmd[1] !== 'artisan' || cmd[2] !== 'test') continue;
    const args = cmd.slice(3);
    if (args.length !== 1) runs.push(`(${cmd.join(' ')})`);
    else {
      assert.equal(fs.realpathSync(cwd), app, 'tests run in the app directory');
      runs.push(path.relative(app, path.resolve(app, args[0] as string)));
    }
  }
  return runs.sort();
}

const sorted = (names: string[]) => [...names].sort();

/** The indented file list after the selection header. */
function listedFiles(out: string): string[] {
  const lines = out.split('\n');
  const at = lines.findIndex((line) => /^tests: \d+ changed test file/.test(line));
  assert.ok(at >= 0, `no selection header in:\n${out}`);
  const list: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(line)) break;
    if (!/^\s*\.\.\. and \d+ more$/.test(line)) list.push(line.trim());
  }
  return list;
}

const header = (count: number, base = 'main') =>
  `tests: ${count} changed test file(s) against origin/${base}, one "php artisan test <file>" call per file:`;
const none = (base = 'main') => `tests: none, no test file changed against origin/${base}`;
const note = (files: string, base = 'main') =>
  `tests: note: ${files} changed against origin/${base}: they can affect every test; this gate runs only the selected tests, the full suite runs in the ci check before the merge`;

function step(out: string): string {
  const lines = out.split('\n');
  const at = lines.lastIndexOf('steps:');
  assert.ok(at >= 0, `no steps block in:\n${out}`);
  const line = lines.slice(at + 1).find((l) => / {2}test selection {2}/.test(l));
  assert.ok(line, `no "test selection" step in:\n${out}`);
  return line.replace(/^ {2}test selection {2}\d+s {2}/, '');
}

function assertLine(out: string, line: string): void {
  assert.ok(out.split('\n').includes(line), `missing line "${line}" in:\n${out}`);
}

describe('fast gate: style, static analysis and only the affected tests (A)', () => {
  it('lints and style-checks the changed files, analyses, and runs only the changed test file', () => {
    const f = fixture();
    change(f, { write: { 'app/New.php': php('new'), 'tests/Feature/NewTest.php': php('new test') } });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    const made = calls(f).map((c) => c.cmd.join(' '));
    assert.ok(made.includes('php -l app/New.php'), made.join('\n'));
    assert.ok(!made.includes('php -l app/Old.php'), 'unchanged files are not linted');
    const pint = calls(f).find((c) => c.cmd[0] === 'pint')?.cmd ?? [];
    assert.ok(pint.includes('--test') && pint.includes('app/New.php') && !pint.includes('app/Old.php'), pint.join(' '));
    assert.ok(made.some((c) => c.startsWith('phpstan analyse')), made.join('\n'));
    assert.deepEqual(testRuns(f), ['tests/Feature/NewTest.php']);
  });

  it('is what Testing and Agent review run: their check commands do not pass --full', () => {
    const text = fs.readFileSync(path.resolve('WORKFLOW.md'), 'utf8');
    const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
    const onEnter = (parse(frontMatter) as { checks: { on_enter: Record<string, unknown> } }).checks.on_enter;
    for (const column of ['Testing', 'Agent review']) {
      const command = JSON.stringify(onEnter[column]);
      assert.match(command, /checks\/laravel\.sh/, column);
      assert.doesNotMatch(command, /--full/, column);
    }
  });

  it('exits 1 when a selected test fails, still names it and does not let a later passing file hide it', () => {
    const f = fixture();
    change(f, {
      write: {
        'tests/Feature/AFailingTest.php': php('FAILING_TEST'),
        'tests/Unit/ZPassingTest.php': php('passing'),
      },
    });
    const result = run(f);
    assert.equal(result.status, 1, result.out);
    assert.ok(testRuns(f).includes('tests/Feature/AFailingTest.php'), testRuns(f).join(', '));
    const afterFailure = result.out.slice(result.out.indexOf('Tests: 1 failed'));
    const mentions = result.out.split('AFailingTest.php').length - 1;
    assert.ok(mentions >= 2 || afterFailure.includes('AFailingTest.php'), `the failing file is named beyond the selection list:\n${result.out}`);
  });

  it('exits 1 when only the last selected test fails', () => {
    const f = fixture();
    change(f, { write: { 'tests/Feature/APassingTest.php': php('passing'), 'tests/Unit/ZFailingTest.php': php('FAILING_TEST') } });
    const result = run(f);
    assert.equal(result.status, 1, result.out);
    assert.deepEqual(testRuns(f), ['tests/Feature/APassingTest.php', 'tests/Unit/ZFailingTest.php']);
  });
});

describe('fast gate: the output names the selection (B)', () => {
  it('prints the count, the way, the file list and the step line', () => {
    const f = fixture();
    change(f, { write: { 'tests/Unit/ChangedTest.php': php('changed after'), 'tests/Feature/NewTest.php': php('new test') } });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assertLine(result.out, header(2));
    assert.deepEqual(sorted(listedFiles(result.out)), ['tests/Feature/NewTest.php', 'tests/Unit/ChangedTest.php']);
    assert.equal(step(result.out), '2 changed test file(s)');
    assert.ok(!result.out.includes('tests: note:'), 'no note without global files');
  });

  it('caps the list at 30 files with "... and <k> more", but runs every file', () => {
    const f = fixture();
    const names = Array.from({ length: 35 }, (_, i) => `tests/Feature/Many${String(i).padStart(2, '0')}Test.php`);
    change(f, { write: Object.fromEntries(names.map((name) => [name, php(name)])) });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assertLine(result.out, header(35));
    assert.equal(listedFiles(result.out).length, 30, result.out);
    assert.match(result.out, /^\s*\.\.\. and 5 more$/m);
    assert.equal(step(result.out), '35 changed test file(s)');
    assert.deepEqual(testRuns(f), names);
  });
});

describe('fast gate: compares against SYMPHONY_BASE_BRANCH, else origin/HEAD (C)', () => {
  /** `develop` differs from the default branch `main` by a test file and a class; the feature branch adds its own. */
  function developFixture(): Fixture {
    const f = fixture({ develop: { write: { 'app/DevelopOnly.php': php('develop only class'), 'tests/Feature/DevelopOnlyTest.php': php('develop only test') } } });
    change(f, { write: { 'app/Mine.php': php('my class'), 'tests/Feature/MineTest.php': php('my test') } });
    // A stale local branch of the same name must not be the base.
    git(f.repo, 'branch', 'develop', 'origin/main');
    return f;
  }

  it('selects tests, lint and style against origin/develop with SYMPHONY_BASE_BRANCH=develop', () => {
    const f = developFixture();
    const result = run(f, { SYMPHONY_BASE_BRANCH: 'develop' });
    assert.equal(result.status, 0, result.out);
    assertLine(result.out, header(1, 'develop'));
    assert.deepEqual(testRuns(f), ['tests/Feature/MineTest.php']);
    const made = calls(f).map((c) => c.cmd.join(' '));
    assert.ok(made.includes('php -l app/Mine.php'), made.join('\n'));
    assert.ok(!made.includes('php -l app/DevelopOnly.php'), 'lint compares against develop');
    const pint = calls(f).find((c) => c.cmd[0] === 'pint')?.cmd ?? [];
    assert.ok(pint.includes('app/Mine.php') && !pint.includes('app/DevelopOnly.php'), pint.join(' '));
  });

  it('compares against origin/HEAD without SYMPHONY_BASE_BRANCH', () => {
    const f = developFixture();
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assertLine(result.out, header(2));
    assert.deepEqual(testRuns(f), ['tests/Feature/DevelopOnlyTest.php', 'tests/Feature/MineTest.php']);
    assert.ok(calls(f).some((c) => c.cmd.join(' ') === 'php -l app/DevelopOnly.php'));
  });

  it('does not select test files that only the base branch changed after the branch point', () => {
    const f = fixture();
    change(f, { write: { 'tests/Feature/MineTest.php': php('my test') } });
    commit(f.seed, f.appDir, { write: { 'tests/Unit/ChangedTest.php': php('changed on main later'), 'tests/Feature/LaterOnMainTest.php': php('later') } }, 'main moves on');
    git(f.seed, 'push', '-q', f.origin, 'main');
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['tests/Feature/MineTest.php']);
  });

  /** The pipeline merges the base branch into the pull request branch: what came in with the merge is not the branch's change. */
  for (const base of ['main', 'develop']) {
    it(`selects only the branch's own test files after ${base} was merged into the branch`, () => {
      const develop = base === 'develop' ? { write: { 'app/DevelopOnly.php': php('develop only class') } } : undefined;
      const f = fixture({ develop });
      change(f, { write: { 'tests/Feature/MineTest.php': php('my test') } });
      // The seed is still on `base`: it moves on with a new, a changed and a renamed test and a global file.
      commit(f.seed, f.appDir, {
        rename: [['tests/Feature/RenameMeTest.php', 'tests/Feature/RenamedOnBaseTest.php']],
        write: {
          'app/LaterOnBase.php': php('later class'),
          'tests/Feature/LaterOnBaseTest.php': php('later test'),
          'tests/Unit/ChangedTest.php': php('changed on the base branch'),
          'composer.lock': '{"packages":[{"name":"later/package"}]}\n',
        },
      }, 'base moves on');
      git(f.seed, 'push', '-q', f.origin, base);
      git(f.repo, 'fetch', '-q', 'origin');
      git(f.repo, 'merge', '-q', '--no-edit', `origin/${base}`);
      git(f.repo, 'push', '-q');
      const result = run(f, base === 'develop' ? { SYMPHONY_BASE_BRANCH: base } : {});
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), ['tests/Feature/MineTest.php']);
      assertLine(result.out, header(1, base));
      assert.doesNotMatch(result.out, /^tests: note:/m, 'a global file the base branch changed is not the branch\'s change');
      assert.equal(step(result.out), '1 changed test file(s)');
      assert.ok(!calls(f).some((c) => c.cmd.join(' ') === 'php -l app/LaterOnBase.php'), 'lint skips what the merge brought in');
    });
  }

  it('selects a test file whose merge conflict with the base branch the pull request resolved', () => {
    const f = fixture();
    change(f, { write: { 'tests/Unit/ChangedTest.php': php('changed by the branch') } });
    commit(f.seed, f.appDir, { write: { 'tests/Unit/ChangedTest.php': php('changed by main'), 'tests/Feature/LaterOnMainTest.php': php('later') } }, 'main moves on');
    git(f.seed, 'push', '-q', f.origin, 'main');
    git(f.repo, 'fetch', '-q', 'origin');
    assert.throws(() => git(f.repo, 'merge', '-q', '--no-edit', 'origin/main'), 'the merge conflicts');
    put(f.app, 'tests/Unit/ChangedTest.php', php('resolved by the branch'));
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-q', '--no-edit');
    git(f.repo, 'push', '-q');
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['tests/Unit/ChangedTest.php']);
  });
});

describe('fast gate: exactly the new and changed test files (D)', () => {
  for (const appDir of [undefined, 'laravel']) {
    const where = appDir === undefined ? 'app at the root' : 'app in a subfolder';

    it(`runs new and changed, not unchanged or deleted ones, despite a composer test script (${where})`, () => {
      const f = fixture({ appDir, scripts: { test: 'vendor/bin/pest' } });
      change(f, {
        write: { 'tests/Unit/ChangedTest.php': php('changed after'), 'tests/Feature/NewTest.php': php('new test') },
        remove: ['tests/Unit/DeletedTest.php'],
      });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(testRuns(f), ['tests/Feature/NewTest.php', 'tests/Unit/ChangedTest.php']);
      assertLine(result.out, header(2));
    });
  }

  it('runs a renamed test file under its new name only', () => {
    const f = fixture();
    change(f, { rename: [['tests/Feature/RenameMeTest.php', 'tests/Feature/Sub/RenamedTest.php']] });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['tests/Feature/Sub/RenamedTest.php']);
  });

  it('runs test files with spaces, quotes, brackets and non-ASCII letters in their names', () => {
    const f = fixture({ appDir: 'my app' });
    const names = [
      'tests/Feature/Müller Test.php',
      'tests/Feature/Prüfung der Straße Test.php',
      "tests/Unit/It's [v2] Test.php",
    ];
    change(f, { write: Object.fromEntries(names.map((name) => [name, php(name)])) });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), sorted(names));
    assert.deepEqual(sorted(listedFiles(result.out)), sorted(names));
  });

  it('does not run changed helpers, fixtures and support classes under tests/', () => {
    const f = fixture();
    change(f, {
      write: {
        'tests/Support/Factory.php': '<?php\nclass Factory {}\n',
        'tests/Fixtures/payload.json': '{}\n',
        'tests/Feature/helpers.php': '<?php\nfunction helper() {}\n',
        'tests/Feature/RealTest.php': php('real'),
      },
    });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(testRuns(f), ['tests/Feature/RealTest.php']);
  });
});

describe('fast gate: a changed test file that also declares an abstract helper class (D)', () => {
  const files: [string, string][] = [
    [
      'a PHPUnit test class with an abstract fixture class beside it',
      `<?php

use Tests\\TestCase;

class ShapeTest extends TestCase
{
    public function test_area(): void { $this->assertSame('FAILING_TEST', 'x'); }
}

abstract class AbstractShape
{
    abstract public function area(): float;
}
`,
    ],
    [
      'a Pest file with an abstract fixture class above its tests',
      `<?php

abstract class AbstractShape
{
    abstract public function area(): float;
}

it('computes the area', fn () => expect('FAILING_TEST')->toBe('x'));
`,
    ],
  ];
  for (const [name, content] of files) {
    it(`runs ${name}`, () => {
      const f = fixture();
      change(f, { write: { 'tests/Unit/ShapeTest.php': content } });
      const result = run(f);
      assert.deepEqual(testRuns(f), ['tests/Unit/ShapeTest.php'], result.out);
      assert.equal(result.status, 1, result.out);
    });
  }
});

describe('fast gate: without an affected test file (E)', () => {
  const cases: [string, Change][] = [
    ['only application code changed', { write: { 'app/New.php': php('new') } }],
    ['a test file was only deleted', { remove: ['tests/Unit/DeletedTest.php'] }],
    ['only helpers under tests/ changed', { write: { 'tests/Support/Factory.php': '<?php\nclass Factory {}\n' } }],
    ['nothing changed at all', {}],
  ];
  for (const [name, what] of cases) {
    it(`runs no test, says so and exits 0 when ${name}`, () => {
      const f = fixture({ scripts: { test: 'vendor/bin/pest' } });
      if (what.write || what.remove) change(f, what);
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assertLine(result.out, none());
      assert.deepEqual(testRuns(f), []);
      assert.equal(step(result.out), 'none (no changed test file)');
    });
  }
});

describe('fast gate: a failing comparison with the base branch is exit 2 (F)', () => {
  /** Exit 2, or else the changed test really ran: never a pass without tests. */
  function assertNotPassedUntested(f: Fixture, result: { status: number | null; out: string }): void {
    if (result.status === 2) return;
    assert.ok(testRuns(f).includes('tests/Feature/MineTest.php'), `exit ${result.status} without running the changed test:\n${result.out}`);
  }

  it('exits 2 when SYMPHONY_BASE_BRANCH names a branch origin does not have', () => {
    const f = fixture();
    change(f, { write: { 'tests/Feature/MineTest.php': php('my test') } });
    const result = run(f, { SYMPHONY_BASE_BRANCH: 'no-such-branch' });
    assert.equal(result.status, 2, result.out);
    assert.deepEqual(testRuns(f), []);
  });

  it('exits 2 when the named base branch was deleted on origin, although a stale remote ref may remain', () => {
    const f = fixture({ develop: { write: { 'app/DevelopOnly.php': php('develop only') } } });
    change(f, { write: { 'tests/Feature/MineTest.php': php('my test') } });
    git(f.origin, 'branch', '-D', 'develop');
    git(f.repo, 'update-ref', '-d', 'refs/remotes/origin/develop');
    const result = run(f, { SYMPHONY_BASE_BRANCH: 'develop' });
    assert.equal(result.status, 2, result.out);
    assert.deepEqual(testRuns(f), []);
  });

  it('never passes without tests when origin/HEAD is not set and no base branch is named', () => {
    const f = fixture();
    change(f, { write: { 'tests/Feature/MineTest.php': php('my test') } });
    git(f.repo, 'remote', 'set-head', 'origin', '--delete');
    assertNotPassedUntested(f, run(f));
  });

  it('exits 2 when the branch has no common history with the base branch', () => {
    const f = fixture();
    git(f.repo, 'checkout', '-q', '--orphan', 'unrelated');
    put(f.app, 'tests/Feature/MineTest.php', php('my test'));
    git(f.repo, 'add', '-A');
    git(f.repo, 'commit', '-q', '-m', 'unrelated history');
    git(f.repo, 'push', '-q', '-u', 'origin', 'unrelated');
    const result = run(f);
    assert.equal(result.status, 2, result.out);
  });

  it('never passes without tests in a shallow clone that lacks the merge base', () => {
    const f = fixture();
    change(f, { write: { 'tests/Feature/MineTest.php': php('my test') } });
    commit(f.seed, f.appDir, { write: { 'app/Later.php': php('later') } }, 'main moves on');
    git(f.seed, 'push', '-q', f.origin, 'main');
    const shallow = path.join(f.root, 'shallow');
    git(f.root, 'clone', '-q', '--depth', '1', '--no-single-branch', '--branch', 'feature', `file://${f.origin}`, shallow);
    fs.cpSync(path.join(f.app, 'vendor'), path.join(shallow, 'vendor'), { recursive: true });
    const g: Fixture = { ...f, repo: shallow, app: shallow };
    assertNotPassedUntested(g, run(g));
  });
});

describe('fast gate: files that can affect every test (G)', () => {
  for (const appDir of [undefined, 'laravel']) {
    const where = appDir === undefined ? 'app at the root' : 'app in a subfolder';

    for (const file of GLOBAL_FILES) {
      it(`names ${file} in a note and runs only the selected tests (${where})`, () => {
        const f = fixture({ appDir });
        change(f, { write: { [file]: `${fs.readFileSync(path.join(f.app, file), 'utf8')}\n`, 'tests/Feature/NewTest.php': php('new test') } });
        const result = run(f);
        assert.equal(result.status, 0, result.out);
        assertLine(result.out, header(1));
        assertLine(result.out, note(file));
        assert.deepEqual(testRuns(f), ['tests/Feature/NewTest.php']);
        assert.equal(step(result.out), '1 changed test file(s), global files changed');
      });
    }

    it(`notes a global file also without any changed test file and runs nothing (${where})`, () => {
      const f = fixture({ appDir });
      change(f, { write: { 'composer.lock': '{"packages":[{"name":"a/b"}]}\n' } });
      const result = run(f);
      assert.equal(result.status, 0, result.out);
      assertLine(result.out, none());
      assertLine(result.out, note('composer.lock'));
      assert.deepEqual(testRuns(f), []);
      assert.equal(step(result.out), 'none (no changed test file), global files changed');
    });
  }

  it('names every changed global file', () => {
    const f = fixture();
    change(f, { write: Object.fromEntries(GLOBAL_FILES.map((file) => [file, `${fs.readFileSync(path.join(f.app, file), 'utf8')}\n`])) });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    const line = result.out.split('\n').find((l) => l.startsWith('tests: note: ')) ?? '';
    for (const file of GLOBAL_FILES) assert.ok(line.includes(file), `${file} missing in "${line}"`);
    assert.deepEqual(testRuns(f), []);
  });

  it('notes a deleted global file too', () => {
    const f = fixture();
    change(f, { remove: ['tests/Pest.php'] });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assertLine(result.out, note('tests/Pest.php'));
  });
});

describe('fast gate: repository without a Laravel app (H)', () => {
  it('is a no-op with exit 0', () => {
    const f = fixture({ laravel: false });
    change(f, { write: { 'tests/Feature/NewTest.php': php('new test') } });
    const result = run(f);
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /no Laravel app/);
    assert.deepEqual(calls(f), []);
  });

  it('stays a no-op when the base branch could not be compared', () => {
    const f = fixture({ laravel: false });
    const result = run(f, { SYMPHONY_BASE_BRANCH: 'no-such-branch' });
    assert.equal(result.status, 0, result.out);
    assert.deepEqual(calls(f), []);
  });
});
