import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RepositoryOverrides } from '../src/orchestrator/repository-order.ts';

// Independent tests for #690 (effective repository list, pure functions). The module is imported inside each test so
// that a missing export fails that one test and not the whole file.
const mod = () => import('../src/orchestrator/repository-order.ts');

const ENV = ['owner/a', 'owner/b', 'owner/c'];
const none = (): RepositoryOverrides => ({ added: [], removed: [], paused: [], order: null });
const ov = (fields: Partial<RepositoryOverrides>): RepositoryOverrides => ({ ...none(), ...fields });
const names = (list: readonly { name: string }[]) => list.map((entry) => entry.name);
const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

describe('effectiveRepositories (#690)', () => {
  it('is the env list in env order, rank from 1, source env, not paused, without overrides', async () => {
    const { effectiveRepositories, NO_REPOSITORY_OVERRIDES } = await mod();
    assert.deepEqual(effectiveRepositories(ENV, NO_REPOSITORY_OVERRIDES), [
      { name: 'owner/a', rank: 1, paused: false, source: 'env' },
      { name: 'owner/b', rank: 2, paused: false, source: 'env' },
      { name: 'owner/c', rank: 3, paused: false, source: 'env' },
    ]);
  });

  it('NO_REPOSITORY_OVERRIDES is the empty state', async () => {
    const { NO_REPOSITORY_OVERRIDES } = await mod();
    assert.deepEqual(NO_REPOSITORY_OVERRIDES, none());
  });

  it('appends an added repository with source dashboard, keeping its spelling', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(effectiveRepositories(['owner/a'], ov({ added: ['Owner/New'] })), [
      { name: 'owner/a', rank: 1, paused: false, source: 'env' },
      { name: 'Owner/New', rank: 2, paused: false, source: 'dashboard' },
    ]);
  });

  it('does not list an added repository twice when it is already in the env list (any case)', async () => {
    const { effectiveRepositories } = await mod();
    const list = effectiveRepositories(['Owner/A', 'owner/b'], ov({ added: ['owner/a', 'owner/x', 'OWNER/X'] }));
    assert.deepEqual(names(list), ['Owner/A', 'owner/b', 'owner/x']);
    assert.equal(list[0]?.source, 'env');
    assert.equal(list[2]?.source, 'dashboard');
  });

  it('drops a removed env repository and ranks the rest again', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(effectiveRepositories(ENV, ov({ removed: ['owner/b'] })), [
      { name: 'owner/a', rank: 1, paused: false, source: 'env' },
      { name: 'owner/c', rank: 2, paused: false, source: 'env' },
    ]);
  });

  it('matches a removal case-insensitively against the env spelling', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(names(effectiveRepositories(['Owner/A', 'Owner/B'], ov({ removed: ['owner/a'] }))), ['Owner/B']);
  });

  it('ignores a removal of a repository that is not in the env list', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(names(effectiveRepositories(ENV, ov({ removed: ['owner/zzz'] }))), ENV);
  });

  it('a removed repository that is also added is not listed twice and not as removed', async () => {
    const { effectiveRepositories } = await mod();
    const list = effectiveRepositories(['owner/a', 'owner/b'], ov({ removed: ['owner/b'], added: ['owner/b'] }));
    // The base is "env without removed, then added if neither in env nor in removed": owner/b stays out.
    assert.deepEqual(names(list), ['owner/a']);
  });

  it('marks a paused repository (key in paused, case-insensitive) and keeps the others running', async () => {
    const { effectiveRepositories } = await mod();
    const list = effectiveRepositories(['Owner/A', 'owner/b'], ov({ paused: ['owner/a'] }));
    assert.deepEqual(list, [
      { name: 'Owner/A', rank: 1, paused: true, source: 'env' },
      { name: 'owner/b', rank: 2, paused: false, source: 'env' },
    ]);
  });

  it('pauses an added repository too', async () => {
    const { effectiveRepositories } = await mod();
    const list = effectiveRepositories(['owner/a'], ov({ added: ['Owner/New'], paused: ['owner/new'] }));
    assert.deepEqual(list[1], { name: 'Owner/New', rank: 2, paused: true, source: 'dashboard' });
  });

  it('ignores a paused key that is not in the list', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(effectiveRepositories(['owner/a'], ov({ paused: ['owner/other'] })), [
      { name: 'owner/a', rank: 1, paused: false, source: 'env' },
    ]);
  });

  it('follows the stored order for the rank and keeps the env spelling', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(effectiveRepositories(['Owner/A', 'owner/b', 'owner/c'], ov({ order: ['owner/c', 'owner/a', 'owner/b'] })), [
      { name: 'owner/c', rank: 1, paused: false, source: 'env' },
      { name: 'Owner/A', rank: 2, paused: false, source: 'env' },
      { name: 'owner/b', rank: 3, paused: false, source: 'env' },
    ]);
  });

  it('puts a repository missing in the order behind the ordered ones, in base order, and skips unknown order keys', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(names(effectiveRepositories(ENV, ov({ order: ['owner/c', 'owner/gone'] }))), ['owner/c', 'owner/a', 'owner/b']);
  });

  it('combines add, remove, pause and order', async () => {
    const { effectiveRepositories } = await mod();
    const list = effectiveRepositories(
      ENV,
      ov({ added: ['Owner/New'], removed: ['owner/a'], paused: ['owner/c'], order: ['owner/new', 'owner/c', 'owner/b'] }),
    );
    assert.deepEqual(list, [
      { name: 'Owner/New', rank: 1, paused: false, source: 'dashboard' },
      { name: 'owner/c', rank: 2, paused: true, source: 'env' },
      { name: 'owner/b', rank: 3, paused: false, source: 'env' },
    ]);
  });

  it('is the env list again after a reset to the empty state', async () => {
    const { effectiveRepositories, NO_REPOSITORY_OVERRIDES } = await mod();
    const changed = effectiveRepositories(ENV, ov({ removed: ['owner/a'], paused: ['owner/b'], order: ['owner/c', 'owner/b'] }));
    assert.notDeepEqual(names(changed), ENV);
    assert.deepEqual(names(effectiveRepositories(ENV, NO_REPOSITORY_OVERRIDES)), ENV);
  });

  it('is empty with an empty env list, whatever the overrides say', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(effectiveRepositories([], none()), []);
    assert.deepEqual(effectiveRepositories([], ov({ added: ['owner/x'], paused: ['owner/x'], order: ['owner/x'] })), []);
  });

  it('builds the list again without the removals when they would empty it', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(names(effectiveRepositories(['owner/a', 'owner/b'], ov({ removed: ['owner/a', 'owner/b'] }))), ['owner/a', 'owner/b']);
    assert.deepEqual(names(effectiveRepositories(['owner/a'], ov({ removed: ['OWNER/A'] }))), ['owner/a']);
  });

  it('keeps the removals when an added repository stays in the list', async () => {
    const { effectiveRepositories } = await mod();
    assert.deepEqual(names(effectiveRepositories(['owner/a'], ov({ removed: ['owner/a'], added: ['owner/x'] }))), ['owner/x']);
  });

  it('does not change its input', async () => {
    const { effectiveRepositories } = await mod();
    const env = deepFreeze([...ENV]);
    const overrides = deepFreeze(ov({ added: ['owner/x'], removed: ['owner/a'], paused: ['owner/b'], order: ['owner/x', 'owner/c'] }));
    assert.doesNotThrow(() => effectiveRepositories(env, overrides));
  });
});

