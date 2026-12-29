/**
 * Fast gate (`checks/laravel.sh` without `--full`), issue #705: PHPUnit configurations with several suites, several
 * configuration files and configurations that change on the branch, and the note about files that can affect every
 * test. The expected test files are what PHPUnit 13.5 lists (`phpunit --list-test-files`). Here php is a fake, so the
 * test needs neither PHP nor PHPUnit. Each case runs the real script against a bare origin and a clone on a pushed
 * feature branch.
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
const suites = (...list: string[]) => xml(`<testsuites>${list.map((inner, i) => `<testsuite name="s${i}">${inner}</testsuite>`).join('\n')}</testsuites>`);
const dir = (value: string) => `<directory>${value}</directory>`;
const exclude = (value: string) => `<exclude>${value}</exclude>`;
const file = (value: string) => `<file>${value}</file>`;

/** The phpunit.xml of a new Laravel app. */
const LARAVEL = `<?xml version="1.0" encoding="UTF-8"?>
<phpunit xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
         xsi:noNamespaceSchemaLocation="vendor/phpunit/phpunit/phpunit.xsd"
         bootstrap="vendor/autoload.php"
         colors="true"
>
    <testsuites>
        <testsuite name="Unit">
            <directory>tests/Unit</directory>
        </testsuite>
        <testsuite name="Feature">
            <directory>tests/Feature</directory>
        </testsuite>
    </testsuites>
    <source>
        <include>
            <directory>app</directory>
        </include>
    </source>
    <php>
        <env name="APP_ENV" value="testing"/>
    </php>
</phpunit>
`;

interface Scenario {
  appDir?: string;
  /** Files of the app on the base branch. */
  base: Record<string, string>;
  /** Test files the branch adds. */
  tests: string[];
  /** Other files the branch writes (new or changed). */
  write?: Record<string, string>;
  /** Files the branch deletes. */
  remove?: string[];
}

/** Runs the fast gate on a pushed feature branch; `testRuns` has one entry per `php artisan test` call. */
function gate(scenario: Scenario) {
  const root = tempDir('symphony-quick-config-');
  const [origin, seed, repo, bin, tmp] = ['origin.git', 'seed', 'repo', 'bin', 'tmp'].map((name) => path.join(root, name)) as [string, string, string, string, string];
  const appDir = scenario.appDir ?? '';
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  fs.mkdirSync(seed);
  fs.mkdirSync(tmp);
  git(seed, 'init', '-q', '-b', 'main');
  put(seed, '.gitignore', 'vendor/\n');
  const files = { artisan: '<?php\n', 'composer.json': JSON.stringify({ scripts: { test: '@php artisan test' } }), ...scenario.base };
  for (const [name, content] of Object.entries(files)) put(path.join(seed, appDir), name, content);
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'init');
  git(seed, 'push', '-q', origin, 'main');
  git(root, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'feature');
  const app = path.join(repo, appDir);
  scenario.tests.forEach((name, i) => put(app, name, testClass(name, i)));
  for (const [name, content] of Object.entries(scenario.write ?? {})) put(app, name, content);
  for (const name of scenario.remove ?? []) fs.rmSync(path.join(app, name));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'feature');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');
  put(app, 'vendor/autoload.php', '<?php\n');

  const log = path.join(root, 'calls.log');
  fs.writeFileSync(log, '');
  put(bin, 'php', FAKE_PHP, 0o755);
  const result = runGate(repo, { ...hermeticEnv(), PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: tmp, FAKE_LOG: log });

  const realApp = fs.realpathSync(app);
  const testRuns: string[] = [];
  for (const line of fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
    const { cmd, cwd } = JSON.parse(line) as { cmd: string[]; cwd: string };
    if (cmd[1] !== 'artisan' || cmd[2] !== 'test') continue;
    if (cmd.length !== 4) testRuns.push(`(${cmd.join(' ')})`);
    else {
      assert.equal(fs.realpathSync(cwd), realApp, 'tests run in the app directory');
      testRuns.push(path.relative(realApp, path.resolve(realApp, cmd[3] as string)));
    }
  }
  return { ...result, testRuns: testRuns.sort() };
}

