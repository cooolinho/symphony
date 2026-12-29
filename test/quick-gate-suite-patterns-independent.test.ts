/**
 * Fast gate (`checks/laravel.sh` without `--full`), issue #705: which changed test files belong to a test suite when
 * phpunit uses path patterns, excludes and other config names. Only a file the full suite runs but the gate leaves out
 * counts as wrong; that the gate may run more changed test files is not asserted. The reference is what PHPUnit 11.5,
 * 12.5 and 13.5 list (`phpunit --list-test-files`). Here php and composer are fakes, so the test needs neither. Each
 * case runs the real script against a bare origin and a clone on a pushed feature branch that adds the test files.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

const SCRIPT = path.resolve('checks/laravel.sh');

const FAKE_PHP = `#!${process.execPath}
require('node:fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: ['php', ...process.argv.slice(2)], cwd: process.cwd() }) + '\\n');
`;

const FAKE_COMPOSER = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ cmd: ['composer', ...args], cwd: process.cwd() }) + '\\n');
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

/** A test class of its own namespace; `label` keeps the contents distinct. */
function testClass(file: string, index: number, label = ''): string {
  const name = path.basename(file, '.php');
  return `<?php\nnamespace Case${index}; // ${file} ${label}\nclass ${name} extends \\PHPUnit\\Framework\\TestCase\n{\n    public function test_a(): void { $this->assertTrue(true); }\n}\n`;
}

