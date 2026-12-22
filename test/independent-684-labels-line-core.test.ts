import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { LabelSyncStore, planLabelSync } from '../src/orchestrator/label-sync.ts';
import { parseLabelsLine } from '../src/workflow/labels-line.ts';
import { tempDir } from './helpers.ts';

const lower = (names: string[]) => names.map((n) => n.toLowerCase());
const sortedLower = (names: readonly string[]) => [...names].map((n) => n.toLowerCase()).sort();

function memoryLogger(lines: string[]): Logger {
  return Logger.create({ sinks: [{ name: 'memory', write: (line: string) => lines.push(line) }], level: 'debug' } as never);
}

/** Every file below `dir` with its mtime and content, to see whether anything was written. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = `${fs.statSync(full).mtimeMs}:${fs.readFileSync(full, 'utf8')}`;
    }
  };
  walk(dir);
  return out;
}

function files(dir: string): string[] {
  return Object.keys(snapshot(dir)).map((rel) => path.join(dir, rel));
}

describe('parseLabelsLine (issue 684)', () => {
  it('reads backticked names, comma separated', () => {
    assert.deepEqual(lower(parseLabelsLine('Labels: `concept`, `feature`')), ['concept', 'feature']);
  });

  it('keeps names with a colon and a space whole', () => {
    const names = parseLabelsLine('Labels: `concept`, `Effort: high`, `Model: opus`');
    assert.deepEqual(lower(names), ['concept', 'effort: high', 'model: opus']);
  });

  it('accepts a single name and no space after the comma', () => {
    assert.deepEqual(lower(parseLabelsLine('Labels: `bug`')), ['bug']);
    assert.deepEqual(lower(parseLabelsLine('Labels: `a`,`b`')), ['a', 'b']);
  });

  it('finds the line between other description text', () => {
    const body = 'Intro text\n\nMore text\n\nLabels: `concept`, `Effort: high`\n\nBlocked by #3\n';
    assert.deepEqual(lower(parseLabelsLine(body)), ['concept', 'effort: high']);
  });

  it('handles CRLF line endings', () => {
    assert.deepEqual(lower(parseLabelsLine('Intro\r\nLabels: `concept`, `feature`\r\nMore\r\n')), ['concept', 'feature']);
  });

  it('does not distinguish case in names: duplicates by case collapse to one', () => {
    const names = parseLabelsLine('Labels: `Feature`, `feature`, `FEATURE`');
    assert.equal(names.length, 1);
    assert.equal(names[0]?.toLowerCase(), 'feature');
  });

  it('returns each name once in some casing, comparable case-insensitively', () => {
    const names = parseLabelsLine('Labels: `Effort: High`, `Concept`');
    assert.deepEqual(sortedLower(names), ['concept', 'effort: high']);
  });

  it('returns [] for null, empty and a description without the line', () => {
    assert.deepEqual(parseLabelsLine(null), []);
    assert.deepEqual(parseLabelsLine(''), []);
    assert.deepEqual(parseLabelsLine('Just a description\nwith no labels line'), []);
  });

  it('ignores a line that does not start in column 0', () => {
    assert.deepEqual(parseLabelsLine('  Labels: `concept`'), []);
    assert.deepEqual(parseLabelsLine('\tLabels: `concept`'), []);
    assert.deepEqual(parseLabelsLine('- Labels: `concept`'), []);
    assert.deepEqual(parseLabelsLine('> Labels: `concept`'), []);
  });

  it('treats text outside backticks as a malformed line that yields nothing', () => {
    assert.deepEqual(parseLabelsLine('Labels: concept, feature'), []);
    assert.deepEqual(parseLabelsLine('Labels: `concept`, feature'), []);
    assert.deepEqual(parseLabelsLine('Labels: `concept` and `feature`'), []);
    assert.deepEqual(parseLabelsLine('Labels: `concept` trailing text'), []);
    assert.deepEqual(parseLabelsLine('Labels: `concept`, `feature` .'), []);
  });

  it('treats an empty or unterminated list as nothing', () => {
    assert.deepEqual(parseLabelsLine('Labels:'), []);
    assert.deepEqual(parseLabelsLine('Labels: '), []);
    assert.deepEqual(parseLabelsLine('Labels: `concept'), []);
  });

  it('a malformed line does not hide a valid line elsewhere', () => {
    const body = 'Labels: not valid\n\nLabels: `concept`\n';
    assert.deepEqual(lower(parseLabelsLine(body)), ['concept']);
  });

  it('unites several Labels lines', () => {
    const body = 'Labels: `concept`, `feature`\n\nText\n\nLabels: `bug`, `Effort: low`\n';
    assert.deepEqual(sortedLower(parseLabelsLine(body)), ['bug', 'concept', 'effort: low', 'feature']);
  });

  it('lists a name that appears on several lines only once', () => {
    const body = 'Labels: `concept`, `feature`\nLabels: `Concept`, `bug`\n';
    assert.deepEqual(sortedLower(parseLabelsLine(body)), ['bug', 'concept', 'feature']);
  });

  it('does not read a Labels line inside a fenced code block', () => {
    const body = 'Example:\n\n```\nLabels: `concept`\n```\n';
    assert.deepEqual(parseLabelsLine(body), []);
  });
});

describe('planLabelSync (issue 684)', () => {
  it('marks a declared label that hangs on the issue as settled and not pending', () => {
    const plan = planLabelSync({ declared: ['concept', 'Feature'], current: ['Concept', 'feature'], settled: [] });
    assert.deepEqual(plan.pending, []);
    assert.ok(plan.settled.includes('concept'));
    assert.ok(plan.settled.includes('feature'));
  });

  it('settled output is lowercased', () => {
    const plan = planLabelSync({ declared: ['Effort: High'], current: ['Effort: High'], settled: [] });
    assert.ok(plan.settled.includes('effort: high'));
    for (const name of plan.settled) assert.equal(name, name.toLowerCase());
  });

  it('a declared label neither on the issue nor settled is pending, spelled as in the line', () => {
    const plan = planLabelSync({ declared: ['Effort: High', 'concept'], current: ['concept'], settled: [] });
    assert.deepEqual(plan.pending, ['Effort: High']);
    assert.ok(!plan.settled.includes('effort: high'));
  });

  it('compares case-insensitively against the labels on the issue', () => {
    const plan = planLabelSync({ declared: ['Feature'], current: ['FEATURE'], settled: [] });
    assert.deepEqual(plan.pending, []);
  });

  it('a settled label that was removed by hand is not pending again', () => {
    const plan = planLabelSync({ declared: ['concept', 'feature'], current: ['feature'], settled: ['concept', 'feature'] });
    assert.deepEqual(plan.pending, []);
  });

  it('a removed label stays off over repeated polls when the plan result is fed back', () => {
    let settled: string[] = ['concept'];
    for (let poll = 0; poll < 5; poll += 1) {
      const plan = planLabelSync({ declared: ['concept'], current: [], settled });
      assert.deepEqual(plan.pending, [], `poll ${poll}`);
      settled = plan.settled;
    }
  });

  it('a label that exists in the repository only later becomes pending once, then settled after it hangs on the issue', () => {
    const first = planLabelSync({ declared: ['concept'], current: [], settled: [] });
    assert.deepEqual(first.pending, ['concept']);
    // Not added yet (repository lacks it): still pending on the next poll.
    const second = planLabelSync({ declared: ['concept'], current: [], settled: first.settled });
    assert.deepEqual(second.pending, ['concept']);
    // Added by Symphony: now on the issue.
    const third = planLabelSync({ declared: ['concept'], current: ['concept'], settled: second.settled });
    assert.deepEqual(third.pending, []);
    // Removed by hand afterwards: not added again.
    const fourth = planLabelSync({ declared: ['concept'], current: [], settled: third.settled });
    assert.deepEqual(fourth.pending, []);
  });

  it('pending only holds names from the declared line, never other labels of the issue', () => {
    const declared = ['concept', 'Effort: high'];
    const plan = planLabelSync({ declared, current: ['bug', 'ui', 'Model: opus'], settled: ['legacy'] });
    for (const name of plan.pending) assert.ok(declared.includes(name), `${name} not declared`);
    assert.deepEqual(plan.pending.map((n) => n.toLowerCase()).sort(), ['concept', 'effort: high']);
  });

  it('removes nothing: labels on the issue outside the line are no part of the plan', () => {
    const plan = planLabelSync({ declared: ['concept'], current: ['bug', 'concept'], settled: [] });
    assert.deepEqual(plan.pending, []);
    assert.ok(!plan.settled.includes('bug'));
    assert.deepEqual(Object.keys(plan).sort(), ['pending', 'settled']);
  });

  it('an ignored name is neither pending nor settled', () => {
    const ignore = (name: string) => name.toLowerCase().startsWith('model:');
    const missing = planLabelSync({ declared: ['Model: opus', 'concept'], current: [], settled: [], ignore });
    assert.deepEqual(missing.pending, ['concept']);
    assert.ok(!missing.settled.includes('model: opus'));
    const present = planLabelSync({ declared: ['Model: opus', 'concept'], current: ['Model: opus', 'concept'], settled: [], ignore });
    assert.deepEqual(present.pending, []);
    assert.ok(!present.settled.includes('model: opus'));
    assert.ok(present.settled.includes('concept'));
  });

  it('without declared names nothing is pending', () => {
    const plan = planLabelSync({ declared: [], current: ['bug'], settled: [] });
    assert.deepEqual(plan.pending, []);
  });

  it('does not mutate its inputs', () => {
    const declared = ['concept'];
    const current: string[] = [];
    const settled = ['x'];
    planLabelSync({ declared, current, settled });
    assert.deepEqual(declared, ['concept']);
    assert.deepEqual(current, []);
    assert.deepEqual(settled, ['x']);
  });
});

describe('LabelSyncStore (issue 684)', () => {
  it('has an empty state for an unknown issue', () => {
    const store = new LabelSyncStore(path.join(tempDir(), 'sync'), Logger.silent());
    assert.deepEqual([...store.settled('acme/app', 'acme/app#1')], []);
  });

  it('returns what was set', () => {
    const store = new LabelSyncStore(path.join(tempDir(), 'sync'), Logger.silent());
    store.set('acme/app', 'acme/app#12', ['concept', 'effort: high']);
    assert.deepEqual([...store.settled('acme/app', 'acme/app#12')].sort(), ['concept', 'effort: high']);
    assert.deepEqual([...store.settled('acme/app', 'acme/app#13')], []);
    assert.deepEqual([...store.settled('acme/other', 'acme/other#12')], []);
  });

  it('keeps the settled names after a restart (new instance on the same directory after flush)', () => {
    const dir = path.join(tempDir(), 'sync');
    const a = new LabelSyncStore(dir, Logger.silent());
    a.set('acme/app', 'acme/app#12', ['concept', 'effort: high']);
    a.set('acme/app', 'acme/app#13', ['bug']);
    a.set('acme/other', 'acme/other#1', ['ui']);
    a.flush();
    const b = new LabelSyncStore(dir, Logger.silent());
    assert.deepEqual([...b.settled('acme/app', 'acme/app#12')].sort(), ['concept', 'effort: high']);
    assert.deepEqual([...b.settled('acme/app', 'acme/app#13')], ['bug']);
    assert.deepEqual([...b.settled('acme/other', 'acme/other#1')], ['ui']);
  });

  it('a removed-by-hand label stays off after a restart', () => {
    const dir = path.join(tempDir(), 'sync');
    const a = new LabelSyncStore(dir, Logger.silent());
    const first = planLabelSync({ declared: ['concept'], current: ['concept'], settled: a.settled('acme/app', 'acme/app#5') });
    a.set('acme/app', 'acme/app#5', first.settled);
    a.flush();
    const b = new LabelSyncStore(dir, Logger.silent());
    const next = planLabelSync({ declared: ['concept'], current: [], settled: b.settled('acme/app', 'acme/app#5') });
    assert.deepEqual(next.pending, []);
  });

  it('set with an empty list deletes the entry, also on disk', () => {
    const dir = path.join(tempDir(), 'sync');
    const a = new LabelSyncStore(dir, Logger.silent());
    a.set('acme/app', 'acme/app#12', ['concept']);
    a.set('acme/app', 'acme/app#13', ['bug']);
    a.flush();
    a.set('acme/app', 'acme/app#12', []);
    assert.deepEqual([...a.settled('acme/app', 'acme/app#12')], []);
    a.flush();
    const b = new LabelSyncStore(dir, Logger.silent());
    assert.deepEqual([...b.settled('acme/app', 'acme/app#12')], []);
    assert.deepEqual([...b.settled('acme/app', 'acme/app#13')], ['bug']);
  });

  it('keeps names in memory only without a directory', () => {
    const store = new LabelSyncStore(null, Logger.silent());
    store.set('acme/app', 'acme/app#1', ['concept']);
    assert.deepEqual([...store.settled('acme/app', 'acme/app#1')], ['concept']);
    store.flush();
    const other = new LabelSyncStore(null, Logger.silent());
    assert.deepEqual([...other.settled('acme/app', 'acme/app#1')], []);
  });

  it('writes nothing for a store that never changed', () => {
    const dir = path.join(tempDir(), 'sync');
    const store = new LabelSyncStore(dir, Logger.silent());
    store.settled('acme/app', 'acme/app#1');
    store.flush();
    assert.deepEqual(fs.existsSync(dir) ? files(dir) : [], []);
  });

  it('writes nothing when set repeats the same names and when an empty set removes an absent entry', () => {
    const dir = path.join(tempDir(), 'sync');
    const store = new LabelSyncStore(dir, Logger.silent());
    store.set('acme/app', 'acme/app#12', ['concept', 'effort: high']);
    store.flush();
    const before = snapshot(dir);
    assert.ok(Object.keys(before).length > 0, 'the first flush must write a file');
    store.set('acme/app', 'acme/app#12', ['concept', 'effort: high']);
    store.set('acme/app', 'acme/app#99', []);
    store.flush();
    store.flush();
    assert.deepEqual(snapshot(dir), before);
  });

  it('a fresh instance that only reads and flushes leaves the directory as it was', () => {
    const dir = path.join(tempDir(), 'sync');
    const a = new LabelSyncStore(dir, Logger.silent());
    a.set('acme/app', 'acme/app#12', ['concept']);
    a.flush();
    const before = snapshot(dir);
    const b = new LabelSyncStore(dir, Logger.silent());
    b.settled('acme/app', 'acme/app#12');
    b.set('acme/app', 'acme/app#12', ['concept']);
    b.flush();
    assert.deepEqual(snapshot(dir), before);
  });

  it('writes again when the names change', () => {
    const dir = path.join(tempDir(), 'sync');
    const store = new LabelSyncStore(dir, Logger.silent());
    store.set('acme/app', 'acme/app#12', ['concept']);
    store.flush();
    const before = snapshot(dir);
    store.set('acme/app', 'acme/app#12', ['concept', 'bug']);
    store.flush();
    assert.notDeepEqual(snapshot(dir), before);
    const reread = new LabelSyncStore(dir, Logger.silent());
    assert.deepEqual([...reread.settled('acme/app', 'acme/app#12')].sort(), ['bug', 'concept']);
  });

  it('starts empty and warns for an unreadable file', () => {
    const dir = path.join(tempDir(), 'sync');
    const a = new LabelSyncStore(dir, Logger.silent());
    a.set('acme/app', 'acme/app#12', ['concept']);
    a.flush();
    const written = files(dir);
    assert.ok(written.length > 0);
    for (const file of written) fs.writeFileSync(file, '{ this is not json');
    const lines: string[] = [];
    const b = new LabelSyncStore(dir, memoryLogger(lines));
    assert.deepEqual([...b.settled('acme/app', 'acme/app#12')], []);
    assert.ok(lines.some((line) => /warn/i.test(line)), `expected a warning, got: ${JSON.stringify(lines)}`);
  });

  it('starts empty and warns for another file version', () => {
    const dir = path.join(tempDir(), 'sync');
    const a = new LabelSyncStore(dir, Logger.silent());
    a.set('acme/app', 'acme/app#12', ['concept']);
    a.flush();
    const written = files(dir);
    assert.ok(written.length > 0);
    for (const file of written) fs.writeFileSync(file, JSON.stringify({ version: 2, issues: { 'acme/app#12': ['concept'] } }));
    const lines: string[] = [];
    const b = new LabelSyncStore(dir, memoryLogger(lines));
    assert.deepEqual([...b.settled('acme/app', 'acme/app#12')], []);
    assert.ok(lines.some((line) => /warn/i.test(line)), `expected a warning, got: ${JSON.stringify(lines)}`);
  });

  it('does not warn for a directory that does not exist yet', () => {
    const dir = path.join(tempDir(), 'not-there', 'sync');
    const lines: string[] = [];
    const store = new LabelSyncStore(dir, memoryLogger(lines));
    assert.deepEqual([...store.settled('acme/app', 'acme/app#1')], []);
    assert.ok(!lines.some((line) => /warn|error/i.test(line)), JSON.stringify(lines));
  });

  it('writes a version 1 file with the issues of the repository', () => {
    const dir = path.join(tempDir(), 'sync');
    const store = new LabelSyncStore(dir, Logger.silent());
    store.set('acme/app', 'acme/app#12', ['concept', 'effort: high']);
    store.flush();
    const parsed = files(dir).map((file) => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; issues: Record<string, string[]> });
    const hit = parsed.find((doc) => doc.issues && 'acme/app#12' in doc.issues);
    assert.ok(hit, 'a file holds acme/app#12');
    assert.equal(hit.version, 1);
    assert.deepEqual([...hit.issues["acme/app#12"] ?? []].sort(), ['concept', 'effort: high']);
  });
});
