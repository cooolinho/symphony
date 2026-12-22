import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const read = (path: string): string => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const flat = (text: string): string => text.replace(/\s+/g, ' ');

describe('docs: the Labels: line (#684)', () => {
  const usage = flat(read('docs/usage.md'));

  it('usage.md describes the line, the sync, the hint and how to remove a label for good', () => {
    assert.match(usage, /\*\*The `Labels:` line\.\*\*/);
    assert.match(usage, /never creates a label and never removes one/);
    assert.match(usage, /one label lookup per repository and tick/);
    assert.match(usage, /Labels fehlen im Repository/);
    assert.match(usage, /To take a label off for good, remove it from the issue/);
    assert.match(usage, /also delete the name from the line/);
    assert.match(usage, /already applies to the first run/);
  });

  it('usage.md lists label_synced and missing_labels', () => {
    assert.match(usage, /\| `label_synced` \|/);
    assert.match(usage, /`issues\[\]` and `blocked\[\]` carry `missing_labels`/);
    assert.match(usage, /labels, `missing_labels`, priority/);
  });

  it('the GitHub adapter doc names addExistingLabels and the backlog cache', () => {
    const adapter = flat(read('docs/adapters/github-project.md'));
    assert.match(adapter, /\| `addExistingLabels\(requests\)` \| one label lookup per repository/);
    assert.match(adapter, /\| `backlogColumns\(\)` \|/);
    assert.match(adapter, /answered from memory instead of being fetched again/);
  });
});