const xml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<phpunit>\n${body}\n</phpunit>\n`;
const suite = (inner: string, name = 'S') => `<testsuite name="${name}">${inner}</testsuite>`;
const suites = (...list: string[]) => xml(`<testsuites>${list.join('\n')}</testsuites>`);
const oneSuite = (inner: string) => ({ 'phpunit.xml': suites(suite(inner)) });
const dir = (value: string, attributes = '') => `<directory ${attributes}>${value}</directory>`;
const exclude = (value: string) => `<exclude>${value}</exclude>`;
const file = (value: string) => `<file>${value}</file>`;

interface Case {
  name: string;
  /** phpunit configuration files of the app, on the base branch. */
  configs: Record<string, string>;
  /** Changed test files PHPUnit lists for this configuration: each one is run. */
  runs: string[];
  /** Changed test files PHPUnit does not list: named, not run. */
  notRun: string[];
  appDir?: string;
}

/**
 * Commits the configuration on main, adds `runs` and `notRun` on a pushed feature branch and runs the fast gate there.
 * The composer script `test` exists, so a gate that falls back to it shows up in the calls.
 */
function gate(options: Omit<Case, 'name'> & { modify?: string[]; remove?: string[]; extra?: Record<string, string> }) {
  const root = tempDir('symphony-quick-patterns-');
  const [origin, seed, repo, bin, tmp] = ['origin.git', 'seed', 'repo', 'bin', 'tmp'].map((name) => path.join(root, name)) as [string, string, string, string, string];
  const appDir = options.appDir ?? '';
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(seed);
  fs.mkdirSync(tmp);
  git(seed, 'init', '-q', '-b', 'main');
  put(seed, '.gitignore', 'vendor/\n');
  const files: Record<string, string> = {
    artisan: '<?php\n',
    'composer.json': JSON.stringify({ scripts: { test: '@php artisan test' } }),
    'composer.lock': '{"packages":[]}\n',
    ...options.configs,
  };
  [...(options.modify ?? []), ...(options.remove ?? [])].forEach((name, i) => (files[name] = testClass(name, 100 + i, 'before')));
  for (const [name, content] of Object.entries(files)) put(path.join(seed, appDir), name, content);
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'init');
  git(seed, 'push', '-q', origin, 'main');
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'feature');
  const app = path.join(repo, appDir);
  [...options.runs, ...options.notRun].forEach((name, i) => put(app, name, testClass(name, i)));
  for (const [name, content] of Object.entries(options.extra ?? {})) put(app, name, content);
  for (const name of options.remove ?? []) fs.rmSync(path.join(app, name));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feature');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');

  put(app, 'vendor/autoload.php', '<?php\n');
  put(bin, 'php', FAKE_PHP, 0o755);
  put(bin, 'composer', FAKE_COMPOSER, 0o755);
  const log = path.join(root, 'calls.log');
  fs.writeFileSync(log, '');

  const result = spawnSync('bash', [SCRIPT], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...hermeticEnv(), PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: tmp, FAKE_LOG: log },
  });
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { cmd: string[]; cwd: string });
  const realApp = fs.realpathSync(app);
  /** One entry per `php artisan test` call: the file relative to the app, or the whole command if it is not one file. */
  const testRuns: string[] = [];
  for (const { cmd, cwd } of calls) {
    if (cmd[0] === 'composer' && (cmd[1] === 'test' || (cmd[1] === 'run-script' && cmd[2] === 'test'))) testRuns.push('(composer test)');
    if (cmd[0] !== 'php' || cmd[1] !== 'artisan' || cmd[2] !== 'test') continue;
    const args = cmd.slice(3);
    if (args.length !== 1) testRuns.push(`(${cmd.join(' ')})`);
    else {
      assert.equal(fs.realpathSync(cwd), realApp, 'tests run in the app directory');
      testRuns.push(path.relative(realApp, path.resolve(realApp, args[0] as string)));
    }
  }
  return { status: result.status, out: result.stdout + result.stderr, testRuns: testRuns.sort() };
}

const sorted = (names: string[]) => [...names].sort();

/** The indented lines right after the selection header. */
function listedFiles(out: string): string[] {
  const lines = out.split('\n');
  const at = lines.findIndex((line) => /^tests: \d+ changed test file/.test(line));
  const list: string[] = [];
  if (at < 0) return list;
  for (const line of lines.slice(at + 1)) {
    if (!/^\s+\S/.test(line)) break;
    list.push(line.trim());
  }
  return list;
}

/** The run set, the output (count, way, files, step line) and exit 0. */
function assertSelection(result: ReturnType<typeof gate>, runs: string[], notRun: string[]): void {
  const { out } = result;
  assert.deepEqual(result.testRuns, sorted(runs), out);
  assert.equal(result.status, 0, out);
  const lines = out.split('\n');
  for (const name of notRun) {
    assert.ok(lines.some((line) => /^\s/.test(line) && line.includes(name)), `${name} is not named as a listed line in:\n${out}`);
  }
  if (runs.length === 0) return; // the wording for "all changed files are outside the suites" is free
  const header = `tests: ${runs.length} changed test file(s) against origin/main, one "php artisan test <file>" call per file:`;
  assert.ok(lines.includes(header), `missing "${header}" in:\n${out}`);
  assert.deepEqual(sorted(listedFiles(out)), sorted(runs), out);
  assert.match(out, new RegExp(`^  test selection  \\d+s  ${runs.length} changed test file\\(s\\)`, 'm'));
}

function check(cases: Case[]): void {
  for (const { name, ...options } of cases) {
    it(name, () => assertSelection(gate(options), options.runs, options.notRun));
  }
}

/** Test files around `modules/<name>/tests`, one or more levels deep, beside look-alikes. */
const MODULE_A = 'modules/A/tests/ATest.php';
const MODULE_A_DEEP = 'modules/A/tests/Http/Api/DeepTest.php';
const NESTED = 'modules/A/Sub/tests/NestedTest.php';
const ZERO = 'modules/tests/ZeroTest.php';
const OUTSIDE = ['modules/A/testsuite/SiblingTest.php', 'modules/A/TopTest.php', 'xmodules/A/tests/PrefixedTest.php', 'app/modules/A/tests/InnerTest.php'];

describe('fast gate: path patterns in <directory> select like PHPUnit', () => {
  check([
    {
      name: '"*" stands for exactly one directory level; everything below a matched directory belongs to the suite',
      configs: oneSuite(dir('modules/*/tests')),
      runs: [MODULE_A, MODULE_A_DEEP],
      notRun: [NESTED, ZERO, ...OUTSIDE],
    },
    {
      name: '"*" inside a segment matches only names that fit the rest of the segment',
      configs: oneSuite(dir('modules/Mod*/tests')),
      runs: ['modules/ModA/tests/ATest.php', 'modules/Mod/tests/BTest.php'],
      notRun: ['modules/modc/tests/CTest.php', 'modules/XMod/tests/DTest.php', 'modules/ModA/Sub/tests/ETest.php'],
    },
    {
      name: '"**" stands for zero or more directory levels',
      configs: oneSuite(dir('modules/**/tests')),
      runs: [ZERO, MODULE_A, MODULE_A_DEEP, NESTED, 'modules/A/B/C/tests/FarTest.php'],
      notRun: OUTSIDE,
    },
    {
      name: 'a trailing "*" takes each matched directory with everything below',
      configs: oneSuite(dir('modules/*')),
      runs: [MODULE_A, NESTED, 'modules/A/TopTest.php'],
      notRun: ['xmodules/A/tests/PrefixedTest.php'],
    },
    {
      name: '"?" and "[...]" expand in a pattern that also has "*"',
      configs: oneSuite(dir('modules/Mod?/*') + dir('packages/[ab]/*')),
      runs: ['modules/Mod1/tests/ATest.php', 'packages/a/tests/BTest.php'],
      notRun: ['modules/Mod12/tests/CTest.php', 'modules/Mod/tests/DTest.php', 'packages/c/tests/ETest.php'],
    },
    {
      name: '"./" prefix, trailing slash and surrounding blanks do not change a pattern (app in a subfolder)',
      appDir: 'laravel',
      configs: oneSuite(dir('\n      ./modules/*/tests/\n    ')),
      runs: [MODULE_A, MODULE_A_DEEP],
      notRun: [NESTED, ...OUTSIDE],
    },
    {
      name: 'a <testsuite> directly below <phpunit> counts, <source> and commented-out entries do not',
      configs: {
        'phpunit.xml': xml(
          `${suite(dir('tests') + '<!-- ' + exclude('tests/Unit') + ' -->')}\n<!-- ${suite(dir('app'), 'old')} -->\n` +
            `<source><include>${dir('app')}</include><exclude>${dir('tests')}</exclude></source>`,
        ),
      },
      runs: ['tests/Unit/ATest.php'],
      notRun: ['app/BTest.php'],
    },
    {
      name: 'phpunit.xml.dist is read when there is no phpunit.xml',
      configs: { 'phpunit.xml.dist': suites(suite(dir('modules/*/tests'))) },
      runs: [MODULE_A],
      notRun: ['tests/Unit/BTest.php'],
    },
    {
      name: 'phpunit.xml wins over phpunit.xml.dist',
      configs: { 'phpunit.xml': suites(suite(dir('tests'))), 'phpunit.xml.dist': suites(suite(dir('modules/*/tests'))) },
      runs: ['tests/Unit/BTest.php'],
      notRun: [MODULE_A],
    },
  ]);
});

describe('fast gate: <exclude> selects like PHPUnit', () => {
  check([
    {
      name: 'an excluded pattern "*" leaves shallower and deeper directories of the same name in the suite',
      configs: oneSuite(dir('modules') + exclude('modules/*/tests/Fixtures')),
      runs: [MODULE_A, 'modules/A/Fixtures/ShallowTest.php', 'modules/A/tests/x/Fixtures/DeeperTest.php'],
      notRun: ['modules/A/tests/Fixtures/CTest.php', 'modules/B/tests/Fixtures/deep/DTest.php'],
    },
    {
      name: 'an excluded "**" pattern removes the directory at every depth, also at depth zero (app in a subfolder)',
      appDir: 'laravel',
      configs: oneSuite(dir('modules') + exclude('modules/**/Fixtures')),
      runs: [MODULE_A],
      notRun: ['modules/Fixtures/ZeroTest.php', 'modules/A/Fixtures/OneTest.php', 'modules/A/tests/x/Fixtures/DeepTest.php'],
    },
    {
      name: 'an excluded directory does not take a sibling that only shares its name as a prefix, nor a deeper one',
      configs: oneSuite(dir('tests/Unit') + exclude('./tests/Unit/Slow/')),
      runs: ['tests/Unit/SlowNot/ATest.php', 'tests/Unit/x/Slow/BTest.php'],
      notRun: ['tests/Unit/Slow/CTest.php', 'tests/Unit/Slow/deep/DTest.php'],
    },
    {
      name: 'a <directory> does not take a sibling that only shares its name as a prefix',
      configs: oneSuite(dir('tests/Unit')),
      runs: ['tests/Unit/ATest.php'],
      notRun: ['tests/UnitExtra/BTest.php'],
    },
    {
      name: 'an <exclude> applies to its own suite only',
      configs: { 'phpunit.xml': suites(suite(dir('tests/Unit') + exclude('tests/Unit/Slow'), 'fast'), suite(dir('tests/Unit/Slow'), 'slow')) },
      runs: ['tests/Unit/ATest.php', 'tests/Unit/Slow/BTest.php'],
      notRun: [],
    },
    {
      name: 'runs no test, names the files and exits 0 when the pattern excludes every changed test file',
      configs: oneSuite(dir('modules') + exclude('modules/*')),
      runs: [],
      notRun: [MODULE_A, NESTED],
    },
    {
      name: 'an <exclude> that names a file without a wildcard takes it out',
      configs: oneSuite(dir('tests/Unit') + exclude('tests/Unit/SlowTest.php')),
      runs: ['tests/Unit/ATest.php'],
      notRun: ['tests/Unit/SlowTest.php'],
    },
    // PHPUnit expands a wildcard in <exclude> to directories only, so it never takes a test file out.
    {
      name: 'a wildcard <exclude> that names files excludes nothing',
      configs: oneSuite(dir('tests') + exclude('tests/*/SlowTest.php')),
      runs: ['tests/Unit/SlowTest.php', 'tests/Unit/ATest.php'],
      notRun: [],
    },
    {
      name: 'an <exclude> ending in "/*" removes the subdirectories, not the test files directly in the directory',
      configs: oneSuite(dir('tests/Unit') + exclude('tests/Unit/*')),
      runs: ['tests/Unit/ATest.php'],
      notRun: ['tests/Unit/Api/BTest.php'],
    },
    {
      name: 'an <exclude> does not remove a file the suite names with <file>',
      configs: oneSuite(dir('tests/Unit') + exclude('tests/Unit/Slow') + file('tests/Unit/Slow/KeptTest.php')),
      runs: ['tests/Unit/ATest.php', 'tests/Unit/Slow/KeptTest.php'],
      notRun: ['tests/Unit/Slow/OtherTest.php'],
    },
  ]);
});

describe('fast gate: the configuration file PHPUnit reads', () => {
  check([
    {
      name: 'phpunit.dist.xml is read when there is no phpunit.xml',
      configs: { 'phpunit.dist.xml': suites(suite(dir('modules/*/tests'))) },
      runs: [MODULE_A],
      notRun: ['tests/Unit/BTest.php'],
    },
  ]);
});

describe('fast gate: new, changed and deleted files in a suite given as a pattern', () => {
  for (const appDir of ['', 'laravel']) {
    it(`runs the new and the changed test file, not the deleted one, despite a composer test script (app in "${appDir || '.'}")`, () => {
      const runs = ['modules/A/tests/NewTest.php', 'modules/B/tests/ChangedTest.php'];
      const result = gate({
        appDir,
        configs: oneSuite(dir('modules/*/tests')),
        runs: ['modules/A/tests/NewTest.php'],
        notRun: [],
        modify: ['modules/B/tests/ChangedTest.php', 'modules/B/tests/UntouchedTest.php'],
        remove: ['modules/B/tests/DeletedTest.php'],
        extra: { 'modules/B/tests/ChangedTest.php': testClass('modules/B/tests/ChangedTest.php', 200, 'after') },
      });
      assertSelection(result, runs, []);
    });
  }

  it('says that no test file changed and exits 0 when only a helper changed and a test was deleted', () => {
    const result = gate({
      configs: oneSuite(dir('modules/*/tests')),
      runs: [],
      notRun: [],
      remove: ['modules/A/tests/DeletedTest.php'],
      extra: { 'modules/A/tests/Helper.php': '<?php\n' },
    });
    assert.deepEqual(result.testRuns, [], result.out);
    assert.equal(result.status, 0, result.out);
    assert.ok(result.out.split('\n').includes('tests: none, no test file changed against origin/main'), result.out);
    assert.match(result.out, /^  test selection  \d+s  none \(no changed test file\)/m);
  });
});