describe('repositoryBaseNames (#690)', () => {
  it('lists env order, then added, without rank and ignoring the order', async () => {
    const { repositoryBaseNames } = await mod();
    assert.deepEqual(repositoryBaseNames(ENV, ov({ added: ['Owner/New'], order: ['owner/c', 'owner/new'] })), [...ENV, 'Owner/New']);
  });

  it('leaves out removed repositories, but not when that would empty the list', async () => {
    const { repositoryBaseNames } = await mod();
    assert.deepEqual(repositoryBaseNames(ENV, ov({ removed: ['owner/b'] })), ['owner/a', 'owner/c']);
    assert.deepEqual(repositoryBaseNames(['owner/a'], ov({ removed: ['owner/a'] })), ['owner/a']);
  });

  it('is empty with an empty env list', async () => {
    const { repositoryBaseNames } = await mod();
    assert.deepEqual(repositoryBaseNames([], ov({ added: ['owner/x'] })), []);
  });
});

describe('hasRepositoryOverrides (#690)', () => {
  it('is false for the empty state and for an empty env list', async () => {
    const { hasRepositoryOverrides } = await mod();
    assert.equal(hasRepositoryOverrides(ENV, none()), false);
    assert.equal(hasRepositoryOverrides([], ov({ added: ['owner/x'], order: ['owner/x'], paused: ['owner/x'] })), false);
  });

  it('is true with an order', async () => {
    const { hasRepositoryOverrides } = await mod();
    assert.equal(hasRepositoryOverrides(ENV, ov({ order: ['owner/a', 'owner/b', 'owner/c'] })), true);
  });

  it('is true when the base differs from the env list (added or removed)', async () => {
    const { hasRepositoryOverrides } = await mod();
    assert.equal(hasRepositoryOverrides(ENV, ov({ added: ['owner/x'] })), true);
    assert.equal(hasRepositoryOverrides(ENV, ov({ removed: ['owner/a'] })), true);
  });

  it('is false for entries that change nothing (unknown removal, removals that would empty the list)', async () => {
    const { hasRepositoryOverrides } = await mod();
    assert.equal(hasRepositoryOverrides(ENV, ov({ removed: ['owner/zzz'] })), false);
    assert.equal(hasRepositoryOverrides(['owner/a'], ov({ removed: ['owner/a'] })), false);
  });

  it('is true when a listed repository is paused, false when the paused key is not listed', async () => {
    const { hasRepositoryOverrides } = await mod();
    assert.equal(hasRepositoryOverrides(ENV, ov({ paused: ['OWNER/B'] })), true);
    assert.equal(hasRepositoryOverrides(ENV, ov({ paused: ['owner/zzz'] })), false);
  });
});

