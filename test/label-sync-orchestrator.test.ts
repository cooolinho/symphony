import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { Issue } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir } from './helpers.ts';

const LINE = 'Labels: `bug`, `Model: opus`';

interface Rig {
  orchestrator: Orchestrator;
  tracker: FakeTracker;
  runner: FakeRunner;
}

function rig(options: { issues: Issue[]; tracker?: FakeTracker; logDir?: string | null; history?: HistoryLog; front?: Record<string, unknown> }): Rig {
  const tracker = options.tracker ?? new FakeTracker(options.issues);
  tracker.issueRepository = () => 'acme/app';
  const runner = new FakeRunner(() => new Promise(() => undefined));
  const workflow = new StaticWorkflow(makeWorkflow(baseFront(tempDir(), options.front)));
  const orchestrator = new Orchestrator({
    workflow,
    runner,
    logger: Logger.silent(),
    env: {},
    logDir: options.logDir ?? null,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => tracker,
    ...(options.history !== undefined ? { history: options.history } : {}),
  });
  return { orchestrator, tracker, runner };
}

const labelsOf = (tracker: FakeTracker, id: string) => tracker.issues.get(id)?.labels ?? [];
const rowOf = (orchestrator: Orchestrator, id: string) => {
  const snapshot = orchestrator.snapshot();
  return [...snapshot.issues, ...snapshot.blocked].find((row) => (row as { issue_id: string }).issue_id === id) as
    | { missing_labels: string[] }
    | undefined;
};

