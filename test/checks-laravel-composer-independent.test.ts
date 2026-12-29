/**
 * Independent tests for #704 against the real Composer and PHP: a fake composer cannot show how Composer spreads the
 * arguments of `run-script test -- …` over the steps of a script. `artisan`, Pest, PHPUnit and paratest are fakes that
 * log what reaches them. Skipped where composer, php or jq are missing.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { tempDir } from './helpers.ts';

const SCRIPT = path.resolve('checks/laravel.sh');
const missing = ['composer', 'php', 'jq'].filter((tool) => spawnSync('bash', ['-c', `command -v ${tool}`]).status !== 0);
const skip = missing.length > 0 ? `not installed: ${missing.join(', ')}` : false;

/** Fake artisan: like the real one, config:clear rejects the parallel options; FAIL_STEP=<command> makes it fail. */
const ARTISAN = `<?php
$args = array_slice($argv, 1);
file_put_contents(getenv('TOOL_LOG'), 'artisan ' . implode(' ', $args) . "\\n", FILE_APPEND);
if (($args[0] ?? '') === 'config:clear') {
    foreach ($args as $arg) {
        if (preg_match('/^(--parallel|--processes|--drop-databases|-p)/', $arg)) { echo "The \\"$arg\\" option does not exist.\\n"; exit(1); }
    }
}
if (getenv('FAIL_STEP') === ($args[0] ?? '')) { echo "step broke\\n"; exit(1); }
`;

const tool = (name: string) => `#!/bin/sh\necho "${name} $*" >> "$TOOL_LOG"\n`;

/** Fake PHPUnit in PHP, so that "@php vendor/bin/phpunit" runs it too. */
const PHPUNIT = `#!/usr/bin/env php
<?php
file_put_contents(getenv('TOOL_LOG'), 'phpunit ' . implode(' ', array_slice($argv, 1)) . "\\n", FILE_APPEND);
`;

const STANDARD = ['@php artisan config:clear --ansi', '@php artisan test'];

const MODES = [
  { mode: 'fast gate', variable: 'SYMPHONY_TEST_PARALLEL', args: [] as string[], extra: '--parallel --processes=2' },
  { mode: '--full', variable: 'SYMPHONY_CI_PARALLEL', args: ['--full'], extra: '--parallel --processes=2 --drop-databases' },
];

interface App {
  base: string;
  repo: string;
  log: string;
}

function write(root: string, name: string, content: string, mode?: number): void {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, mode === undefined ? undefined : { mode });
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
  });
}

/** A pushed feature branch of a Laravel-looking app with the composer script "test". */
function app(test: string | string[], options: { paratest?: boolean; scripts?: Record<string, string> } = {}): App {
  const base = tempDir('symphony-704-');
  const origin = path.join(base, 'origin.git');
  const repo = path.join(base, 'repo');
  git(base, 'init', '-q', '--bare', '-b', 'main', origin);
  git(base, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'main');
  write(repo, '.gitignore', 'vendor/\n');
  write(repo, 'artisan', ARTISAN);
  write(repo, 'composer.json', JSON.stringify({ scripts: { ...options.scripts, test } }));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  git(repo, 'remote', 'set-head', 'origin', 'main');
  git(repo, 'checkout', '-q', '-b', 'feature');
  git(repo, 'push', '-q', '-u', 'origin', 'feature');
  write(repo, 'vendor/autoload.php', '<?php');
  write(repo, 'vendor/bin/pest', tool('pest'), 0o755);
  write(repo, 'vendor/bin/phpunit', PHPUNIT, 0o755);
  if (options.paratest !== false) write(repo, 'vendor/bin/paratest', tool('paratest'), 0o755);
  const log = path.join(base, 'tools.log');
  fs.writeFileSync(log, '');
  return { base, repo, log };
}

function check(a: App, args: string[], env: NodeJS.ProcessEnv) {
  fs.writeFileSync(a.log, '');
  const inherited = Object.entries(process.env).filter(([key]) => !/^(SYMPHONY_|DB_|DOCKER_|MYSQL_|COMPOSER)/.test(key));
  const result = spawnSync('bash', [SCRIPT, ...args], {
    cwd: a.repo,
    encoding: 'utf8',
    env: {
      ...Object.fromEntries(inherited),
      COMPOSER_HOME: path.join(a.base, 'composer-home'),
      COMPOSER_ALLOW_SUPERUSER: '1',
      COMPOSER_DISABLE_NETWORK: '1',
      COMPOSER_NO_INTERACTION: '1',
      TOOL_LOG: a.log,
      ...env,
    },
  });
  const ran = fs.readFileSync(a.log, 'utf8').split('\n').filter(Boolean).map((line) => line.trimEnd());
  return { status: result.status, out: result.stdout + result.stderr, ran };
}

