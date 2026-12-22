import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { CONTINUATION_DELAY_MS, issueRepositoryKey } from '../src/orchestrator/eligibility.ts';
import { Orchestrator, type RepositoriesResult } from '../src/orchestrator/orchestrator.ts';
import { workspaceKey } from '../src/workspace/manager.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #692 (group 3: pausing and draining a repository with a running agent), written from the
// acceptance criteria and the public interface only.

const BASE_SHA = '35bafa10e5e80f4cd45517c58e393a89a9c5fb14';

type Mode = 'hang' | 'ok' | 'fail';

interface Rig {
  orchestrator: Orchestrator;
  fake: FakeTracker;
  runner: FakeRunner;
  timers: ManualTimers;
  root: string;
  history: HistoryLog;
  /** Per issue identifier: how its turns end (default: hang until `end` is called). */
  modes: Map<string, Mode>;
  /** Ends the hanging turn of a running issue (true = success, false = failure). */
  end: Map<string, (success: boolean) => void>;
  /** Identifiers of issues whose turn was aborted through the session signal. */
  aborted: Set<string>;
  /** Every scope `setRepositoryScope` was called with, in order (sorted, null = every repository). */
  scopes: Array<string[] | null>;
}

interface RigOptions {
  repos?: string;
  issues?: ReturnType<typeof makeIssue>[];
  agent?: Record<string, unknown>;
}

function rig(options: RigOptions = {}): Rig {
  const env: NodeJS.ProcessEnv = { GITHUB_REPOSITORY: options.repos ?? 'owner/a,owner/b' };
  const tracker = { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 't', repositories: '$GITHUB_REPOSITORY' } };
  const root = tempDir();
  const workflow = new StaticWorkflow(makeWorkflow(baseFront(root, { tracker, agent: { max_concurrent_agents: 8, max_turns: 1, ...options.agent } })));
  const fake = new FakeTracker(options.issues ?? []);
  fake.issueRepository = (issue) => issueRepositoryKey(issue);
  fake.checkRepository = async (name) => ({
    repository: name,
    checked_at: '2026-12-22T10:00:00.000Z',
    access: { ok: true, permission: 'write', reason: null, message: 'access ok' },
    board: { reachable: true, title: 'Board', url: null, has_issues: true },
    labels: { missing: [] },
    hints: [],
  });
  const scopes: Array<string[] | null> = [];
  const original = fake.setRepositoryScope.bind(fake);
  fake.setRepositoryScope = (repositories) => {
    original(repositories);
    scopes.push(fake.scope === null ? null : [...fake.scope].sort());
  };
  const modes = new Map<string, Mode>();
  const end = new Map<string, (success: boolean) => void>();
  const aborted = new Set<string>();
  const runner = new FakeRunner((turn, params) => {
    const id = params.issue.identifier;
    const mode = modes.get(id) ?? 'hang';
    if (mode === 'ok') return { ok: true, turnId: String(turn), resultText: 'done' };
    if (mode === 'fail') return { ok: false, turnId: String(turn), code: 'turn_failed', message: 'boom' };
    return new Promise((resolve) => {
      end.set(id, (success) => resolve(success ? { ok: true, turnId: String(turn), resultText: 'done' } : { ok: false, turnId: String(turn), code: 'turn_failed', message: 'boom' }));
      params.signal.addEventListener('abort', () => {
        aborted.add(id);
        resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' });
      });
    });
  });
  const timers = new ManualTimers();
  const dir = tempDir();
  const history = new HistoryLog(path.join(dir, 'repositories'), new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent()), Logger.silent());
  const orchestrator = new Orchestrator({
    workflow,
    runner,
    logger: Logger.silent(),
    env,
    logDir: null,
    clock: new ManualClock(),
    timers,
    createAdapter: () => fake,
    history,
  });
  return { orchestrator, fake, runner, timers, root, history, modes, end, aborted, scopes };
}

type Ok = Extract<RepositoriesResult, { ok: true }>;

function ok(result: RepositoriesResult): Ok {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Ok;
}

