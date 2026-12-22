import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import type { Issue, TrackerAdapter } from '../src/tracker/types.ts';

// Independent tests for #684: TrackerAdapter.addExistingLabels / backlogColumns / fetchIssuesByStates(quietStates)
// of the GitHub adapter, against a GraphQL fake. New features are reached only inside the tests, so every case fails
// on its own at a base commit without the feature.

type Json = Record<string, unknown>;

const STATUS_OPTIONS = [
  { id: 'o0', name: 'Backlog' },
  { id: 'o1', name: 'Todo' },
  { id: 'o2', name: 'In Progress' },
  { id: 'o4', name: 'Done' },
];

function itemNode(id: string, options: { repo?: string; number?: number; labels?: string[]; status?: string; body?: string } = {}): Json {
  const repo = options.repo ?? 'acme/app';
  const number = options.number ?? 1;
  const status = options.status ?? 'Todo';
  return {
    __typename: 'ProjectV2Item',
    id,
    isArchived: false,
    updatedAt: '2026-09-02T09:00:00Z',
    project: { id: 'PVT_1' },
    status: { name: status, optionId: STATUS_OPTIONS.find((o) => o.name === status)?.id ?? 'ox', updatedAt: '2026-09-02T08:30:04Z' },
    content: {
      __typename: 'Issue',
      id: `I_${id}`,
      number,
      title: `Title ${id}`,
      body: options.body ?? 'Body',
      url: `https://github.com/${repo}/issues/${number}`,
      state: 'OPEN',
      createdAt: '2026-09-01T10:00:00Z',
      updatedAt: '2026-09-02T10:00:00Z',
      repository: { nameWithOwner: repo },
      labels: { nodes: (options.labels ?? []).map((name) => ({ name })) },
      assignees: { nodes: [] },
      linkedBranches: { nodes: [] },
      blockedBy: { nodes: [] },
      parent: null,
      subIssues: { nodes: [] },
    },
  };
}

function boardEntry(node: Json): Json {
  const content = node.content as Json;
  return {
    id: node.id,
    isArchived: false,
    updatedAt: node.updatedAt,
    status: node.status,
    content: { __typename: 'Issue', updatedAt: content.updatedAt, repository: content.repository },
  };
}

interface Recorded {
  op: string;
  query: string;
  variables: Json;
}

const BOARD_OPS = new Set(['SymphonyProjectMeta', 'SymphonyProjectItems', 'SymphonyItemDetails']);

class FakeGithub {
  items = new Map<string, Json>();
  requests: Recorded[] = [];
  /** Repository labels: repo -> lowercase name -> { id, name (spelling of the repository) }. */
  labels = new Map<string, Map<string, { id: string; name: string }>>();
  /** Reply overrides keyed by "lookup" | "add"; return undefined to fall through. */
  overrides = new Map<string, (r: Recorded) => { status?: number; body: unknown } | undefined>();
  networkError: Error | null = null;

  add(...nodes: Json[]): this {
    for (const node of nodes) this.items.set(node.id as string, node);
    return this;
  }

  label(repo: string, name: string, id: string): this {
    const repoLabels = this.labels.get(repo) ?? new Map();
    repoLabels.set(name.toLowerCase(), { id, name });
    this.labels.set(repo, repoLabels);
    return this;
  }

  isMutation(r: Recorded): boolean {
    return /^\s*mutation\b/.test(r.query);
  }
  /** Repository label lookups: every read that is not a board read. */
  get lookups(): Recorded[] {
    return this.requests.filter((r) => !this.isMutation(r) && !BOARD_OPS.has(r.op));
  }
  get adds(): Recorded[] {
    return this.requests.filter((r) => this.isMutation(r) && r.query.includes('addLabelsToLabelable'));
  }
  get createsOrRemoves(): Recorded[] {
    return this.requests.filter((r) => this.isMutation(r) && (r.query.includes('createLabel') || r.query.includes('removeLabelsFromLabelable')));
  }
  get mutations(): Recorded[] {
    return this.requests.filter((r) => this.isMutation(r));
  }

  fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.networkError !== null) throw this.networkError;
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Json };
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'unknown';
    const rec: Recorded = { op, query, variables };
    this.requests.push(rec);
    const kind = this.isMutation(rec) ? (query.includes('addLabelsToLabelable') ? 'add' : 'other-mutation') : BOARD_OPS.has(op) ? 'board' : 'lookup';
    const reply = this.overrides.get(kind)?.(rec) ?? this.#default(rec, kind);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };

  #default(rec: Recorded, kind: string): { status?: number; body: unknown } {
    const { op, query, variables } = rec;
    if (kind === 'add') {
      // keep the board's idea of the issue in step, in case the adapter reads it again
      const node = [...this.items.values()].find((n) => (n.content as Json).id === variables.labelableId);
      if (node !== undefined) {
        const repo = String(((node.content as Json).repository as Json).nameWithOwner);
        const byId = new Map([...(this.labels.get(repo) ?? new Map()).values()].map((l) => [l.id, l.name]));
        const content = node.content as Json;
        const nodes = (content.labels as { nodes: Array<{ name: string }> }).nodes;
        for (const id of variables.labelIds as string[]) nodes.push({ name: byId.get(id) ?? id });
      }
      return { body: { data: { addLabelsToLabelable: { clientMutationId: null } } } };
    }
    if (kind === 'lookup') {
      const repo = `${String(variables.owner)}/${String(variables.name)}`;
      const repoLabels = this.labels.get(repo) ?? new Map();
      const data: Json = { id: `R_${repo}` };
      if (/\bl\d+: label\(/.test(query)) {
        for (const match of query.matchAll(/(l\d+): label\(/g)) {
          const found = repoLabels.get(String(variables[match[1] as string]).toLowerCase());
          data[match[1] as string] = found === undefined ? null : { id: found.id, name: found.name };
        }
      } else {
        data.labels = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...repoLabels.values()].map((l) => ({ id: l.id, name: l.name })) };
      }
      return { body: { data: { repository: data } } };
    }
    switch (op) {
      case 'SymphonyProjectMeta':
        return {
          body: {
            data: {
              repositoryOwner: {
                __typename: 'User',
                projectV2: {
                  id: 'PVT_1',
                  title: 'Board',
                  url: 'https://github.com/users/acme/projects/1',
                  closed: false,
                  statusField: { __typename: 'ProjectV2SingleSelectField', id: 'F_status', name: 'Status', options: STATUS_OPTIONS },
                },
              },
            },
          },
        };
      case 'SymphonyProjectItems':
        return { body: { data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [...this.items.values()].map(boardEntry) } } } } };
      case 'SymphonyItemDetails': {
        const ids = variables.ids as string[];
        return { body: { data: { nodes: ids.map((id) => this.items.get(id) ?? null) } } };
      }
      default:
        return { status: 500, body: { message: `unexpected ${op}` } };
    }
  }
}

function adapter(github: FakeGithub, provider: Json = {}): TrackerAdapter {
  return githubProjectFactory.create({
    provider: { owner: 'acme', project_number: 1, token: 'tok', request_retries: 0, ...provider },
    activeStates: ['Todo', 'In Progress'],
    terminalStates: ['Done'],
    env: {},
    logger: Logger.silent(),
    fetch: github.fetch,
  });
}

async function setup(nodes: Json[], provider: Json = {}) {
  const github = new FakeGithub().add(...nodes);
  const tracker = adapter(github, provider);
  const issues = await tracker.fetchIssuesByIds(nodes.map((n) => n.id as string));
  assert.equal(issues.length, nodes.length);
  github.requests.length = 0;
  return { github, tracker, issues };
}

type LabelRequest = { issue: Issue; names: string[] };
async function addExisting(tracker: TrackerAdapter, requests: LabelRequest[]) {
  assert.equal(typeof tracker.addExistingLabels, 'function', 'the adapter implements addExistingLabels');
  return (tracker.addExistingLabels as NonNullable<TrackerAdapter['addExistingLabels']>).call(tracker, requests);
}
const lower = (names: string[]) => names.map((n) => n.toLowerCase());

