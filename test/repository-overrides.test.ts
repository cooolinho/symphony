import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import {
  NO_REPOSITORY_OVERRIDES,
  type RepositoryOverrides,
  addRepositoryOverride,
  adoptRepositoryOverrides,
  effectiveRepositories,
  hasRepositoryOverrides,
  pauseRepositoryOverride,
  pausedRepositoryKeys,
  removeRepositoryOverride,
  repositoryBaseNames,
  repositoryOrderJson,
  repositoryOverridesOf,
  resumeRepositoryOverride,
} from '../src/orchestrator/repository-order.ts';
import { RuntimeStateStore } from '../src/orchestrator/runtime-state.ts';
import { tempDir } from './helpers.ts';

// #690: the effective repository list from the .env list and the stored dashboard state.

const overrides = (patch: Partial<RepositoryOverrides> = {}): RepositoryOverrides => ({ ...NO_REPOSITORY_OVERRIDES, ...patch });
const now = new Date('2026-06-01T00:00:00Z');
const env = ['owner/a', 'owner/b'];
const emptyState = () => new RuntimeStateStore(null, Logger.silent()).load(now);

describe('effective repository list (#690)', () => {
  it('without stored state equals the .env list in .env order, not customized', () => {
    assert.deepEqual(effectiveRepositories(env, NO_REPOSITORY_OVERRIDES), [
      { name: 'owner/a', rank: 1, paused: false, source: 'env' },
      { name: 'owner/b', rank: 2, paused: false, source: 'env' },
    ]);
    assert.equal(hasRepositoryOverrides(env, NO_REPOSITORY_OVERRIDES), false);
    assert.deepEqual(repositoryOrderJson(env, NO_REPOSITORY_OVERRIDES), {
      source: 'env',
      customized: false,
      repositories: [
        { name: 'owner/a', rank: 1, paused: false, source: 'env' },
        { name: 'owner/b', rank: 2, paused: false, source: 'env' },
      ],
    });
  });

  it('applies added (spelling kept, source dashboard), removed and paused; order ranks the result', () => {
    const o = overrides({ added: ['Owner/New'], removed: ['owner/b'], paused: ['owner/new'], order: ['owner/new', 'owner/a'] });
    assert.deepEqual(repositoryBaseNames(env, o), ['owner/a', 'Owner/New']);
    assert.deepEqual(effectiveRepositories(env, o), [
      { name: 'Owner/New', rank: 1, paused: true, source: 'dashboard' },
      { name: 'owner/a', rank: 2, paused: false, source: 'env' },
    ]);
    assert.deepEqual([...pausedRepositoryKeys(env, o)], ['owner/new']);
    const json = repositoryOrderJson(env, o);
    assert.equal(json.source, 'dashboard');
    assert.equal(json.customized, true);
  });

  it('is customized by a removal or a pause alone, with source env while no order is set', () => {
    assert.equal(hasRepositoryOverrides(env, overrides({ removed: ['owner/b'] })), true);
    assert.equal(hasRepositoryOverrides(env, overrides({ paused: ['owner/a'] })), true);
    assert.equal(hasRepositoryOverrides(env, overrides({ added: ['owner/c'] })), true);
    assert.equal(repositoryOrderJson(env, overrides({ paused: ['owner/a'] })).source, 'env');
    // Entries that do not apply to this .env list change nothing.
    assert.equal(hasRepositoryOverrides(env, overrides({ removed: ['owner/x'], paused: ['owner/y'], added: ['not a name'] })), false);
    assert.deepEqual(repositoryBaseNames(env, overrides({ added: ['OWNER/A'] })), ['owner/a', 'owner/b'], 'an added .env repository is no duplicate');
  });

  it('ignores removals that would empty the list', () => {
    assert.deepEqual(repositoryBaseNames(env, overrides({ removed: ['owner/a', 'owner/b'] })), ['owner/a', 'owner/b']);
    assert.deepEqual(repositoryBaseNames(env, overrides({ removed: ['owner/a', 'owner/b'], added: ['owner/c'] })), ['owner/c']);
  });

  it('an empty .env list serves the whole board and ignores the stored state', () => {
    const o = overrides({ added: ['owner/c'], removed: ['owner/a'], paused: ['owner/c'], order: ['owner/c'] });
    assert.deepEqual(effectiveRepositories([], o), []);
    assert.deepEqual(repositoryBaseNames([], o), []);
    assert.equal(pausedRepositoryKeys([], o).size, 0);
    assert.equal(hasRepositoryOverrides([], o), false);
    assert.deepEqual(repositoryOrderJson([], o), { source: 'env', customized: false, repositories: [] });
  });
});

