// Independent tests for #707. Besides reading the Dockerfile they execute the two new steps of its PHP RUN chain
// (ini file, build-time check) with every `/etc/php/` rewritten into a temporary directory, which PHP then scans in
// addition to the host's own ini files. That is as close to the built image as it gets without a Docker daemon.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';

const root = path.join(import.meta.dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

const instructions = read('Dockerfile')
  .split('\n').filter((l) => !l.trim().startsWith('#')).join('\n')
  .replace(/\\\r?\n/g, ' ')
  .split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).filter((l) => l !== '');
const phpRunIndex = instructions.findIndex((l) => l.startsWith('RUN ') && l.includes('"php${PHP_VERSION}-cli"'));
const steps = (instructions[phpRunIndex] ?? '').replace(/^RUN /, '').split(' && ');
const writeIndex = steps.findIndex((s) => s.includes('opcache.enable_cli') && s.startsWith('printf '));
const verifyIndex = steps.findIndex((s) => s.includes('opcache.enable_cli') && s.startsWith('php '));

// Only these two shapes are ever executed here: a printf into a file below /etc/php/${PHP_VERSION}/ and a `php -r`.
const WRITE_SHAPE = /^printf '[^']*' > "\/etc\/php\/\$\{PHP_VERSION\}\/[\w./-]+"$/;
const VERIFY_SHAPE = /^php -r '[^']*'$/;

const CRITERION_CODE = 'var_dump(ini_get("opcache.enable_cli"));';
const STATE_CODE = `$s = function_exists("opcache_get_status") ? opcache_get_status(false) : false;
echo json_encode([
  "enable_cli" => ini_get("opcache.enable_cli"),
  "enabled" => $s["opcache_enabled"] ?? false,
  "jit" => ini_get("opcache.jit"),
  "jit_buffer" => ini_get("opcache.jit_buffer_size"),
  "jit_on" => $s["jit"]["on"] ?? false,
]);`;

const tmpDirs: string[] = [];
after(() => { for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true }); });

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symphony-opcache-'));
  tmpDirs.push(dir);
  return dir;
}

/** Environment without inherited PHP ini overrides; `scan` is appended to the host's default ini directory. */
function env(extra: Record<string, string> = {}, scan?: string): NodeJS.ProcessEnv {
  const base = { ...process.env };
  delete base.PHP_INI_SCAN_DIR;
  delete base.PHPRC;
  // Xdebug (on the GitHub runner) puts a `Command line code:1:` line before `var_dump`.
  base.XDEBUG_MODE = 'off';
  return { ...base, ...extra, ...(scan === undefined ? {} : { PHP_INI_SCAN_DIR: `:${scan}` }) };
}

