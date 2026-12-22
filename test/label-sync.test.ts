import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { LabelSyncStore, planLabelSync } from '../src/orchestrator/label-sync.ts';
import { isCreatableLabel } from '../src/tracker/github-project/labels.ts';
import { tempDir } from './helpers.ts';

describe('planLabelSync (#684)', () => {
  it('a declared label on the issue becomes settled; a missing one is pending as written', () => {
    assert.deepEqual(planLabelSync({ declared: ['concept', 'Effort: high'], current: ['concept'], settled: [] }), { settled: ['concept'], pending: ['Effort: high'] });
  });

  it('a settled label missing on the issue (removed by hand) is not pending', () => {
    assert.deepEqual(planLabelSync({ declared: ['concept', 'manual-merge'], current: ['concept'], settled: ['manual-merge'] }), { settled: ['concept', 'manual-merge'], pending: [] });
  });

  it('a name deleted from the line loses its settled mark', () => {
    assert.deepEqual(planLabelSync({ declared: ['concept'], current: [], settled: ['concept', 'manual-merge'] }).settled, ['concept']);
  });

  it('compares trimmed and case-insensitively', () => {
    assert.deepEqual(planLabelSync({ declared: ['Effort: High'], current: ['effort: high'], settled: [] }), { settled: ['effort: high'], pending: [] });
    assert.deepEqual(planLabelSync({ declared: ['Feature', 'feature'], current: [], settled: [] }).pending, ['Feature']);
  });

  it('ignores the labels Symphony sets itself', () => {
    const plan = planLabelSync({ declared: ['Type: feature', 'Complexity: L', 'needs-human', 'awaiting-checks', 'concept'], current: [], settled: [], ignore: isCreatableLabel });
    assert.deepEqual(plan, { settled: [], pending: ['concept'] });
  });
});

describe('LabelSyncStore (#684)', () => {
  it('keeps the settled names across instances (a restart), per repository', () => {
    const dir = tempDir();
    const first = new LabelSyncStore(dir, Logger.silent());
    first.set('acme/app', 'acme/app#1', ['Concept', 'effort: high']);
    first.set('acme/other', 'acme/other#2', ['x']);
    first.flush();
    assert.ok(fs.existsSync(path.join(dir, 'acme_app.json')));
    assert.ok(fs.existsSync(path.join(dir, 'acme_other.json')));
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'acme_app.json'), 'utf8'));
    assert.deepEqual(json, { version: 1, issues: { 'acme/app#1': ['concept', 'effort: high'] } });
    const second = new LabelSyncStore(dir, Logger.silent());
    assert.deepEqual(second.settled('acme/app', 'acme/app#1'), ['concept', 'effort: high']);
    assert.deepEqual(second.settled('acme/other', 'acme/other#2'), ['x']);
    assert.deepEqual(second.settled('acme/app', 'acme/app#9'), []);
  });

  it('writes nothing when the same names come in another order', () => {
    const dir = tempDir();
    const store = new LabelSyncStore(dir, Logger.silent());
    store.set('acme/app', 'acme/app#1', ['concept', 'effort: high']);
    store.flush();
    const file = path.join(dir, 'acme_app.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, issues: { 'acme/app#1': ['concept', 'effort: high'] }, marker: true }));
    store.set('acme/app', 'acme/app#1', ['Effort: high', 'concept']);
    store.flush();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).marker, true, 'the file was not written again');
  });

  it('writes nothing without a change and drops an entry set to an empty list', () => {
    const dir = tempDir();
    const store = new LabelSyncStore(dir, Logger.silent());
    store.set('acme/app', 'acme/app#1', []);
    store.flush();
    assert.equal(fs.existsSync(path.join(dir, 'acme_app.json')), false);
    store.set('acme/app', 'acme/app#1', ['a']);
    store.flush();
    const file = path.join(dir, 'acme_app.json');
    const stamp = fs.statSync(file).mtimeMs;
    fs.utimesSync(file, new Date(0), new Date(0));
    store.set('acme/app', 'acme/app#1', ['A']);
    store.flush();
    assert.equal(fs.statSync(file).mtimeMs, 0, `unchanged list rewrote the file (was ${stamp})`);
    store.set('acme/app', 'acme/app#1', []);
    store.flush();
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).issues, {});
  });

  it('starts empty on an unreadable file or an unknown version', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'acme_app.json'), '{nope');
    fs.writeFileSync(path.join(dir, 'acme_b.json'), JSON.stringify({ version: 2, issues: { 'acme/b#1': ['a'] } }));
    const store = new LabelSyncStore(dir, Logger.silent());
    assert.deepEqual(store.settled('acme/app', 'acme/app#1'), []);
    assert.deepEqual(store.settled('acme/b', 'acme/b#1'), []);
  });

  it('keeps everything in memory without a directory', () => {
    const store = new LabelSyncStore(null, Logger.silent());
    store.set('acme/app', 'acme/app#1', ['a']);
    store.flush();
    assert.deepEqual(store.settled('acme/app', 'acme/app#1'), ['a']);
  });
});