describe('adoptRepositoryOverrides (#690)', () => {
  it('keeps only removals of env repositories, valid added names outside env without duplicates, and paused keys of the list', async () => {
    const { adoptRepositoryOverrides } = await mod();
    const adopted = adoptRepositoryOverrides(
      ['Owner/A', 'owner/b', 'owner/c'],
      ov({
        added: ['Owner/New', 'owner/new', 'owner/a', 'nope', 'owner/'],
        removed: ['owner/b', 'owner/zzz'],
        paused: ['owner/new', 'owner/b', 'owner/a', 'owner/zzz'],
      }),
    );
    assert.deepEqual(adopted.added, ['Owner/New']);
    assert.deepEqual(adopted.removed, ['owner/b']);
    assert.deepEqual(adopted.paused, ['owner/new', 'owner/a']);
    assert.equal(adopted.order, null);
  });

  it('turns an order into the effective names in rank order, lowercase', async () => {
    const { adoptRepositoryOverrides } = await mod();
    const adopted = adoptRepositoryOverrides(
      ['Owner/A', 'owner/b'],
      ov({ added: ['Owner/C'], order: ['owner/c', 'owner/gone', 'owner/b'] }),
    );
    assert.deepEqual(adopted.order, ['owner/c', 'owner/b', 'owner/a']);
  });

  it('adopts nothing for an empty previous state', async () => {
    const { adoptRepositoryOverrides } = await mod();
    assert.deepEqual(adoptRepositoryOverrides(ENV, none()), none());
  });

  it('does not change its input', async () => {
    const { adoptRepositoryOverrides } = await mod();
    const previous = deepFreeze(ov({ added: ['Owner/X'], removed: ['owner/a'], paused: ['owner/x'], order: ['owner/x'] }));
    assert.doesNotThrow(() => adoptRepositoryOverrides(deepFreeze([...ENV]), previous));
  });
});

