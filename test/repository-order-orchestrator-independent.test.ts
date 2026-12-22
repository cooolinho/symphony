import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { RuntimeStateStore, runtimeStateFile } from '../src/orchestrator/runtime-state.ts';
import { dryRunPlan } from '../src/service.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #675 (repository order set on the dashboard), written from the acceptance criteria only.

const hanging = () =>
  new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

interface Rig {
  orchestrator: Orchestrator;
  tracker: FakeTracker;
  runner: FakeRunner;
  workflow: StaticWorkflow;
  env: NodeJS.ProcessEnv;
  lines: string[];
}

function rig(options: { repos: string; issues?: ReturnType<typeof makeIssue>[]; agents?: number; logDir?: string; history?: HistoryLog; runner?: FakeRunner }): Rig {
  const env: NodeJS.ProcessEnv = { GITHUB_REPOSITORY: options.repos };
  const front = baseFront(tempDir(), {
    tracker: { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 'test-token', repositories: '$GITHUB_REPOSITORY' } },
    agent: { max_concurrent_agents: options.agents ?? 5 },
  });
  const workflow = new StaticWorkflow(makeWorkflow(front));
  const tracker = new FakeTracker(options.issues ?? []);
  const runner = options.runner ?? hanging();
  const lines: string[] = [];
  const logger = Logger.create({ sinks: [{ name: 'memory', write: (line: string) => lines.push(line) }], level: 'info' });
  const orchestrator = new Orchestrator({
    workflow,
    runner,
    logger,
    env,
    logDir: options.logDir ?? null,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => tracker,
    ...(options.history !== undefined ? { history: options.history } : {}),
  });
  return { orchestrator, tracker, runner, workflow, env, lines };
}

const issueOf = (repo: string, n: number, extra: Partial<ReturnType<typeof makeIssue>> = {}) => makeIssue({ id: `${repo}-${n}`, identifier: `${repo}#${n}`, ...extra });
const order = (r: Rig) => r.orchestrator.snapshot().repository_order.repositories.map((entry) => entry.name.toLowerCase());
const source = (r: Rig) => r.orchestrator.snapshot().repository_order.source;
const queueIds = (r: Rig) => r.orchestrator.snapshot().queue.map((item) => item.issue_identifier);
const runningIds = (r: Rig) => r.orchestrator.snapshot().running.map((item) => item.issue_identifier);
const orderLines = (r: Rig) => r.lines.filter((line) => /repositor/i.test(line) && /order/i.test(line));
const names = (text: unknown) => String(text).split(',').map((name) => name.trim().toLowerCase());
const historyOf = (history: HistoryLog, repo: string) => readHistory(history.dir, repo).entries.filter((entry) => entry.event === 'repository_order_changed');
const newHistory = () => {
  const dir = tempDir();
  return new HistoryLog(path.join(dir, 'repositories'), new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent()), Logger.silent());
};
const stateFile = (r: Rig, logDir: string) => runtimeStateFile(logDir, r.workflow.current.config.tracker, r.env) as string;