/** No output line may claim a number of processes. */
const NO_COUNT = /parallel processes|process\(es\)/;

describe('#704 checks/laravel.sh with the real composer', { skip }, () => {
  for (const { mode, variable, args, extra } of MODES) {
    const go = (a: App, env: NodeJS.ProcessEnv = {}) => check(a, args, { [variable]: '2', ...env });

    it(`artisan test gets 2 processes from a script that only runs it (${mode})`, () => {
      const result = go(app('@php artisan test'));
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.ran, [`artisan test ${extra}`], result.out);
      assert.match(result.out, /^tests in 2 parallel processes$/m);
      assert.match(result.out, /^tests: 2 process\(es\)/m);
    });

    it(`default Laravel script: config:clear gets no parallel option, artisan test gets them (${mode})`, () => {
      const result = go(app(STANDARD));
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.ran, ['artisan config:clear --ansi', `artisan test ${extra}`], result.out);
    });

    it(`steps marked @no_additional_args stay without the options when composer passes them on (${mode})`, () => {
      const result = go(app(['Composer\\Config::disableProcessTimeout', '@php artisan config:clear --ansi @no_additional_args', '@php artisan test']));
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.ran, ['artisan config:clear --ansi', `artisan test ${extra}`], result.out);
    });

    it(`an @additional_args placeholder still gets the options (${mode})`, () => {
      const result = go(app('@php artisan test @additional_args --compact'));
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.ran, [`artisan test ${extra} --compact`], result.out);
    });

    it(`keeps the options the script gives artisan test (${mode})`, () => {
      const result = go(app(['@php artisan config:clear', '@php artisan test --testsuite Unit --stop-on-failure']));
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.ran, ['artisan config:clear', `artisan test --testsuite Unit --stop-on-failure ${extra}`], result.out);
    });

    it(`a failing step before artisan test ends the check with exit 1 and runs no tests (${mode})`, () => {
      for (const script of [
        STANDARD,
        ['@php artisan config:clear @no_additional_args', '@php artisan test'],
        ['@php artisan migrate:status', '@php artisan test'],
      ]) {
        const step = script[0]!.split(' ')[2]!;
        const result = go(app(script), { FAIL_STEP: step });
        assert.equal(result.status, 1, result.out);
        assert.equal(result.ran.some((line) => line.startsWith('artisan test')), false, result.out);
        assert.doesNotMatch(result.out, /all checks passed/);
      }
    });

    it(`failing tests of the default script end the check with exit 1 (${mode})`, () => {
      const result = go(app(STANDARD), { FAIL_STEP: 'test' });
      assert.equal(result.status, 1, result.out);
      assert.match(result.out, /composer test failed \(exit 1\)/);
      assert.match(result.out, /step broke/);
      assert.doesNotMatch(result.out, /all checks passed/);
    });

    it(`a script that sets the parallelism itself runs unchanged and says so (${mode})`, () => {
      for (const own of ['--parallel', '-p', '--processes=4', '--processes 4', '--parallel --processes=4', '-p --processes=3']) {
        const result = go(app(['@php artisan config:clear --ansi @no_additional_args', `@php artisan test ${own}`]));
        assert.equal(result.status, 0, result.out);
        assert.deepEqual(result.ran, ['artisan config:clear --ansi', `artisan test ${own}`], result.out);
        assert.match(result.out, new RegExp(`^${variable} is ignored: the composer script test sets the parallelism itself$`, 'm'));
        assert.match(result.out, /^tests: composer script test, database sqlite$/m);
        assert.doesNotMatch(result.out, NO_COUNT, own);
      }
    });

    it(`Pest, PHPUnit, further commands and shell operators: unchanged, variable and reason named (${mode})`, () => {
      const cases: [string | string[], string[]][] = [
        ['pest', ['pest']],
        ['vendor/bin/pest --compact', ['pest --compact']],
        ['phpunit', ['phpunit']],
        ['@php vendor/bin/phpunit --testdox', ['phpunit --testdox']],
        [['@php artisan test', '@php artisan about'], ['artisan test', 'artisan about']],
        [['@php artisan migrate:status', '@php artisan test'], ['artisan migrate:status', 'artisan test']],
        [['@other', '@php artisan test'], ['pest other', 'artisan test']],
        ['@php artisan test && pest after', ['artisan test', 'pest after']],
        ['@php artisan test ; pest after', ['artisan test', 'pest after']],
        ['@php artisan test || pest after', ['artisan test']],
        ['@php artisan test | cat', ['artisan test']],
        ['@php artisan test > /dev/null', ['artisan test']],
        ['@php artisan test 2>&1', ['artisan test']],
        ['@php artisan test --filter=$HOME_UNSET', ['artisan test --filter=']],
        ["@php artisan test --filter='a b'", ['artisan test --filter=a b']],
      ];
      for (const [script, expected] of cases) {
        const result = go(app(script, { scripts: { other: 'pest other' } }));
        const label = `${JSON.stringify(script)}: ${result.out}`;
        assert.equal(result.status, 0, label);
        assert.deepEqual(result.ran, expected, label);
        assert.match(result.out, new RegExp(`^${variable} is ignored: the composer script test \\S.+$`, 'm'), label);
        assert.match(result.out, /^tests: composer script test, database sqlite$/m, label);
        assert.doesNotMatch(result.out, NO_COUNT, label);
      }
    });

    it(`without paratest the output names the reason and no process count for the script (${mode})`, () => {
      const result = go(app(STANDARD, { paratest: false }));
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.ran, ['artisan config:clear --ansi', 'artisan test'], result.out);
      assert.match(result.out, new RegExp(`^${variable} is set, but the project has no brianium/paratest`, 'm'));
      assert.doesNotMatch(result.out, NO_COUNT);
    });

    it(`when jq cannot read composer.json, the script runs unchanged and the reason is named (${mode})`, () => {
      const a = app(STANDARD);
      write(a.base, 'bin/jq', '#!/bin/sh\nexit 4\n', 0o755);
      const result = go(a, { PATH: `${path.join(a.base, 'bin')}${path.delimiter}${process.env.PATH}` });
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(result.ran, ['artisan config:clear --ansi', 'artisan test'], result.out);
      assert.match(result.out, new RegExp(`^${variable} is ignored: the composer script test cannot be read from composer\\.json$`, 'm'));
      assert.doesNotMatch(result.out, NO_COUNT);
    });

    it(`without the variables the script runs as before (${mode})`, () => {
      // the variable of the other mode does not count either
      const other = variable === 'SYMPHONY_CI_PARALLEL' ? 'SYMPHONY_TEST_PARALLEL' : 'SYMPHONY_CI_PARALLEL';
      for (const env of [{}, { [variable]: '' }, { [other]: '2' }] as NodeJS.ProcessEnv[]) {
        for (const script of [STANDARD, '@php artisan test', 'pest']) {
          const result = check(app(script), args, env);
          const expected = script === STANDARD ? ['artisan config:clear --ansi', 'artisan test'] : script === 'pest' ? ['pest'] : ['artisan test'];
          assert.equal(result.status, 0, result.out);
          assert.deepEqual(result.ran, expected, result.out);
          assert.match(result.out, /^ {2}composer test {2}\d+s {2}ok$/m);
          assert.doesNotMatch(result.out, /ignored|parallel/);
        }
      }
    });
  }
});

