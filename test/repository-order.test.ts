import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import {
  applyRepositoryOrderUpdate,
  configuredRepositoryOrder,
  effectiveRepositoryOrder,
  NO_REPOSITORY_OVERRIDES,
  openIssueCounts,
  repositoryOrderJson,
  repositoryOrderOf,
  sameRepositoryOrder,
} from '../src/orchestrator/repository-order.ts';
import { RuntimeStateStore } from '../src/orchestrator/runtime-state.ts';
import { tempDir } from './helpers.ts';

// #675: the repository order (rank) of the dispatch order, its validation, storage and the docs.

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const configured = ['owner/a', 'owner/b', 'owner/c'];
/** Repository overrides with only an order (the state of #675). */
const order = (list: string[] | null) => ({ ...NO_REPOSITORY_OVERRIDES, order: list });

describe('effectiveRepositoryOrder (#675)', () => {
  it('is the .env order without an override', () => {
    assert.deepEqual(effectiveRepositoryOrder(configured, null), configured);
  });

  it('follows the override, spelled as configured', () => {
    assert.deepEqual(effectiveRepositoryOrder(['Owner/A', 'owner/b'], ['owner/b', 'owner/a']), ['owner/b', 'Owner/A']);
  });

  it('appends a new repository in .env order and drops a removed one', () => {
    assert.deepEqual(effectiveRepositoryOrder(configured, ['owner/b', 'owner/a']), ['owner/b', 'owner/a', 'owner/c']);
    assert.deepEqual(effectiveRepositoryOrder(['owner/b', 'owner/c'], ['owner/b', 'owner/a', 'owner/c']), ['owner/b', 'owner/c']);
    assert.deepEqual(effectiveRepositoryOrder(['owner/x'], ['owner/b', 'owner/a']), ['owner/x']);
  });
});

describe('applyRepositoryOrderUpdate (#675)', () => {
  const message = (body: unknown, list: readonly string[] = configured) => {
    const result = applyRepositoryOrderUpdate(body, list);
    return result.ok ? '' : result.message;
  };

  it('accepts a permutation, case ignored, and returns it lowercased', () => {
    assert.deepEqual(applyRepositoryOrderUpdate({ order: ['OWNER/C', ' owner/a ', 'owner/b'] }, configured), { ok: true, order: ['owner/c', 'owner/a', 'owner/b'] });
  });

  it('refuses unknown, duplicate and missing repositories', () => {
    assert.equal(message({ order: ['owner/a', 'owner/b', 'owner/x'] }), 'owner/x is not a configured repository; use owner/a, owner/b, owner/c');
    assert.equal(message({ order: ['owner/a', 'OWNER/A', 'owner/b'] }), 'OWNER/A is listed twice');
    assert.equal(message({ order: ['owner/a'] }), 'order misses owner/b, owner/c; list every configured repository');
  });

  it('refuses a wrong shape', () => {
    assert.match(message(null), /JSON object/);
    assert.match(message([]), /JSON object/);
    assert.match(message({}), /set order/);
    assert.match(message({ order: ['owner/a'], extra: 1 }), /unknown field extra; use order/);
    assert.match(message({ order: 'owner/a,owner/b' }), /list of repository names/);
    assert.match(message({ order: ['owner/a', 3] }), /list of repository names/);
    assert.match(message({ order: ['owner/a'] }, ['owner/a']), /at least two/);
  });
});

describe('repository order helpers (#675)', () => {
  it('repositoryOrderOf reads a stored order or null', () => {
    assert.deepEqual(repositoryOrderOf([' Owner/B ', 'owner/a', 'owner/b']), ['owner/b', 'owner/a']);
    assert.equal(repositoryOrderOf(undefined), null);
    assert.equal(repositoryOrderOf([]), null);
    assert.equal(repositoryOrderOf(['owner/a', '']), null);
    assert.equal(repositoryOrderOf(['owner/a', 1]), null);
    assert.equal(repositoryOrderOf('owner/a'), null);
  });

  it('repositoryOrderJson gives source and rank from 1', () => {
    assert.deepEqual(repositoryOrderJson(['owner/a', 'owner/b'], order(null)), {
      source: 'env',
      customized: false,
      repositories: [
        { name: 'owner/a', rank: 1, paused: false, source: 'env' },
        { name: 'owner/b', rank: 2, paused: false, source: 'env' },
      ],
    });
    assert.deepEqual(repositoryOrderJson(['owner/a', 'owner/b'], order(['owner/b', 'owner/a'])), {
      source: 'dashboard',
      customized: true,
      repositories: [
        { name: 'owner/b', rank: 1, paused: false, source: 'env' },
        { name: 'owner/a', rank: 2, paused: false, source: 'env' },
      ],
    });
    assert.deepEqual(repositoryOrderJson([], order(null)), { source: 'env', customized: false, repositories: [] });
  });

  it('sameRepositoryOrder ignores case, not the order', () => {
    assert.equal(sameRepositoryOrder(['owner/a', 'owner/b'], ['OWNER/A', 'owner/b']), true);
    assert.equal(sameRepositoryOrder(['owner/a', 'owner/b'], ['owner/b', 'owner/a']), false);
    assert.equal(sameRepositoryOrder(['owner/a'], ['owner/a', 'owner/b']), false);
  });

  it('configuredRepositoryOrder keeps the .env order and skips invalid names', () => {
    const tracker = { provider: { repositories: '$GITHUB_REPOSITORY' } };
    assert.deepEqual(configuredRepositoryOrder(tracker, { GITHUB_REPOSITORY: 'owner/b, owner/a,nope' }), ['owner/b', 'owner/a']);
    assert.deepEqual(configuredRepositoryOrder({ provider: {} }, {}), []);
  });
});