describe('addRepositoryOverride (#690)', () => {
  it('adds a new repository to added, keeping its spelling', async () => {
    const { addRepositoryOverride } = await mod();
    const result = addRepositoryOverride(['owner/a'], none(), 'Owner/New');
    assert.ok(result.ok);
    assert.equal(result.changed, true);
    assert.deepEqual(result.overrides.added, ['Owner/New']);
    assert.equal(result.overrides.order, null);
  });

  it('appends the key to an existing order (new repository last)', async () => {
    const { addRepositoryOverride } = await mod();
    const result = addRepositoryOverride(['owner/a', 'owner/b'], ov({ order: ['owner/b', 'owner/a'] }), 'Owner/New');
    assert.ok(result.ok);
    assert.deepEqual(result.overrides.order, ['owner/b', 'owner/a', 'owner/new']);
  });

  it('re-adding a removed env repository takes it out of removed instead of adding it', async () => {
    const { addRepositoryOverride } = await mod();
    const result = addRepositoryOverride(ENV, ov({ removed: ['owner/b'] }), 'OWNER/B');
    assert.ok(result.ok);
    assert.equal(result.changed, true);
    assert.deepEqual(result.overrides.removed, []);
    assert.deepEqual(result.overrides.added, []);
  });

  it('rejects names that are not owner/name as invalid', async () => {
    const { addRepositoryOverride } = await mod();
    for (const name of ['nope', '', 'owner/', '/name', '   ']) {
      const result = addRepositoryOverride(ENV, none(), name);
      assert.equal(result.ok, false, `name ${JSON.stringify(name)}`);
      if (!result.ok) assert.equal(result.reason, 'invalid', `name ${JSON.stringify(name)}`);
    }
  });

  it('rejects any add with an empty env list as invalid and says the instance serves every repository', async () => {
    const { addRepositoryOverride } = await mod();
    const result = addRepositoryOverride([], none(), 'owner/x');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, 'invalid');
      assert.match(result.message, /every repository|GITHUB_REPOSITORY/i);
    }
  });

  it('rejects a repository already in the effective list (any case, env or added) as invalid', async () => {
    const { addRepositoryOverride } = await mod();
    const env = addRepositoryOverride(['Owner/A', 'owner/b'], none(), 'owner/a');
    assert.equal(env.ok, false);
    if (!env.ok) assert.equal(env.reason, 'invalid');
    const added = addRepositoryOverride(['owner/a'], ov({ added: ['Owner/New'] }), 'OWNER/NEW');
    assert.equal(added.ok, false);
    if (!added.ok) assert.equal(added.reason, 'invalid');
  });

  it('does not change its input', async () => {
    const { addRepositoryOverride } = await mod();
    const input = deepFreeze(ov({ removed: ['owner/b'], order: ['owner/a'] }));
    assert.doesNotThrow(() => addRepositoryOverride(deepFreeze([...ENV]), input, 'owner/new'));
    assert.doesNotThrow(() => addRepositoryOverride(deepFreeze([...ENV]), input, 'owner/b'));
  });
});

