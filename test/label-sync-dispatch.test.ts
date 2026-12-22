import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { Issue } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

function rig(issues: Issue[]) {
  const tracker = new FakeTracker(issues);
  tracker.issueRepository = () => 'acme/app';
  const writesAtStart: number[] = [];
  const runner = new FakeRunner(() => {
    writesAtStart.push(tracker.labelWrites.length);
    return new Promise(() => undefined);
  });
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(makeWorkflow(baseFront(tempDir(), { claude: { model: 'sonnet', effort: 'low' } }))),
    runner,
    logger: Logger.silent(),
    env: {},
    logDir: null,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => tracker,
  });
  return { orchestrator, tracker, runner, writesAtStart };
}

describe('label sync before the first start', () => {
  it('starts the first session with the model and effort of the Labels: line', async () => {
    const { orchestrator, tracker, runner, writesAtStart } = rig([makeIssue({ id: '1', description: 'Body\n\nLabels: `Model: opus`, `Effort: high`' })]);
    tracker.repositoryLabels.add('Model: opus').add('Effort: high');
    await orchestrator.tickNow();
    await until(() => runner.sessions.length === 1, 3_000, 'session started');
    const config = runner.sessions[0]?.params.config;
    assert.deepEqual([config?.model, config?.effort], ['opus', 'high']);
    assert.deepEqual(writesAtStart, [1], 'the labels were written before the run started');
  });

  it('holds the first start for three ticks while the sync fails, then starts without the labels', async () => {
    const { orchestrator, tracker, runner } = rig([makeIssue({ id: '1', description: 'Labels: `Model: opus`' })]);
    tracker.repositoryLabels.add('Model: opus');
    tracker.failLabelSync = 'rate limited';
    for (let i = 0; i < 3; i++) {
      await orchestrator.tickNow();
      assert.equal(runner.sessions.length, 0, `held in tick ${i + 1}`);
    }
    await orchestrator.tickNow();
    await until(() => runner.sessions.length === 1, 3_000, 'session started');
    assert.equal(runner.sessions[0]?.params.config.model, 'sonnet');
  });

  it('keeps the full hold for the first start when the sync already failed while the issue sat in the backlog', async () => {
    const { orchestrator, tracker, runner } = rig([makeIssue({ id: '1', state: 'Backlog', description: 'Labels: `Model: opus`' })]);
    tracker.backlogColumns = () => ['Backlog'];
    tracker.repositoryLabels.add('Model: opus');
    tracker.failLabelSync = 'rate limited';
    for (let i = 0; i < 5; i++) await orchestrator.tickNow();
    tracker.set('1', { state: 'Todo' });
    for (let i = 0; i < 3; i++) {
      await orchestrator.tickNow();
      assert.equal(runner.sessions.length, 0, `held in tick ${i + 1} after the backlog`);
    }
    tracker.failLabelSync = null;
    await orchestrator.tickNow();
    await until(() => runner.sessions.length === 1, 3_000, 'session started');
    assert.equal(runner.sessions[0]?.params.config.model, 'opus');
  });

  it('starts at once when a declared label is missing in the repository', async () => {
    const { orchestrator, runner } = rig([makeIssue({ id: '1', description: 'Labels: `Model: opus`' })]);
    await orchestrator.tickNow();
    await until(() => runner.sessions.length === 1, 3_000, 'session started');
    assert.equal(runner.sessions[0]?.params.config.model, 'sonnet');
    const row = orchestrator.snapshot().issues.find((candidate) => (candidate as { issue_id: string }).issue_id === '1') as { missing_labels: string[] } | undefined;
    assert.deepEqual(row?.missing_labels, ['Model: opus']);
  });
});
