import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { Issue } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #684 (the "Labels:" line of an issue description is synced by Symphony: labels that exist in the
// repository are added to the issue, nothing is created or removed). Written from the acceptance criteria and the public
// interface only. The tracker below is an adapter stub with its own bookkeeping, independent of the shared FakeTracker.

interface Request {
  issueId: string;
  names: string[];
}

interface SyncResult {
  issue: Issue;
  added: string[];
  unknown: string[];
  error: string | null;
}

/** Adapter stub: a set of repository labels, `addExistingLabels` that never creates or removes, plus call bookkeeping. */
class SyncTracker extends FakeTracker {
  /** Labels the stub repository has (compared case-insensitively). */
  repo = new Set<string>();
  /** One entry per `addExistingLabels` call: its requests. */
  syncCalls: Request[][] = [];
  /** Labels actually written, one entry per issue and call. */
  syncWrites: Request[] = [];
  /** Set to make every request fail with this error (a failing repository lookup). */
  syncError: string | null = null;
  /** Calls of the creating / removing operations: must stay empty. */
  forbidden: string[] = [];
  /** `states` of every fetchIssuesByStates call, in order, with its options. */
  fetches: Array<{ states: string[]; quietStates: string[] | undefined }> = [];

  constructor(issues: Issue[] = [], backlog: string[] | null = null) {
    super(issues);
    if (backlog !== null) Object.defineProperty(this, 'backlogColumns', { value: () => [...backlog], writable: true, configurable: true });
  }

  override async fetchIssuesByStates(states: string[], options?: { quietStates?: string[] }): Promise<Issue[]> {
    this.fetches.push({ states: [...states], quietStates: options?.quietStates === undefined ? undefined : [...options.quietStates] });
    return super.fetchIssuesByStates(states, options as never);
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
      const added = names.filter(has);
      const unknown = names.filter((name) => !has(name));
      let current = this.issues.get(issue.id) ?? issue;
      if (added.length > 0) {
        this.syncWrites.push({ issueId: issue.id, names: [...added] });
        this.set(issue.id, { labels: [...new Set([...current.labels, ...added.map((name) => name.toLowerCase())])] });
        current = this.issues.get(issue.id) ?? issue;
      }
      out.push({ issue: current, added, unknown, error: null });
    }
    return out;
  }

  override async addLabels(...args: Parameters<FakeTracker['addLabels']>): ReturnType<FakeTracker['addLabels']> {
    this.forbidden.push(`addLabels ${args[1].join(',')}`);
    return super.addLabels(...args);
  }

  override async removeLabels(...args: Parameters<FakeTracker['removeLabels']>): ReturnType<FakeTracker['removeLabels']> {
    this.forbidden.push(`removeLabels ${args[1].join(',')}`);
    return super.removeLabels(...args);
  }

  /** Every label name any write contained, lower-cased. */
  written(): string[] {
    return this.syncWrites.flatMap((write) => write.names.map((name) => name.toLowerCase()));
  }

  /** Every label name any request contained, lower-cased. */
  requested(): string[] {
    return this.syncCalls.flatMap((call) => call.flatMap((request) => request.names.map((name) => name.toLowerCase())));
  }

  labelsOf(id: string): string[] {
    return [...(this.issues.get(id)?.labels ?? [])];
  }
}

const hanging = () => new FakeRunner(() => new Promise(() => undefined));

interface Rig {
  orchestrator: Orchestrator;
  tracker: SyncTracker;
  runner: FakeRunner;
  workflow: StaticWorkflow;
  logDir: string;
  history: HistoryLog;
}

function rig(options: { issues?: Issue[]; runner?: FakeRunner; front?: Record<string, unknown>; backlog?: string[]; logDir?: string; tracker?: SyncTracker } = {}): Rig {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'model-costs.yml'), 'default: { input: 5, output: 25 }\n');
  const pricing = new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent());
  const history = new HistoryLog(path.join(dir, 'repositories'), pricing, Logger.silent());
  const tracker = options.tracker ?? new SyncTracker(options.issues ?? [], options.backlog ?? null);
  tracker.issueRepository = () => 'acme/app';
  const runner = options.runner ?? hanging();
  const logDir = options.logDir ?? tempDir();
  const workflow = new StaticWorkflow(makeWorkflow(baseFront(tempDir(), options.front)));
  const orchestrator = new Orchestrator({
    workflow,
    runner,
    logger: Logger.silent(),
    env: {},
    logDir,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => tracker,
    pricing,
    history,
  });
  return { orchestrator, tracker, runner, workflow, logDir, history };
}

