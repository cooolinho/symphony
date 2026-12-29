import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/** Independent tests of #706, criterion "the documentation is adjusted". */

const root = path.join(import.meta.dirname, '..');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

/** The section of `docs/usage.md` under the heading about repeated entry-check timeouts, up to the next heading. */
function usageSection(): string {
  const match = /^#{2,4} Repeated entry-check timeouts\n([\s\S]*?)(?=^#{2,4} |(?![\s\S]))/m.exec(read('docs/usage.md'));
  assert.ok(match, 'docs/usage.md has a section "Repeated entry-check timeouts"');
  return match[1] as string;
}

describe('#706: documentation', () => {
  it('docs/usage.md explains the pause: trigger, label, comment, mention, how to go on, busy and restart', () => {
    const section = usageSection().replace(/\s+/g, ' ');
    for (const expected of [
      /second/i,
      /same commit/i,
      /needs-human/,
      /comment/i,
      /timeout_mention/,
      /owner of the board/i,
      /Resume/,
      /new commit/i,
      /75/,
      /restart/i,
    ]) {
      assert.match(section, expected);
    }
  });

  it('docs/configuration.md and docs/environment.md document the mention setting', () => {
    assert.match(read('docs/configuration.md'), /\| `timeout_mention` \|/);
    assert.match(read('docs/environment.md'), /\| `SYMPHONY_CHECK_TIMEOUT_MENTION` \|/);
  });

  it('every link to the section points to an existing heading', () => {
    const files = ['docs/usage.md', 'docs/configuration.md', 'docs/environment.md', 'docs/results.md'];
    let links = 0;
    for (const file of files) {
      for (const match of read(file).matchAll(/\]\(([\w.-]*)#(repeated-[\w-]+)\)/g)) {
        links++;
        assert.equal(match[2], 'repeated-entry-check-timeouts', `${file}: #${match[2]}`);
        assert.ok(match[1] === 'usage.md' || (match[1] === '' && file === 'docs/usage.md'), `${file}: link target ${match[1]}`);
      }
    }
    assert.ok(links >= files.length, `every file links to the section (${links})`);
    assert.ok(usageSection().length > 0);
  });

  it('no role prompt asks for a comment after the second timeout any more', () => {
    for (const role of ['developer', 'test-engineer', 'reviewer', 'security-auditor', 'docs']) {
      const rule = read(`roles/${role}.md`).split('\n').find((line) => line.includes('**`check_timeout`**'));
      assert.ok(rule, `roles/${role}.md has a check_timeout rule`);
      assert.match(rule, /do not comment/i, `roles/${role}.md`);
      assert.doesNotMatch(rule, /picks the issue up again/i, `roles/${role}.md`);
    }
  });

  it('CHANGELOG.md names the issue', () => {
    assert.match(read('CHANGELOG.md'), /#706\b/);
  });
});