const issueOf = (repo: string, n: number, extra: Partial<ReturnType<typeof makeIssue>> = {}) => makeIssue({ id: `${repo}-${n}`, identifier: `${repo}#${n}`, ...extra });
const snap = (r: Rig) => r.orchestrator.snapshot();
const runningIds = (r: Rig) => snap(r).running.map((row) => row.issue_identifier).sort();
const retryIds = (r: Rig) => snap(r).retrying.map((row) => row.issue_identifier).sort();
const pausedIds = (r: Rig) => snap(r).paused.map((row) => (row as { issue_identifier: string }).issue_identifier).sort();
const boardIds = (r: Rig) => {
  const s = snap(r);
  return [...s.issues, ...s.queue, ...s.blocked].map((row) => (row as { issue_identifier: string }).issue_identifier);
};
const sessionsOf = (r: Rig, identifier: string) => r.runner.sessions.filter((session) => session.params.issue.identifier === identifier);
const queueItem = (r: Rig, identifier: string) => snap(r).queue.find((row) => row.issue_identifier === identifier);
const rowOf = (r: Rig, name: string) => snap(r).repository_order.repositories.find((row) => row.name.toLowerCase() === name);
const names = (r: Rig) => snap(r).repository_order.repositories.map((row) => row.name.toLowerCase());
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const lastScope = (r: Rig) => (r.fake.scope === null ? null : [...r.fake.scope].sort());
const REMOVED = (name: string) => ({ ok: false, reason: 'not_eligible', message: `repository ${name} was removed from this instance` });

/** Fires the retry timers (continuation and failure backoffs) only, never a watchdog. */
const fireRetries = (r: Rig) => [CONTINUATION_DELAY_MS, 10_000, 20_000, 40_000].forEach((ms) => r.timers.fire(ms));

async function drive(r: Rig, done: () => boolean, what: string): Promise<void> {
  const started = Date.now();
  while (!done()) {
    if (Date.now() - started > 5_000) throw new Error(`timed out waiting for ${what}`);
    await r.orchestrator.tickNow();
    fireRetries(r);
    await settle(10);
  }
}

/** a#1 and b#1 run; b#1 hangs. */
async function twoRunning(options: RigOptions = {}): Promise<Rig> {
  const r = rig({ issues: [issueOf('owner/a', 1), issueOf('owner/b', 1)], ...options });
  await r.orchestrator.tickNow();
  await until(() => runningIds(r).length === 2 && r.end.has('owner/b#1'), 3_000, 'a#1 and b#1 running');
  return r;
}

