import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = path.join(import.meta.dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

/** Dockerfile with comments dropped and line continuations joined, one instruction per entry. */
function instructions(): string[] {
  const code = read('Dockerfile').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  return code.replace(/\\\r?\n/g, ' ').split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).filter((l) => l !== '');
}

describe('Dockerfile: OPcache for the PHP CLI', () => {
  const lines = instructions();
  const php = lines.find((l) => l.startsWith('RUN ') && /php\$\{PHP_VERSION\}-cli/.test(l)) ?? '';
  const steps = php.split(' && ');
  const install = steps.findIndex((s) => s.includes('"php${PHP_VERSION}-cli"'));
  const write = steps.findIndex((s) => s.startsWith("printf 'opcache.enable_cli=1\\n' > "));
  const verify = steps.findIndex((s) => s.startsWith('php -r ') && s.includes('opcache.enable_cli'));

  it('writes an ini file for the selected PHP_VERSION after installing the packages', () => {
    assert.ok(install >= 0, 'php-cli installed');
    assert.ok(write > install, 'ini file written after the installation');
    assert.match(steps[write]!, /> "\/etc\/php\/\$\{PHP_VERSION\}\/cli\/conf\.d\/99-[\w-]+\.ini"$/);
  });

  it('fails the build unless the selected php reports opcache.enable_cli=1', () => {
    assert.ok(verify > write, 'checked after writing the ini file');
    assert.ok(verify > steps.findIndex((s) => s.startsWith('update-alternatives --set php ')), 'php is the selected version');
    assert.equal(steps[verify], `php -r 'exit(ini_get("opcache.enable_cli") === "1" ? 0 : 1);'`);
    assert.doesNotMatch(php, /\|\||;\s*true\b/, 'nothing swallows the exit code');
  });

  it('leaves JIT off', () => {
    assert.doesNotMatch(lines.join('\n'), /opcache\.jit/);
  });

  it('is named in docs/docker.md', () => {
    const doc = read('docs/docker.md');
    assert.match(doc, /`opcache\.enable_cli=1`/);
    assert.match(doc, /JIT stays off/);
  });
});
