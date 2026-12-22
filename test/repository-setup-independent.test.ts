import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { GithubRestClient, GithubRestError } from '../src/repo-init/github-rest.ts';
import { STANDARD_LABELS } from '../src/repo-init/labels.ts';
import { checkRepositorySetup, createMissingLabels } from '../src/tracker/github-project/repository-setup.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import { TrackerError } from '../src/tracker/types.ts';

const RIGHTS = { pull: true, triage: true, push: true, maintain: false, admin: false };

function stubGithub(options: {
  repository?: Partial<Awaited<ReturnType<GithubRestClient['getRepository']>>> | Error;
  labels?: ReadonlyArray<{ name: string; color?: string; description?: string | null }>;
}) {
  return {
    async getRepository() {
      if (options.repository instanceof Error) throw options.repository;
      return { fullName: 'o/r', archived: false, hasIssues: true, permissions: RIGHTS, ...options.repository };
    },
    async listLabels() {
      return (options.labels ?? []).map((l) => ({ name: l.name, color: l.color ?? 'ffffff', description: l.description ?? null, archived_at: null }));
    },
  };
}

const board = async () => ({ title: 'B', url: null });

describe('repository setup check (independent)', () => {
  it('archived repository with write rights: no access, labels not listed', async () => {
    const check = await checkRepositorySetup({ github: stubGithub({ repository: { archived: true } }), board, repositoryOnBoard: async () => true }, 'o/r');
    assert.equal(check.access.ok, false);
    assert.equal(check.access.reason, 'archived');
    assert.match(check.access.message, /archived/);
    assert.equal(check.labels, null);
    assert.ok(!check.hints.includes('labels_missing'));
  });

  it('issues turned off: no access with a message naming issues', async () => {
    const check = await checkRepositorySetup({ github: stubGithub({ repository: { hasIssues: false } }), board, repositoryOnBoard: async () => true }, 'o/r');
    assert.equal(check.access.ok, false);
    assert.equal(check.access.reason, 'issues_disabled');
    assert.match(check.access.message, /issues/i);
    assert.equal(check.labels, null);
  });

  it('missing permissions field counts as read only; triage-only is read only', async () => {
    for (const permissions of [null, { pull: true, triage: true, push: false, maintain: false, admin: false }]) {
      const check = await checkRepositorySetup({ github: stubGithub({ repository: { permissions } }), board, repositoryOnBoard: async () => true }, 'o/r');
      assert.equal(check.access.ok, false);
      assert.equal(check.access.reason, 'read_only');
      assert.match(check.access.message, /write access/);
      assert.match(check.access.message, /o\/r/);
    }
  });

  it('missing access carries the not-found message and no labels, board still reported', async () => {
    const check = await checkRepositorySetup({ github: stubGithub({ repository: new GithubRestError('x', 404) }), board, repositoryOnBoard: async () => false }, 'o/missing');
    assert.equal(check.repository, 'o/missing');
    assert.equal(check.access.ok, false);
    assert.equal(check.access.reason, 'not_found');
    assert.ok(check.access.message.length > 10);
    assert.equal(check.labels, null);
    assert.equal(check.board.reachable, true);
  });

  it('every error that is not a plain 404/401/403 is thrown', async () => {
    const errors = [
      new GithubRestError('net', null),
      new GithubRestError('500', 500),
      new GithubRestError('502', 502),
      new GithubRestError('429', 429, { rateLimited: true }),
      new GithubRestError('403 limit', 403, { rateLimited: true }),
      new TypeError('boom'),
    ];
    for (const error of errors) {
      await assert.rejects(checkRepositorySetup({ github: stubGithub({ repository: error }), board, repositoryOnBoard: async () => true }, 'o/r'), (e) => e === error);
    }
  });

  it('reports exactly the missing standard labels and keeps order of STANDARD_LABELS', async () => {
    const present = STANDARD_LABELS.filter((_, i) => i % 2 === 0);
    const expected = STANDARD_LABELS.filter((_, i) => i % 2 === 1).map((l) => l.name);
    const check = await checkRepositorySetup(
      { github: stubGithub({ labels: [...present.map((l) => ({ name: l.name, color: '000000', description: 'other' })), { name: 'unrelated' }] }), board, repositoryOnBoard: async () => true },
      'o/r',
    );
    assert.deepEqual(check.labels, { missing: expected });
    assert.deepEqual(check.hints, ['labels_missing']);
  });

  it('board hints: empty -> board_empty, unknown -> none, error -> board_unreachable', async () => {
    const github = stubGithub({ labels: STANDARD_LABELS });
    const empty = await checkRepositorySetup({ github, board, repositoryOnBoard: async () => false }, 'o/r');
    assert.deepEqual(empty.hints, ['board_empty']);
    assert.equal(empty.access.ok, true);
    const unknown = await checkRepositorySetup({ github, board, repositoryOnBoard: async () => null }, 'o/r');
    assert.deepEqual(unknown.hints, []);
    assert.equal(unknown.board.has_issues, null);
    const broken = await checkRepositorySetup({ github, board: async () => { throw new Error('graphql down'); }, repositoryOnBoard: async () => true }, 'o/r');
    assert.equal(broken.board.reachable, false);
    assert.ok(broken.hints.includes('board_unreachable'));
    assert.equal(broken.access.ok, true);
    const probeFails = await checkRepositorySetup({ github, board, repositoryOnBoard: async () => { throw new Error('x'); } }, 'o/r');
    assert.ok(probeFails.hints.includes('board_unreachable'));
  });

  it('checked_at is an ISO timestamp', async () => {
    const check = await checkRepositorySetup({ github: stubGithub({}), board, repositoryOnBoard: async () => true }, 'o/r');
    assert.equal(new Date(check.checked_at).toISOString(), check.checked_at);
  });
});