describe('removeRepositoryOverride (#690)', () => {
  it('puts an env repository into removed (lowercase key) and drops its pause and order entry', async () => {
    const { removeRepositoryOverride } = await mod();
    const result = removeRepositoryOverride(['Owner/A', 'owner/b', 'owner/c'], ov({ paused: ['owner/a', 'owner/c'], order: ['owner/c', 'owner/a', 'owner/b'] }), 'OWNER/A');
    assert.ok(result.ok);
    assert.equal(result.changed, true);
    assert.deepEqual(result.overrides.removed, ['owner/a']);
    assert.deepEqual(result.overrides.paused, ['owner/c']);
    assert.deepEqual(result.overrides.order, ['owner/c', 'owner/b']);
  });

  it('takes an added repository out of added without a removal entry', async () => {
    const { removeRepositoryOverride } = await mod();
    const result = removeRepositoryOverride(['owner/a'], ov({ added: ['Owner/New'], paused: ['owner/new'], order: ['owner/a', 'owner/new'] }), 'owner/new');
    assert.ok(result.ok);
    assert.deepEqual(result.overrides.added, []);
    assert.deepEqual(result.overrides.removed, []);
    assert.deepEqual(result.overrides.paused, []);
    assert.deepEqual(result.overrides.order, ['owner/a']);
  });

  it('turns an order that becomes empty into null', async () => {
    const { removeRepositoryOverride } = await mod();
    const result = removeRepositoryOverride(['owner/a', 'owner/b'], ov({ order: ['owner/b'] }), 'owner/b');
    assert.ok(result.ok);
    assert.equal(result.overrides.order, null);
  });

  it('answers not_found for a repository outside the list (also an already removed one)', async () => {
    const { removeRepositoryOverride } = await mod();
    const unknown = removeRepositoryOverride(ENV, none(), 'owner/zzz');
    assert.equal(unknown.ok, false);
    if (!unknown.ok) assert.equal(unknown.reason, 'not_found');
    const gone = removeRepositoryOverride(ENV, ov({ removed: ['owner/b'] }), 'owner/b');
    assert.equal(gone.ok, false);
    if (!gone.ok) assert.equal(gone.reason, 'not_found');
  });

  it('answers not_found for an empty env list', async () => {
    const { removeRepositoryOverride } = await mod();
    const result = removeRepositoryOverride([], none(), 'owner/a');
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, 'not_found');
  });

  it('cannot remove the last repository: invalid, message names the last repository and the reset', async () => {
    const { removeRepositoryOverride } = await mod();
    const single = removeRepositoryOverride(['owner/a'], none(), 'owner/a');
    assert.equal(single.ok, false);
    if (!single.ok) {
      assert.equal(single.reason, 'invalid');
      assert.match(single.message, /last repository/i);
      assert.match(single.message, /reset/i);
    }
    // Two env repositories, one already removed: the remaining one is the last one.
    const left = removeRepositoryOverride(['owner/a', 'owner/b'], ov({ removed: ['owner/b'] }), 'owner/a');
    assert.equal(left.ok, false);
    if (!left.ok) assert.equal(left.reason, 'invalid');
    // An added repository counts: removing the only env repository is fine while the added one remains.
    const withAdded = removeRepositoryOverride(['owner/a'], ov({ added: ['owner/x'] }), 'owner/a');
    assert.ok(withAdded.ok);
    assert.deepEqual(withAdded.overrides.removed, ['owner/a']);
    // ... and the added one is the last one afterwards.
    const lastAdded = removeRepositoryOverride(['owner/a'], withAdded.overrides, 'owner/x');
    assert.equal(lastAdded.ok, false);
    if (!lastAdded.ok) assert.equal(lastAdded.reason, 'invalid');
  });

  it('does not change its input', async () => {
    const { removeRepositoryOverride } = await mod();
    const input = deepFreeze(ov({ added: ['Owner/X'], paused: ['owner/a'], order: ['owner/a', 'owner/b'] }));
    assert.doesNotThrow(() => removeRepositoryOverride(deepFreeze([...ENV]), input, 'owner/a'));
    assert.doesNotThrow(() => removeRepositoryOverride(deepFreeze([...ENV]), input, 'owner/x'));
  });
});

