import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import type { RepositoryOverrides } from '../src/orchestrator/repository-order.ts';
import { tempDir } from './helpers.ts';

// Independent tests for #690 (runtime state file: stored dashboard repository state, restart, migration). The modules
// are imported inside each test so that a missing export fails that one test and not the whole file.
const runtimeState = () => import('../src/orchestrator/runtime-state.ts');

const none = (): RepositoryOverrides => ({ added: [], removed: [], paused: [], order: null });
const ov = (fields: Partial<RepositoryOverrides>): RepositoryOverrides => ({ ...none(), ...fields });

const stateFile = (dir: string, name: string) => path.join(dir, 'state', name);
const write = (dir: string, name: string, json: unknown, mtime?: Date) => {
  const file = stateFile(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(json));
  if (mtime) fs.utimesSync(file, mtime, mtime);
};
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
const open = async (dir: string, name: string) => {
  const { RuntimeStateStore } = await runtimeState();
  return new RuntimeStateStore(stateFile(dir, name), Logger.silent());
};

const FULL = ov({ added: ['Owner/New'], removed: ['owner/b'], paused: ['owner/a'], order: ['owner/new', 'owner/a'] });

describe('state file name (#690)', () => {
  it('stays derived from the env list: sorted, lowercase, joined with +', async () => {
    const { runtimeStateFile } = await runtimeState();
    const tracker = { kind: 'github-project', provider: { repositories: '$GITHUB_REPOSITORY' } } as never;
    const env = { GITHUB_REPOSITORY: 'Owner/B, owner/a' } as NodeJS.ProcessEnv;
    const file = runtimeStateFile('/tmp/logs', tracker, env);
    assert.ok(file);
    const other = runtimeStateFile('/tmp/logs', tracker, { GITHUB_REPOSITORY: 'owner/a,owner/b' } as NodeJS.ProcessEnv);
    assert.equal(file, other, 'same set, same file');
    assert.notEqual(file, runtimeStateFile('/tmp/logs', tracker, { GITHUB_REPOSITORY: 'owner/a' } as NodeJS.ProcessEnv));
    assert.match(path.basename(file), /owner_a\+owner_b/);
  });
});

