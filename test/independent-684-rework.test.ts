import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import type { Issue, TrackerAdapter } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for the review round of #684 (label sync from the "Labels:" line): the archive of a released issue
// stays visible, a failing sync holds only the first start and is no tracker error, the GitHub adapter survives a failing
// read of changed backlog items, and the settled-label store does not rewrite unchanged content. Written from the
// contract only. Own adapter stubs, so no case depends on helper features that are new in this change.

// ---------------------------------------------------------------------------------------------------------------------
// Orchestrator with an adapter stub

interface SyncResult {
  issue: Issue;
  added: string[];
  unknown: string[];
  error: string | null;
}

class SyncTracker extends FakeTracker {
  repo = new Set<string>();
  /** Requests of every addExistingLabels call. */
  syncCalls: Array<Array<{ issueId: string; names: string[] }>> = [];
  /** Labels actually written, one entry per issue and call. */
  syncWrites: Array<{ issueId: string; names: string[] }> = [];
  /** Set to make every request fail with this error. */
  syncError: string | null = null;

  constructor(issues: Issue[], backlog: string[] | null) {
    super(issues);
    if (backlog !== null) Object.defineProperty(this, 'backlogColumns', { value: () => [...backlog], writable: true, configurable: true });
  }

  override async addExistingLabels(requests: ReadonlyArray<{ issue: Issue; names: string[] }>): Promise<SyncResult[]> {
    this.syncCalls.push(requests.map((request) => ({ issueId: request.issue.id, names: [...request.names] })));
    const out: SyncResult[] = [];
    for (const { issue, names } of requests) {
      if (this.syncError !== null) {
        out.push({ issue, added: [], unknown: [], error: this.syncError });
        continue;
      }
      const has = (name: string) => [...this.repo].some((label) => label.toLowerCase() === name.toLowerCase());
      const current = this.issues.get(issue.id) ?? issue;
      const added = names.filter((name) => has(name) && !current.labels.some((label) => label.toLowerCase() === name.toLowerCase()));
      const unknown = names.filter((name) => !has(name));
      if (added.length > 0) {
        this.syncWrites.push({ issueId: issue.id, names: [...added] });
        this.set(issue.id, { labels: [...current.labels, ...added.map((name) => name.toLowerCase())] });
      }
      out.push({ issue: this.issues.get(issue.id) ?? issue, added, unknown, error: null });
    }
    return out;
  }
}

function rig(issues: Issue[], options: { runner?: FakeRunner; backlog?: string[] | null } = {}) {
  const tracker = new SyncTracker(issues, options.backlog === undefined ? ['Backlog'] : options.backlog);
  tracker.issueRepository = () => 'acme/app';
  const lines: string[] = [];
  const logger = Logger.create({ sinks: [{ name: 'memory', write: (line) => lines.push(line) }], level: 'info' });
  const runner = options.runner ?? new FakeRunner(() => new Promise(() => undefined));
  const timers = new ManualTimers();
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(baseFront(tempDir()))),
    runner,
    logger,
    env: {},
    logDir: tempDir(),
    clock: new ManualClock(),
    timers,
    createAdapter: () => tracker,
  });
  return { orchestrator, tracker, runner, timers, lines };
}
type Rig = ReturnType<typeof rig>;