describe('a paused repository with a running agent (#692, independent)', () => {
  it('criterion 1: no new session over tick, board change or forceStart; the agent runs on; waiting issues show repository_hold; resume starts them at the next tick', async () => {
    const r = await twoRunning();
    r.fake.issues.set('owner/a-2', issueOf('owner/a', 2));
    r.fake.issues.set('owner/b-2', issueOf('owner/b', 2));
    r.fake.issues.set('owner/b-3', issueOf('owner/b', 3));

    const paused = ok(await r.orchestrator.pauseRepository('owner/b'));
    assert.equal(paused.changed, true);
    assert.equal(rowOf(r, 'owner/b')?.paused, true);

    await r.orchestrator.tickNow();
    await until(() => sessionsOf(r, 'owner/a#2').length === 1, 3_000, 'a#2 (control: the tick works) started');
    await r.orchestrator.tickNow();
    await settle();
    assert.deepEqual(runningIds(r), ['owner/a#1', 'owner/a#2', 'owner/b#1'], 'the running agent goes on, nothing new in b');
    assert.equal(sessionsOf(r, 'owner/b#2').length + sessionsOf(r, 'owner/b#3').length, 0);
    assert.equal(sessionsOf(r, 'owner/b#1')[0]?.stopped, false, 'the running agent was not stopped');
    assert.equal(r.aborted.size, 0);
    for (const identifier of ['owner/b#2', 'owner/b#3']) {
      const item = queueItem(r, identifier);
      assert.ok(item, `${identifier} is waiting in the queue`);
      assert.equal(item?.decision, 'wait');
      assert.equal(item?.reason.code, 'repository_hold');
    }

    // A change on the board does not lift the pause: it hangs on the repository.
    r.fake.set('owner/b-2', { state: 'In progress' });
    r.fake.set('owner/b-3', { updated_at: new Date('2026-12-22T09:00:00Z') });
    await r.orchestrator.tickNow();
    await settle();
    assert.equal(rowOf(r, 'owner/b')?.paused, true);
    assert.equal(queueItem(r, 'owner/b#2')?.reason.code, 'repository_hold');
    assert.equal(queueItem(r, 'owner/b#3')?.reason.code, 'repository_hold');
    assert.equal(sessionsOf(r, 'owner/b#2').length + sessionsOf(r, 'owner/b#3').length, 0);

    // "Start now" does not start it either.
    const forced = await r.orchestrator.forceStart('owner/b#3');
    assert.equal(forced.ok, false);
    await settle();
    assert.equal(sessionsOf(r, 'owner/b#3').length, 0);
    assert.equal(runningIds(r).includes('owner/b#3'), false);

    // Resume: the waiting issues start at the next tick.
    const resumed = ok(await r.orchestrator.resumeRepository('owner/b'));
    assert.equal(resumed.changed, true);
    assert.equal(rowOf(r, 'owner/b')?.paused, false);
    await r.orchestrator.tickNow();
    await until(() => sessionsOf(r, 'owner/b#2').length === 1 && sessionsOf(r, 'owner/b#3').length === 1, 3_000, 'b#2 and b#3 started after resume');
    assert.equal(runningIds(r).includes('owner/b#1'), true, 'the first agent never stopped');
    assert.equal(r.aborted.size, 0);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 1: a continuation is not started while the repository is paused and starts after the resume', async () => {
    const r = await twoRunning({ agent: { max_continuations: 5 } });
    r.modes.set('owner/b#1', 'ok');
    r.end.get('owner/b#1')?.(true);
    await until(() => retryIds(r).includes('owner/b#1'), 3_000, 'continuation retry of b#1');
    assert.equal(snap(r).retrying.find((row) => row.issue_identifier === 'owner/b#1')?.kind, 'continuation');
    assert.equal(sessionsOf(r, 'owner/b#1').length, 1);

    ok(await r.orchestrator.pauseRepository('owner/b'));
    r.timers.fire(CONTINUATION_DELAY_MS);
    await settle();
    await r.orchestrator.tickNow();
    await settle();
    assert.equal(sessionsOf(r, 'owner/b#1').length, 1, 'the retry timer starts no continuation while paused');
    assert.equal(runningIds(r).includes('owner/b#1'), false);

    ok(await r.orchestrator.resumeRepository('owner/b'));
    await drive(r, () => sessionsOf(r, 'owner/b#1').length >= 2, 'the continuation after the resume');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 1: a failure retry is not started while the repository is paused and starts after the resume', async () => {
    const r = await twoRunning();
    r.modes.set('owner/b#1', 'fail');
    r.end.get('owner/b#1')?.(false);
    await until(() => retryIds(r).includes('owner/b#1'), 3_000, 'failure retry of b#1');
    assert.equal(sessionsOf(r, 'owner/b#1').length, 1);

    ok(await r.orchestrator.pauseRepository('owner/b'));
    r.timers.fire(10_000);
    await settle();
    await r.orchestrator.tickNow();
    await settle();
    assert.equal(sessionsOf(r, 'owner/b#1').length, 1, 'the retry timer starts no retry while paused');
    assert.equal(runningIds(r).includes('owner/b#1'), false);
    assert.deepEqual(runningIds(r), ['owner/a#1'], 'the other repository is not affected');

    ok(await r.orchestrator.resumeRepository('owner/b'));
    await drive(r, () => sessionsOf(r, 'owner/b#1').length >= 2, 'the retry after the resume');
    await r.orchestrator.shutdown(1_000);
  });
});