describe('pauseRepositoryOverride and resumeRepositoryOverride (#690)', () => {
  it('pause adds the lowercase key and reports changed', async () => {
    const { pauseRepositoryOverride } = await mod();
    const result = pauseRepositoryOverride(['Owner/A', 'owner/b'], none(), 'OWNER/A');
    assert.ok(result.ok);
    assert.equal(result.changed, true);
    assert.deepEqual(result.overrides.paused, ['owner/a']);
  });

  it('pause of an already paused repository is ok with changed false and the same list', async () => {
    const { pauseRepositoryOverride } = await mod();
    const result = pauseRepositoryOverride(ENV, ov({ paused: ['owner/a'] }), 'owner/A');
    assert.ok(result.ok);
    assert.equal(result.changed, false);
    assert.deepEqual(result.overrides.paused, ['owner/a']);
  });

  it('pause answers not_found outside the list (unknown, removed, empty env list)', async () => {
    const { pauseRepositoryOverride } = await mod();
    for (const [env, overrides, name] of [
      [ENV, none(), 'owner/zzz'],
      [ENV, ov({ removed: ['owner/b'] }), 'owner/b'],
      [[], none(), 'owner/a'],
    ] as const) {
      const result = pauseRepositoryOverride(env, overrides, name);
      assert.equal(result.ok, false, name);
      if (!result.ok) assert.equal(result.reason, 'not_found', name);
    }
  });

  it('pause works on an added repository', async () => {
    const { pauseRepositoryOverride } = await mod();
    const result = pauseRepositoryOverride(['owner/a'], ov({ added: ['Owner/New'] }), 'owner/new');
    assert.ok(result.ok);
    assert.deepEqual(result.overrides.paused, ['owner/new']);
  });

  it('pausing every repository is allowed', async () => {
    const { pauseRepositoryOverride } = await mod();
    const result = pauseRepositoryOverride(['owner/a'], none(), 'owner/a');
    assert.ok(result.ok);
    assert.equal(result.changed, true);
  });

  it('resume removes the key and reports changed', async () => {
    const { resumeRepositoryOverride } = await mod();
    const result = resumeRepositoryOverride(ENV, ov({ paused: ['owner/a', 'owner/b'] }), 'OWNER/A');
    assert.ok(result.ok);
    assert.equal(result.changed, true);
    assert.deepEqual(result.overrides.paused, ['owner/b']);
  });

  it('resume of a repository that is not paused is ok with changed false', async () => {
    const { resumeRepositoryOverride } = await mod();
    const result = resumeRepositoryOverride(ENV, none(), 'owner/a');
    assert.ok(result.ok);
    assert.equal(result.changed, false);
    assert.deepEqual(result.overrides.paused, []);
  });

  it('resume answers not_found outside the list (unknown, removed, empty env list)', async () => {
    const { resumeRepositoryOverride } = await mod();
    for (const [env, overrides, name] of [
      [ENV, none(), 'owner/zzz'],
      [ENV, ov({ removed: ['owner/b'], paused: ['owner/b'] }), 'owner/b'],
      [[], none(), 'owner/a'],
    ] as const) {
      const result = resumeRepositoryOverride(env, overrides, name);
      assert.equal(result.ok, false, name);
      if (!result.ok) assert.equal(result.reason, 'not_found', name);
    }
  });

  it('do not change their input', async () => {
    const { pauseRepositoryOverride, resumeRepositoryOverride } = await mod();
    const input = deepFreeze(ov({ paused: ['owner/a'], order: ['owner/a', 'owner/b'] }));
    assert.doesNotThrow(() => pauseRepositoryOverride(deepFreeze([...ENV]), input, 'owner/b'));
    assert.doesNotThrow(() => resumeRepositoryOverride(deepFreeze([...ENV]), input, 'owner/a'));
  });
});