describe('github_project addExistingLabels (#684)', () => {
  it('adds a label that exists in the repository with exactly one lookup and one mutation', async () => {
    const { github, tracker, issues } = await setup([itemNode('A')]);
    github.label('acme/app', 'Type: feature', 'L_feat');
    const [issue] = issues as [Issue];
    const results = await addExisting(tracker, [{ issue, names: ['Type: feature'] }]);
    assert.equal(results.length, 1);
    const [result] = results;
    assert.equal(result?.error, null);
    assert.deepEqual(lower(result?.added ?? []), ['type: feature']);
    assert.deepEqual(result?.unknown, []);
    assert.equal(github.lookups.length, 1);
    assert.equal(github.adds.length, 1);
    assert.equal(github.adds[0]?.variables.labelableId, 'I_A');
    assert.deepEqual(github.adds[0]?.variables.labelIds, ['L_feat']);
    assert.equal(github.createsOrRemoves.length, 0);
  });

  it('reports a label the repository does not have as unknown, creates nothing and writes nothing', async () => {
    const { github, tracker, issues } = await setup([itemNode('A')]);
    const [issue] = issues as [Issue];
    const [result] = await addExisting(tracker, [{ issue, names: ['Type: feature'] }]);
    assert.equal(result?.error, null);
    assert.deepEqual(result?.added, []);
    assert.deepEqual(result?.unknown, ['Type: feature']);
    assert.equal(github.mutations.length, 0, 'no mutation at all (no createLabel, no addLabels)');
    assert.equal(github.lookups.length, 1);
  });

  it('matches a name case-insensitively against the repository spelling and attaches the repository label', async () => {
    const { github, tracker, issues } = await setup([itemNode('A')]);
    github.label('acme/app', 'Complexity: M', 'L_m');
    const [issue] = issues as [Issue];
    const [result] = await addExisting(tracker, [{ issue, names: ['complexity: m'] }]);
    assert.equal(result?.error, null);
    assert.deepEqual(lower(result?.added ?? []), ['complexity: m']);
    assert.deepEqual(result?.unknown, []);
    assert.deepEqual(github.adds[0]?.variables.labelIds, ['L_m']);
  });

  it('splits a mixed request into added and unknown, with a single mutation for the issue', async () => {
    const { github, tracker, issues } = await setup([itemNode('A')]);
    github.label('acme/app', 'bug', 'L_bug').label('acme/app', 'wontfix', 'L_wf');
    const [issue] = issues as [Issue];
    const [result] = await addExisting(tracker, [{ issue, names: ['bug', 'ghost', 'wontfix'] }]);
    assert.equal(result?.error, null);
    assert.deepEqual(lower(result?.added ?? []).sort(), ['bug', 'wontfix']);
    assert.deepEqual(result?.unknown, ['ghost']);
    assert.equal(github.adds.length, 1);
    assert.deepEqual([...(github.adds[0]?.variables.labelIds as string[])].sort(), ['L_bug', 'L_wf']);
    assert.equal(github.createsOrRemoves.length, 0);
  });

  it('is a no-op for an empty request list and for requests without names', async () => {
    const { github, tracker, issues } = await setup([itemNode('A')]);
    assert.deepEqual(await addExisting(tracker, []), []);
    const [issue] = issues as [Issue];
    const results = await addExisting(tracker, [{ issue, names: [] }]);
    assert.equal(results.length, 1);
    assert.equal(results[0]?.error, null);
    assert.deepEqual(results[0]?.added, []);
    assert.deepEqual(results[0]?.unknown, []);
    assert.equal(github.mutations.length, 0);
  });

  it('never creates and never removes a label, whatever the mix of requests', async () => {
    const { github, tracker, issues } = await setup([itemNode('A', { labels: ['old'], number: 1 }), itemNode('B', { number: 2 })]);
    github.label('acme/app', 'old', 'L_old').label('acme/app', 'new', 'L_new');
    const [a, b] = issues as [Issue, Issue];
    await addExisting(tracker, [
      { issue: a, names: ['new', 'Type: feature'] },
      { issue: b, names: ['missing', 'old'] },
    ]);
    assert.equal(github.createsOrRemoves.length, 0);
    assert.ok(github.mutations.every((m) => m.query.includes('addLabelsToLabelable')));
  });

  it('reads the repository labels once for several requests of the same repository and adds at most one mutation per issue', async () => {
    const { github, tracker, issues } = await setup([itemNode('A', { number: 1 }), itemNode('B', { number: 2 }), itemNode('C', { number: 3 })]);
    github.label('acme/app', 'alpha', 'L_a').label('acme/app', 'beta', 'L_b').label('acme/app', 'gamma', 'L_g');
    const [a, b, c] = issues as [Issue, Issue, Issue];
    const results = await addExisting(tracker, [
      { issue: a, names: ['alpha', 'beta'] },
      { issue: b, names: ['gamma'] },
      { issue: c, names: ['nope'] },
    ]);
    assert.equal(github.lookups.length, 1, 'one lookup for the whole repository');
    assert.equal(github.adds.length, 2, 'issue C has nothing to add, so no mutation');
    const byId = new Map(results.map((r) => [r.issue.id, r]));
    assert.deepEqual(lower(byId.get('A')?.added ?? []).sort(), ['alpha', 'beta']);
    assert.deepEqual(lower(byId.get('B')?.added ?? []), ['gamma']);
    assert.deepEqual(byId.get('C')?.added, []);
    assert.deepEqual(byId.get('C')?.unknown, ['nope']);
    const addFor = (issueId: string) => github.adds.find((m) => m.variables.labelableId === issueId);
    assert.deepEqual([...(addFor('I_A')?.variables.labelIds as string[])].sort(), ['L_a', 'L_b']);
    assert.deepEqual(addFor('I_B')?.variables.labelIds, ['L_g']);
    assert.equal(addFor('I_C'), undefined);
    for (const r of results) assert.equal(r.error, null);
  });

  it('reads the labels of each repository once when the requests span two repositories', async () => {
    const { github, tracker, issues } = await setup([itemNode('A', { number: 1, repo: 'acme/app' }), itemNode('B', { number: 2, repo: 'acme/other' }), itemNode('C', { number: 3, repo: 'acme/app' })]);
    github.label('acme/app', 'bug', 'L_app_bug').label('acme/other', 'bug', 'L_other_bug');
    const [a, b, c] = issues as [Issue, Issue, Issue];
    const results = await addExisting(tracker, [
      { issue: a, names: ['bug'] },
      { issue: b, names: ['bug'] },
      { issue: c, names: ['bug'] },
    ]);
    assert.equal(github.lookups.length, 2, 'one lookup per repository');
    const repos = github.lookups.map((l) => `${String(l.variables.owner)}/${String(l.variables.name)}`).sort();
    assert.deepEqual(repos, ['acme/app', 'acme/other']);
    assert.equal(github.adds.length, 3);
    const ids = (issueId: string) => github.adds.find((m) => m.variables.labelableId === issueId)?.variables.labelIds;
    assert.deepEqual(ids('I_A'), ['L_app_bug']);
    assert.deepEqual(ids('I_B'), ['L_other_bug']);
    assert.deepEqual(ids('I_C'), ['L_app_bug']);
    for (const r of results) assert.equal(r.error, null);
  });

  it('reports a lookup error for every request of that repository, writes nothing there, and does not throw', async () => {
    const { github, tracker, issues } = await setup([itemNode('A', { number: 1, repo: 'acme/app' }), itemNode('B', { number: 2, repo: 'acme/app' }), itemNode('C', { number: 3, repo: 'acme/other' })]);
    github.label('acme/app', 'bug', 'L_app_bug').label('acme/other', 'bug', 'L_other_bug');
    github.overrides.set('lookup', (r) => (r.variables.name === 'app' ? { body: { data: null, errors: [{ type: 'INTERNAL', message: 'boom' }] } } : undefined));
    const [a, b, c] = issues as [Issue, Issue, Issue];
    const results = await addExisting(tracker, [
      { issue: a, names: ['bug'] },
      { issue: b, names: ['bug'] },
      { issue: c, names: ['bug'] },
    ]);
    const byId = new Map(results.map((r) => [r.issue.id, r]));
    for (const id of ['A', 'B']) {
      const r = byId.get(id);
      assert.equal(typeof r?.error, 'string', id);
      assert.ok((r?.error ?? '').length > 0, id);
      assert.deepEqual(r?.added, [], id);
    }
    assert.equal(byId.get('C')?.error, null);
    assert.deepEqual(lower(byId.get('C')?.added ?? []), ['bug']);
    assert.deepEqual(github.adds.map((m) => m.variables.labelableId), ['I_C'], 'only the healthy repository is written');
  });

  it('reports a mutation error only for that request; the other issues still get their labels', async () => {
    const { github, tracker, issues } = await setup([itemNode('A', { number: 1 }), itemNode('B', { number: 2 })]);
    github.label('acme/app', 'bug', 'L_bug');
    github.overrides.set('add', (r) => (r.variables.labelableId === 'I_A' ? { body: { data: null, errors: [{ type: 'FORBIDDEN', message: 'no write access' }] } } : undefined));
    const [a, b] = issues as [Issue, Issue];
    const results = await addExisting(tracker, [
      { issue: a, names: ['bug'] },
      { issue: b, names: ['bug'] },
    ]);
    const byId = new Map(results.map((r) => [r.issue.id, r]));
    assert.equal(typeof byId.get('A')?.error, 'string');
    assert.ok((byId.get('A')?.error ?? '').length > 0);
    assert.deepEqual(byId.get('A')?.added, []);
    assert.equal(byId.get('B')?.error, null);
    assert.deepEqual(lower(byId.get('B')?.added ?? []), ['bug']);
    assert.equal(github.lookups.length, 1);
    assert.equal(github.adds.length, 2);
  });

  it('does not throw on a network failure but reports an error', async () => {
    const { github, tracker, issues } = await setup([itemNode('A')]);
    github.label('acme/app', 'bug', 'L_bug');
    github.networkError = new Error('socket hang up');
    const [issue] = issues as [Issue];
    const results = await addExisting(tracker, [{ issue, names: ['bug'] }]);
    assert.equal(results.length, 1);
    assert.equal(typeof results[0]?.error, 'string');
    assert.ok((results[0]?.error ?? '').length > 0);
    assert.deepEqual(results[0]?.added, []);
  });
});

