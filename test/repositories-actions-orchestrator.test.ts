import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { runtimeStateFile } from '../src/orchestrator/runtime-state.ts';
import type { TurnResult } from '../src/agent/types.ts';
import type { RepositorySetupCheck, StandardLabelsResult } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// #692: the repository actions of the orchestrator (add, remove, pause, resume, reset, check, labels) and the drain
// of repositories that leave the list while an agent of them runs.

const tracker = () => ({ kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 'test-token', repositories: '$GITHUB_REPOSITORY' } });

/** A runner whose turns end only when the test ends them (or on abort). */
class GatedRunner extends FakeRunner {
  #open: Array<(result: TurnResult) => void> = [];
  constructor() {
    super((turn, params) =>
      new Promise<TurnResult>((resolve) => {
        this.#open.push(resolve);
        params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }));
      }),
    );
  }
  /** Turns waiting for the test. */
  get openTurns(): number {
    return this.#open.length;
  }
  /** Ends every open turn successfully. */
  finishAll(): void {
    for (const resolve of this.#open.splice(0)) resolve({ ok: true, turnId: '1', resultText: 'done' });
  }
}

interface Rig {
  orchestrator: Orchestrator;
  tracker: FakeTracker;
  runner: GatedRunner;
  timers: ManualTimers;
  lines: string[];
  history: HistoryLog | null;
}

function rig(options: { repos: string; logDir?: string | null; issues?: ReturnType<typeof makeIssue>[]; fake?: FakeTracker; history?: boolean }): Rig {
  const workflow = new StaticWorkflow(makeWorkflow(baseFront(tempDir(), { tracker: tracker(), agent: { max_concurrent_agents: 5, max_turns: 1 } })));
  const fake = options.fake ?? new FakeTracker(options.issues ?? []);
  const lines: string[] = [];
  const dir = tempDir();
  const history = options.history === true ? new HistoryLog(path.join(dir, 'repositories'), new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent()), Logger.silent()) : null;
  const runner = new GatedRunner();
  const timers = new ManualTimers();
  const orchestrator = new Orchestrator({
    workflow,
    runner,
    logger: Logger.create({ sinks: [{ name: 'memory', write: (line: string) => lines.push(line) }], level: 'info' }),
    env: { GITHUB_REPOSITORY: options.repos },
    logDir: options.logDir ?? null,
    clock: new ManualClock(),
    timers,
    createAdapter: () => fake,
    ...(history !== null ? { history } : {}),
  });
  return { orchestrator, tracker: fake, runner, timers, lines, history };
}

function check(repository: string, patch: Partial<RepositorySetupCheck> = {}): RepositorySetupCheck {
  return {
    repository,
    checked_at: '2026-12-22T10:00:00.000Z',
    access: { ok: true, permission: 'write', reason: null, message: 'access ok' },
    board: { reachable: true, title: 'Board', url: 'https://github.com/orgs/owner/projects/1', has_issues: true },
    labels: { missing: [] },
    hints: [],
    ...patch,
  };
}

const noAccess = (repository: string) =>
  check(repository, { access: { ok: false, permission: 'read', reason: 'read_only', message: 'the account can only read owner/x' }, labels: null });

const issueOf = (repo: string, n: number) => makeIssue({ id: `${repo}-${n}`, identifier: `${repo}#${n}` });
const names = (r: Rig) => r.orchestrator.snapshot().repository_order.repositories.map((entry) => entry.name);
const runningIds = (r: Rig) => r.orchestrator.snapshot().running.map((row) => row.issue_identifier);
const rowOf = (r: Rig, identifier: string) => r.orchestrator.snapshot().issues.find((row) => row.issue_identifier === identifier);
const fileFor = (logDir: string, repos: string) => runtimeStateFile(logDir, { kind: 'github_project', provider: tracker().provider } as never, { GITHUB_REPOSITORY: repos }) as string;
const events = (r: Rig, repo: string, prefix = 'repository_') =>
  readHistory((r.history as HistoryLog).dir, repo).entries.filter((entry) => entry.event.startsWith(prefix)).map((entry) => ({ event: entry.event, ...entry.fields }) as Record<string, unknown>);

