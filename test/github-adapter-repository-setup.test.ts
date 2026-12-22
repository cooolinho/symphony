import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { STANDARD_LABELS } from '../src/repo-init/labels.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import { TrackerError, type TrackerAdapter } from '../src/tracker/types.ts';

type Json = Record<string, unknown>;

interface Fake {
  fetch: typeof fetch;
  graphql: string[];
  rest: Array<{ method: string; url: string; authorization: string | null; body: unknown }>;
  itemPages: number;
}

/** Fake GitHub: `boardRepos` lists the repository of each board page's issue; `endless` pages forever. */
function fake(options: { boardRepos?: string[][]; endless?: boolean; restStatus?: number; repo?: Json } = {}): Fake {
  const state: Fake = { graphql: [], rest: [], itemPages: 0, fetch: undefined as unknown as typeof fetch };
  const pages = options.boardRepos ?? [[]];
  state.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).includes('/repos/')) {
      const headers = init?.headers as Record<string, string>;
      state.rest.push({ method: init?.method ?? 'GET', url: String(url), authorization: headers.authorization ?? null, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (options.restStatus !== undefined) return new Response('{"message":"x"}', { status: options.restStatus });
      if (String(url).endsWith('/labels?per_page=100')) return new Response('[]');
      if (init?.method === 'POST') return new Response('{}', { status: 201 });
      return new Response(JSON.stringify({ full_name: 'Acme/New', permissions: { pull: true, push: true }, ...options.repo }));
    }
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Json };
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'unknown';
    state.graphql.push(op);
    if (op === 'SymphonyProjectMeta') {
      return new Response(
        JSON.stringify({
          data: {
            repositoryOwner: {
              __typename: 'User',
              projectV2: {
                id: 'PVT_1',
                title: 'Board',
                url: 'https://github.com/users/acme/projects/1',
                closed: false,
                statusField: { __typename: 'ProjectV2SingleSelectField', id: 'F', name: 'Status', options: [{ id: 'o1', name: 'Todo' }, { id: 'o4', name: 'Done' }] },
              },
            },
          },
        }),
      );
    }
    assert.equal(op, 'SymphonyProjectItems');
    const index = state.itemPages++;
    const hasNextPage = options.endless === true || index + 1 < pages.length;
    const nodes = (options.endless === true ? [['x/y']] : pages)[options.endless === true ? 0 : index]?.map((repo, i) => ({
      id: `PVTI_${index}_${i}`,
      isArchived: false,
      updatedAt: '2026-09-02T09:00:00Z',
      status: null,
      content: { __typename: 'Issue', updatedAt: '2026-09-02T09:00:00Z', repository: { nameWithOwner: repo } },
    }));
    void variables;
    return new Response(JSON.stringify({ data: { node: { items: { pageInfo: { hasNextPage, endCursor: hasNextPage ? `c${index}` : null }, nodes } } } }));
  }) as typeof fetch;
  return state;
}

function adapter(github: Fake): TrackerAdapter {
  return githubProjectFactory.create({
    provider: { owner: 'acme', project_number: 1, token: 'secret-token', request_retries: 0, repositories: ['acme/app'] },
    activeStates: ['Todo'],
    terminalStates: ['Done'],
    env: {},
    logger: Logger.silent(),
    fetch: github.fetch,
  });
}

describe('github_project repository setup', () => {
  it('rejects an invalid repository name without a request', async () => {
    const github = fake();
    const tracker = adapter(github);
    for (const name of ['nope', 'a/b/c', '']) {
      await assert.rejects(tracker.checkRepository?.(name) as Promise<unknown>, (e) => e instanceof TrackerError && e.category === 'invalid_argument' && !e.message.includes('secret-token'));
      await assert.rejects(tracker.createStandardLabels?.(name) as Promise<unknown>, (e) => e instanceof TrackerError && e.category === 'invalid_argument');
    }
    assert.equal(github.rest.length + github.graphql.length, 0);
  });

  it('finds the repository on the board case-insensitively and stops at the first hit', async () => {
    const github = fake({ boardRepos: [['other/x', 'Acme/New'], ['never/read']] });
    const check = await adapter(github).checkRepository?.('acme/new');
    assert.equal(check?.board.has_issues, true);
    assert.equal(check?.board.reachable, true);
    assert.equal(check?.board.title, 'Board');
    assert.equal(check?.repository, 'Acme/New');
    assert.equal(github.itemPages, 1);
    assert.equal(github.rest[0]?.url, 'https://api.github.com/repos/acme/new');
    assert.equal(github.rest[0]?.authorization, 'Bearer secret-token');
  });

  it('reports an empty board for the repository', async () => {
    const github = fake({ boardRepos: [['other/x'], ['other/y']] });
    const check = await adapter(github).checkRepository?.('acme/new');
    assert.equal(check?.board.has_issues, false);
    assert.deepEqual(check?.hints.includes('board_empty'), true);
    assert.equal(github.itemPages, 2);
  });

  it('gives null after the page limit', async () => {
    const github = fake({ endless: true });
    const check = await adapter(github).checkRepository?.('acme/new');
    assert.equal(check?.board.has_issues, null);
    assert.equal(github.itemPages, 500);
  });

  it('keeps the token out of thrown errors', async () => {
    for (const status of [500, 429]) {
      const tracker = adapter(fake({ restStatus: status }));
      await assert.rejects(tracker.checkRepository?.('acme/new') as Promise<unknown>, (e) => e instanceof Error && !e.message.includes('secret-token'));
    }
  });

  it('reports not found as missing access', async () => {
    const check = await adapter(fake({ restStatus: 404 })).checkRepository?.('acme/new');
    assert.equal(check?.access.reason, 'not_found');
  });

  it('createStandardLabels posts the missing labels', async () => {
    const github = fake();
    const result = await adapter(github).createStandardLabels?.(' acme/new ');
    assert.deepEqual(result, { created: STANDARD_LABELS.map((l) => l.name), failures: [] });
    const posts = github.rest.filter((r) => r.method === 'POST');
    assert.equal(posts.length, STANDARD_LABELS.length);
    assert.equal(posts[0]?.url, 'https://api.github.com/repos/acme/new/labels');
    assert.equal(posts[0]?.authorization, 'Bearer secret-token');
  });
});