describe('github_project backlog columns and quiet fetch (#684)', () => {
  it('names the configured backlog column, "Backlog" by default', async () => {
    const plain = adapter(new FakeGithub());
    assert.equal(typeof plain.backlogColumns, 'function', 'the adapter implements backlogColumns');
    assert.deepEqual(plain.backlogColumns?.(), ['Backlog']);
    const custom = adapter(new FakeGithub(), { sub_issue_status: 'Icebox' });
    assert.ok(custom.backlogColumns?.().includes('Icebox'), 'the configured backlog status is named');
    assert.equal(custom.backlogColumns?.().includes('Backlog'), false);
  });

  it('delivers backlog issues with their complete description when the backlog is read quietly', async () => {
    const body = `${'Long description line.\n'.repeat(2000)}\nLabels: \`bug\`, \`Type: feature\`\n`;
    const github = new FakeGithub().add(itemNode('A', { status: 'Backlog', number: 1, body }), itemNode('B', { status: 'Todo', number: 2 }));
    const tracker = adapter(github);
    const issues = await tracker.fetchIssuesByStates(['Backlog'], { quietStates: ['Backlog'] });
    assert.deepEqual(issues.map((i) => i.identifier), ['acme/app#1']);
    const description = issues[0]?.description ?? '';
    assert.ok(description.length >= body.trim().length, 'not truncated');
    assert.ok(description.trimEnd().endsWith('Labels: `bug`, `Type: feature`'), 'the Labels: line at the end is intact');
  });
});