function runGate(repo: string, env: NodeJS.ProcessEnv): { status: number | null; out: string } {
  const result = spawnSync('bash', [SCRIPT], { cwd: repo, encoding: 'utf8', timeout: 60_000, env });
  return { status: result.status, out: result.stdout + result.stderr };
}

const sorted = (names: string[]) => [...names].sort();

/** Exit 0, exactly `runs` run, and every file of `notRun` is named in the output. */
function assertSelection(scenario: Scenario, runs: string[], notRun: string[] = []): string {
  const result = gate(scenario);
  assert.deepEqual(result.testRuns, sorted(runs), result.out);
  assertOutput(result, notRun);
  return result.out;
}

function assertOutput(result: { status: number | null; out: string }, notRun: string[]): void {
  assert.equal(result.status, 0, result.out);
  for (const name of notRun) assert.ok(result.out.includes(name), `${name} is not named in:\n${result.out}`);
}

const notes = (out: string) => out.split('\n').filter((line) => line.startsWith('tests: note:'));

describe('fast gate: several test suites select like PHPUnit (A)', () => {
  const UNIT = 'tests/Unit/ATest.php';
  const SLOW = 'tests/Unit/Slow/SlowTest.php';
  const LEGACY = 'tests/Unit/Legacy/LegacyTest.php';
  const excluding = dir('tests/Unit') + exclude('tests/Unit/Slow') + exclude('tests/Unit/Legacy');

  for (const [order, list] of [
    ['before', [excluding, dir('tests/Unit/Slow')]],
    ['after', [dir('tests/Unit/Slow'), excluding]],
  ] as const) {
    it(`runs a file one suite excludes and a suite ${order === 'before' ? 'listed later' : 'listed earlier'} includes`, () => {
      assertSelection({ base: { 'phpunit.xml': suites(...list) }, tests: [UNIT, SLOW, LEGACY] }, [UNIT, SLOW], [LEGACY]);
    });
  }

  for (const appDir of ['', 'laravel']) {
    for (const reversed of [false, true]) {
      it(`runs a <file> of one suite whose directory another suite excludes (<file> suite ${reversed ? 'first' : 'last'}, app in "${appDir || '.'}")`, () => {
        const list = [excluding, file('tests/Unit/Slow/SlowTest.php')];
        if (reversed) list.reverse();
        const other = 'tests/Unit/Slow/OtherTest.php';
        assertSelection({ appDir, base: { 'phpunit.xml': suites(...list) }, tests: [UNIT, SLOW, other] }, [UNIT, SLOW], [other]);
      });
    }

    it(`applies each suite's own excludes in a modular app (app in "${appDir || '.'}")`, () => {
      const config = suites(
        dir('tests') + exclude('tests/Unit') + exclude('tests/Browser'),
        dir('modules/*/tests') + exclude('modules/Legacy'),
      );
      const runs = ['tests/Feature/CTest.php', 'modules/Shop/tests/ShopTest.php'];
      const notRun = ['tests/Unit/ATest.php', 'tests/Browser/BTest.php', 'modules/Legacy/tests/OldTest.php'];
      assertSelection({ appDir, base: { 'phpunit.xml': config }, tests: [...runs, ...notRun] }, runs, notRun);
    });
  }

  for (const [name, config] of [
    ['as generated', LARAVEL],
    ['with CRLF line ends and a byte order mark', `\ufeff${LARAVEL.replaceAll('\n', '\r\n')}`],
  ] as const) {
    it(`reads the phpunit.xml of a new Laravel app ${name}: <source> is not a suite`, () => {
      const runs = ['tests/Unit/ATest.php', 'tests/Feature/Auth/LoginTest.php'];
      const notRun = ['app/Support/HelperTest.php', 'tests/Browser/BTest.php'];
      assertSelection({ base: { 'phpunit.xml': config }, tests: [...runs, ...notRun] }, runs, notRun);
    });
  }
});