describe('RuntimeStateStore stored repository state (#690)', () => {
  it('writes the three new fields and repositories_env (lowercase) and loads them back in a new store (restart)', async () => {
    const dir = tempDir();
    const first = await open(dir, 'owner_a+owner_b.json');
    const base = first.load(new Date());
    first.save({ ...base, repositories: FULL }, ['Owner/A', 'owner/b']);
    const json = read(first.file!);
    assert.deepEqual(json.repositories_added, ['Owner/New']);
    assert.deepEqual(json.repositories_removed, ['owner/b']);
    assert.deepEqual(json.repositories_paused, ['owner/a']);
    assert.deepEqual(json.repository_order, ['owner/new', 'owner/a']);
    assert.deepEqual(json.repositories_env, ['owner/a', 'owner/b']);
    const second = await open(dir, 'owner_a+owner_b.json');
    assert.deepEqual(second.load(new Date()).repositories, FULL);
  });

  it('writes a new field only when it is non-empty', async () => {
    const dir = tempDir();
    const s = await open(dir, 'owner_a+owner_b.json');
    const base = s.load(new Date());
    s.save({ ...base, repositories: ov({ paused: ['owner/a'] }) }, ['owner/a', 'owner/b']);
    const json = read(s.file!);
    assert.deepEqual(json.repositories_paused, ['owner/a']);
    for (const key of ['repositories_added', 'repositories_removed', 'repository_order']) assert.equal(key in json, false, key);
    assert.deepEqual(json.repositories_env, ['owner/a', 'owner/b']);
  });

  it('writes none of the repository fields for the empty state, not even repositories_env', async () => {
    const dir = tempDir();
    const s = await open(dir, 'owner_a+owner_b.json');
    const base = s.load(new Date());
    s.save({ ...base, repositories: FULL }, ['owner/a', 'owner/b']);
    s.save({ ...base, repositories: none() }, ['owner/a', 'owner/b']);
    const json = read(s.file!);
    for (const key of ['repositories_added', 'repositories_removed', 'repositories_paused', 'repository_order', 'repositories_env']) {
      assert.equal(key in json, false, key);
    }
    assert.deepEqual(s.load(new Date()).repositories, none());
  });

  it('writes repositories_env with only an order as well, and not without a configured list', async () => {
    const dir = tempDir();
    const s = await open(dir, 'owner_a+owner_b.json');
    const base = s.load(new Date());
    s.save({ ...base, repositories: ov({ order: ['owner/b', 'owner/a'] }) }, ['owner/a', 'owner/b']);
    assert.deepEqual(read(s.file!).repositories_env, ['owner/a', 'owner/b']);
    s.save({ ...base, repositories: ov({ order: ['owner/b', 'owner/a'] }) });
    const json = read(s.file!);
    assert.equal('repositories_env' in json, false);
    assert.deepEqual(json.repository_order, ['owner/b', 'owner/a']);
  });

  it('still saves and loads the stored state when the configured list is empty (ignored later, not dropped)', async () => {
    const dir = tempDir();
    const s = await open(dir, 'all.json');
    const base = s.load(new Date());
    s.save({ ...base, repositories: FULL }, []);
    const json = read(s.file!);
    assert.deepEqual(json.repositories_added, ['Owner/New']);
    assert.equal('repositories_env' in json, false);
    assert.deepEqual((await open(dir, 'all.json')).load(new Date()).repositories, FULL);
  });

  it('keeps the other state in the file when saving the repository state', async () => {
    const dir = tempDir();
    const s = await open(dir, 'owner_a+owner_b.json');
    const base = s.load(new Date());
    s.save({ ...base, repositories: FULL }, ['owner/a', 'owner/b']);
    assert.equal(read(s.file!).version, 1);
    assert.ok(Array.isArray(read(s.file!).model_holds));
  });
});

describe('RuntimeStateStore with old files (#690)', () => {
  it('loads a file without the new fields without error: empty state', async () => {
    const dir = tempDir();
    write(dir, 'owner_a.json', { version: 1, model_holds: [] });
    const s = await open(dir, 'owner_a.json');
    assert.deepEqual(s.load(new Date()).repositories, none());
  });

  it('loads a missing file as the empty state', async () => {
    const dir = tempDir();
    const s = await open(dir, 'missing.json');
    assert.deepEqual(s.load(new Date()).repositories, none());
  });

  it('a file with only repository_order behaves as after #675', async () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b.json', { version: 1, model_holds: [], repository_order: ['Owner/B', 'owner/a'] });
    const s = await open(dir, 'owner_a+owner_b.json');
    assert.deepEqual(s.load(new Date()).repositories, ov({ order: ['owner/b', 'owner/a'] }));
    // Saving without a configured list does not invent the new fields.
    const state = s.load(new Date());
    s.save(state);
    const json = read(s.file!);
    assert.deepEqual(json.repository_order, ['owner/b', 'owner/a']);
    for (const key of ['repositories_added', 'repositories_removed', 'repositories_paused']) assert.equal(key in json, false, key);
  });

  it('reads junk values in the new fields tolerantly', async () => {
    const dir = tempDir();
    write(dir, 'owner_a.json', {
      version: 1,
      model_holds: [],
      repositories_added: [' Owner/X ', 'Owner/X', '', 3],
      repositories_removed: 'owner/a',
      repositories_paused: [null, 'owner/a'],
    });
    const loaded = (await open(dir, 'owner_a.json')).load(new Date()).repositories;
    assert.deepEqual(loaded, ov({ added: ['Owner/X'], paused: ['owner/a'] }));
  });
});