describe('a removed repository with a running agent (#692, independent)', () => {
  it('criterion 2: the agent is not stopped as not visible over several ticks, nothing new starts, and it ends normally', async () => {
    const r = await twoRunning();
    r.fake.issues.set('owner/a-2', issueOf('owner/a', 2));
    r.fake.issues.set('owner/b-2', issueOf('owner/b', 2));
    const removed = ok(await r.orchestrator.removeRepository('owner/b'));
    assert.equal(removed.changed, true);
    assert.deepEqual(names(r), ['owner/a']);

    for (let i = 0; i < 3; i++) {
      await r.orchestrator.tickNow();
      await settle();
    }
    await until(() => sessionsOf(r, 'owner/a#2').length === 1, 3_000, 'a#2 (control) started');
    assert.deepEqual(runningIds(r), ['owner/a#1', 'owner/a#2', 'owner/b#1'], 'the agent of the removed repository stays alive');
    assert.equal(sessionsOf(r, 'owner/b#1')[0]?.stopped, false, 'not stopped');
    assert.equal(r.aborted.size, 0, 'not aborted');
    assert.equal(sessionsOf(r, 'owner/b#2').length, 0, 'no new session in the removed repository');

    // It ends like any agent: the issue leaves the active states and the turn succeeds.
    r.fake.set('owner/b-1', { state: 'Human Review' });
    r.end.get('owner/b#1')?.(true);
    await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
    assert.equal(r.aborted.size, 0);
    assert.equal(sessionsOf(r, 'owner/b#1').length, 1);
    await drive(r, () => retryIds(r).every((id) => !id.startsWith('owner/b')) && sessionsOf(r, 'owner/b#2').length === 0, 'the claim of b#1 is gone');
    assert.equal(sessionsOf(r, 'owner/b#2').length, 0);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 2: resetRepositories drops a dashboard-added repository the same way: the running agent lives, nothing new starts', async () => {
    const r = rig({ issues: [issueOf('owner/a', 1), issueOf('owner/new', 1)] });
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 2 && r.end.has('owner/new#1'), 3_000, 'a#1 and new#1 running');
    r.fake.issues.set('owner/new-2', issueOf('owner/new', 2));
    r.fake.issues.set('owner/a-2', issueOf('owner/a', 2));

    const reset = ok(await r.orchestrator.resetRepositories());
    assert.equal(reset.changed, true);
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    for (let i = 0; i < 3; i++) {
      await r.orchestrator.tickNow();
      await settle();
    }
    await until(() => sessionsOf(r, 'owner/a#2').length === 1, 3_000, 'a#2 (control) started');
    assert.equal(runningIds(r).includes('owner/new#1'), true, 'the agent of the dropped repository stays alive');
    assert.equal(r.aborted.size, 0, 'not aborted');
    assert.equal(sessionsOf(r, 'owner/new#2').length, 0, 'no new session');
    assert.equal(r.fake.scope?.includes('owner/new'), true, 'still in the adapter scope while the agent runs');
    assert.deepEqual(await r.orchestrator.forceStart('owner/new#2'), REMOVED('owner/new'));

    r.fake.set('owner/new-1', { state: 'Human Review' });
    r.end.get('owner/new#1')?.(true);
    await until(() => !runningIds(r).includes('owner/new#1'), 3_000, 'new#1 ended');
    assert.equal(r.aborted.size, 0);
    await drive(r, () => lastScope(r)?.includes('owner/new') === false, 'the scope shrinks');
    assert.deepEqual(lastScope(r), ['owner/a', 'owner/b']);
    await r.orchestrator.shutdown(1_000);
  });

  for (const variant of [
    { name: 'continuation', mode: 'ok' as const, success: true, delay: CONTINUATION_DELAY_MS },
    { name: 'failure retry', mode: 'fail' as const, success: false, delay: 10_000 },
  ]) {
    it(`criterion 2/4: the retry timer of a ${variant.name} that appears after the removal releases the claim and starts no session`, async () => {
      const r = await twoRunning();
      ok(await r.orchestrator.removeRepository('owner/b'));
      r.modes.set('owner/b#1', variant.mode);
      r.end.get('owner/b#1')?.(variant.success);
      await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
      await settle();

      // Whether the entry is still there or not: it is found under its identifier and refused with the removal message.
      assert.deepEqual(await r.orchestrator.forceStart('owner/b#1'), REMOVED('owner/b'));
      r.timers.fire(variant.delay);
      await settle();
      assert.equal(sessionsOf(r, 'owner/b#1').length, 1, 'neither continuation nor retry');
      assert.deepEqual(retryIds(r), [], 'the claim is released');
      assert.equal(snap(r).counts.claimed, 1, 'only the claim of a#1 is left');
      assert.deepEqual(runningIds(r), ['owner/a#1']);
      await r.orchestrator.tickNow();
      await settle();
      assert.equal(sessionsOf(r, 'owner/b#1').length, 1);
      await r.orchestrator.shutdown(1_000);
    });

    it(`criterion 4: the start of a tick releases the ${variant.name} entry of a draining repository without a new session`, async () => {
      const r = await twoRunning();
      ok(await r.orchestrator.removeRepository('owner/b'));
      r.modes.set('owner/b#1', variant.mode);
      r.end.get('owner/b#1')?.(variant.success);
      await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
      await settle();

      await r.orchestrator.tickNow();
      await settle();
      assert.deepEqual(retryIds(r), [], 'the waiting retry is gone after the tick');
      assert.equal(snap(r).counts.claimed, 1, 'its claim is gone');
      fireRetries(r);
      await r.orchestrator.tickNow();
      await settle();
      assert.equal(sessionsOf(r, 'owner/b#1').length, 1);
      assert.equal(runningIds(r).includes('owner/b#1'), false);
      await r.orchestrator.shutdown(1_000);
    });
  }
});