describe('RuntimeStateStore repository order (#675)', () => {
  const write = (dir: string, name: string, json: unknown, mtime?: Date) => {
    const file = path.join(dir, 'state', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(json));
    if (mtime) fs.utimesSync(file, mtime, mtime);
  };
  const store = (dir: string, name: string) => new RuntimeStateStore(path.join(dir, 'state', name), Logger.silent());

  it('saves the field only with an override and loads it back; old files have none', () => {
    const dir = tempDir();
    const s = store(dir, 'owner_a+owner_b.json');
    const base = s.load(new Date());
    assert.equal(base.repositories.order, null);
    s.save({ ...base, repositories: order(['owner/b', 'owner/a']) });
    const json = JSON.parse(fs.readFileSync(s.file!, 'utf8'));
    assert.equal(json.version, 1);
    assert.deepEqual(json.repository_order, ['owner/b', 'owner/a']);
    assert.deepEqual(s.load(new Date()).repositories.order, ['owner/b', 'owner/a']);
    s.save({ ...base, repositories: order(null) });
    assert.equal('repository_order' in JSON.parse(fs.readFileSync(s.file!, 'utf8')), false);
  });

  it('previousRepositoryOverrides: null with an own file or without overlap, else the file with most shared repositories', () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b.json', { version: 1, model_holds: [], repository_order: ['owner/b', 'owner/a'] }, new Date('2026-01-01'));
    write(dir, 'owner_a+owner_x.json', { version: 1, model_holds: [], repository_order: ['owner/x', 'owner/a'] }, new Date('2026-06-01'));
    write(dir, 'owner_y+owner_z.json', { version: 1, model_holds: [], repository_order: ['owner/z', 'owner/y'] });
    write(dir, 'broken.json', { version: 2, repository_order: ['owner/c', 'owner/b', 'owner/a'] });
    const fresh = store(dir, 'owner_a+owner_b+owner_c.json');
    assert.deepEqual(fresh.previousRepositoryOverrides(['owner/a', 'owner/b', 'owner/c'])?.order, ['owner/b', 'owner/a']);
    // Ties: the newest file wins.
    assert.deepEqual(store(dir, 'owner_a.json').previousRepositoryOverrides(['owner/a'])?.order, ['owner/x', 'owner/a']);
    assert.equal(store(dir, 'owner_q+owner_r.json').previousRepositoryOverrides(['owner/q', 'owner/r']), null);
    write(dir, 'owner_a+owner_b+owner_c.json', { version: 1, model_holds: [] });
    assert.equal(fresh.previousRepositoryOverrides(['owner/a', 'owner/b', 'owner/c']), null, 'an own file wins');
    assert.equal(new RuntimeStateStore(null, Logger.silent()).previousRepositoryOverrides(['owner/a']), null);
  });
});

describe('open issues per repository (#681)', () => {
  const row = (issue_id: string, issue_identifier: string) => ({ issue_id, issue_identifier });
  it('openIssueCounts counts a duplicate issue_id once, folds case and skips identifiers without #', () => {
    const counts = openIssueCounts([row('1', 'Owner/A#1'), row('1', 'Owner/A#1'), row('2', 'owner/a#2'), row('3', 'owner/b#3'), row('4', 'no-hash')]);
    assert.deepEqual([...counts], [['owner/a', 2], ['owner/b', 1]]);
  });

  it('repositoryOrderJson adds open_issues only with a count map (0 when missing)', () => {
    assert.deepEqual(repositoryOrderJson(['Owner/A', 'owner/b'], order(null)).repositories, [
      { name: 'Owner/A', rank: 1, paused: false, source: 'env' },
      { name: 'owner/b', rank: 2, paused: false, source: 'env' },
    ]);
    const counts = new Map([['owner/a', 3]]);
    assert.deepEqual(repositoryOrderJson(['Owner/A', 'owner/b'], order(null), counts).repositories, [
      { name: 'Owner/A', rank: 1, paused: false, source: 'env', open_issues: 3 },
      { name: 'owner/b', rank: 2, paused: false, source: 'env', open_issues: 0 },
    ]);
  });

  it('documents the dialog and open_issues', () => {
    const usage = fs.readFileSync(path.join(root, 'docs/usage.md'), 'utf8');
    assert.match(usage, /open_issues/);
    assert.match(usage, /Repositories · N/);
  });
});

describe('repository order docs (#675)', () => {
  const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

  it('documents the route, the state key, the history event and the order', () => {
    const usage = read('docs/usage.md');
    assert.match(usage, /PUT \/api\/v1\/settings\/repositories/);
    assert.match(usage, /DELETE \/api\/v1\/settings\/repositories/);
    assert.match(usage, /`repository_order` is the repository rank/);
    assert.match(usage, /column \(only with `column_first`\), repository rank, priority,\nage, identifier/);
    const configuration = read('docs/configuration.md');
    assert.match(configuration, /#### Repository order set on the dashboard/);
    assert.match(configuration, /\| `repository_order_changed` \|/);
    assert.match(read('docs/conformance.md'), /\| Repository order \|/);
  });

  it('has a changelog entry', () => {
    assert.match(read('CHANGELOG.md'), /Reihenfolge der Repositories festlegen.*\(#675\)/);
  });
});