describe('RuntimeStateStore.previousRepositoryOverrides (#690)', () => {
  it('takes the neighbour file with the largest overlap of repositories_env and returns its stored overrides', async () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b+owner_c.json', {
      version: 1,
      model_holds: [],
      repositories_env: ['owner/a', 'owner/b', 'owner/c'],
      repositories_paused: ['owner/b'],
      repositories_added: ['Owner/New'],
    }, new Date('2026-01-01'));
    write(dir, 'owner_a+owner_x.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/x'], repositories_paused: ['owner/x'] }, new Date('2026-06-01'));
    const fresh = await open(dir, 'owner_a+owner_b.json');
    const previous = fresh.previousRepositoryOverrides(['owner/a', 'owner/b']);
    assert.deepEqual(previous, ov({ added: ['Owner/New'], paused: ['owner/b'] }));
  });

  it('works with a single configured repository', async () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/b'], repositories_paused: ['owner/a'] });
    const fresh = await open(dir, 'owner_a.json');
    assert.deepEqual(fresh.previousRepositoryOverrides(['Owner/A']), ov({ paused: ['owner/a'] }));
  });

  it('uses repository_order for the overlap of an old file without repositories_env', async () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b.json', { version: 1, model_holds: [], repository_order: ['owner/b', 'owner/a'] }, new Date('2026-01-01'));
    write(dir, 'owner_y+owner_z.json', { version: 1, model_holds: [], repository_order: ['owner/z', 'owner/y'] }, new Date('2026-06-01'));
    const fresh = await open(dir, 'owner_a+owner_b+owner_c.json');
    assert.deepEqual(fresh.previousRepositoryOverrides(['owner/a', 'owner/b', 'owner/c'])?.order, ['owner/b', 'owner/a']);
  });

  it('prefers the larger overlap over a newer file; ties go to the newest file', async () => {
    const dir = tempDir();
    write(dir, 'old-big.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/b'], repositories_paused: ['owner/a'] }, new Date('2026-01-01'));
    write(dir, 'new-small.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/x'], repositories_paused: ['owner/x'] }, new Date('2026-06-01'));
    const fresh = await open(dir, 'owner_a+owner_b+owner_c.json');
    assert.deepEqual(fresh.previousRepositoryOverrides(['owner/a', 'owner/b', 'owner/c'])?.paused, ['owner/a']);
    // Same overlap of one: the newer file wins.
    assert.deepEqual((await open(dir, 'owner_a.json')).previousRepositoryOverrides(['owner/a'])?.paused, ['owner/x']);
  });

  it('is null without overlap, with an empty configured list, with an own file and without a file path', async () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/b'], repositories_paused: ['owner/a'] });
    assert.equal((await open(dir, 'owner_q.json')).previousRepositoryOverrides(['owner/q']), null);
    assert.equal((await open(dir, 'owner_a.json')).previousRepositoryOverrides([]), null);
    write(dir, 'owner_a.json', { version: 1, model_holds: [] });
    assert.equal((await open(dir, 'owner_a.json')).previousRepositoryOverrides(['owner/a']), null, 'an own file wins');
    const { RuntimeStateStore } = await runtimeState();
    assert.equal(new RuntimeStateStore(null, Logger.silent()).previousRepositoryOverrides(['owner/a']), null);
  });

  it('ignores files of another version and unreadable files', async () => {
    const dir = tempDir();
    write(dir, 'v2.json', { version: 2, repositories_env: ['owner/a'], repositories_paused: ['owner/a'] });
    fs.writeFileSync(stateFile(dir, 'broken.json'), '{ not json');
    assert.equal((await open(dir, 'owner_a.json')).previousRepositoryOverrides(['owner/a']), null);
  });
});

