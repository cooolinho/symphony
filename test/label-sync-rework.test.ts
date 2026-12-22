import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { Issue } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Review findings of #684, round 2: the label sync must not hide a released issue's archive, holds only the first
// start and is no tracker error.

function rig(issues: Issue[], options: { logDir?: string | null } = {}) {
  const tracker = new FakeTracker(issues);
  tracker.issueRepository = () => 'acme/app';
  tracker.backlogColumns = () => ['Backlog'];
  const lines: string[] = [];
  const logger = Logger.create({ sinks: [{ name: 'memory', write: (line) => lines.push(line) }], level: 'info' });
  const runner = new FakeRunner();
  const timers = new ManualTimers();
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(baseFront(tempDir()))),
    runner,
    logger,
    env: {},
    logDir: options.logDir ?? tempDir(),
    clock: new ManualClock(),
    timers,
    createAdapter: () => tracker,
  });
  return { orchestrator, tracker, runner, timers, lines };
}

/** Runs the issue once; the run moves it to the backlog, and the orchestrator releases (archives) it. */
async function runAndRelease(s: ReturnType<typeof rig>, id: string) {
  s.runner.script = (turn) => {
    s.tracker.set(id, { state: 'Backlog' });
    return { ok: true, turnId: String(turn), resultText: 'done' };
  };
  await s.orchestrator.tickNow();
  await until(() => s.orchestrator.snapshot().retrying.length === 1, 3_000, 'continuation retry');
  s.timers.fire(1_000);
  await until(() => s.orchestrator.snapshot().counts.claimed === 0, 3_000, 'released');
}

describe('label sync and the issue archive', () => {
  it('keeps the archived sessions of a released issue whose declared label is missing in the repository', async () => {
    const s = rig([makeIssue({ id: 'a', description: 'Body\n\nLabels: `Model: fable`' })]);
    await runAndRelease(s, 'a');
    assert.equal(s.orchestrator.issueDetail('acme/app#a')?.status, 'finished');
    const timelineBefore = s.orchestrator.issueTimeline('acme/app#a')?.events.length ?? 0;
    assert.ok(timelineBefore > 0);

    for (let i = 0; i < 3; i++) await s.orchestrator.tickNow();

    const detail = s.orchestrator.issueDetail('acme/app#a');
    assert.equal(detail?.status, 'finished', 'the archive answers, not an empty sync record');
    assert.equal(detail?.attempts.runs, 1);
    assert.equal(detail?.sessions.length, 1);
    assert.deepEqual((detail?.issue as { missing_labels?: string[] } | null)?.missing_labels, ['Model: fable']);
    assert.equal(s.orchestrator.issueTimeline('acme/app#a')?.events.length, timelineBefore);
  });

  it('puts label_synced onto the archived timeline of a released issue', async () => {
    const s = rig([makeIssue({ id: 'a', description: 'Labels: `Model: fable`' })]);
    await runAndRelease(s, 'a');
    s.tracker.repositoryLabels.add('Model: fable');
    await s.orchestrator.tickNow();

    assert.deepEqual(s.tracker.labelWrites, [{ issueId: 'a', names: ['Model: fable'] }]);
    const detail = s.orchestrator.issueDetail('acme/app#a');
    assert.equal(detail?.status, 'finished');
    assert.equal(detail?.sessions.length, 1);
    const events = s.orchestrator.issueTimeline('acme/app#a')?.events ?? [];
    assert.ok(events.some((event) => event.event === 'run_finished'), 'the archived timeline is kept');
    assert.deepEqual(events.filter((event) => event.event === 'label_synced').map((event) => event.detail), [{ label: 'Model: fable' }]);
  });
});

describe('label sync failures', () => {
  it('does not hold a later start of an issue that already ran', async () => {
    const s = rig([makeIssue({ id: 'a', description: 'Labels: `Model: fable`' })]);
    await runAndRelease(s, 'a');
    s.tracker.repositoryLabels.add('Model: fable');
    s.tracker.failLabelSync = 'rate limited';
    s.runner.script = () => new Promise(() => undefined);
    s.tracker.set('a', { state: 'Todo' });
    await s.orchestrator.tickNow();
    await until(() => s.runner.sessions.length === 2, 3_000, 'second session started in the same tick');
  });

  it('logs a failing sync once per series as a warning and never marks the tracker as failing', async () => {
    const s = rig([makeIssue({ id: 'b', state: 'Backlog', description: 'Labels: `Model: fable`' })]);
    s.tracker.repositoryLabels.add('Model: fable');
    s.tracker.failLabelSync = 'no write access';
    for (let i = 0; i < 4; i++) {
      await s.orchestrator.tickNow();
      assert.equal(s.orchestrator.snapshot().health.last_tracker_error, null, `tick ${i + 1}`);
    }
    const warnings = () => s.lines.filter((line) => line.includes('label sync failed; trying again next tick'));
    assert.equal(warnings().length, 1);
    s.tracker.failLabelSync = null;
    await s.orchestrator.tickNow();
    s.tracker.set('b', { labels: [] });
    // A new series after a success is logged again (the label was added, so it is settled; a second name fails).
    s.tracker.set('b', { description: 'Labels: `Model: fable`, `Effort: high`' });
    s.tracker.repositoryLabels.add('Effort: high');
    s.tracker.failLabelSync = 'no write access';
    await s.orchestrator.tickNow();
    await s.orchestrator.tickNow();
    assert.equal(warnings().length, 2);
  });
});
