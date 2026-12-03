import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// Independent checks of the documentation of #675 (repository order). They read files from the file system only and
// look for key words, so a rewording does not break them. The CHANGELOG entry is searched in the whole file: a
// release moves it out of its first section (see changelog-release-safe.test.ts).

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');
const ROUTE = '/api/v1/settings/repositories';

/** The lines within `radius` lines around every line that contains `needle`, joined. */
function around(source: string, needle: RegExp, radius: number): string[] {
  const lines = source.split('\n');
  return lines.flatMap((line, i) => (needle.test(line) ? [lines.slice(Math.max(0, i - radius), i + radius + 1).join('\n')] : []));
}

describe('documentation of the repository order (#675)', () => {
  it('criterion 8: the CHANGELOG names the changed behaviour with several repositories and #675', () => {
    const entries = read('CHANGELOG.md').split('\n').filter((line) => /^\s*- /.test(line) && /#675\b/.test(line));
    assert.ok(entries.length >= 1, 'an entry refers to #675');
    const behaviour = entries.filter(
      (line) => /GITHUB_REPOSITORY|\.env/.test(line) && /Repositor/i.test(line) && /Priorit/i.test(line) && /Alter|ältest|oldest|age/i.test(line),
    );
    assert.ok(behaviour.length >= 1, 'an entry says that the repository order (GITHUB_REPOSITORY/.env) now comes before priority and age');
    assert.ok(behaviour.some((line) => /mehrere|several|mehreren|multiple/i.test(line)), 'the entry is about several repositories');
  });

  it('criterion 9: docs/usage.md documents PUT and DELETE of the repositories route', () => {
    const usage = read('docs/usage.md');
    assert.match(usage, new RegExp(`PUT[^\\n]*${ROUTE.replace(/\//g, '\\/')}`));
    assert.match(usage, new RegExp(`DELETE[^\\n]*${ROUTE.replace(/\//g, '\\/')}`));
    assert.match(usage, /order/);
  });

  it('criterion 9: docs/configuration.md mentions the repository rank around dispatch_order', () => {
    const windows = around(read('docs/configuration.md'), /dispatch_order/, 6);
    assert.ok(windows.length >= 1);
    assert.ok(windows.some((w) => /repositor/i.test(w)), 'a dispatch_order passage names the repositories');
    assert.ok(windows.some((w) => /rank|rang|order of|before priority/i.test(w) && /repositor/i.test(w)));
  });

  it('criterion 9: WORKFLOW.md mentions the repository rank at dispatch_order', () => {
    const windows = around(read('WORKFLOW.md'), /dispatch_order/, 6);
    assert.ok(windows.length >= 1);
    assert.ok(windows.some((w) => /repositor/i.test(w)), 'the comment at dispatch_order names the repositories');
  });

  it('criterion 9: docs/adapters/github-project.md says the order of `repositories` is the rank', () => {
    const doc = read('docs/adapters/github-project.md');
    const lines = doc.split('\n').filter((l) => /`repositories`/.test(l));
    assert.ok(lines.length >= 1);
    assert.ok(lines.some((l) => /order/i.test(l) && /rank|first|best/i.test(l)), 'the `repositories` entry says its order is the rank');
  });
});