const line = (...names: string[]) => `Labels: ${names.map((name) => `\`${name}\``).join(', ')}`;

/** Runs the issue once; the run moves it to Backlog and the orchestrator hands it on (archives its run record). */
async function runAndRelease(r: Rig, id: string): Promise<void> {
  r.runner.script = (turn) => {
    r.tracker.set(id, { state: 'Backlog' });
    return { ok: true, turnId: String(turn), resultText: 'done' };
  };
  await r.orchestrator.tickNow();
  await until(() => r.orchestrator.snapshot().retrying.length === 1, 3_000, 'continuation retry');
  r.timers.fire(1_000);
  await until(() => r.orchestrator.snapshot().counts.claimed === 0, 3_000, 'released');
}

const missingOf = (detail: unknown): string[] | undefined => (detail as { issue?: { missing_labels?: string[] } } | null)?.issue?.missing_labels;

describe('#684 rework: the archive of a handed-on issue stays visible', () => {
  it('B1: keeps sessions, attempts and timeline of an archived issue and lists the missing label', async () => {
    const r = rig([makeIssue({ id: 'a', description: `Body\n\n${line('Model: fable')}` })]);
    await runAndRelease(r, 'a');
    const before = r.orchestrator.issueTimeline('acme/app#a')?.events.length ?? 0;
    assert.ok(before > 0);

    for (let i = 0; i < 3; i++) await r.orchestrator.tickNow();

    const detail = r.orchestrator.issueDetail('acme/app#a');
    assert.equal(detail?.status, 'finished');
    assert.equal(detail?.sessions.length, 1);
    assert.equal(detail?.attempts.runs, 1);
    assert.deepEqual(missingOf(detail)?.map((name) => name.toLowerCase()), ['model: fable']);
    assert.ok((r.orchestrator.issueTimeline('acme/app#a')?.events.length ?? 0) >= before, 'the timeline is not wiped');
    assert.ok((r.orchestrator.issueTimeline('acme/app#a')?.events ?? []).some((event) => event.event === 'run_finished'));
    assert.ok(r.tracker.syncCalls.length > 0, 'the sync looked at the issue');
  });

  it('B1: a handed-on issue in an active column that is blocked keeps its archive and lists the missing label', async () => {
    const r = rig([makeIssue({ id: 'a', description: line('Effort: high') })]);
    await runAndRelease(r, 'a');
    r.tracker.set('a', { state: 'Todo', dispatchable: false });
    for (let i = 0; i < 2; i++) await r.orchestrator.tickNow();

    const detail = r.orchestrator.issueDetail('acme/app#a');
    assert.equal(detail?.sessions.length, 1, 'the archived session is still there');
    assert.equal(detail?.attempts.runs, 1);
    assert.deepEqual(missingOf(detail)?.map((name) => name.toLowerCase()), ['effort: high']);
    const snap = r.orchestrator.snapshot() as unknown as { issues: Array<{ issue_id: string }>; blocked: Array<{ issue_id: string; missing_labels?: string[] }> };
    const row = [...snap.issues, ...snap.blocked].find((candidate) => candidate.issue_id === 'a') as { missing_labels?: string[] } | undefined;
    assert.deepEqual(row?.missing_labels?.map((name) => name.toLowerCase()), ['effort: high']);
  });

  it('B1: adding a label to an archived issue puts label_synced onto its archived timeline and keeps the archive', async () => {
    const r = rig([makeIssue({ id: 'a', description: line('Model: fable') })]);
    await runAndRelease(r, 'a');
    r.tracker.repo.add('Model: fable');
    await r.orchestrator.tickNow();

    assert.deepEqual(r.tracker.syncWrites, [{ issueId: 'a', names: ['Model: fable'] }]);
    const detail = r.orchestrator.issueDetail('acme/app#a');
    assert.equal(detail?.status, 'finished');
    assert.equal(detail?.sessions.length, 1);
    assert.deepEqual(missingOf(detail) ?? [], []);
    const events = r.orchestrator.issueTimeline('acme/app#a')?.events ?? [];
    assert.ok(events.some((event) => event.event === 'run_finished'), 'the archived timeline is kept');
    const synced = events.filter((event) => event.event === 'label_synced');
    assert.deepEqual(synced.map((event) => [event.kind, event.detail]), [['lifecycle', { label: 'Model: fable' }]]);
  });
});

describe('#684 rework: a failing sync holds only the first start and is no tracker error', () => {
  it('B2: an issue that never ran starts after at most 3 held ticks while the sync keeps failing', async () => {
    const r = rig([makeIssue({ id: 'a', description: line('bug') })]);
    r.tracker.repo.add('bug');
    r.tracker.syncError = 'rate limited';
    let ticks = 0;
    while (r.runner.sessions.length === 0 && ticks < 6) {
      await r.orchestrator.tickNow();
      ticks++;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(r.tracker.syncCalls.length >= 1, 'the sync was tried before the start');
    assert.ok(ticks <= 4, `started after ${ticks} ticks`);
    assert.equal(r.runner.sessions.length, 1);
    assert.deepEqual(r.tracker.syncWrites, []);
    await r.orchestrator.shutdown(1_000);
  });

  it('B2: an issue that already ran is not held back by a failing sync', async () => {
    const r = rig([makeIssue({ id: 'a', description: line('Model: fable') })]);
    await runAndRelease(r, 'a');
    r.tracker.repo.add('Model: fable');
    r.tracker.syncError = 'rate limited';
    r.runner.script = () => new Promise(() => undefined);
    const attempts = r.tracker.syncCalls.length;
    r.tracker.set('a', { state: 'Todo' });
    await r.orchestrator.tickNow();
    await until(() => r.runner.sessions.length === 2, 3_000, 'second session starts in the same tick');
    assert.ok(r.tracker.syncCalls.length > attempts, 'the sync was still tried');
    await r.orchestrator.shutdown(1_000);
  });

  it('B3: a permanently failing sync never sets the tracker error and warns once per series', async () => {
    const r = rig([makeIssue({ id: 'b', state: 'Backlog', description: line('Model: fable') })]);
    r.tracker.repo.add('Model: fable');
    r.tracker.syncError = 'no write access';
    for (let i = 0; i < 4; i++) {
      await r.orchestrator.tickNow();
      assert.equal(r.orchestrator.snapshot().health.last_tracker_error, null, `tick ${i + 1}`);
    }
    const warnings = () => r.lines.filter((l) => / level=warn /.test(l) && /label.?sync/i.test(l));
    assert.equal(r.tracker.syncCalls.length, 4, 'tried on every tick');
    assert.equal(warnings().length, 1, 'one warning for four failing ticks');
    assert.ok(r.lines.every((l) => !/level=error /.test(l) || !/label.?sync/i.test(l)), 'not logged as an error');

    // A successful tick ends the series.
    r.tracker.syncError = null;
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.syncWrites, [{ issueId: 'b', names: ['Model: fable'] }]);
    assert.equal(warnings().length, 1);

    // The next failure starts a new series and is logged again, once.
    r.tracker.repo.add('Effort: high');
    r.tracker.set('b', { description: line('Model: fable', 'Effort: high') });
    r.tracker.syncError = 'no write access';
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.equal(warnings().length, 2);
    assert.equal(r.orchestrator.snapshot().health.last_tracker_error, null);
  });
});

describe('#684 rework: edge cases of the sync trigger', () => {
  it('a "Labels:" line in a comment triggers no adapter call (regression guard: green at the base too)', async () => {
    const r = rig([makeIssue({ id: 'a', description: 'No line here' })]);
    r.tracker.repo.add('bug');
    r.tracker.comments.set('a', [{ id: 'c1', author: 'someone', body: `Please\n${line('bug')}`, createdAt: new Date('2026-01-02T00:00:00Z') } as never]);
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.syncCalls, []);
    assert.deepEqual(r.tracker.issues.get('a')?.labels, []);
  });

  it('an issue without a "Labels:" line causes no adapter calls and has no missing labels', async () => {
    const r = rig([makeIssue({ id: 'a', description: 'Plain body' }), makeIssue({ id: 'b', state: 'Backlog', description: null })]);
    r.tracker.repo.add('bug');
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.syncCalls, []);
    const snap = r.orchestrator.snapshot() as unknown as { issues: Array<{ issue_id: string; missing_labels?: string[] }> };
    const row = snap.issues.find((candidate) => candidate.issue_id === 'a');
    assert.ok(row !== undefined);
    assert.deepEqual(row.missing_labels, [], 'the row reports the field, empty');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// GitHub adapter: failing read of changed quiet (backlog) items

type Json = Record<string, unknown>;

const STATUS_OPTIONS = [
  { id: 'o0', name: 'Backlog' },
  { id: 'o1', name: 'Todo' },
  { id: 'o2', name: 'In Progress' },
  { id: 'o4', name: 'Done' },
];

function itemNode(id: string, status: string, number: number): Json {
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
      body: 'Body',
      url: `https://github.com/acme/app/issues/${number}`,
      state: 'OPEN',
      createdAt: '2026-09-01T10:00:00Z',
      updatedAt: '2026-09-02T10:00:00Z',
      repository: { nameWithOwner: 'acme/app' },
      labels: { nodes: [] },
      assignees: { nodes: [] },
      linkedBranches: { nodes: [] },
      blockedBy: { nodes: [] },
      parent: null,
      subIssues: { nodes: [] },
    },
  };
}

