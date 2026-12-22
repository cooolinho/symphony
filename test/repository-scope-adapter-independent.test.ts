import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import type { TrackerAdapter } from '../src/tracker/types.ts';

// #690 group 2 (independent): GithubProjectAdapter.setRepositoryScope(repositories | null).

type Json = Record<string, unknown>;

const STATUS_OPTIONS = [
  { id: 'o1', name: 'Todo' },
  { id: 'o2', name: 'In Progress' },
  { id: 'o4', name: 'Done' },
];

/** A project item with an issue of the given repository, as the board returns it. */
function itemNode(id: string, repo: string, number: number): Json {
  return {
    __typename: 'ProjectV2Item',
    id,
    isArchived: false,
    updatedAt: '2026-09-02T09:00:00Z',
    project: { id: 'PVT_1' },
    status: { name: 'Todo', optionId: 'o1', updatedAt: '2026-09-02T08:30:04Z' },
    content: {
      __typename: 'Issue',
      id: `I_${id}`,
      number,
      title: `Title ${id}`,
      body: 'Body',
      url: `https://github.com/${repo}/issues/${number}`,
      state: 'OPEN',
      createdAt: '2026-09-01T10:00:00Z',
      updatedAt: '2026-09-02T10:00:00Z',
      repository: { nameWithOwner: repo },
      labels: { nodes: [] },
      assignees: { nodes: [] },
      linkedBranches: { nodes: [] },
      blockedBy: { nodes: [] },
      parent: null,
      subIssues: { nodes: [] },
    },
  };
}

function lightEntry(node: Json): Json {
  const content = node.content as Json;
  return { id: node.id, isArchived: false, updatedAt: node.updatedAt, status: node.status, content: { __typename: 'Issue', updatedAt: content.updatedAt, repository: content.repository } };
}

/** Minimal board: project meta, one page of items, item details by id. */
class FakeBoard {
  items = new Map<string, Json>();
  add(...nodes: Json[]): this {
    for (const node of nodes) this.items.set(node.id as string, node);
    return this;
  }
  fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Json };
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'unknown';
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    switch (op) {
      case 'SymphonyProjectMeta':
        return reply({
          data: {
            repositoryOwner: {
              __typename: 'User',
              projectV2: { id: 'PVT_1', title: 'Board', url: 'https://github.com/users/acme/projects/1', closed: false, statusField: { __typename: 'ProjectV2SingleSelectField', id: 'F_status', name: 'Status', options: STATUS_OPTIONS } },
            },
          },
        });
      case 'SymphonyProjectItems':
        return reply({ data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...this.items.values()].map(lightEntry) } } } });
      case 'SymphonyItemDetails': {
        const ids = variables.ids as string[];
        return reply({ data: { nodes: ids.map((id) => this.items.get(id) ?? null) } });
      }
      default:
        return reply({ message: `unexpected ${op}` }, 500);
    }
  };
}

async function create(board: FakeBoard, provider: Json = {}): Promise<TrackerAdapter> {
  const { githubProjectFactory } = await import('../src/tracker/github-project/index.ts');
  return githubProjectFactory.create({
    provider: { owner: 'acme', project_number: 1, token: 'tok', request_retries: 0, ...provider },
    activeStates: ['Todo', 'In Progress'],
    terminalStates: ['Done'],
    env: {},
    logger: Logger.silent(),
    fetch: board.fetch,
  });
}

const ids = (issues: ReadonlyArray<{ id: string }>) => issues.map((issue) => issue.id).sort();
const board = () => new FakeBoard().add(itemNode('A', 'acme/app', 1), itemNode('B', 'acme/added', 2), itemNode('C', 'other/repo', 3));

describe('GithubProjectAdapter.setRepositoryScope (#690)', () => {
  it('is offered by the github_project adapter', async () => {
    const tracker = await create(board(), { repositories: 'acme/app' });
    assert.equal(typeof tracker.setRepositoryScope, 'function');
  });

  it('a repository added to the scope is served, one left out is not (fetchIssuesByStates)', async () => {
    const tracker = await create(board(), { repositories: 'acme/app' });
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['A']);
    tracker.setRepositoryScope?.(['acme/app', 'acme/added']);
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['A', 'B']);
    tracker.setRepositoryScope?.(['acme/added']);
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['B'], 'a removed repository leaves the scope');
  });

  it('applies the scope to fetchIssuesByIds as well', async () => {
    const tracker = await create(board(), { repositories: 'acme/app' });
    tracker.setRepositoryScope?.(['acme/added']);
    assert.deepEqual(ids(await tracker.fetchIssuesByIds(['A', 'B', 'C'])), ['B']);
  });

  it('matches repositories case-insensitively', async () => {
    const tracker = await create(board(), { repositories: 'acme/app' });
    tracker.setRepositoryScope?.(['ACME/Added']);
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['B']);
    tracker.setRepositoryScope?.(['Acme/APP', 'ACME/ADDED']);
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['A', 'B']);
  });

  it('null serves every repository of the board again', async () => {
    const tracker = await create(board(), { repositories: 'acme/app' });
    tracker.setRepositoryScope?.(['acme/added']);
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['B']);
    tracker.setRepositoryScope?.(null);
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['A', 'B', 'C']);
    assert.deepEqual(ids(await tracker.fetchIssuesByIds(['A', 'B', 'C'])), ['A', 'B', 'C']);
  });

  it('is read at every call: a change between two fetches takes effect without a new adapter', async () => {
    const tracker = await create(board(), { repositories: 'acme/app' });
    const first = ids(await tracker.fetchIssuesByStates(['Todo']));
    tracker.setRepositoryScope?.(['acme/added']);
    const second = ids(await tracker.fetchIssuesByStates(['Todo']));
    tracker.setRepositoryScope?.(['acme/app']);
    const third = ids(await tracker.fetchIssuesByStates(['Todo']));
    assert.deepEqual([first, second, third], [['A'], ['B'], ['A']]);
  });

  it('the scope is the whole truth: it replaces the configured repositories, it does not add to them', async () => {
    const tracker = await create(board(), { repositories: ['acme/app', 'acme/added'] });
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['A', 'B']);
    tracker.setRepositoryScope?.(['acme/added']);
    assert.deepEqual(ids(await tracker.fetchIssuesByStates(['Todo'])), ['B']);
  });
});