describe('RuntimeStateStore.repositoryOverrides (#690)', () => {
  it('returns the stored overrides as they are, not adopted, when the loaded state has any', async () => {
    const dir = tempDir();
    write(dir, 'owner_x.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/b'], repositories_paused: ['owner/b'] });
    const s = await open(dir, 'owner_a+owner_b.json');
    const result = s.repositoryOverrides(ov({ paused: ['owner/a'] }), ['owner/a', 'owner/b']);
    assert.deepEqual(result, { overrides: ov({ paused: ['owner/a'] }), adopted: false });
  });

  it('adopts the predecessor state once after a change of GITHUB_REPOSITORY, also with a single repository', async () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b.json', {
      version: 1,
      model_holds: [],
      repositories_env: ['owner/a', 'owner/b'],
      repositories_paused: ['owner/a', 'owner/b'],
      repositories_removed: ['owner/b'],
      repositories_added: ['Owner/New'],
      repository_order: ['owner/new', 'owner/b', 'owner/a'],
    });
    const s = await open(dir, 'owner_a.json');
    const result = s.repositoryOverrides(none(), ['owner/a']);
    assert.equal(result.adopted, true);
    // Only what is still valid for the new env list: the removal of owner/b is gone with owner/b.
    assert.deepEqual(result.overrides.added, ['Owner/New']);
    assert.deepEqual(result.overrides.removed, []);
    assert.deepEqual(result.overrides.paused, ['owner/a']);
    assert.deepEqual(result.overrides.order, ['owner/new', 'owner/a']);
  });

  it('adopts nothing without a predecessor, with an empty configured list or with an own file', async () => {
    const dir = tempDir();
    const s = await open(dir, 'owner_a.json');
    assert.deepEqual(s.repositoryOverrides(none(), ['owner/a']), { overrides: none(), adopted: false });
    write(dir, 'owner_a+owner_b.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/b'], repositories_paused: ['owner/a'] });
    assert.deepEqual(s.repositoryOverrides(none(), []), { overrides: none(), adopted: false });
    write(dir, 'owner_a.json', { version: 1, model_holds: [] });
    assert.deepEqual(s.repositoryOverrides(none(), ['owner/a']), { overrides: none(), adopted: false });
  });

  it('is not adopted twice: after saving the adopted state the own file is the source', async () => {
    const dir = tempDir();
    write(dir, 'owner_a+owner_b.json', { version: 1, model_holds: [], repositories_env: ['owner/a', 'owner/b'], repositories_paused: ['owner/a'] });
    const s = await open(dir, 'owner_a.json');
    const first = s.repositoryOverrides(s.load(new Date()).repositories, ['owner/a']);
    assert.equal(first.adopted, true);
    s.save({ ...s.load(new Date()), repositories: first.overrides }, ['owner/a']);
    const again = (await open(dir, 'owner_a.json')).load(new Date()).repositories;
    assert.deepEqual(again, ov({ paused: ['owner/a'] }));
    assert.equal(s.repositoryOverrides(again, ['owner/a']).adopted, false);
  });
});

describe('RuntimeStateStore with an empty env list (#690)', () => {
  it('ignores the stored state for an empty configured list (nothing adopted, none applied), but keeps it in the file when saved', async () => {
    const dir = tempDir();
    write(dir, 'all.json', { version: 1, model_holds: [], repositories_added: ['Owner/New'], repositories_paused: ['owner/new'], repository_order: ['owner/new'] });
    const s = await open(dir, 'all.json');
    const state = s.load(new Date());
    const { effectiveRepositories } = await import('../src/orchestrator/repository-order.ts');
    assert.deepEqual(effectiveRepositories([], state.repositories), []);
    s.save(state, []);
    const json = read(s.file!);
    assert.deepEqual(json.repositories_added, ['Owner/New']);
    assert.deepEqual(json.repositories_paused, ['owner/new']);
    assert.deepEqual(json.repository_order, ['owner/new']);
    assert.deepEqual(s.load(new Date()).repositories.added, ['Owner/New']);
  });
});