class FakeGithub {
  items = new Map<string, Json>();
  requests: Array<{ op: string; variables: Json }> = [];
  /** Return a reply to override the default for an operation, undefined to fall through. */
  override: ((op: string, variables: Json) => { status?: number; body: unknown } | undefined) | null = null;

  fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Json };
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'unknown';
    this.requests.push({ op, variables });
    const reply = this.override?.(op, variables) ?? this.#default(op, variables);
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };

  #default(op: string, variables: Json): { status?: number; body: unknown } {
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
        return {
          body: {
            data: {
              node: {
                items: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [...this.items.values()].map((node) => {
                    const content = node.content as Json;
                    return { id: node.id, isArchived: false, updatedAt: node.updatedAt, status: node.status, content: { __typename: 'Issue', updatedAt: content.updatedAt, repository: content.repository } };
                  }),
                },
              },
            },
          },
        };
      case 'SymphonyItemDetails': {
        const ids = variables.ids as string[];
        return { body: { data: { nodes: ids.map((id) => this.items.get(id) ?? null) } } };
      }
      default:
        return { status: 500, body: { message: `unexpected ${op}` } };
    }
  }
}

function githubAdapter(github: FakeGithub): TrackerAdapter {
  return githubProjectFactory.create({
    provider: { owner: 'acme', project_number: 1, token: 'tok', request_retries: 0 },
    activeStates: ['Todo', 'In Progress'],
    terminalStates: ['Done'],
    env: {},
    logger: Logger.silent(),
    fetch: github.fetch,
  });
}