describe('#704 documentation of the parallel tests with a composer test script', () => {
  const docs = fs.readFileSync('docs/configuration.md', 'utf8');
  const section = docs.slice(docs.indexOf('**With a composer `test` script**'), docs.indexOf('Composer scripts are detected with'));

  it('docs/configuration.md says which scripts get the arguments, which do not and what the output says', () => {
    for (const expected of [
      '@php artisan test',
      '@no_additional_args',
      'composer run-script test -- --parallel --processes=<n>',
      '--drop-databases',
      'config:clear',
      'directly with `php`',
      'is ignored',
      'no process count',
      'Pest',
      'PHPUnit',
      '`-p`',
      '--processes',
      'shell syntax',
    ]) {
      assert.ok(section.includes(expected), `missing: ${expected}\n${section}`);
    }
    assert.doesNotMatch(docs, /takes precedence over both\s+variables/);
  });

  it('the links to that description point to an existing heading', () => {
    const anchors = docs
      .split('\n')
      .filter((line) => /^#{1,6} /.test(line))
      .map((line) => line.replace(/^#+ /, '').toLowerCase().replace(/[^a-z0-9 _-]/g, '').replaceAll(' ', '-'));
    for (const file of ['docs/environment.md', 'docs/laravel-repositories.md']) {
      const links = [...fs.readFileSync(file, 'utf8').matchAll(/\(configuration\.md#(check-scripts[a-z-]*)\)/g)].map((match) => match[1]!);
      assert.ok(links.length > 0, file);
      for (const link of links) assert.ok(anchors.includes(link), `${file}: #${link}`);
    }
  });
});
