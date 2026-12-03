import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// #669: a test that looks for a CHANGELOG.md entry only under [Unreleased] passes on develop but fails every release
// bump, which moves the entry into its version section, and so blocks the release. Tests search the whole log instead.

const testDir = path.dirname(new URL(import.meta.url).pathname);
const heading = ['## [', 'Unreleased]'].join('');

const testFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFiles(full);
    return /\.test\.[cm]?[jt]s$/.test(entry.name) ? [full] : [];
  });

describe('CHANGELOG tests survive a release', () => {
  it('no test reads the [Unreleased] section of the repository CHANGELOG.md', () => {
    const offenders = testFiles(testDir).filter((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return source.includes(heading) && /CHANGELOG\.md/.test(source);
    });
    assert.deepEqual(
      offenders.map((file) => path.relative(testDir, file)),
      [],
      'search the whole CHANGELOG.md for the entry; a release moves it out of [Unreleased]',
    );
  });
});