function php(code: string, scan?: string): string {
  const result = spawnSync('php', ['-r', code], { encoding: 'utf8', env: env({}, scan) });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** The host has a PHP CLI with OPcache loaded (the image and the GitHub runner do). */
const hasOpcache = spawnSync('php', ['-r', 'exit(function_exists("opcache_get_status") ? 0 : 1);'], { env: env() }).status === 0;
const needsPhp = { skip: hasOpcache ? false : 'no php with OPcache on this host' };

/** `<tmp>/etc/php/<version>/cli/conf.d`, the directory the write step is redirected to. */
function sandbox(version: string): { base: string; confd: string; write: string } {
  const write = steps[writeIndex] ?? '';
  assert.match(write, WRITE_SHAPE, 'write step has the expected shape');
  const base = tmpDir();
  const confd = path.join(base, 'etc/php', version, 'cli/conf.d');
  fs.mkdirSync(confd, { recursive: true });
  return { base, confd, write: write.replace('"/etc/php/', `"${base}/etc/php/`) };
}

/** Runs `write && verify && echo reached` as the RUN chain does, with the given scan directory. */
function buildSteps(box: { write: string }, scan: string): { status: number | null; stdout: string } {
  const verify = steps[verifyIndex] ?? '';
  assert.match(verify, VERIFY_SHAPE, 'check step has the expected shape');
  const chain = `${box.write} && ${verify} && echo reached`;
  const result = spawnSync('bash', ['-o', 'pipefail', '-c', chain], { encoding: 'utf8', env: env({ PHP_VERSION: '8.4' }, scan) });
  return { status: result.status, stdout: result.stdout };
}

describe('Dockerfile OPcache ini: path and order (#707, independent)', () => {
  it('writes the file below the PHP_VERSION of the build, after the packages, for every version', () => {
    const install = steps.findIndex((s) => s.startsWith('apt-get install ') && s.includes('"php${PHP_VERSION}-cli"'));
    assert.ok(phpRunIndex >= 0 && install >= 0, 'RUN chain that installs php-cli');
    assert.ok(writeIndex > install, 'ini file written after the package installation');
    const arg = instructions.findIndex((l) => /^ARG PHP_VERSION(=|$)/.test(l));
    assert.ok(arg > instructions.findIndex((l) => l.startsWith('FROM ')) && arg < phpRunIndex, 'build arg in scope');
    assert.equal(instructions.filter((l) => l.startsWith('FROM ')).length, 1, 'single stage: the file ends up in the image');
    assert.doesNotMatch(instructions.join('\n'), /\/etc\/php\/\d/, 'no fixed version');

    for (const version of ['8.2', '8.3', '8.4', '8.5']) {
      const box = sandbox(version);
      const result = spawnSync('bash', ['-c', box.write], { encoding: 'utf8', env: env({ PHP_VERSION: version }) });
      assert.equal(result.status, 0, result.stderr);
      const files = fs.readdirSync(box.confd);
      assert.equal(files.length, 1, `${version}: one file in cli/conf.d`);
      assert.match(files[0]!, /\.ini$/, 'PHP only scans *.ini');
      assert.ok(files[0]! > '10-opcache.ini', 'read after the package file');
      assert.equal(fs.readFileSync(path.join(box.confd, files[0]!), 'utf8'), 'opcache.enable_cli=1\n');
    }
  });

  it('uses the directory a Debian PHP CLI scans', (t) => {
    const scanDir = hasOpcache ? php('echo PHP_CONFIG_FILE_SCAN_DIR;') : '';
    if (!scanDir.startsWith('/etc/php/')) return t.skip('this host has no Debian PHP layout');
    const version = php('echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION;');
    const target = (steps[writeIndex] ?? '').match(/> "([^"]+)"$/)![1]!.replaceAll('${PHP_VERSION}', version);
    assert.equal(path.dirname(target), scanDir);
  });

  it('is not undone by a later step, an environment variable or a mount', () => {
    const later = [...steps.slice(writeIndex + 1), ...instructions.slice(phpRunIndex + 1)];
    assert.deepEqual(later.filter((s) => s.includes('/etc/php')), [], 'nothing touches /etc/php afterwards');
    const runtime = ['docker/entrypoint.sh', 'docker-compose.yml', 'docker-compose.local.yml'].map(read).join('\n');
    assert.doesNotMatch(`${instructions.join('\n')}\n${runtime}`, /PHP_INI_SCAN_DIR|PHPRC|:\/etc\/php/);
  });
});