describe('fast gate: the configuration file of the branch decides (A)', () => {
  const ONE = 'one/OneTest.php';
  const TWO = 'two/TwoTest.php';
  const THREE = 'three/ThreeTest.php';
  const all = [ONE, TWO, THREE];

  it('takes phpunit.xml before phpunit.dist.xml before phpunit.xml.dist', () => {
    const base = { 'phpunit.xml': suites(dir('one')), 'phpunit.dist.xml': suites(dir('two')), 'phpunit.xml.dist': suites(dir('three')) };
    assertSelection({ base, tests: all }, [ONE], [TWO, THREE]);
    const { 'phpunit.xml': _, ...rest } = base;
    assertSelection({ base: rest, tests: all }, [TWO], [ONE, THREE]);
  });

  for (const appDir of ['', 'laravel']) {
    it(`runs the tests of a module whose suite the branch adds to phpunit.xml (app in "${appDir || '.'}")`, () => {
      const runs = ['modules/Shop/tests/ShopTest.php', 'tests/Feature/CTest.php', 'tests/Unit/ATest.php'];
      const out = assertSelection(
        {
          appDir,
          base: { 'phpunit.xml': LARAVEL },
          tests: runs,
          write: {
            'phpunit.xml': LARAVEL.replace('</testsuites>', '<testsuite name="Shop"><directory>modules/Shop/tests</directory></testsuite>\n    </testsuites>'),
          },
        },
        runs,
      );
      assert.ok(notes(out).some((line) => line.includes('phpunit.xml')), out);
    });
  }

  it('reads a phpunit.xml that is new on the branch, not the phpunit.xml.dist beside it', () => {
    assertSelection(
      { base: { 'phpunit.xml.dist': suites(dir('one')) }, tests: [ONE, TWO], write: { 'phpunit.xml': suites(dir('two')) } },
      [TWO],
      [ONE],
    );
  });

  it('reads phpunit.xml.dist when the branch deletes phpunit.xml', () => {
    const out = assertSelection(
      { base: { 'phpunit.xml': suites(dir('one')), 'phpunit.xml.dist': suites(dir('two')) }, tests: [ONE, TWO], remove: ['phpunit.xml'] },
      [TWO],
      [ONE],
    );
    assert.ok(notes(out).some((line) => line.includes('phpunit.xml')), out);
  });
});

describe('fast gate: the note about files that can affect every test (B)', () => {
  const TEST = 'tests/Feature/NewTest.php';
  const GLOBAL = ['composer.lock', 'phpunit.xml', 'phpunit.dist.xml', 'phpunit.xml.dist', 'tests/TestCase.php', 'tests/Pest.php'];

  for (const appDir of ['', 'laravel']) {
    for (const name of GLOBAL) {
      it(`names a changed ${name} and runs only the selected test (app in "${appDir || '.'}")`, () => {
        const config = name.startsWith('phpunit') ? name : 'phpunit.xml';
        const base = { [config]: LARAVEL, 'composer.lock': '{}\n', 'tests/TestCase.php': '<?php\n', 'tests/Pest.php': '<?php\n', 'tests/Unit/OtherTest.php': testClass('tests/Unit/OtherTest.php', 9) };
        const out = assertSelection({ appDir, base, tests: [TEST], write: { [name]: `${base[name] as string}\n` } }, [TEST]);
        const [note, ...more] = notes(out);
        assert.ok(note?.includes(name), `no note about ${name} in:\n${out}`);
        assert.deepEqual(more, [], out);
      });
    }

    it(`prints no note for other files with similar names (app in "${appDir || '.'}")`, () => {
      const similar = [
        'tests/Feature/TestCase.php',
        'tests/Unit/Pest.php',
        'tests/BrowserTestCase.php',
        'tests/PestHelpers.php',
        'stubs/composer.lock',
        'stubs/phpunit.xml',
        'composer.lock.example',
        'phpunit.xml.example',
      ];
      const out = assertSelection(
        { appDir, base: { 'phpunit.xml': LARAVEL }, tests: [TEST], write: Object.fromEntries(similar.map((name) => [name, '<?php\n'])) },
        [TEST],
      );
      assert.deepEqual(notes(out), [], out);
    });
  }
});