describe('createMissingLabels through the REST client (independent)', () => {
  function rest(existing: string[], reply: (name: string) => Response | undefined = () => undefined) {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const fetchStub = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      calls.push({ method, url: String(url), body });
      if (method === 'GET' && String(url).includes('/labels?')) {
        return new Response(JSON.stringify(existing.map((name) => ({ name, color: '123456', description: 'custom' }))));
      }
      if (method === 'GET') {
        const name = decodeURIComponent(String(url).split('/labels/')[1] ?? '');
        return existing.includes(name) ? new Response(JSON.stringify({ name, color: '123456', description: 'custom' })) : new Response('{}', { status: 404 });
      }
      if (method === 'POST') return reply(String(body?.name)) ?? new Response('{}', { status: 201 });
      return new Response('{}', { status: 500 });
    }) as unknown as typeof fetch;
    return { calls, client: new GithubRestClient({ token: 't', baseUrl: 'https://api.test', fetch: fetchStub }) };
  }

  it('posts only the missing labels with name, color and description; never PATCH/PUT/DELETE', async () => {
    const existing = STANDARD_LABELS.slice(0, 3).map((l) => l.name);
    const { calls, client } = rest(existing);
    const result = await createMissingLabels(client, 'o/r');
    const missing = STANDARD_LABELS.slice(3);
    assert.deepEqual(result.created, missing.map((l) => l.name));
    assert.deepEqual(result.failures, []);
    const posts = calls.filter((c) => c.method === 'POST');
    assert.equal(posts.length, missing.length);
    for (const [i, label] of missing.entries()) {
      assert.equal(posts[i]?.url, 'https://api.test/repos/o/r/labels');
      assert.equal(posts[i]?.body?.name, label.name);
      assert.equal(posts[i]?.body?.color, label.color);
      assert.equal(posts[i]?.body?.description, label.description);
    }
    assert.deepEqual(calls.filter((c) => !['GET', 'POST'].includes(c.method)), []);
  });

  it('all labels present: no POST at all, empty result', async () => {
    const { calls, client } = rest(STANDARD_LABELS.map((l) => l.name));
    assert.deepEqual(await createMissingLabels(client, 'o/r'), { created: [], failures: [] });
    assert.equal(calls.filter((c) => c.method !== 'GET').length, 0);
  });

  it('422 for a label that exists now is neither created nor failed; other errors are failures and the rest goes on', async () => {
    const [first, second, third] = STANDARD_LABELS.map((l) => l.name);
    const result = await createMissingLabels(rest0(first as string, second as string), 'o/r');
    assert.ok(!result.created.includes(first as string));
    assert.ok(!result.created.includes(second as string));
    assert.ok(result.created.includes(third as string));
    assert.equal(result.created.length, STANDARD_LABELS.length - 2);
    assert.equal(result.failures.length, 1);
    assert.ok(result.failures[0]?.includes(second as string));
  });

  function rest0(duplicate: string, broken: string): GithubRestClient {
    const fetchStub = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && String(url).includes('/labels?')) return new Response('[]');
      if (method === 'GET') return new Response(JSON.stringify({ name: duplicate, color: 'aaaaaa', description: null }));
      const name = String((JSON.parse(String(init?.body)) as { name: string }).name);
      if (name === duplicate) return new Response('{"message":"Validation Failed"}', { status: 422 });
      if (name === broken) return new Response('{"message":"oops"}', { status: 500 });
      return new Response('{}', { status: 201 });
    }) as unknown as typeof fetch;
    return new GithubRestClient({ token: 't', baseUrl: 'https://api.test', fetch: fetchStub });
  }

  it('a failing listLabels is thrown', async () => {
    const fetchStub = (async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    const client = new GithubRestClient({ token: 't', baseUrl: 'https://api.test', fetch: fetchStub });
    await assert.rejects(createMissingLabels(client, 'o/r'), GithubRestError);
  });
});