describe('label sync from the Labels: line', () => {
  it('adds the declared labels the repository has, and no label it lacks', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: `Body\n\n${LINE}`, labels: ['keep-me'] })] });
    tracker.repositoryLabels.add('Bug');
    await orchestrator.tickNow();
    assert.deepEqual(tracker.labelWrites, [{ issueId: '1', names: ['bug'] }]);
    assert.deepEqual(labelsOf(tracker, '1'), ['keep-me', 'bug']);
    assert.equal(tracker.repositoryLabels.has('Model: opus'), false, 'no label is created');
    assert.deepEqual(rowOf(orchestrator, '1')?.missing_labels, ['Model: opus']);
  });

  it('adds a missing label once it exists in the repository, then drops the hint', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: 'Labels: `bug`' })] });
    await orchestrator.tickNow();
    assert.deepEqual(tracker.labelWrites, []);
    assert.deepEqual(rowOf(orchestrator, '1')?.missing_labels, ['bug']);
    tracker.repositoryLabels.add('bug');
    await orchestrator.tickNow();
    assert.deepEqual(tracker.labelWrites, [{ issueId: '1', names: ['bug'] }]);
    assert.deepEqual(rowOf(orchestrator, '1')?.missing_labels, []);
  });

  it('makes no lookup when the issue already has every declared label', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: LINE, labels: ['bug', 'model: opus'] })] });
    tracker.repositoryLabels.add('bug').add('Model: opus');
    await orchestrator.tickNow();
    await orchestrator.tickNow();
    assert.equal(tracker.calls.labelLookups, 0);
  });

  it('does not add a label again that was removed by hand', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: 'Labels: `bug`' })] });
    tracker.repositoryLabels.add('bug');
    await orchestrator.tickNow();
    assert.equal(tracker.labelWrites.length, 1);
    tracker.set('1', { labels: [] });
    for (let i = 0; i < 3; i++) await orchestrator.tickNow();
    assert.equal(tracker.labelWrites.length, 1);
    assert.deepEqual(labelsOf(tracker, '1'), []);
  });

  it('does not add a label again that was on the issue before and is removed by hand', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: 'Labels: `bug`', labels: ['bug'] })] });
    tracker.repositoryLabels.add('bug');
    await orchestrator.tickNow();
    tracker.set('1', { labels: [] });
    for (let i = 0; i < 3; i++) await orchestrator.tickNow();
    assert.deepEqual(tracker.labelWrites, []);
    assert.equal(tracker.calls.labelLookups, 0);
  });

  it('ignores issues without a Labels: line, and a line in a comment', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: 'Just a body' }), makeIssue({ id: '2', description: null })] });
    tracker.repositoryLabels.add('bug');
    tracker.comments.set('1', [{ id: 'c1', author: 'someone', body: 'Labels: `bug`', createdAt: new Date('2026-01-02T00:00:00Z') } as never]);
    await orchestrator.tickNow();
    assert.equal(tracker.calls.labelLookups, 0);
    assert.deepEqual(tracker.labelWrites, []);
  });

  it('ignores a line inside a fenced code block', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: '```\nLabels: `bug`\n```' })] });
    tracker.repositoryLabels.add('bug');
    await orchestrator.tickNow();
    assert.equal(tracker.calls.labelLookups, 0);
  });

  it('syncs several issues with one lookup per tick', async () => {
    const { orchestrator, tracker } = rig({
      issues: [makeIssue({ id: '1', description: 'Labels: `bug`' }), makeIssue({ id: '2', description: 'Labels: `bug`, `docs`' })],
    });
    tracker.repositoryLabels.add('bug').add('docs');
    await orchestrator.tickNow();
    assert.equal(tracker.calls.labelLookups, 1);
    assert.deepEqual(tracker.labelWrites, [{ issueId: '1', names: ['bug'] }, { issueId: '2', names: ['bug', 'docs'] }]);
  });

  it('never adds Type:, Complexity:, needs-human or awaiting-checks from the line', async () => {
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: 'Labels: `Type: Feature`, `Complexity: L`, `needs-human`, `awaiting-checks`' })] });
    for (const name of ['Type: Feature', 'Complexity: L', 'needs-human', 'awaiting-checks']) tracker.repositoryLabels.add(name);
    await orchestrator.tickNow();
    assert.equal(tracker.calls.labelLookups, 0);
    assert.deepEqual(labelsOf(tracker, '1'), []);
  });

  it('records label_synced on the timeline and in the repository history', async () => {
    const dir = tempDir();
    const history = new HistoryLog(path.join(dir, 'repositories'), new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent()), Logger.silent());
    const { orchestrator, tracker } = rig({ issues: [makeIssue({ id: '1', description: 'Labels: `bug`' })], history });
    tracker.repositoryLabels.add('bug');
    await orchestrator.tickNow();
    const events = orchestrator.issueTimeline('1')?.events.filter((event) => event.event === 'label_synced') ?? [];
    assert.deepEqual(events.map((event) => [event.kind, event.detail]), [['lifecycle', { label: 'bug' }]]);
    const logged = readHistory(history.dir, 'acme/app').entries.filter((entry) => entry.event === 'label_synced');
    assert.equal(logged.length, 1);
    assert.equal(logged[0]?.fields.issue, 'acme/app#1');
    assert.equal(logged[0]?.fields.label, 'bug');
    assert.equal(logged[0]?.fields.state, 'Todo');
  });

  it('remembers settled labels across a restart on the same log directory', async () => {
    const logDir = tempDir();
    const first = rig({ issues: [makeIssue({ id: '1', description: 'Labels: `bug`' })], logDir });
    first.tracker.repositoryLabels.add('bug');
    await first.orchestrator.tickNow();
    assert.equal(first.tracker.labelWrites.length, 1);
    assert.ok(fs.existsSync(path.join(logDir, 'labels', 'acme_app.json')));

    const tracker = new FakeTracker([makeIssue({ id: '1', description: 'Labels: `bug`' })]);
    tracker.repositoryLabels.add('bug');
    const second = rig({ issues: [], tracker, logDir });
    await second.orchestrator.tickNow();
    assert.deepEqual(tracker.labelWrites, [], 'a label removed while Symphony was down stays off');
    assert.equal(tracker.calls.labelLookups, 0);
  });

  it('remembers settled labels across a restart with another repository list', async () => {
    const logDir = tempDir();
    const first = rig({ issues: [makeIssue({ id: '1', description: 'Labels: `bug`' })], logDir });
    first.tracker.repositoryLabels.add('bug');
    await first.orchestrator.tickNow();
    assert.equal(first.tracker.labelWrites.length, 1);

    const tracker = new FakeTracker([makeIssue({ id: '1', description: 'Labels: `bug`' })]);
    tracker.repositoryLabels.add('bug');
    const front = { tracker: { kind: 'github_project', provider: { owner: 'acme', project_number: 1, token: 'test-token', repositories: 'acme/other,acme/app' } } };
    const second = rig({ issues: [], tracker, logDir, front });
    await second.orchestrator.tickNow();
    assert.deepEqual(tracker.labelWrites, []);
    assert.equal(tracker.calls.labelLookups, 0);
  });

  it('adds labels to backlog issues without listing or starting them', async () => {
    const tracker = new FakeTracker([makeIssue({ id: 'b', state: 'Backlog', description: 'Labels: `bug`' })]);
    tracker.backlogColumns = () => ['Backlog'];
    tracker.repositoryLabels.add('bug');
    const { orchestrator, runner } = rig({ issues: [], tracker });
    await orchestrator.tickNow();
    assert.deepEqual(tracker.labelWrites, [{ issueId: 'b', names: ['bug'] }]);
    assert.deepEqual(tracker.fetchOptions.at(-1)?.options, { quietStates: ['Backlog'] });
    assert.ok(tracker.fetchOptions.at(-1)?.states.includes('Backlog'));
    assert.equal(rowOf(orchestrator, 'b'), undefined);
    assert.equal(runner.sessions.length, 0);
    assert.equal(orchestrator.snapshot().counts.claimed, 0);
  });

  it('skips closed issues', async () => {
    const { orchestrator, tracker } = rig({
      issues: [makeIssue({ id: '1', description: 'Labels: `bug`', native_ref: { issue_state: 'CLOSED' } as never })],
    });
    tracker.repositoryLabels.add('bug');
    await orchestrator.tickNow();
    assert.equal(tracker.calls.labelLookups, 0);
  });
});