describe('Dockerfile OPcache ini: what PHP reports with it (#707, independent)', () => {
  it('reports opcache.enable_cli = 1 to the command of the criterion', needsPhp, () => {
    const box = sandbox('8.4');
    const built = buildSteps(box, box.confd);
    assert.equal(built.status, 0);
    assert.equal(built.stdout.trim(), 'reached', 'the RUN chain goes on');
    assert.equal(php(CRITERION_CODE, box.confd), 'string(1) "1"');
  });

  it('turns OPcache really on, also in a child process without -d flags', needsPhp, () => {
    const box = sandbox('8.4');
    assert.equal(buildSteps(box, box.confd).status, 0);
    assert.equal(JSON.parse(php(STATE_CODE, box.confd)).enabled, true);
    const parent = `$p = proc_open([PHP_BINARY, "-r", 'echo json_encode([ini_get("opcache.enable_cli"), ` +
      `(bool) (opcache_get_status(false)["opcache_enabled"] ?? false)]);'], [1 => ["pipe", "w"]], $pipes);
      echo stream_get_contents($pipes[1]); proc_close($p);`;
    assert.equal(php(parent, box.confd), '["1",true]');
  });

  it('leaves the JIT settings as they were', needsPhp, () => {
    const box = sandbox('8.4');
    assert.equal(buildSteps(box, box.confd).status, 0);
    const before = JSON.parse(php(STATE_CODE));
    const after_ = JSON.parse(php(STATE_CODE, box.confd));
    assert.equal(after_.jit, before.jit);
    assert.equal(after_.jit_buffer, before.jit_buffer);
    // The package's 10-opcache.ini (image) and PHP >= 8.4 (default) keep JIT off; then it must stay off.
    if (['off', 'disable', '0'].includes(String(before.jit))) assert.equal(after_.jit_on, false);
  });

  it('is nowhere accompanied by a JIT setting', () => {
    const files = ['Dockerfile', 'docker/entrypoint.sh', 'docker-compose.yml', 'docker-compose.local.yml'];
    for (const file of files) {
      const code = read(file).split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
      assert.doesNotMatch(code, /opcache\.jit|opcache\.preload|docker-php-ext/, file);
    }
  });

  it('fails the build when a later ini file turns the setting off again', needsPhp, () => {
    const box = sandbox('8.4');
    fs.writeFileSync(path.join(box.confd, 'zz-off.ini'), 'opcache.enable_cli=0\n');
    const built = buildSteps(box, box.confd);
    assert.notEqual(built.status, 0);
    assert.doesNotMatch(built.stdout, /reached/);
  });

  it('fails the build when php does not read the written file', needsPhp, () => {
    const box = sandbox('8.4');
    const other = tmpDir();
    // Stands for the image without the file: the setting is 0 and the written ini lies where PHP does not look.
    fs.writeFileSync(path.join(other, 'zz-off.ini'), 'opcache.enable_cli=0\n');
    const built = buildSteps(box, other);
    assert.notEqual(built.status, 0);
    assert.doesNotMatch(built.stdout, /reached/);
  });

  it('runs the check as part of the && chain, with the php of the selected version', () => {
    const select = steps.findIndex((s) => s === 'update-alternatives --set php "/usr/bin/php${PHP_VERSION}"');
    assert.ok(select >= 0 && verifyIndex > select && verifyIndex > writeIndex);
    // Shell operators only: quoted text (the PHP code has a `;`) is removed first.
    const operators = instructions[phpRunIndex]!.replace(/'[^']*'|"[^"]*"/g, 'q');
    assert.doesNotMatch(operators, /\|\||;|(^| )\|( |$)| & /, 'nothing swallows the exit code');
  });
});

describe('docs: OPcache for the PHP CLI (#707, independent)', () => {
  const section = read('docs/docker.md').split(/^### /m).find((s) => s.startsWith('PHP and mutation testing\n')) ?? '';
  const text = section.replace(/\s+/g, ' ');

  it('names the setting, the file the Dockerfile writes, JIT off and the rebuild', () => {
    const file = (steps[writeIndex] ?? '').match(/\/([\w-]+\.ini)"$/)?.[1];
    assert.ok(file, 'ini file name from the Dockerfile');
    assert.ok(text.includes('`opcache.enable_cli=1`'), 'setting');
    assert.ok(text.includes(`/etc/php/<PHP_VERSION>/cli/conf.d/${file}`), 'path of the written file');
    assert.match(text, /JIT stays off/);
    assert.match(text, /rebuild/);
  });

  it('keeps the anchor that docs/results.md links to', () => {
    assert.ok(section !== '', 'heading "PHP and mutation testing"');
    assert.ok(read('docs/results.md').includes('docker.md#php-and-mutation-testing'));
  });
});