describe('#684 rework: the GitHub adapter survives a failing read of changed backlog items', () => {
  const failures: Array<[string, { status?: number; body: unknown }]> = [
    ['a GraphQL error', { status: 200, body: { errors: [{ message: 'backlog boom' }] } }],
    ['an HTTP 500', { status: 500, body: { message: 'boom' } }],
  ];
  for (const [name, failure] of failures) {
    it(`B4: with ${name} for the quiet item, the active column is still returned and the item is read again next call`, async () => {
      const github = new FakeGithub();
      github.items.set('Q', itemNode('Q', 'Backlog', 5));
      github.items.set('T', itemNode('T', 'Todo', 6));
      const tracker = githubAdapter(github);
      github.override = (op, variables) => (op === 'SymphonyItemDetails' && (variables.ids as string[]).includes('Q') ? failure : undefined);

      const issues = await tracker.fetchIssuesByStates(['Todo', 'Backlog'], { quietStates: ['Backlog'] } as never);
      assert.deepEqual(issues.map((issue) => issue.id), ['T'], 'the active issue is returned, the failed quiet one left out');

      github.override = null;
      const again = await tracker.fetchIssuesByStates(['Todo', 'Backlog'], { quietStates: ['Backlog'] } as never);
      assert.deepEqual(again.map((issue) => issue.id).sort(), ['Q', 'T'], 'the quiet item is read again');
    });
  }

  it('B4: after the failure heals, the quiet item is read once and then not again while unchanged', async () => {
    const github = new FakeGithub();
    github.items.set('Q', itemNode('Q', 'Backlog', 5));
    github.items.set('T', itemNode('T', 'Todo', 6));
    const tracker = githubAdapter(github);
    github.override = (op, variables) => (op === 'SymphonyItemDetails' && (variables.ids as string[]).includes('Q') ? { status: 500, body: { message: 'boom' } } : undefined);
    await tracker.fetchIssuesByStates(['Todo', 'Backlog'], { quietStates: ['Backlog'] } as never);
    github.override = null;
    await tracker.fetchIssuesByStates(['Todo', 'Backlog'], { quietStates: ['Backlog'] } as never);
    const third = await tracker.fetchIssuesByStates(['Todo', 'Backlog'], { quietStates: ['Backlog'] } as never);
    assert.deepEqual(third.map((issue) => issue.id).sort(), ['Q', 'T'], 'an unchanged quiet item is still returned');
    const detailReads = github.requests.filter((r) => r.op === 'SymphonyItemDetails' && (r.variables.ids as string[]).includes('Q'));
    assert.equal(detailReads.length, 2, 'one failed read, one successful read, none for the unchanged item');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// LabelSyncStore

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
}

describe('#684 rework: LabelSyncStore writes nothing for unchanged content', () => {
  it('B5: set with the same names in another order or case leaves the file untouched', async () => {
    const { LabelSyncStore } = await import('../src/orchestrator/label-sync.ts');
    const dir = path.join(tempDir(), 'labels');
    const store = new LabelSyncStore(dir, Logger.silent());
    store.set('acme/app', 'acme/app#1', ['bug', 'effort: high']);
    store.flush();
    const files = filesUnder(dir);
    assert.ok(files.length >= 1, 'the first set is written');
    const old = new Date('2020-01-01T00:00:00Z');
    for (const file of files) fs.utimesSync(file, old, old);
    const contentBefore = files.map((file) => fs.readFileSync(file, 'utf8'));

    store.set('acme/app', 'acme/app#1', ['effort: high', 'bug']);
    store.flush();
    store.set('acme/app', 'acme/app#1', ['BUG', 'Effort: High']);
    store.flush();

    assert.deepEqual(filesUnder(dir), files, 'no new file');
    assert.deepEqual(files.map((file) => fs.readFileSync(file, 'utf8')), contentBefore);
    for (const file of files) assert.equal(fs.statSync(file).mtimeMs, old.getTime(), `${file} was not rewritten`);
    assert.deepEqual([...store.settled('acme/app', 'acme/app#1')].map((name) => name.toLowerCase()).sort(), ['bug', 'effort: high']);
  });

  it('B5: a real change is still written, and set with an empty list deletes the entry', async () => {
    const { LabelSyncStore } = await import('../src/orchestrator/label-sync.ts');
    const dir = path.join(tempDir(), 'labels');
    const store = new LabelSyncStore(dir, Logger.silent());
    store.set('acme/app', 'acme/app#1', ['bug']);
    store.flush();
    const files = filesUnder(dir);
    const old = new Date('2020-01-01T00:00:00Z');
    for (const file of files) fs.utimesSync(file, old, old);
    store.set('acme/app', 'acme/app#1', ['bug', 'docs']);
    store.flush();
    assert.ok(files.some((file) => fs.statSync(file).mtimeMs > old.getTime()), 'a changed set is written');
    const reopened = new LabelSyncStore(dir, Logger.silent());
    assert.deepEqual([...reopened.settled('acme/app', 'acme/app#1')].sort(), ['bug', 'docs']);
    store.set('acme/app', 'acme/app#1', []);
    store.flush();
    assert.deepEqual([...new LabelSyncStore(dir, Logger.silent()).settled('acme/app', 'acme/app#1')], []);
  });
});
