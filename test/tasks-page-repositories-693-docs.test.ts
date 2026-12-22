import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

// #693: the operator docs describe managing repositories on the Tasks page.
const usage = readFileSync('docs/usage.md', 'utf8');
const environment = readFileSync('docs/environment.md', 'utf8');

describe('docs for the Repositories block (#693)', () => {
  it('usage.md: the control table and the Tasks page section cover add, check, labels, pause, remove and reset', () => {
    for (const word of ['Hinzufügen', 'Prüfen', 'Pausieren', 'Fortsetzen', 'Entfernen', 'Auf .env zurücksetzen', 'Fehlende Labels anlegen']) {
      assert.ok(usage.includes(word), `usage.md mentions ${word}`);
    }
    assert.match(usage, /npm run repo-init/);
    assert.match(usage, /Diese Instanz bedient alle Repositories des Boards/);
    assert.doesNotMatch(usage, /shown from two repositories on/);
  });

  it('usage.md: the section "Multiple repositories" refers to the block', () => {
    const at = usage.search(/^#+ Multiple repositories/m);
    assert.ok(at >= 0, 'section exists');
    const section = usage.slice(at, at + 4000);
    assert.match(section, /Tasks page/);
  });

  it('usage.md: embedded 693 screenshots exist, desktop and 390 px', () => {
    const shots = [...usage.matchAll(/\]\((screenshots\/693-[^)]+\.png)\)/g)].map((m) => m[1]!);
    assert.ok(shots.length >= 2, 'screenshots embedded');
    assert.ok(shots.some((s) => s.includes('390')), 'a 390 px screenshot');
    assert.ok(shots.some((s) => !s.includes('390')), 'a desktop screenshot');
    for (const s of shots) assert.ok(existsSync(`docs/${s}`), s);
  });

  it('environment.md: GITHUB_REPOSITORY is the starting value; the Tasks page changes it without writing .env', () => {
    const row = environment.split('\n').find((l) => l.startsWith('| `GITHUB_REPOSITORY`'))!;
    assert.ok(row);
    assert.match(row, /starting value|initial value|Ausgangswert/i);
    assert.match(row, /Tasks page/);
    assert.match(row, /\.env/);
  });
});