describe('adding a repository (#692)', () => {
  it('checks it, stores GitHub\'s spelling last in the order and serves it from the next tick', async () => {
    const fake = new FakeTracker([issueOf('owner/a', 1), issueOf('owner/new', 1)]);
    const calls: string[] = [];
    fake.checkRepository = async (name) => {
      calls.push(name);
      return check('Owner/New', { labels: { missing: ['symphony'] }, hints: ['labels_missing', 'board_empty'], board: { reachable: true, title: 'Board', url: null, has_issues: false } });
    };
    const r = rig({ repos: 'owner/a,owner/b', fake });
    assert.ok((await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/a#1'], 'the new repository is not served before it is added');

    const added = await r.orchestrator.addRepository({ name: ' owner/new ' });
    assert.ok(added.ok && added.changed, JSON.stringify(added));
    assert.deepEqual(calls, ['owner/new']);
    assert.deepEqual(added.check?.hints, ['labels_missing', 'board_empty'], 'missing labels and an empty board are hints, not refusals');
    assert.deepEqual(added.repositories.map((entry) => entry.name), ['owner/b', 'owner/a', 'Owner/New'], 'last in the dashboard order');
    assert.equal(added.repositories[2]?.source, 'dashboard');
    assert.deepEqual(added.repositories[2]?.check, added.check);
    assert.equal(added.repositories[0]?.check, null, 'unchecked rows carry check null');
    assert.deepEqual(r.orchestrator.snapshot().repository_order.repositories[2]?.check?.hints, ['labels_missing', 'board_empty']);

    await r.orchestrator.tickNow();
    assert.ok(r.tracker.scope?.includes('owner/new'));
    assert.deepEqual(runningIds(r).sort(), ['owner/a#1', 'owner/new#1']);
    await r.orchestrator.shutdown(1_000);
  });

  it('refuses without access (422 reason), stores nothing and keeps the list', async () => {
    const logDir = tempDir();
    const fake = new FakeTracker();
    fake.checkRepository = async (name) => noAccess(name);
    const r = rig({ repos: 'owner/a', logDir, fake });
    const result = await r.orchestrator.addRepository({ name: 'owner/x' });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.reason, 'no_access');
    assert.equal(!result.ok && result.reason === 'no_access' ? result.message : '', 'the account can only read owner/x');
    assert.equal(!result.ok && result.reason === 'no_access' ? result.check.access.reason : null, 'read_only');
    assert.deepEqual(names(r), ['owner/a']);
    assert.equal(fs.existsSync(fileFor(logDir, 'owner/a')), false, 'nothing stored');
    await r.orchestrator.shutdown(1_000);
  });

  it('refuses duplicates in any case, malformed names and unknown fields before the check; a failing check is tracker_error', async () => {
    const fake = new FakeTracker();
    let calls = 0;
    fake.checkRepository = async () => {
      calls++;
      throw new Error('rate limited');
    };
    const r = rig({ repos: 'owner/a', fake });
    const reason = async (body: unknown) => {
      const result = await r.orchestrator.addRepository(body);
      return result.ok ? 'ok' : result.reason;
    };
    assert.equal(await reason({ name: 'OWNER/A' }), 'invalid');
    for (const name of ['nope', 'owner/', '/name', 'a/b/c', 'owner/..', 'owner/.', 'own er/x', '']) assert.equal(await reason({ name }), 'invalid', name);
    assert.equal(await reason({ name: 42 }), 'invalid');
    assert.equal(await reason({ name: 'owner/x', extra: true }), 'invalid');
    assert.equal(await reason({ repository: 'owner/x' }), 'invalid');
    assert.equal(await reason(null), 'invalid');
    assert.equal(calls, 0, 'refused names never reach the tracker');
    const failed = await r.orchestrator.addRepository({ name: 'owner/x' });
    assert.deepEqual(failed, { ok: false, reason: 'tracker_error', message: 'repository check failed: rate limited' });
    assert.deepEqual(names(r), ['owner/a']);
    await r.orchestrator.shutdown(1_000);
  });

  it('an adapter without checkRepository adds without a check', async () => {
    const r = rig({ repos: 'owner/a' });
    const result = await r.orchestrator.addRepository({ name: 'owner/b' });
    assert.ok(result.ok && result.changed);
    assert.equal(result.ok ? result.check : 'x', undefined);
    assert.deepEqual(result.ok ? result.repositories.map((entry) => [entry.name, entry.check]) : [], [['owner/a', null], ['owner/b', null]]);
    await r.orchestrator.shutdown(1_000);
  });

  it('a removed .env repository is added back by the add action', async () => {
    const r = rig({ repos: 'owner/a,owner/b' });
    assert.ok((await r.orchestrator.removeRepository('owner/b')).ok);
    assert.deepEqual(names(r), ['owner/a']);
    const back = await r.orchestrator.addRepository({ name: 'owner/b' });
    assert.ok(back.ok && back.changed);
    assert.deepEqual(back.ok ? back.repositories.map((entry) => [entry.name, entry.source]) : [], [['owner/a', 'env'], ['owner/b', 'env']]);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('check and labels (#692)', () => {
  it('check works for any valid name, caches only listed repositories and changes nothing else', async () => {
    const logDir = tempDir();
    const fake = new FakeTracker();
    fake.checkRepository = async (name) => check(name, { hints: ['labels_missing'], labels: { missing: ['symphony'] } });
    const r = rig({ repos: 'owner/a', logDir, fake });
    const outside = await r.orchestrator.checkRepository('owner/other');
    assert.ok(outside.ok && !outside.changed);
    assert.equal(outside.ok ? outside.check?.repository : null, 'owner/other');
    assert.deepEqual(names(r), ['owner/a'], 'checking does not add');
    assert.equal(fs.existsSync(fileFor(logDir, 'owner/a')), false, 'checking stores nothing');
    const listed = await r.orchestrator.checkRepository('OWNER/A');
    assert.ok(listed.ok);
    assert.deepEqual(r.orchestrator.snapshot().repository_order.repositories[0]?.check?.hints, ['labels_missing']);
    assert.equal((await r.orchestrator.checkRepository('bad')).ok, false);
    fake.checkRepository = async () => {
      throw new Error('GitHub unreachable');
    };
    assert.deepEqual(await r.orchestrator.checkRepository('owner/a'), { ok: false, reason: 'tracker_error', message: 'repository check failed: GitHub unreachable' });
    await r.orchestrator.shutdown(1_000);
  });

  it('a check without access is reported, not refused', async () => {
    const fake = new FakeTracker();
    fake.checkRepository = async (name) => noAccess(name);
    const r = rig({ repos: 'owner/a', fake });
    const result = await r.orchestrator.checkRepository('owner/x');
    assert.ok(result.ok);
    assert.equal(result.ok ? result.check?.access.ok : null, false);
    await r.orchestrator.shutdown(1_000);
  });

  it('labels: only for listed repositories, with the list spelling, then checks again', async () => {
    const fake = new FakeTracker();
    const created: string[] = [];
    let missing = ['symphony', 'complexity: l'];
    fake.createStandardLabels = async (name): Promise<StandardLabelsResult> => {
      created.push(name);
      const result = { created: missing, failures: [] };
      missing = [];
      return result;
    };
    fake.checkRepository = async (name) => check(name, { labels: { missing }, hints: missing.length > 0 ? ['labels_missing'] : [] });
    const r = rig({ repos: 'Owner/A,owner/b', fake });
    assert.deepEqual(await r.orchestrator.createRepositoryLabels('owner/x'), { ok: false, reason: 'not_found', message: 'owner/x is not in the repository list' });
    assert.deepEqual(created, []);
    const result = await r.orchestrator.createRepositoryLabels('owner/a');
    assert.ok(result.ok && !result.changed);
    assert.deepEqual(created, ['Owner/A']);
    assert.deepEqual(result.ok ? result.labels : null, { created: ['symphony', 'complexity: l'], failures: [] });
    assert.deepEqual(result.ok ? result.check?.labels : null, { missing: [] });
    assert.deepEqual(r.orchestrator.snapshot().repository_order.repositories[0]?.check?.hints, []);
    assert.ok(r.lines.some((line) => line.includes('standard labels created in Owner/A: symphony, complexity: l')));
    fake.createStandardLabels = async () => {
      throw new Error('forbidden');
    };
    assert.deepEqual(await r.orchestrator.createRepositoryLabels('owner/b'), { ok: false, reason: 'tracker_error', message: 'creating the labels failed: forbidden' });
    await r.orchestrator.shutdown(1_000);
  });

  it('labels: an adapter without createStandardLabels is invalid', async () => {
    const r = rig({ repos: 'owner/a' });
    const result = await r.orchestrator.createRepositoryLabels('owner/a');
    assert.equal(!result.ok && result.reason, 'invalid');
    await r.orchestrator.shutdown(1_000);
  });
});

describe('remove, pause and resume (#692)', () => {
  it('not_found for unknown repositories, invalid for the last one, changed false in the target state', async () => {
    const r = rig({ repos: 'owner/a,owner/b' });
    assert.equal((await r.orchestrator.removeRepository('owner/x')).ok ? 'ok' : 'refused', 'refused');
    const unknown = await r.orchestrator.pauseRepository('owner/x');
    assert.equal(!unknown.ok && unknown.reason, 'not_found');
    assert.equal(!(await r.orchestrator.resumeRepository('owner/x')).ok, true);
    const resumed = await r.orchestrator.resumeRepository('owner/a');
    assert.ok(resumed.ok && !resumed.changed, 'resuming a running repository changes nothing');
    assert.ok((await r.orchestrator.pauseRepository('owner/a')).ok);
    const again = await r.orchestrator.pauseRepository('OWNER/A');
    assert.ok(again.ok && !again.changed);
    const removed = await r.orchestrator.removeRepository('owner/b');
    assert.ok(removed.ok && removed.changed);
    const last = await r.orchestrator.removeRepository('owner/a');
    assert.equal(!last.ok && last.reason, 'invalid');
    assert.deepEqual(names(r), ['owner/a']);
    await r.orchestrator.shutdown(1_000);
  });

  it('pause: the running agent keeps running, waiting issues show repository_hold, a board change keeps the pause, resume starts them', async () => {
    const r = rig({ repos: 'owner/a,owner/b', issues: [issueOf('owner/b', 1)] });
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/b#1']);
    assert.ok((await r.orchestrator.pauseRepository('owner/b')).ok);
    r.tracker.issues.set('owner/b-2', issueOf('owner/b', 2));
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/b#1'], 'the running agent keeps running');
    assert.equal(rowOf(r, 'owner/b#2')?.reason?.code, 'repository_hold');
    // A board change of the waiting issue does not lift the pause: it belongs to the repository.
    r.tracker.set('owner/b-2', { priority: 1, title: 'changed on the board', state: 'In Progress' });
    r.tracker.set('owner/b-2', { state: 'Todo' });
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/b#1']);
    assert.equal(rowOf(r, 'owner/b#2')?.reason?.code, 'repository_hold');
    const resumed = await r.orchestrator.resumeRepository('owner/b');
    assert.ok(resumed.ok && resumed.changed);
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r).sort(), ['owner/b#1', 'owner/b#2']);
    await r.orchestrator.shutdown(1_000);
  });

  it('remove with a running agent: it runs to its end, nothing new starts (tick, force, retry), then the scope shrinks', async () => {
    const r = rig({ repos: 'owner/a,owner/b', issues: [issueOf('owner/b', 1)] });
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/b#1']);
    r.tracker.issues.set('owner/b-2', issueOf('owner/b', 2));
    assert.ok((await r.orchestrator.removeRepository('owner/b')).ok);
    assert.deepEqual(names(r), ['owner/a']);
    assert.ok(r.tracker.scope?.includes('owner/b'), 'the draining repository stays in the adapter scope');
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/b#1'], 'not stopped as no longer visible');
    assert.equal(rowOf(r, 'owner/b#2'), undefined, 'issues of the removed repository are not served');
    const forced = await r.orchestrator.forceStart('owner/b#2');
    assert.deepEqual(forced, { ok: false, reason: 'not_eligible', message: 'repository owner/b was removed from this instance' });

    // The session ends normally: its continuation retry releases the claim instead of starting again.
    await until(() => r.runner.openTurns === 1, 3_000, 'turn open');
    r.runner.finishAll();
    await until(() => r.orchestrator.snapshot().retrying.length === 1, 3_000, 'continuation retry');
    assert.ok(r.tracker.scope?.includes('owner/b'), 'still draining while the claim is held');
    r.timers.fire(1_000);
    await until(() => r.orchestrator.snapshot().retrying.length === 0, 3_000, 'claim released');
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.scope, ['owner/a'], 'drained: the scope is the effective list again');
    assert.equal(r.runner.sessions.length, 1, 'no new session for the removed repository');
    assert.ok(r.lines.some((line) => line.includes('repository owner/b was removed from this instance; releasing claim')));
    assert.ok(r.lines.some((line) => line.includes('repository owner/b drained')));
    await r.orchestrator.shutdown(1_000);
  });

  it('remove releases the paused issues of the repository; re-adding a draining repository ends the drain', async () => {
    const r = rig({ repos: 'owner/a,owner/b', issues: [issueOf('owner/b', 1), issueOf('owner/b', 2)] });
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r).sort(), ['owner/b#1', 'owner/b#2']);
    assert.ok((await r.orchestrator.pauseIssue('owner/b#2')).ok);
    await until(() => r.orchestrator.snapshot().paused.length === 1, 3_000, 'issue paused');
    assert.ok((await r.orchestrator.removeRepository('owner/b')).ok);
    assert.equal(r.orchestrator.snapshot().paused.length, 0, 'the paused issue was released');
    assert.ok(r.tracker.scope?.includes('owner/b'));
    assert.ok((await r.orchestrator.addRepository({ name: 'owner/b' })).ok);
    await r.orchestrator.tickNow();
    // Back in the list: its issues are served again (the released b#2 starts).
    assert.deepEqual(runningIds(r).sort(), ['owner/b#1', 'owner/b#2']);
    assert.equal((await r.orchestrator.forceStart('owner/b#9')).ok ? '' : 'refused', 'refused');
    const forced = await r.orchestrator.forceStart('owner/b#9');
    assert.equal(!forced.ok && forced.reason, 'not_found', 'not refused as removed any more');
    await r.orchestrator.shutdown(1_000);
  });

  it('reset drains a dashboard-added repository with a running agent', async () => {
    const r = rig({ repos: 'owner/a', issues: [issueOf('owner/d', 1)] });
    assert.ok((await r.orchestrator.addRepository({ name: 'owner/d' })).ok);
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/d#1']);
    const reset = await r.orchestrator.resetRepositories();
    assert.ok(reset.ok && reset.changed);
    assert.deepEqual(names(r), ['owner/a']);
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/d#1'], 'runs to its end');
    assert.ok(r.tracker.scope?.includes('owner/d'));
    r.tracker.set('owner/d-1', { state: 'Done' });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 0, 3_000, 'stopped by the terminal state');
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.scope, ['owner/a']);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('reset, restart and logs (#692)', () => {
  it('DELETE restores list, pauses and order of .env; a removed .env repository is back', async () => {
    const r = rig({ repos: 'owner/a,owner/b,owner/c' });
    assert.ok((await r.orchestrator.removeRepository('owner/b')).ok);
    assert.ok((await r.orchestrator.pauseRepository('owner/a')).ok);
    assert.ok((await r.orchestrator.addRepository({ name: 'owner/d' })).ok);
    assert.ok((await r.orchestrator.updateRepositoryOrder({ order: ['owner/d', 'owner/c', 'owner/a'] })).ok);
    const reset = await r.orchestrator.resetRepositories();
    assert.ok(reset.ok && reset.changed && !reset.customized);
    assert.deepEqual(reset.ok ? reset.repositories.map((entry) => [entry.name, entry.paused, entry.source]) : [], [
      ['owner/a', false, 'env'],
      ['owner/b', false, 'env'],
      ['owner/c', false, 'env'],
    ]);
    const again = await r.orchestrator.resetRepositoryOrder();
    assert.ok(again.ok && !again.changed);
    await r.orchestrator.shutdown(1_000);
  });

  it('added, removed and paused repositories survive a restart; the state file keeps its name', async () => {
    const logDir = tempDir();
    const first = rig({ repos: 'owner/a,owner/b,owner/c', logDir });
    const file = fileFor(logDir, 'owner/a,owner/b,owner/c');
    assert.ok((await first.orchestrator.addRepository({ name: 'owner/d' })).ok);
    assert.ok((await first.orchestrator.removeRepository('owner/b')).ok);
    assert.ok((await first.orchestrator.pauseRepository('owner/c')).ok);
    await first.orchestrator.shutdown(1_000);
    assert.ok(fs.existsSync(file));
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
    const second = rig({ repos: 'owner/a,owner/b,owner/c', logDir });
    assert.deepEqual(second.orchestrator.snapshot().repository_order.repositories.map((entry) => [entry.name, entry.paused]), [
      ['owner/a', false],
      ['owner/c', true],
      ['owner/d', false],
    ]);
    await second.orchestrator.tickNow();
    assert.deepEqual(second.tracker.scope, ['owner/a', 'owner/c', 'owner/d']);
    await second.orchestrator.shutdown(1_000);
  });

  it('every change writes its repository log line and an info line; reset writes one per difference', async () => {
    const r = rig({ repos: 'owner/a,owner/b', history: true });
    assert.ok((await r.orchestrator.addRepository({ name: 'owner/d' })).ok);
    assert.ok((await r.orchestrator.removeRepository('owner/b')).ok);
    assert.ok((await r.orchestrator.pauseRepository('owner/a')).ok);
    assert.ok((await r.orchestrator.resumeRepository('owner/a')).ok);
    assert.ok((await r.orchestrator.pauseRepository('owner/a')).ok);
    const pick = (entry: Record<string, unknown>) => [entry.event, entry.source, entry.repositories];
    assert.deepEqual(events(r, 'owner/d').map(pick), [['repository_added', 'dashboard', 'owner/a, owner/b, owner/d']]);
    assert.deepEqual(events(r, 'owner/b').map(pick), [['repository_removed', 'dashboard', 'owner/a, owner/d']]);
    assert.deepEqual(events(r, 'owner/a').map(pick), [
      ['repository_paused', 'dashboard', 'owner/a, owner/d'],
      ['repository_resumed', 'dashboard', 'owner/a, owner/d'],
      ['repository_paused', 'dashboard', 'owner/a, owner/d'],
    ]);
    for (const text of ['repository owner/d added on the dashboard', 'repository owner/b removed on the dashboard', 'repository owner/a paused on the dashboard', 'repository owner/a resumed on the dashboard']) {
      assert.ok(r.lines.some((line) => line.includes(text)), text);
    }

    assert.ok((await r.orchestrator.resetRepositories()).ok);
    assert.deepEqual(events(r, 'owner/b').map(pick).at(-1), ['repository_added', 'reset', 'owner/a, owner/b']);
    assert.deepEqual(events(r, 'owner/d').map(pick).at(-1), ['repository_removed', 'reset', 'owner/a, owner/b']);
    assert.deepEqual(events(r, 'owner/a').map(pick).at(-1), ['repository_resumed', 'reset', 'owner/a, owner/b']);
    assert.equal(events(r, 'owner/a', 'repository_order_changed').length, 0, 'no order line without a dashboard order');
    assert.ok(r.lines.some((line) => line.includes('repository owner/b added by the reset to .env')));

    assert.ok((await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);
    assert.ok((await r.orchestrator.resetRepositories()).ok);
    assert.equal(events(r, 'owner/a', 'repository_order_changed').at(-1)?.source, 'reset', 'the order line of #675 on a reset that changes the order');
    await r.orchestrator.shutdown(1_000);
  });

  it('every action answers stopping while the orchestrator shuts down', async () => {
    const fake = new FakeTracker();
    fake.checkRepository = async (name) => check(name);
    fake.createStandardLabels = async () => ({ created: [], failures: [] });
    const r = rig({ repos: 'owner/a,owner/b', fake });
    await r.orchestrator.shutdown(1_000);
    const stopping = { ok: false, reason: 'stopping' };
    assert.deepEqual(await r.orchestrator.addRepository({ name: 'owner/x' }), stopping);
    assert.deepEqual(await r.orchestrator.removeRepository('owner/b'), stopping);
    assert.deepEqual(await r.orchestrator.pauseRepository('owner/b'), stopping);
    assert.deepEqual(await r.orchestrator.resumeRepository('owner/b'), stopping);
    assert.deepEqual(await r.orchestrator.resetRepositories(), stopping);
    assert.deepEqual(await r.orchestrator.checkRepository('owner/a'), stopping);
    assert.deepEqual(await r.orchestrator.createRepositoryLabels('owner/a'), stopping);
  });
});