describe('the draining set (#692, independent)', () => {
  it('criterion 3: the adapter scope keeps the draining repository while its agent runs and shrinks afterwards', async () => {
    const r = await twoRunning();
    assert.deepEqual(lastScope(r), ['owner/a', 'owner/b']);
    const mark = r.scopes.length;
    ok(await r.orchestrator.removeRepository('owner/b'));
    for (let i = 0; i < 3; i++) {
      await r.orchestrator.tickNow();
      await settle();
      assert.ok(lastScope(r)?.includes('owner/b'), `scope after tick ${i + 1} still contains the draining repository`);
    }
    assert.ok(r.scopes.length > mark, 'the scope was set again');
    for (const scope of r.scopes.slice(mark)) assert.ok(scope?.includes('owner/b'), `scope ${JSON.stringify(scope)} contains owner/b`);
    assert.ok(lastScope(r)?.includes('owner/a'));

    r.fake.set('owner/b-1', { state: 'Human Review' });
    r.end.get('owner/b#1')?.(true);
    await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
    await drive(r, () => lastScope(r)?.includes('owner/b') === false, 'the scope shrinks');
    assert.deepEqual(lastScope(r), ['owner/a'], 'the scope is the effective list again');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 3: after addRepository the repository is served again at once and is no longer refused', async () => {
    const r = await twoRunning();
    ok(await r.orchestrator.removeRepository('owner/b'));
    await r.orchestrator.tickNow();
    r.fake.issues.set('owner/b-2', issueOf('owner/b', 2));
    await r.orchestrator.tickNow();
    await settle();
    assert.equal(sessionsOf(r, 'owner/b#2').length, 0, 'control: refused while draining');
    assert.deepEqual(await r.orchestrator.forceStart('owner/b#99'), REMOVED('owner/b'), 'control: refused while draining');

    const added = ok(await r.orchestrator.addRepository({ name: 'owner/b' }));
    assert.equal(added.changed, true);
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    const forced = await r.orchestrator.forceStart('owner/b#99');
    assert.equal(forced.ok, false);
    assert.equal(forced.ok === false && forced.reason, 'not_found', 'no longer draining: an unknown issue is simply not found');

    await r.orchestrator.tickNow();
    await until(() => sessionsOf(r, 'owner/b#2').length === 1, 3_000, 'b#2 started after the re-add');
    assert.equal(runningIds(r).includes('owner/b#1'), true, 'the old agent kept running');
    assert.equal(r.aborted.size, 0);
    assert.ok(lastScope(r)?.includes('owner/b'));

    // Ending the old agent does not take the repository out of the scope again.
    r.fake.set('owner/b-1', { state: 'Human Review' });
    r.end.get('owner/b#1')?.(true);
    await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
    await drive(r, () => retryIds(r).every((id) => id !== 'owner/b#1'), 'b#1 retry gone');
    await r.orchestrator.tickNow();
    assert.ok(lastScope(r)?.includes('owner/b'), 'still in the effective list');
    assert.equal(runningIds(r).includes('owner/b#2'), true);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('issues of a draining repository (#692, independent)', () => {
  it('criterion 4: they are cut from the fetched issues (not on the board, no session, no label sync) and forceStart refuses them before not_found', async () => {
    const r = await twoRunning();
    r.fake.repositoryLabels.add('bug');
    r.fake.issues.set('owner/a-2', issueOf('owner/a', 2, { description: 'Labels: `bug`' }));
    r.fake.issues.set('owner/b-2', issueOf('owner/b', 2, { description: 'Labels: `bug`' }));
    ok(await r.orchestrator.removeRepository('owner/b'));
    await r.orchestrator.tickNow();
    await until(() => sessionsOf(r, 'owner/a#2').length === 1, 3_000, 'a#2 (control) started');
    await r.orchestrator.tickNow();
    await settle();

    assert.deepEqual(
      r.fake.labelWrites.map((write) => write.issueId),
      ['owner/a-2'],
      'the label sync wrote for the control only',
    );
    assert.equal(boardIds(r).includes('owner/b#2'), false, 'the waiting issue is not on the board any more');
    assert.equal(queueItem(r, 'owner/b#2'), undefined);
    assert.equal(sessionsOf(r, 'owner/b#2').length, 0);
    assert.equal(r.aborted.size, 0);
    assert.equal(runningIds(r).includes('owner/b#1'), true);

    // The check is by repository, before not_found: an issue the board does not know is refused as well.
    assert.deepEqual(await r.orchestrator.forceStart('owner/b#2'), REMOVED('owner/b'));
    assert.deepEqual(await r.orchestrator.forceStart('owner/b#12345'), REMOVED('owner/b'));
    const control = await r.orchestrator.forceStart('owner/a#12345');
    assert.equal(control.ok, false);
    assert.equal(control.ok === false && control.reason, 'not_found', 'control: an unknown issue of a served repository');
    assert.equal(sessionsOf(r, 'owner/b#2').length, 0);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: removing releases the waiting retry and the paused issue of the repository at once, the running agent stays', async () => {
    const r = rig({ agent: { max_continuations: 1 }, issues: [issueOf('owner/a', 1), issueOf('owner/b', 1), issueOf('owner/b', 2), issueOf('owner/b', 3)] });
    r.modes.set('owner/b#2', 'fail');
    r.modes.set('owner/b#3', 'ok');
    await r.orchestrator.tickNow();
    await until(() => r.end.has('owner/b#1') && retryIds(r).includes('owner/b#2') && retryIds(r).includes('owner/b#3'), 3_000, 'b#2 failure retry and b#3 continuation retry');
    r.timers.fire(CONTINUATION_DELAY_MS);
    await until(() => sessionsOf(r, 'owner/b#3').length === 2 && retryIds(r).includes('owner/b#3'), 3_000, 'second b#3 session');
    r.timers.fire(CONTINUATION_DELAY_MS);
    await until(() => pausedIds(r).includes('owner/b#3'), 3_000, 'b#3 paused');
    assert.deepEqual(retryIds(r), ['owner/b#2']);
    assert.equal(snap(r).counts.claimed, 4);

    ok(await r.orchestrator.removeRepository('owner/b'));
    assert.deepEqual(retryIds(r), [], 'the waiting retry is released');
    assert.deepEqual(pausedIds(r), [], 'the paused issue is released');
    assert.equal(snap(r).counts.claimed, 2, 'only a#1 and the running b#1 hold a claim');
    assert.equal(runningIds(r).includes('owner/b#1'), true, 'the running agent stays');
    assert.equal(r.aborted.size, 0);

    r.timers.fire(10_000);
    r.timers.fire(CONTINUATION_DELAY_MS);
    await r.orchestrator.tickNow();
    await settle();
    assert.equal(sessionsOf(r, 'owner/b#2').length, 1);
    assert.equal(sessionsOf(r, 'owner/b#3').length, 2);
    assert.deepEqual(await r.orchestrator.forceStart('owner/b#3'), REMOVED('owner/b'));
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: a retry that waits in a draining repository is released at the start of a tick (no timer needed)', async () => {
    const r = await twoRunning();
    ok(await r.orchestrator.removeRepository('owner/b'));
    r.modes.set('owner/b#1', 'fail');
    r.end.get('owner/b#1')?.(false);
    await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
    await r.orchestrator.tickNow();
    assert.deepEqual(retryIds(r), []);
    assert.equal(snap(r).counts.claimed, 1);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('a removed repository without an agent or a claim (#692, independent)', () => {
  it('criterion 5: it does not drain: its issue is not touched at all and the scope shrinks', async () => {
    const r = rig({ issues: [issueOf('owner/a', 1), issueOf('owner/b', 1)] });
    // Nothing has run yet, so b has neither an agent nor a claim.
    ok(await r.orchestrator.removeRepository('owner/b'));
    await r.orchestrator.tickNow();
    await until(() => sessionsOf(r, 'owner/a#1').length === 1, 3_000, 'a#1 started');
    await r.orchestrator.tickNow();
    await settle();
    assert.deepEqual(runningIds(r), ['owner/a#1']);
    assert.equal(sessionsOf(r, 'owner/b#1').length, 0);
    assert.equal(boardIds(r).includes('owner/b#1'), false, 'not on the board');
    assert.equal(snap(r).counts.claimed, 1);
    assert.deepEqual(lastScope(r), ['owner/a'], 'the scope shrank at once');
    for (const scope of r.scopes) assert.equal(scope?.includes('owner/b'), false, `scope ${JSON.stringify(scope)} never contains owner/b`);
    const control = await r.orchestrator.forceStart('owner/b#1');
    assert.equal(control.ok, false);
    assert.equal(control.ok === false && control.reason, 'not_found', 'not draining: the issue is simply unknown');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 5: a repository that ran earlier but is idle when removed does not drain either', async () => {
    const r = await twoRunning();
    r.fake.set('owner/b-1', { state: 'Human Review' });
    r.end.get('owner/b#1')?.(true);
    await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
    // The continuation entry of b#1 releases its claim once the issue is no longer active.
    await drive(r, () => snap(r).counts.claimed === 1, 'the claim of b#1 is gone');
    ok(await r.orchestrator.removeRepository('owner/b'));
    await r.orchestrator.tickNow();
    assert.deepEqual(lastScope(r), ['owner/a']);
    const result = await r.orchestrator.forceStart('owner/b#1');
    assert.equal(result.ok === false && result.reason, 'not_found', 'not draining');
    await r.orchestrator.shutdown(1_000);
  });
});

describe('workspaces and logs of a removed repository (#692, independent)', () => {
  it('criterion 6: the workspace directory and the repository log stay after the agent ended and the repository drained', async () => {
    const r = await twoRunning();
    const workspace = path.join(r.root, workspaceKey('owner/b#1'));
    assert.ok(fs.existsSync(workspace), 'control: the workspace exists while the agent runs');
    const logBefore = readHistory(r.history.dir, 'owner/b').entries.length;
    assert.ok(logBefore > 0, 'control: the repository log has entries');

    ok(await r.orchestrator.removeRepository('owner/b'));
    r.fake.set('owner/b-1', { state: 'Human Review' });
    r.end.get('owner/b#1')?.(true);
    await until(() => !runningIds(r).includes('owner/b#1'), 3_000, 'b#1 ended');
    await drive(r, () => lastScope(r)?.includes('owner/b') === false, 'the repository drained');
    assert.ok(fs.existsSync(workspace), 'the workspace is not deleted');
    const entries = readHistory(r.history.dir, 'owner/b').entries;
    assert.ok(entries.length >= logBefore, 'the repository log keeps its entries');
    assert.ok(entries.some((entry) => entry.event === 'repository_removed'), 'and has the removal');
    await r.orchestrator.shutdown(1_000);
  });
});

describe('the tasks page (#692, independent)', () => {
  // REGRESSION (green at the base commit by design): the page must not change in this issue.
  it('criterion 7: src/http/tasks-page.ts is identical to the base commit', (t) => {
    const cwd = path.resolve(import.meta.dirname, '..');
    const git = (...args: string[]): string | null => {
      try {
        return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      } catch {
        return null;
      }
    };
    const base = git('rev-parse', `${BASE_SHA}:src/http/tasks-page.ts`);
    const head = git('rev-parse', 'HEAD:src/http/tasks-page.ts');
    const worktree = git('hash-object', 'src/http/tasks-page.ts');
    if (base === null || head === null || worktree === null) {
      t.skip('git or the base commit is not available');
      return;
    }
    assert.equal(head, base, 'committed page');
    assert.equal(worktree, base, 'page in the working tree');
  });
});