describe('repositoryOrderJson (#690)', () => {
  it('without overrides: source env, customized false, every repository with rank, paused and source', async () => {
    const { repositoryOrderJson, NO_REPOSITORY_OVERRIDES } = await mod();
    assert.deepEqual(repositoryOrderJson(['owner/a', 'owner/b'], NO_REPOSITORY_OVERRIDES), {
      source: 'env',
      customized: false,
      repositories: [
        { name: 'owner/a', rank: 1, paused: false, source: 'env' },
        { name: 'owner/b', rank: 2, paused: false, source: 'env' },
      ],
    });
  });

  it('with an order: source dashboard, customized true', async () => {
    const { repositoryOrderJson } = await mod();
    const json = repositoryOrderJson(['owner/a', 'owner/b'], ov({ order: ['owner/b', 'owner/a'] }));
    assert.equal(json.source, 'dashboard');
    assert.equal(json.customized, true);
    assert.deepEqual(names(json.repositories), ['owner/b', 'owner/a']);
  });

  it('an added repository without an order is customized, but the top-level source stays env', async () => {
    const { repositoryOrderJson } = await mod();
    const json = repositoryOrderJson(['owner/a'], ov({ added: ['Owner/New'] }));
    assert.equal(json.source, 'env');
    assert.equal(json.customized, true);
    assert.deepEqual(json.repositories[1], { name: 'Owner/New', rank: 2, paused: false, source: 'dashboard' });
  });

  it('a paused repository is customized and marked paused', async () => {
    const { repositoryOrderJson } = await mod();
    const json = repositoryOrderJson(['owner/a', 'owner/b'], ov({ paused: ['owner/b'] }));
    assert.equal(json.source, 'env');
    assert.equal(json.customized, true);
    assert.deepEqual(json.repositories.map((entry) => entry.paused), [false, true]);
  });

  it('with an empty env list: source env, nothing customized, no repositories', async () => {
    const { repositoryOrderJson } = await mod();
    assert.deepEqual(repositoryOrderJson([], ov({ added: ['owner/x'], order: ['owner/x'] })), { source: 'env', customized: false, repositories: [] });
  });

  it('adds open_issues only with a count map (0 when missing, case-insensitive)', async () => {
    const { repositoryOrderJson } = await mod();
    const plain = repositoryOrderJson(['Owner/A', 'owner/b'], none());
    assert.equal('open_issues' in plain.repositories[0]!, false);
    const counted = repositoryOrderJson(['Owner/A', 'owner/b'], none(), new Map([['owner/a', 3]]));
    assert.deepEqual(counted.repositories.map((entry) => entry.open_issues), [3, 0]);
  });
});

describe('repositoryOverridesOf (#690)', () => {
  it('reads a complete state object', async () => {
    const { repositoryOverridesOf } = await mod();
    assert.deepEqual(
      repositoryOverridesOf({
        repository_order: ['Owner/B', 'owner/a'],
        repositories_added: ['Owner/New'],
        repositories_removed: ['owner/c'],
        repositories_paused: ['owner/a'],
      }),
      { added: ['Owner/New'], removed: ['owner/c'], paused: ['owner/a'], order: ['owner/b', 'owner/a'] },
    );
  });

  it('is the empty state for an old object, undefined, null or junk', async () => {
    const { repositoryOverridesOf } = await mod();
    assert.deepEqual(repositoryOverridesOf({ version: 1, model_holds: [] }), none());
    assert.deepEqual(repositoryOverridesOf(undefined), none());
    assert.deepEqual(repositoryOverridesOf(null), none());
    assert.deepEqual(repositoryOverridesOf('text'), none());
    assert.deepEqual(repositoryOverridesOf({ repositories_added: 'owner/a', repositories_paused: { a: 1 } }), none());
  });

  it('an object with only repository_order behaves as after #675', async () => {
    const { repositoryOverridesOf } = await mod();
    assert.deepEqual(repositoryOverridesOf({ repository_order: ['owner/b', 'owner/a'] }), { ...none(), order: ['owner/b', 'owner/a'] });
  });

  it('keeps only non-empty strings, trimmed and deduplicated', async () => {
    const { repositoryOverridesOf } = await mod();
    const overrides = repositoryOverridesOf({
      repositories_added: [' Owner/X ', 'Owner/X', '', '   ', 5, null, 'owner/y'],
      repositories_removed: ['owner/a', 'owner/a', 7],
      repositories_paused: [undefined, ' owner/b'],
    });
    assert.deepEqual(overrides.added, ['Owner/X', 'owner/y']);
    assert.deepEqual(overrides.removed, ['owner/a']);
    assert.deepEqual(overrides.paused, ['owner/b']);
  });
});
