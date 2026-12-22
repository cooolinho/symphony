import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { effectiveRepositories, isAddableRepositoryName, NO_REPOSITORY_OVERRIDES, parseAddRepositoryBody, repositoryListChanges } from '../src/orchestrator/repository-order.ts';

// #692: the pure helpers of the repository actions.

describe('repository action helpers (#692)', () => {
  it('parseAddRepositoryBody takes exactly the field name', () => {
    assert.deepEqual(parseAddRepositoryBody({ name: 'owner/a' }), { ok: true, name: 'owner/a' });
    assert.equal(parseAddRepositoryBody(null).ok, false);
    assert.equal(parseAddRepositoryBody([]).ok, false);
    assert.equal(parseAddRepositoryBody('owner/a').ok, false);
    assert.deepEqual(parseAddRepositoryBody({}), { ok: false, message: 'set name: the repository to add (owner/name)' });
    assert.deepEqual(parseAddRepositoryBody({ name: 1 }), { ok: false, message: 'name must be a repository name (owner/name)' });
    assert.deepEqual(parseAddRepositoryBody({ name: 'owner/a', order: [] }), { ok: false, message: 'unknown field order; use name' });
  });

  it('isAddableRepositoryName refuses everything but owner/name', () => {
    for (const name of ['owner/a', ' Owner/Repo.js ', 'o-1/r_2']) assert.equal(isAddableRepositoryName(name), true, name);
    for (const name of ['', 'owner', 'owner/', '/a', 'a/b/c', 'owner/..', 'owner/.', 'ow ner/a', 'owner/a?x', '../a']) assert.equal(isAddableRepositoryName(name), false, name);
  });

  it('repositoryListChanges names added, removed, paused and resumed repositories case-insensitively', () => {
    const env = ['owner/a', 'owner/b'];
    const before = effectiveRepositories(env, { ...NO_REPOSITORY_OVERRIDES, paused: ['owner/a'] });
    const after = effectiveRepositories(env, { ...NO_REPOSITORY_OVERRIDES, added: ['owner/c'], removed: ['OWNER/B'] });
    assert.deepEqual(repositoryListChanges(before, after), { added: ['owner/c'], removed: ['owner/b'], paused: [], resumed: ['owner/a'] });
    assert.deepEqual(repositoryListChanges(after, after), { added: [], removed: [], paused: [], resumed: [] });
  });
});