describe('GithubRestError.rateLimited (independent)', () => {
  const statuses: Array<[number, Record<string, string>, boolean]> = [
    [429, {}, true],
    [403, { 'x-ratelimit-remaining': '0' }, true],
    [403, { 'x-ratelimit-remaining': '12' }, false],
    [403, {}, false],
    [401, {}, false],
    [404, {}, false],
    [422, {}, false],
    [500, {}, false],
    [503, { 'x-ratelimit-remaining': '0' }, false],
  ];
  for (const [status, headers, expected] of statuses) {
    it(`HTTP ${status} ${JSON.stringify(headers)} -> ${expected}`, async () => {
      const client = new GithubRestClient({ token: 't', baseUrl: 'https://api.test', fetch: (async () => new Response('{}', { status, headers })) as unknown as typeof fetch });
      await assert.rejects(client.getRepository('o/r'), (e) => e instanceof GithubRestError && e.status === status && e.rateLimited === expected);
    });
  }

  it('can be constructed without the flag (false)', () => {
    assert.equal(new GithubRestError('x', 500).rateLimited, false);
    assert.equal(new GithubRestError('x', null).rateLimited, false);
  });
});

describe('adapter wiring (independent)', () => {
  function adapterWith(fetchStub: typeof fetch) {
    return githubProjectFactory.create({
      provider: { owner: 'acme', project_number: 1, token: 'tok-SECRET-123', request_retries: 0, repositories: ['acme/app'] },
      activeStates: ['Todo'],
      terminalStates: ['Done'],
      env: {},
      logger: Logger.silent(),
      fetch: fetchStub,
    });
  }

  it('invalid names throw TrackerError without a request and without the token in the message', async () => {
    let requests = 0;
    const tracker = adapterWith((async () => {
      requests++;
      return new Response('{}');
    }) as unknown as typeof fetch);
    for (const name of ['', 'justname', 'a/b/c', 'a b/c', '/x', 'x/', '../etc']) {
      for (const call of [tracker.checkRepository?.bind(tracker), tracker.createStandardLabels?.bind(tracker)]) {
        assert.ok(call);
        await assert.rejects(call(name) as Promise<unknown>, (e) => e instanceof TrackerError && !String((e as Error).message).includes('tok-SECRET-123'));
      }
    }
    assert.equal(requests, 0);
  });

  it('board GraphQL failure becomes board_unreachable, not an exception', async () => {
    const tracker = adapterWith((async (url: string) => {
      if (String(url).includes('/labels')) return new Response('[]');
      if (String(url).includes('/repos/')) {
        return new Response(JSON.stringify({ full_name: 'acme/new', permissions: RIGHTS }));
      }
      return new Response('{"errors":[{"message":"nope"}]}', { status: 200 });
    }) as unknown as typeof fetch);
    const check = await tracker.checkRepository?.('acme/new');
    assert.equal(check?.board.reachable, false);
    assert.ok(check?.hints.includes('board_unreachable'));
    assert.equal(check?.access.ok, true);
  });
});

describe('no callers outside the adapter (independent)', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const path = join(dir, entry);
      return statSync(path).isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
    });
  }

  // Since #692 the orchestrator calls them for the repository actions; server and dashboard still go through it.
  it('server and dashboard do not call the new methods', () => {
    const offenders = sources('src').filter((file) => {
      if (file.includes('tracker/github-project/') || file.endsWith('tracker/types.ts') || file.endsWith('orchestrator/orchestrator.ts')) return false;
      // The orchestrator's own action of the same name (`orchestrator.checkRepository`) is the way in.
      const text = readFileSync(file, 'utf8').replaceAll('orchestrator.checkRepository(', '');
      return /\b(checkRepository|createStandardLabels|checkRepositorySetup|createMissingLabels)\b/.test(text);
    });
    assert.deepEqual(offenders, []);
  });
});