const line = (...names: string[]) => `Labels: ${names.map((name) => `\`${name}\``).join(', ')}`;
const body = (...lines: string[]) => ['Implement the thing.', '', ...lines, '', '## Acceptance', '- works'].join('\n');
const issueWith = (id: string, labelLine: string | null, extra: Partial<Issue> = {}) =>
  makeIssue({ id, identifier: `acme/app#${id}`, description: labelLine === null ? 'Implement the thing.' : body(labelLine), ...extra });
const blockedIssue = (id: string, labelLine: string | null, extra: Partial<Issue> = {}) => issueWith(id, labelLine, { dispatchable: false, ...extra });
const lower = (names: string[]) => names.map((name) => name.toLowerCase()).sort();

/** The snapshot row of an issue in `issues[]` or `blocked[]`. */
function rowOf(r: Rig, id: string): { missing_labels?: string[] } | undefined {
  const snap = r.orchestrator.snapshot() as unknown as { issues: Array<{ issue_id: string }>; blocked: Array<{ issue_id: string }> };
  return [...snap.issues, ...snap.blocked].find((row) => row.issue_id === id) as { missing_labels?: string[] } | undefined;
}

describe('label sync flow (#684, independent)', () => {
  it('adds the labels of the "Labels:" line that exist in the repository and are missing on the issue', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Model: fable', 'Effort: high'))] });
    for (const label of ['bug', 'Model: fable', 'Effort: high']) r.tracker.repo.add(label);
    await r.orchestrator.tickNow();
    assert.deepEqual(lower(r.tracker.labelsOf('a')), ['bug', 'effort: high', 'model: fable']);
    assert.deepEqual(lower(r.tracker.written()), ['bug', 'effort: high', 'model: fable']);
    assert.deepEqual(r.tracker.forbidden, []);
  });

  it('writes at most once per issue and poll, even with several labels', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Model: fable', 'Effort: high'))] });
    for (const label of ['bug', 'Model: fable', 'Effort: high']) r.tracker.repo.add(label);
    await r.orchestrator.tickNow();
    assert.equal(r.tracker.syncWrites.filter((write) => write.issueId === 'a').length, 1);
  });

  it('a label missing in the repository leaves the issue without it; once the label exists the next poll adds it', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Model: fable'))] });
    r.tracker.repo.add('bug');
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.labelsOf('a'), ['bug']);
    assert.deepEqual(rowOf(r, 'a')?.missing_labels?.map((name) => name.toLowerCase()), ['model: fable']);

    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.labelsOf('a'), ['bug'], 'a still missing label stays missing');
    assert.deepEqual(r.tracker.forbidden, [], 'the label is not created');

    r.tracker.repo.add('Model: fable');
    await r.orchestrator.tickNow();
    assert.deepEqual(lower(r.tracker.labelsOf('a')), ['bug', 'model: fable']);
    assert.deepEqual(rowOf(r, 'a')?.missing_labels ?? [], [], 'nothing is missing any more');
    assert.equal(r.tracker.written().filter((name) => name === 'model: fable').length, 1);
    assert.ok(!r.tracker.repo.has('model: fable'));
  });

  it('the same flow works for an issue that sits in a backlog column (read quietly, never started)', async () => {
    const r = rig({ backlog: ['Backlog'], issues: [issueWith('a', line('bug', 'Model: fable'), { state: 'Backlog' })] });
    r.tracker.repo.add('bug');
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.labelsOf('a'), ['bug']);
    r.tracker.repo.add('Model: fable');
    await r.orchestrator.tickNow();
    assert.deepEqual(lower(r.tracker.labelsOf('a')), ['bug', 'model: fable']);
    assert.equal(r.runner.sessions.length, 0, 'nothing is started from the backlog');
    const read = r.tracker.fetches.filter((fetch) => fetch.states.some((state) => state.toLowerCase() === 'backlog'));
    assert.ok(read.length > 0, 'the backlog column is read');
    assert.ok(read.every((fetch) => (fetch.quietStates ?? []).some((state) => state.toLowerCase() === 'backlog')), 'the backlog is read as a quiet state');
  });

  it('does not touch labels that are already set (no request for them, no write)', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Model: fable'), { labels: ['bug', 'model: fable'] })] });
    r.tracker.repo.add('bug');
    r.tracker.repo.add('Model: fable');
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.written(), []);
    assert.ok(!r.tracker.requested().includes('bug'));
    assert.ok(!r.tracker.requested().includes('model: fable'));
    assert.deepEqual(lower(r.tracker.labelsOf('a')), ['bug', 'model: fable']);
  });

  it('only asks for the labels that are missing on the issue and never removes labels the line does not name', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Effort: high'), { labels: ['bug', 'needs-review', 'Model: sonnet'] })] });
    for (const label of ['bug', 'Effort: high', 'needs-review']) r.tracker.repo.add(label);
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.requested(), ['effort: high']);
    assert.deepEqual(lower(r.tracker.labelsOf('a')), ['bug', 'effort: high', 'model: sonnet', 'needs-review']);
    assert.deepEqual(r.tracker.forbidden, []);
  });

  it('ignores Type, Complexity, needs-human and awaiting-checks in the line', async () => {
    const r = rig({ issues: [blockedIssue('a', line('Type: Bug', 'Complexity: M', 'needs-human', 'awaiting-checks', 'Model: fable'))] });
    for (const label of ['Type: Bug', 'Complexity: M', 'needs-human', 'awaiting-checks', 'Model: fable']) r.tracker.repo.add(label);
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.written(), ['model: fable']);
    assert.deepEqual(r.tracker.labelsOf('a'), ['model: fable']);
    assert.deepEqual(rowOf(r, 'a')?.missing_labels ?? [], []);
  });

  it('a line that names only ignored labels causes no write', async () => {
    const r = rig({ issues: [blockedIssue('a', line('Type: Feature', 'Complexity: L', 'needs-human'))] });
    for (const label of ['Type: Feature', 'Complexity: L', 'needs-human']) r.tracker.repo.add(label);
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.written(), []);
    assert.deepEqual(r.tracker.labelsOf('a'), []);
  });

  it('a label removed by hand is not set again on later polls', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Effort: high'))] });
    r.tracker.repo.add('bug');
    r.tracker.repo.add('Effort: high');
    await r.orchestrator.tickNow();
    assert.deepEqual(lower(r.tracker.labelsOf('a')), ['bug', 'effort: high']);
    const writes = r.tracker.syncWrites.length;

    r.tracker.set('a', { labels: ['bug'] }); // a human removes "Effort: high"
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.labelsOf('a'), ['bug'], 'the removed label stays removed');
    assert.equal(r.tracker.syncWrites.length, writes, 'no further write');
    assert.ok(!r.tracker.requested().slice(2).includes('effort: high'), 'it is not even requested again');
  });

  it('a label that was missing in the repository, synced later and removed by hand is not set a second time', async () => {
    const r = rig({ issues: [blockedIssue('a', line('Model: fable'))] });
    await r.orchestrator.tickNow();
    r.tracker.repo.add('Model: fable');
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.labelsOf('a'), ['model: fable']);
    r.tracker.set('a', { labels: [] });
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.labelsOf('a'), []);
    assert.equal(r.tracker.syncWrites.length, 1);
  });

  it('keeps the "already synced" memory over a restart: a new orchestrator on the same log directory does not set a removed label again', async () => {
    const logDir = tempDir();
    const first = rig({ logDir, issues: [blockedIssue('a', line('bug', 'Effort: high'))] });
    first.tracker.repo.add('bug');
    first.tracker.repo.add('Effort: high');
    await first.orchestrator.tickNow();
    assert.deepEqual(lower(first.tracker.labelsOf('a')), ['bug', 'effort: high']);
    await first.orchestrator.shutdown(1_000);

    first.tracker.set('a', { labels: ['bug'] }); // removed by hand while Symphony was down
    const writes = first.tracker.syncWrites.length;
    const second = rig({ logDir, tracker: first.tracker });
    await second.orchestrator.tickNow();
    await second.orchestrator.tickNow();
    assert.deepEqual(first.tracker.labelsOf('a'), ['bug']);
    assert.equal(first.tracker.syncWrites.length, writes, 'the restarted orchestrator writes nothing');
    await second.orchestrator.shutdown(1_000);
  });

  it('a restart without the saved state would set the label again (control for the restart test)', async () => {
    const first = rig({ issues: [blockedIssue('a', line('bug', 'Effort: high'))] });
    first.tracker.repo.add('bug');
    first.tracker.repo.add('Effort: high');
    await first.orchestrator.tickNow();
    await first.orchestrator.shutdown(1_000);
    first.tracker.set('a', { labels: ['bug'] });
    const writes = first.tracker.syncWrites.length;
    const second = rig({ logDir: tempDir(), tracker: first.tracker }); // another, empty log directory
    await second.orchestrator.tickNow();
    assert.equal(first.tracker.syncWrites.length, writes + 1, 'without the memory the label is set once more');
    await second.orchestrator.shutdown(1_000);
  });

  it('issues without a "Labels:" line behave as before: nothing is requested or written, the issue starts', async () => {
    const r = rig({ issues: [issueWith('a', null, { labels: ['bug'] }), makeIssue({ id: 'b', identifier: 'acme/app#b', description: null })] });
    r.tracker.repo.add('bug');
    r.tracker.repo.add('Model: fable');
    await r.orchestrator.tickNow();
    await until(() => r.runner.sessions.length === 2, 3_000, 'two sessions');
    assert.deepEqual(r.tracker.written(), []);
    assert.deepEqual(r.tracker.requested(), []);
    assert.deepEqual(r.tracker.labelsOf('a'), ['bug']);
    assert.deepEqual(r.tracker.forbidden, []);
    await r.orchestrator.shutdown(1_000);
  });

  it('a poll without missing labels writes nothing', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug'), { labels: ['bug'] }), blockedIssue('b', line('Effort: high'))] });
    r.tracker.repo.add('bug');
    await r.orchestrator.tickNow(); // "Effort: high" does not exist in the repository, "bug" is already set
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.syncWrites, []);
    assert.deepEqual(r.tracker.labelsOf('a'), ['bug']);
    assert.deepEqual(r.tracker.labelsOf('b'), []);
  });

  it('reads the repository labels at most once per poll for any number of issues', async () => {
    const issues = ['a', 'b', 'c', 'd'].map((id) => blockedIssue(id, line('bug', 'Effort: high', `Model: m${id}`)));
    const r = rig({ issues });
    r.tracker.repo.add('bug');
    r.tracker.repo.add('Effort: high');
    await r.orchestrator.tickNow();
    assert.ok(r.tracker.syncCalls.length <= 1, `one lookup call per poll, got ${r.tracker.syncCalls.length}`);
    assert.equal(r.tracker.syncWrites.length, 4, 'all four issues were written in that one call');
    const before = r.tracker.syncCalls.length;
    await r.orchestrator.tickNow();
    assert.ok(r.tracker.syncCalls.length - before <= 1, 'and again at most one call in the next poll');
  });

  it('a "Labels:" line in a comment does not trigger a sync; only the description counts', async () => {
    const r = rig({ issues: [blockedIssue('a', null)] });
    r.tracker.repo.add('bug');
    r.tracker.comments.set('a', [{ author: 'someone', createdAt: new Date('2026-01-02T00:00:00Z'), body: `Please add\n${line('bug')}\n`, url: 'https://github.com/acme/app/issues/a#c1' }]);
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.written(), []);
    assert.deepEqual(r.tracker.requested(), []);
    assert.deepEqual(r.tracker.labelsOf('a'), []);
  });

  it('a "Labels:" line that is not on its own line (indented or inside text) is not a line', async () => {
    const r = rig({
      issues: [
        blockedIssue('a', null, { description: 'Intro\n  Labels: `bug`\n' }),
        blockedIssue('b', null, { description: 'Please set Labels: `bug` here\n' }),
        blockedIssue('c', null, { description: 'Labels: bug, feature\n' }),
      ],
    });
    r.tracker.repo.add('bug');
    r.tracker.repo.add('feature');
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.written(), []);
    for (const id of ['a', 'b', 'c']) assert.deepEqual(r.tracker.labelsOf(id), []);
  });

  it('writes a timeline entry (lifecycle, info, detail.label) per synced label and no entry for labels that were not synced', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Effort: high', 'Model: fable'))] });
    r.tracker.repo.add('bug');
    r.tracker.repo.add('Effort: high');
    await r.orchestrator.tickNow();
    const events = (r.orchestrator.issueTimeline('acme/app#a')?.events ?? []).filter((event) => event.event === 'label_synced');
    assert.deepEqual(lower(events.map((event) => String(event.detail?.label))), ['bug', 'effort: high']);
    for (const event of events) {
      assert.equal(event.kind, 'lifecycle');
      assert.equal(event.level, 'info');
    }
    // later poll: the missing label shows up in the repository, it gets its own entry
    r.tracker.repo.add('Model: fable');
    await r.orchestrator.tickNow();
    const later = (r.orchestrator.issueTimeline('acme/app#a')?.events ?? []).filter((event) => event.event === 'label_synced');
    assert.deepEqual(lower(later.map((event) => String(event.detail?.label))), ['bug', 'effort: high', 'model: fable']);
  });

  it('writes a repository log entry (issue, title, label, state) per synced label', async () => {
    const r = rig({ issues: [blockedIssue('a', line('bug', 'Effort: high'), { title: 'Sync me', state: 'Todo' })] });
    r.tracker.repo.add('bug');
    r.tracker.repo.add('Effort: high');
    await r.orchestrator.tickNow();
    await until(() => readHistory(r.history.dir, 'acme/app').entries.some((entry) => entry.event === 'label_synced'), 3_000, 'label_synced in the log');
    const entries = readHistory(r.history.dir, 'acme/app').entries.filter((entry) => entry.event === 'label_synced');
    assert.deepEqual(lower(entries.map((entry) => entry.fields.label ?? '')), ['bug', 'effort: high']);
    for (const entry of entries) {
      assert.equal(entry.fields.issue, 'acme/app#a');
      assert.equal(entry.fields.title, 'Sync me');
      assert.equal(entry.fields.state, 'Todo');
    }
  });

  it('the notice "labels missing in the repository" blocks neither dispatch nor the stage: the issue starts and runs', async () => {
    const r = rig({ issues: [issueWith('a', line('bug', 'Model: nonexistent-in-repo'))] });
    r.tracker.repo.add('bug');
    await r.orchestrator.tickNow();
    await until(() => r.runner.sessions.length === 1, 3_000, 'the issue starts');
    assert.equal(r.runner.sessions[0]?.params.issue.id, 'a');
    assert.deepEqual(rowOf(r, 'a')?.missing_labels?.map((name) => name.toLowerCase()), ['model: nonexistent-in-repo']);
    assert.deepEqual(lower(r.tracker.labelsOf('a')), ['bug']);
    await r.orchestrator.shutdown(1_000);
  });

  it('a persistently failing label lookup does not block the issue for good: it starts within a few polls', async () => {
    const r = rig({ issues: [issueWith('a', line('bug'))] });
    r.tracker.repo.add('bug');
    r.tracker.syncError = 'boom';
    for (let poll = 0; poll < 10 && r.runner.sessions.length === 0; poll++) {
      await r.orchestrator.tickNow();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await until(() => r.runner.sessions.length === 1, 3_000, 'the issue starts');
    assert.deepEqual(r.tracker.written(), []);
    await r.orchestrator.shutdown(1_000);
  });

  it('reports the missing labels in the snapshot rows of issues[] and blocked[] and in the issue detail', async () => {
    const r = rig({ issues: [issueWith('run', line('bug', 'Model: missing-a')), blockedIssue('blk', line('Effort: missing-b'))] });
    r.tracker.repo.add('bug');
    await r.orchestrator.tickNow();
    await until(() => r.runner.sessions.length === 1, 3_000, 'the running issue starts');
    const snap = r.orchestrator.snapshot() as unknown as { issues: Array<{ issue_id: string; missing_labels: string[] }>; blocked: Array<{ issue_id: string; missing_labels: string[] }> };
    const inIssues = snap.issues.find((row) => row.issue_id === 'run');
    const inBlocked = snap.blocked.find((row) => row.issue_id === 'blk');
    assert.deepEqual(inIssues?.missing_labels.map((name) => name.toLowerCase()), ['model: missing-a']);
    assert.deepEqual(inBlocked?.missing_labels.map((name) => name.toLowerCase()), ['effort: missing-b']);
    const detail = r.orchestrator.issueDetail('acme/app#run') as unknown as { issue?: { missing_labels?: string[] } } | null;
    assert.deepEqual(detail?.issue?.missing_labels?.map((name) => name.toLowerCase()), ['model: missing-a']);
    await r.orchestrator.shutdown(1_000);
  });

  it('an issue without a line reports an empty missing_labels list', async () => {
    const r = rig({ issues: [blockedIssue('a', null)] });
    await r.orchestrator.tickNow();
    assert.deepEqual(rowOf(r, 'a')?.missing_labels, []);
  });

  describe('dispatch', () => {
    const front = { tracker: { kind: 'github_project', provider: { owner: 'acme', project_number: 1, token: 'test-token' }, active_states: ['Ready', 'In progress'] } };

    it('a Ready issue starts only after its existing labels are set, and its first run uses the model and effort of those labels', async () => {
      const seen: Array<{ labelsAtStart: string[]; model: string | null; effort: string | null; issueLabels: string[] }> = [];
      const holder: { tracker: SyncTracker | null } = { tracker: null };
      const runner = new FakeRunner((_turn, params) => {
        seen.push({
          labelsAtStart: holder.tracker?.labelsOf(params.issue.id) ?? [],
          model: params.config.model,
          effort: params.config.effort ?? null,
          issueLabels: [...params.issue.labels],
        });
        return new Promise(() => undefined);
      });
      const r = rig({ runner, front, issues: [issueWith('a', line('Model: fable', 'Effort: high'), { state: 'Ready', labels: [] })] });
      holder.tracker = r.tracker;
      r.tracker.repo.add('Model: fable');
      r.tracker.repo.add('Effort: high');
      await r.orchestrator.tickNow();
      await until(() => seen.length >= 1, 3_000, 'first run');
      assert.deepEqual(lower(seen[0]?.labelsAtStart ?? []), ['effort: high', 'model: fable'], 'the labels are on the issue when the run starts');
      assert.deepEqual(lower(seen[0]?.issueLabels ?? []), ['effort: high', 'model: fable'], 'the run gets the issue with its labels');
      assert.equal(seen[0]?.model, 'fable');
      assert.equal(seen[0]?.effort, 'high');
      assert.equal(r.runner.sessions.length, 1);
      await r.orchestrator.shutdown(1_000);
    });

    it('a Ready issue whose labels do not exist in the repository starts anyway, on the defaults', async () => {
      const r = rig({
        front: { ...front, claude: { model: 'opus', effort: 'medium' } },
        issues: [issueWith('a', line('Model: fable', 'Effort: high'), { state: 'Ready' })],
      });
      await r.orchestrator.tickNow();
      await until(() => r.runner.sessions.length === 1, 3_000, 'first run');
      assert.equal(r.runner.sessions[0]?.params.config.model, 'opus');
      assert.equal(r.runner.sessions[0]?.params.config.effort, 'medium');
      assert.deepEqual(r.tracker.written(), []);
      await r.orchestrator.shutdown(1_000);
    });

    it('the sync happens inside the same tick, before the start: one tick is enough', async () => {
      const r = rig({ front, issues: [issueWith('a', line('Effort: high'), { state: 'Ready' })] });
      r.tracker.repo.add('Effort: high');
      await r.orchestrator.tickNow();
      await until(() => r.runner.sessions.length === 1, 3_000, 'first run');
      assert.equal(r.tracker.syncCalls.length, 1);
      assert.equal(r.runner.sessions[0]?.params.config.effort, 'high');
      await r.orchestrator.shutdown(1_000);
    });
  });
});