describe('repository change functions (#690)', () => {
  it('add: appends to the list and to a set order; a removed .env repository comes back', () => {
    const added = addRepositoryOverride(env, NO_REPOSITORY_OVERRIDES, ' owner/New ');
    assert.ok(added.ok && added.changed);
    assert.deepEqual(added.ok && added.overrides.added, ['owner/New']);
    const ordered = addRepositoryOverride(env, overrides({ order: ['owner/b', 'owner/a'] }), 'owner/c');
    assert.deepEqual(ordered.ok && ordered.overrides.order, ['owner/b', 'owner/a', 'owner/c']);
    const back = addRepositoryOverride(env, overrides({ removed: ['owner/b'] }), 'Owner/B');
    assert.ok(back.ok);
    assert.deepEqual(back.ok && [back.overrides.added, back.overrides.removed], [[], []]);
  });

  it('add refuses invalid names, duplicates and an empty .env list', () => {
    const invalid = addRepositoryOverride(env, NO_REPOSITORY_OVERRIDES, 'nope');
    assert.deepEqual(invalid, { ok: false, reason: 'invalid', message: 'nope is not a repository name; use owner/name' });
    const dup = addRepositoryOverride(env, NO_REPOSITORY_OVERRIDES, 'OWNER/A');
    assert.ok(!dup.ok && dup.reason === 'invalid' && /already in the repository list/.test(dup.message));
    const board = addRepositoryOverride([], NO_REPOSITORY_OVERRIDES, 'owner/c');
    assert.ok(!board.ok && board.reason === 'invalid' && /set GITHUB_REPOSITORY first/.test(board.message));
  });

  it('remove: drops pause and order entry; the last repository stays; unknown is not_found', () => {
    const removed = removeRepositoryOverride(env, overrides({ paused: ['owner/b'], order: ['owner/b', 'owner/a'] }), 'Owner/B');
    assert.ok(removed.ok && removed.changed);
    assert.deepEqual(removed.ok && removed.overrides, { added: [], removed: ['owner/b'], paused: [], order: ['owner/a'] });
    const addedGone = removeRepositoryOverride(env, overrides({ added: ['owner/c'], order: ['owner/c'] }), 'owner/c');
    assert.deepEqual(addedGone.ok && addedGone.overrides, { added: [], removed: [], paused: [], order: null }, 'an empty order becomes null');
    const last = removeRepositoryOverride(['owner/a'], NO_REPOSITORY_OVERRIDES, 'owner/a');
    assert.ok(!last.ok && last.reason === 'invalid' && /last repository cannot be removed/.test(last.message));
    assert.deepEqual(removeRepositoryOverride(env, NO_REPOSITORY_OVERRIDES, 'owner/x'), { ok: false, reason: 'not_found', message: 'owner/x is not in the repository list' });
  });

  it('pause and resume: changed false when already in the target state; unknown is not_found', () => {
    const paused = pauseRepositoryOverride(env, NO_REPOSITORY_OVERRIDES, 'Owner/A');
    assert.ok(paused.ok && paused.changed);
    assert.deepEqual(paused.ok && paused.overrides.paused, ['owner/a']);
    const again = paused.ok ? pauseRepositoryOverride(env, paused.overrides, 'owner/a') : paused;
    assert.ok(again.ok && !again.changed);
    const resumed = paused.ok ? resumeRepositoryOverride(env, paused.overrides, 'owner/a') : paused;
    assert.ok(resumed.ok && resumed.changed);
    assert.deepEqual(resumed.ok && resumed.overrides.paused, []);
    const idle = resumeRepositoryOverride(env, NO_REPOSITORY_OVERRIDES, 'owner/a');
    assert.ok(idle.ok && !idle.changed);
    assert.equal(pauseRepositoryOverride(env, NO_REPOSITORY_OVERRIDES, 'owner/x').ok, false);
    assert.equal(resumeRepositoryOverride(env, overrides({ removed: ['owner/b'] }), 'owner/b').ok, false, 'a removed repository is not in the list');
  });
});