describe('repository order on the orchestrator (#675, independent)', () => {
  it('criterion 9: the snapshot reports the .env order with source env and ranks from 1', () => {
    const r = rig({ repos: 'owner/a,owner/b,owner/c' });
    const snap = r.orchestrator.snapshot();
    assert.equal(snap.repository_order.source, 'env');
    assert.deepEqual(
      snap.repository_order.repositories.map((entry) => [entry.name.toLowerCase(), entry.rank]),
      [['owner/a', 1], ['owner/b', 2], ['owner/c', 3]],
    );
    const keys = Object.keys(snap);
    assert.equal(keys[keys.indexOf('limits') + 1], 'repository_order', 'repository_order directly follows limits');
  });

  it('criterion 1: PUT reorders the queue from the next tick and keeps a running agent running', async () => {
    const r = rig({
      repos: 'owner/a,owner/b',
      agents: 1,
      issues: [issueOf('owner/a', 1), issueOf('owner/a', 2), issueOf('owner/b', 1)],
    });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'one running');
    assert.deepEqual(runningIds(r), ['owner/a#1']);
    assert.deepEqual(queueIds(r).filter((id) => id !== 'owner/a#1'), ['owner/a#2', 'owner/b#1']);

    const result = await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] });
    assert.equal(result.ok, true);
    assert.ok(result.ok && result.changed);
    assert.ok(result.ok && result.source === 'dashboard');
    assert.deepEqual(result.ok && result.repositories.map((entry) => [entry.name.toLowerCase(), entry.rank]), [['owner/b', 1], ['owner/a', 2]]);

    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/a#1'], 'the running agent is not stopped');
    assert.deepEqual(queueIds(r).filter((id) => id !== 'owner/a#1'), ['owner/b#1', 'owner/a#2'], 'the queue follows the new order');
    assert.equal(source(r), 'dashboard');
    assert.deepEqual(order(r), ['owner/b', 'owner/a']);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 8: a set order starts the candidate of the front repository first (tick, snapshot and dry run agree)', async () => {
    const issues = [issueOf('owner/a', 1, { priority: 1 }), issueOf('owner/b', 1, { priority: 4, created_at: new Date('2026-03-01T00:00:00Z') })];
    // Without a dashboard order the .env order wins over priority and age.
    const env = rig({ repos: 'owner/a,owner/b', agents: 1, issues });
    await env.orchestrator.tickNow();
    await until(() => runningIds(env).length === 1, 3_000, 'env first');
    assert.deepEqual(runningIds(env), ['owner/a#1']);
    await env.orchestrator.shutdown(1_000);

    const r = rig({ repos: 'owner/a,owner/b', agents: 1, issues });
    assert.ok((await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);
    const config = r.workflow.current.config;
    const plan = dryRunPlan([...r.tracker.issues.values()], config, r.tracker, new Map(), new Date('2026-06-01T00:00:00Z'), new Set(), ['owner/b', 'owner/a']);
    const planned = plan.filter((item) => item.group === 'next').sort((x, y) => (x.position ?? 0) - (y.position ?? 0)).map((item) => item.identifier);
    assert.deepEqual(planned, ['owner/b#1', 'owner/a#1'], 'dry run with the order');
    const plain = dryRunPlan([...r.tracker.issues.values()], config, r.tracker, new Map(), new Date('2026-06-01T00:00:00Z'));
    assert.equal(plain.filter((item) => item.group === 'next').sort((x, y) => (x.position ?? 0) - (y.position ?? 0))[0]?.identifier, 'owner/a#1', 'dry run without order: priority decides');

    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'b first');
    assert.deepEqual(runningIds(r), ['owner/b#1'], 'the tick starts the front repository');
    assert.deepEqual(queueIds(r).filter((id) => id !== 'owner/b#1'), ['owner/a#1']);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 2: unknown, duplicate, missing repositories and a wrong shape are refused and change nothing', async () => {
    const logDir = tempDir();
    const history = newHistory();
    const r = rig({ repos: 'owner/a,owner/b,owner/c', logDir, history });
    const file = stateFile(r, logDir);
    const before = orderLines(r).length;
    const bodies: unknown[] = [
      { order: ['owner/a', 'owner/b', 'owner/x'] },
      { order: ['owner/a', 'owner/b', 'owner/b'] },
      { order: ['owner/a', 'owner/b'] },
      { order: [] },
      { order: ['owner/c', 'owner/b', 'owner/a', 'owner/a'] },
      { order: 'owner/a,owner/b,owner/c' },
      { order: [1, 2, 3] },
      { order: null },
      {},
      [],
      ['owner/b', 'owner/a', 'owner/c'],
      'owner/b',
      null,
      undefined,
      42,
    ];
    for (const body of bodies) {
      const result = await r.orchestrator.updateRepositoryOrder(body);
      assert.equal(result.ok, false, JSON.stringify(body));
      assert.ok(!result.ok && result.reason === 'invalid', JSON.stringify(body));
      assert.ok(!result.ok && result.reason === 'invalid' && result.message.length > 0, 'a message tells why');
    }
    assert.deepEqual(order(r), ['owner/a', 'owner/b', 'owner/c']);
    assert.equal(source(r), 'env');
    assert.equal(fs.existsSync(file), false, 'no state file written');
    for (const repo of ['owner/a', 'owner/b', 'owner/c']) assert.equal(historyOf(history, repo).length, 0, `no history for ${repo}`);
    assert.equal(orderLines(r).length, before, 'no log entry');
  });

  it('criterion 3: reset restores the .env order with source env', async () => {
    const r = rig({ repos: 'owner/a,owner/b' });
    assert.ok((await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);
    assert.deepEqual(order(r), ['owner/b', 'owner/a']);
    const reset = await r.orchestrator.resetRepositoryOrder();
    assert.ok(reset.ok && reset.changed && reset.source === 'env');
    assert.deepEqual(reset.ok && reset.repositories.map((entry) => [entry.name.toLowerCase(), entry.rank]), [['owner/a', 1], ['owner/b', 2]]);
    assert.deepEqual(order(r), ['owner/a', 'owner/b']);
    assert.equal(source(r), 'env');
  });

  it('criterion 7: an unchanged order answers changed false and writes no state, history or log', async () => {
    const logDir = tempDir();
    const history = newHistory();
    const r = rig({ repos: 'owner/a,owner/b', logDir, history });
    const file = stateFile(r, logDir);

    // Reset without a dashboard order and PUT of the .env order are both no-ops.
    const resetNoop = await r.orchestrator.resetRepositoryOrder();
    assert.ok(resetNoop.ok && resetNoop.changed === false && resetNoop.source === 'env');
    const sameAsEnv = await r.orchestrator.updateRepositoryOrder({ order: ['owner/a', 'owner/b'] });
    assert.ok(sameAsEnv.ok && sameAsEnv.changed === false && sameAsEnv.source === 'env');
    assert.equal(fs.existsSync(file), false, 'no state file');
    assert.equal(historyOf(history, 'owner/a').length + historyOf(history, 'owner/b').length, 0, 'no history');
    assert.equal(orderLines(r).length, 0, 'no log entry');

    assert.ok((await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);
    const written = fs.readFileSync(file, 'utf8');
    const mtime = fs.statSync(file).mtimeMs;
    const logged = orderLines(r).length;
    const events = historyOf(history, 'owner/a').length;
    const again = await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] });
    assert.ok(again.ok && again.changed === false && again.source === 'dashboard');
    assert.equal(fs.readFileSync(file, 'utf8'), written);
    assert.equal(fs.statSync(file).mtimeMs, mtime, 'file untouched');
    assert.equal(historyOf(history, 'owner/a').length, events, 'no new history');
    assert.equal(orderLines(r).length, logged, 'no new log entry');
  });

  it('criterion 7: PUT and reset answer stopping while the orchestrator shuts down', async () => {
    const r = rig({ repos: 'owner/a,owner/b' });
    await r.orchestrator.shutdown(1_000);
    assert.deepEqual(await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] }), { ok: false, reason: 'stopping' });
    assert.deepEqual(await r.orchestrator.resetRepositoryOrder(), { ok: false, reason: 'stopping' });
    assert.deepEqual(order(r), ['owner/a', 'owner/b']);
  });

  it('criterion 6: every change writes a log entry and a repository_order_changed event per configured repository', async () => {
    const history = newHistory();
    const r = rig({ repos: 'owner/a,owner/b', history });
    assert.ok((await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);
    assert.equal(orderLines(r).length, 1, 'one log entry for the change');
    assert.ok((await r.orchestrator.resetRepositoryOrder()).ok);
    assert.equal(orderLines(r).length, 2, 'one more for the reset');

    for (const repo of ['owner/a', 'owner/b']) {
      const events = historyOf(history, repo);
      assert.equal(events.length, 2, repo);
      const [put, reset] = events;
      assert.equal(put?.fields.source, 'dashboard');
      assert.deepEqual(names(put?.fields.old), ['owner/a', 'owner/b']);
      assert.deepEqual(names(put?.fields.new), ['owner/b', 'owner/a']);
      assert.equal(reset?.fields.source, 'reset');
      assert.deepEqual(names(reset?.fields.old), ['owner/b', 'owner/a']);
      assert.deepEqual(names(reset?.fields.new), ['owner/a', 'owner/b']);
    }
  });

  it('criterion 4: the dashboard order survives a restart; reset is persisted as well', async () => {
    const logDir = tempDir();
    const first = rig({ repos: 'owner/a,owner/b', logDir });
    assert.ok((await first.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);
    const file = stateFile(first, logDir);
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(stored.version, 1);
    assert.deepEqual(stored.repository_order.map((name: string) => name.toLowerCase()), ['owner/b', 'owner/a']);

    const second = rig({ repos: 'owner/a,owner/b', logDir, agents: 1, issues: [issueOf('owner/a', 1), issueOf('owner/b', 1)] });
    assert.equal(source(second), 'dashboard');
    assert.deepEqual(order(second), ['owner/b', 'owner/a']);
    await second.orchestrator.tickNow();
    await until(() => runningIds(second).length === 1, 3_000, 'restored order applies');
    assert.deepEqual(runningIds(second), ['owner/b#1']);

    assert.ok((await second.orchestrator.resetRepositoryOrder()).ok);
    await second.orchestrator.shutdown(1_000);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 1);
    const third = rig({ repos: 'owner/a,owner/b', logDir });
    assert.equal(source(third), 'env');
    assert.deepEqual(order(third), ['owner/a', 'owner/b']);
  });

  it('criterion 4: a state file without repository_order loads without error and uses the .env order', () => {
    const logDir = tempDir();
    const probe = rig({ repos: 'owner/a,owner/b' });
    const file = stateFile(probe, logDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, model_holds: [], settings: { max_concurrent_agents: 2, max_concurrent_agents_by_state: {} } }));
    const r = rig({ repos: 'owner/a,owner/b', logDir });
    assert.equal(source(r), 'env');
    assert.deepEqual(order(r), ['owner/a', 'owner/b']);
    assert.equal(r.orchestrator.snapshot().limits.max_concurrent_agents.override, 2, 'the rest of the file still loads');
  });

  it('criterion 5: a repository added to .env goes to the back of the saved order', async () => {
    const logDir = tempDir();
    const first = rig({ repos: 'owner/a,owner/b', logDir });
    assert.ok((await first.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] })).ok);

    // owner/c comes first in .env but is new: it is appended.
    const second = rig({ repos: 'owner/c,owner/a,owner/b', logDir });
    assert.deepEqual(order(second), ['owner/b', 'owner/a', 'owner/c']);
    assert.equal(source(second), 'dashboard');
    assert.deepEqual(
      second.orchestrator.snapshot().repository_order.repositories.map((entry) => entry.rank),
      [1, 2, 3],
    );
  });

  it('criterion 5: a repository removed from .env disappears from the saved order', async () => {
    const logDir = tempDir();
    const first = rig({ repos: 'owner/a,owner/b,owner/c', logDir });
    assert.ok((await first.orchestrator.updateRepositoryOrder({ order: ['owner/c', 'owner/a', 'owner/b'] })).ok);

    const second = rig({ repos: 'owner/a,owner/c', logDir });
    assert.deepEqual(order(second), ['owner/c', 'owner/a']);
    assert.equal(source(second), 'dashboard');

    // The order that moved over is kept for the next restart with the same repositories.
    const third = rig({ repos: 'owner/a,owner/c', logDir });
    assert.deepEqual(order(third), ['owner/c', 'owner/a']);
  });

  it('criterion 5: without a neighbour file that names a configured repository the .env order applies', () => {
    const logDir = tempDir();
    const stateDir = path.join(logDir, 'state');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'other_x+other_y.json'), JSON.stringify({ version: 1, model_holds: [], repository_order: ['other/y', 'other/x'] }));
    const r = rig({ repos: 'owner/a,owner/b', logDir });
    assert.equal(source(r), 'env');
    assert.deepEqual(order(r), ['owner/a', 'owner/b']);
  });

  it('criterion 5: RuntimeStateStore.previousRepositoryOverrides picks the neighbour with the most configured repositories, ties by newest', () => {
    const dir = tempDir();
    const write = (name: string, body: unknown, mtime: number) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
      fs.utimesSync(file, mtime, mtime);
    };
    const own = path.join(dir, 'own.json');
    const store = new RuntimeStateStore(own, Logger.silent());
    assert.equal(store.previousRepositoryOverrides(['owner/a']), null, 'empty folder');

    write('one.json', { version: 1, model_holds: [], repository_order: ['owner/b', 'owner/x'] }, 1_000);
    assert.deepEqual(store.previousRepositoryOverrides(['owner/a', 'owner/b'])?.order, ['owner/b', 'owner/x'], 'one shared repository is enough');
    write('two.json', { version: 1, model_holds: [], repository_order: ['owner/b', 'owner/a'] }, 500);
    assert.deepEqual(store.previousRepositoryOverrides(['owner/a', 'owner/b'])?.order, ['owner/b', 'owner/a'], 'most shared wins over newer');
    write('two-newer.json', { version: 1, model_holds: [], repository_order: ['owner/a', 'owner/b'] }, 2_000);
    assert.deepEqual(store.previousRepositoryOverrides(['owner/a', 'owner/b'])?.order, ['owner/a', 'owner/b'], 'tie: the newest file');

    write('garbage.json', '{nope', 9_000);
    write('v2.json', { version: 2, model_holds: [], repository_order: ['owner/b', 'owner/a'] }, 9_000);
    write('no-order.json', { version: 1, model_holds: [] }, 9_000);
    write('bad-order.json', { version: 1, model_holds: [], repository_order: 'owner/b,owner/a' }, 9_000);
    write('unrelated.json', { version: 1, model_holds: [], repository_order: ['other/p', 'other/q'] }, 9_000);
    assert.deepEqual(store.previousRepositoryOverrides(['owner/a', 'owner/b'])?.order, ['owner/a', 'owner/b'], 'unusable neighbours are skipped');

    assert.equal(store.previousRepositoryOverrides(['owner/zzz']), null, 'no shared repository');
    fs.writeFileSync(own, JSON.stringify({ version: 1, model_holds: [] }));
    assert.equal(store.previousRepositoryOverrides(['owner/a', 'owner/b']), null, 'the own file exists');
    assert.equal(new RuntimeStateStore(null, Logger.silent()).previousRepositoryOverrides(['owner/a', 'owner/b']), null, 'no file');
  });
});