describe('repository block of the state file (#690)', () => {
  it('reads the four fields tolerantly (old files, invalid entries)', () => {
    assert.deepEqual(repositoryOverridesOf({ version: 1, model_holds: [] }), NO_REPOSITORY_OVERRIDES, 'an old file has no block');
    assert.deepEqual(repositoryOverridesOf({ repository_order: ['owner/b', 'owner/a'] }), overrides({ order: ['owner/b', 'owner/a'] }), 'a #675 file keeps its order');
    assert.deepEqual(
      repositoryOverridesOf({
        repositories_added: ['Owner/C', 7, '', ' owner/c ', 'Owner/D'],
        repositories_removed: 'owner/a',
        repositories_paused: [' OWNER/B ', null],
      }),
      overrides({ added: ['Owner/C', 'Owner/D'], paused: ['owner/b'] }),
    );
  });

  it('writes the fields only when set, with repositories_env beside them; reads them back', () => {
    const dir = tempDir();
    const file = path.join(dir, 'state', 'owner_a+owner_b.json');
    const store = new RuntimeStateStore(file, Logger.silent());
    store.save(emptyState(), env);
    const plain = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of ['repository_order', 'repositories_added', 'repositories_removed', 'repositories_paused', 'repositories_env']) assert.equal(key in plain, false, key);

    const block = overrides({ added: ['Owner/C'], removed: ['owner/b'], paused: ['owner/a'] });
    store.save({ ...emptyState(), repositories: block }, ['Owner/A', 'owner/b', 'owner/a']);
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(json.repositories_added, ['Owner/C']);
    assert.deepEqual(json.repositories_removed, ['owner/b']);
    assert.deepEqual(json.repositories_paused, ['owner/a']);
    assert.deepEqual(json.repositories_env, ['owner/a', 'owner/b']);
    assert.equal('repository_order' in json, false);
    assert.equal(json.version, 1);
    assert.deepEqual(store.load(now).repositories, block);
  });

  it('takes the whole block over from the neighbour file with the biggest overlap, also for one repository', () => {
    const dir = tempDir();
    const state = path.join(dir, 'state');
    fs.mkdirSync(state, { recursive: true });
    const write = (name: string, body: Record<string, unknown>) => fs.writeFileSync(path.join(state, name), JSON.stringify({ version: 1, model_holds: [], ...body }));
    write('owner_a+owner_b.json', { repositories_paused: ['owner/a'], repositories_added: ['owner/c'], repositories_env: ['owner/a', 'owner/b'] });
    write('owner_x.json', { repositories_paused: ['owner/x'], repositories_env: ['owner/x'] });
    write('owner_z.json', { operator_holds: [] });
    const store = new RuntimeStateStore(path.join(state, 'owner_a.json'), Logger.silent());
    const taken = store.repositoryOverrides(store.load(now).repositories, ['owner/a']);
    assert.equal(taken.adopted, true);
    assert.deepEqual(taken.overrides, { added: ['owner/c'], removed: [], paused: ['owner/a'], order: null });
    assert.equal(store.previousRepositoryOverrides([]), null, 'an empty .env list takes nothing over');

    store.save({ ...emptyState(), repositories: taken.overrides }, ['owner/a']);
    assert.equal(store.previousRepositoryOverrides(['owner/a']), null, 'once the own file exists nothing is taken over again');
  });

  it('cleans a taken-over block for the new .env list', () => {
    const previous = overrides({ added: ['owner/b', 'owner/c', 'OWNER/C', 'bad'], removed: ['owner/a', 'owner/gone'], paused: ['owner/gone', 'owner/c'], order: ['owner/c', 'owner/gone'] });
    assert.deepEqual(adoptRepositoryOverrides(['owner/a', 'owner/b'], previous), {
      added: ['owner/c'],
      removed: ['owner/a'],
      paused: ['owner/c'],
      order: ['owner/c', 'owner/b'],
    });
    assert.deepEqual(adoptRepositoryOverrides(['owner/a'], overrides({ removed: ['owner/a'] })).removed, [], 'a removal that would empty the list is dropped');
  });
});

describe('repository list docs (#690)', () => {
  const read = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');

  it('configuration.md describes the new state fields', () => {
    const text = read('docs/configuration.md');
    for (const word of ['repositories_added', 'repositories_removed', 'repositories_paused', 'repositories_env']) assert.ok(text.includes(word), word);
  });

  it('usage.md lists repository_hold, the new fields and the force error', () => {
    const text = read('docs/usage.md');
    for (const word of ['repository_hold', 'customized', 'repository_held']) assert.ok(text.includes(word), word);
    assert.match(text, /`paused`/);
    assert.match(text, /`source`/);
  });

  it('has a changelog entry', () => {
    assert.match(read('CHANGELOG.md'), /Effektive Repository-Liste \(#690\)/);
  });

  it('--dry-run sets the scope before the fetch and prints the order line; the brain gets the effective list', () => {
    const service = read('src/service.ts');
    const dry = service.slice(service.indexOf('export async function dryRun('));
    const scope = dry.indexOf('adapter.setRepositoryScope?.(repositories.scope)');
    const fetch = dry.indexOf('adapter.fetchIssuesByStates(');
    assert.ok(scope > 0 && fetch > scope, 'the scope is set before the first fetch');
    assert.match(dry, /dryRunPlan\([^;]*repositories\.order,\s*repositories\.paused/);
    assert.match(dry, /out\(repositories\.line\)/);
    assert.match(service, /const brainRepositories = orchestrator\.repositoryNames\(\);\s*await prepareBrain\(config\.brain, brainRepositories\.length > 0 \? brainRepositories/);
  });
});
