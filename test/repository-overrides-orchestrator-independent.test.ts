import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startHttpServer } from '../src/http/server.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { runtimeStateFile } from '../src/orchestrator/runtime-state.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #690 group 3 (orchestrator and HTTP behaviour of the effective repository list), written from the
// acceptance criteria only. State is seeded as JSON in the state file before an Orchestrator starts.

const hanging = () =>
  new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

const trackerConfig = () => ({ kind: 'github_project', provider: { owner: 'acme', project_number: 1, token: 'test-token', repositories: '$GITHUB_REPOSITORY' } });

interface Rig {
  orchestrator: Orchestrator;
  tracker: FakeTracker;
  runner: FakeRunner;
  env: NodeJS.ProcessEnv;
}

/** `repos` undefined = GITHUB_REPOSITORY not set at all. */
function rig(options: { repos: string | undefined; logDir?: string | null; issues?: ReturnType<typeof makeIssue>[]; agents?: number }): Rig {
  const env: NodeJS.ProcessEnv = options.repos === undefined ? {} : { GITHUB_REPOSITORY: options.repos };
  const workflow = new StaticWorkflow(makeWorkflow(baseFront(tempDir(), { tracker: trackerConfig(), agent: { max_concurrent_agents: options.agents ?? 5 } })));
  const tracker = new FakeTracker(options.issues ?? []);
  const runner = hanging();
  const orchestrator = new Orchestrator({
    workflow,
    runner,
    logger: Logger.silent(),
    env,
    logDir: options.logDir ?? null,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => tracker,
  });
  return { orchestrator, tracker, runner, env };
}

const fileFor = (logDir: string, repos: string | undefined) =>
  runtimeStateFile(logDir, trackerConfig() as never, repos === undefined ? {} : { GITHUB_REPOSITORY: repos }) as string;

function seed(logDir: string, repos: string | undefined, block: Record<string, unknown>): string {
  const file = fileFor(logDir, repos);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, model_holds: [], ...block }));
  return file;
}
const readFile = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
const lower = (list: unknown) => (list as string[]).map((name) => name.toLowerCase());

const issueOf = (repo: string, n: number, extra: Partial<ReturnType<typeof makeIssue>> = {}) => makeIssue({ id: `${repo}-${n}`, identifier: `${repo}#${n}`, ...extra });
const runningIds = (r: Rig) => r.orchestrator.snapshot().running.map((row) => row.issue_identifier).sort();
const entries = (r: Rig) => r.orchestrator.snapshot().repository_order.repositories.map((entry) => [entry.name.toLowerCase(), entry.rank, entry.paused, entry.source]);
const names = (r: Rig) => r.orchestrator.snapshot().repository_order.repositories.map((entry) => entry.name.toLowerCase());

function request(port: number, method: string, url: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const json = { 'content-type': 'application/json' };
const route = '/api/v1/settings/repositories';

describe('stored dashboard repository state survives a restart (#690, independent)', () => {
  it('criterion 1: added, removed, paused and order are read on start and kept by later saves; a second instance sees them', async () => {
    const logDir = tempDir();
    const file = seed(logDir, 'acme/a,acme/b', { repositories_added: ['acme/c'], repositories_removed: ['acme/b'], repositories_paused: ['acme/a'], repositories_env: ['acme/a', 'acme/b'] });

    const first = rig({ repos: 'acme/a,acme/b', logDir, issues: [issueOf('acme/c', 1, { labels: ['model: opus'] })] });
    assert.deepEqual(first.orchestrator.repositoryNames(), ['acme/a', 'acme/c']);
    assert.deepEqual(entries(first), [['acme/a', 1, true, 'env'], ['acme/c', 2, false, 'dashboard']]);
    await first.orchestrator.tickNow();
    await until(() => runningIds(first).length === 1, 3_000, 'c running');

    // Two further saves (order and a model hold) must keep the other repository fields in the file.
    const put = await first.orchestrator.updateRepositoryOrder({ order: ['acme/c', 'acme/a'] });
    assert.ok(put.ok && put.changed);
    assert.equal((await first.orchestrator.holdModel('opus')).ok, true);
    const stored = readFile(file);
    assert.deepEqual(lower(stored.repositories_added), ['acme/c']);
    assert.deepEqual(lower(stored.repositories_removed), ['acme/b']);
    assert.deepEqual(lower(stored.repositories_paused), ['acme/a']);
    assert.deepEqual(lower(stored.repository_order), ['acme/c', 'acme/a']);
    assert.equal(Array.isArray(stored.operator_holds) && stored.operator_holds.length, 1, 'the model hold is saved too');
    await first.orchestrator.shutdown(1_000);
    const afterShutdown = readFile(file);
    assert.deepEqual(lower(afterShutdown.repositories_added), ['acme/c']);
    assert.deepEqual(lower(afterShutdown.repositories_paused), ['acme/a']);

    const second = rig({ repos: 'acme/a,acme/b', logDir });
    assert.deepEqual(second.orchestrator.repositoryNames(), ['acme/a', 'acme/c'], 'base order: env, then added');
    assert.deepEqual(entries(second), [['acme/c', 1, false, 'dashboard'], ['acme/a', 2, true, 'env']]);
    assert.equal(second.orchestrator.snapshot().repository_order.source, 'dashboard');
    assert.equal(second.orchestrator.snapshot().repository_order.customized, true);
    assert.deepEqual(second.orchestrator.snapshot().health.repositories, ['acme/a', 'acme/c']);
    await second.orchestrator.shutdown(1_000);
  });
});

describe('the effective list in the adapter scope and the tick (#690, independent)', () => {
  it('criterion 2: an added repository is scoped and served by the tick, a removed one is neither scoped nor dispatched', async () => {
    const logDir = tempDir();
    seed(logDir, 'acme/a,acme/b', { repositories_added: ['acme/c'], repositories_removed: ['acme/b'] });
    const r = rig({ repos: 'acme/a,acme/b', logDir, issues: [issueOf('acme/a', 1), issueOf('acme/b', 1), issueOf('acme/c', 1)] });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 2, 3_000, 'two running');
    assert.deepEqual(runningIds(r), ['acme/a#1', 'acme/c#1']);
    assert.deepEqual([...(r.tracker.scope ?? [])].sort(), ['acme/a', 'acme/c']);
    assert.equal(r.runner.sessions.some((session) => session.params.issue.identifier === 'acme/b#1'), false);
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['acme/a#1', 'acme/c#1'], 'still never dispatched on the next tick');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 3: with an empty env list setRepositoryScope is not called and the stored state is ignored', async () => {
    for (const repos of [undefined, '']) {
      const logDir = tempDir();
      seed(logDir, repos, { repositories_added: ['acme/c'], repositories_removed: ['acme/b'], repositories_paused: ['acme/a'] });
      const r = rig({ repos, logDir, issues: [issueOf('acme/a', 1), issueOf('acme/b', 1), issueOf('acme/c', 1)] });
      await r.orchestrator.tickNow();
      await until(() => runningIds(r).length === 3, 3_000, `all three running for ${JSON.stringify(repos)}`);
      assert.deepEqual(runningIds(r), ['acme/a#1', 'acme/b#1', 'acme/c#1']);
      assert.equal(r.tracker.scopeCalls, 0, 'setRepositoryScope is not called');
      assert.equal(r.tracker.scope, null);
      assert.equal(r.orchestrator.snapshot().health.repositories, null);
      assert.deepEqual(r.orchestrator.repositoryNames(), []);
      await r.orchestrator.shutdown(1_000);
    }
  });

  it('criterion 2: a configured env list does set the adapter scope (control for criterion 3)', async () => {
    const r = rig({ repos: 'acme/a,acme/b', issues: [issueOf('acme/a', 1)] });
    await r.orchestrator.tickNow();
    assert.ok(r.tracker.scopeCalls >= 1);
    assert.deepEqual([...(r.tracker.scope ?? [])].sort(), ['acme/a', 'acme/b']);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('a paused repository (#690, independent)', () => {
  const pausedRig = (extra: { issues: ReturnType<typeof makeIssue>[]; agents?: number }) => {
    const logDir = tempDir();
    seed(logDir, 'acme/a,acme/b', { repositories_paused: ['acme/b'] });
    return rig({ repos: 'acme/a,acme/b', logDir, ...extra });
  };

  it('criterion 4: the tick starts nothing in a paused repository and waiting issues carry repository_hold', async () => {
    const r = pausedRig({ issues: [issueOf('acme/a', 1), issueOf('acme/b', 1), issueOf('acme/b', 2)] });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1 && r.runner.sessions.length === 1, 3_000, 'a running');
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['acme/a#1']);
    assert.equal(r.runner.sessions.length, 1);
    const queue = r.orchestrator.snapshot().queue;
    for (const identifier of ['acme/b#1', 'acme/b#2']) {
      const item = queue.find((row) => row.issue_identifier === identifier);
      assert.ok(item, `${identifier} is in the queue`);
      assert.equal(item?.decision, 'wait');
      assert.deepEqual(item?.reason, { code: 'repository_hold', text: 'repository acme/b paused by the operator' });
    }
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: forceStart refuses a paused repository with repository_held and starts no session', async () => {
    const r = pausedRig({ issues: [issueOf('acme/a', 1), issueOf('acme/b', 1)] });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1 && r.runner.sessions.length === 1, 3_000, 'a running');
    const result = await r.orchestrator.forceStart('acme/b#1');
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.reason === 'repository_held');
    assert.ok(!result.ok && result.reason === 'repository_held' && result.message.includes('is paused; resume the repository first'), 'message');
    assert.ok(!result.ok && result.reason === 'repository_held' && result.repository.toLowerCase() === 'acme/b', 'repository');
    assert.equal(r.runner.sessions.length, 1);
    assert.deepEqual(runningIds(r), ['acme/a#1']);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: the repository check comes before the model hold', async () => {
    const opus = { labels: ['model: opus'] };
    const r = pausedRig({ agents: 1, issues: [issueOf('acme/a', 1), issueOf('acme/a', 2, opus), issueOf('acme/b', 1, opus)] });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1 && r.runner.sessions.length === 1, 3_000, 'a#1 running');
    assert.equal((await r.orchestrator.holdModel('opus')).ok, true);
    const model = await r.orchestrator.forceStart('acme/a#2');
    assert.ok(!model.ok && model.reason === 'model_held', 'control: a free repository still reports model_held');
    const both = await r.orchestrator.forceStart('acme/b#1');
    assert.ok(!both.ok && both.reason === 'repository_held', 'paused repository wins over the model hold');
    assert.equal(r.runner.sessions.length, 1);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: POST /api/v1/<identifier>/force answers 409 repository_held', async () => {
    const r = pausedRig({ issues: [issueOf('acme/a', 1), issueOf('acme/b', 1, { labels: ['model: opus'] })] });
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: r.orchestrator, logger: Logger.silent() });
    try {
      await r.orchestrator.tickNow();
      await until(() => runningIds(r).length === 1 && r.runner.sessions.length === 1, 3_000, 'a running');
      await r.orchestrator.holdModel('opus');
      const res = await request(server.port, 'POST', `/api/v1/${encodeURIComponent('acme/b#1')}/force`);
      assert.equal(res.status, 409);
      const error = JSON.parse(res.body).error;
      assert.equal(error.code, 'repository_held');
      assert.ok(String(error.message).includes('is paused; resume the repository first'));
      assert.equal(r.runner.sessions.length, 1);
    } finally {
      await r.orchestrator.shutdown(1_000);
      await server.close();
    }
  });

  // Not covered: "a running agent of a paused repository keeps running" and retry/continuation of a paused repository at
  // runtime. The orchestrator has no public way to pause a repository while it runs (the state is read on start), so the
  // dispatch-plan unit tests (group 2) carry those cases.
});

describe('repository_order and health.repositories in /api/v1/state (#690, independent)', () => {
  it('criterion 5: every repository has name, rank, paused and source; health.repositories is in base order', async () => {
    const logDir = tempDir();
    seed(logDir, 'acme/a,acme/b', { repositories_added: ['acme/c'], repositories_paused: ['acme/b'], repository_order: ['acme/c', 'acme/a', 'acme/b'] });
    const r = rig({ repos: 'acme/a,acme/b', logDir });
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: r.orchestrator, logger: Logger.silent() });
    try {
      const state = JSON.parse((await request(server.port, 'GET', '/api/v1/state')).body);
      assert.equal(state.repository_order.source, 'dashboard');
      assert.equal(state.repository_order.customized, true);
      for (const entry of state.repository_order.repositories) for (const key of ['name', 'paused', 'rank', 'source']) assert.ok(key in entry, key);
      assert.deepEqual(
        state.repository_order.repositories.map((entry: { name: string; rank: number; paused: boolean; source: string }) => [entry.name.toLowerCase(), entry.rank, entry.paused, entry.source]),
        [['acme/c', 1, false, 'dashboard'], ['acme/a', 2, false, 'env'], ['acme/b', 3, true, 'env']],
      );
      assert.deepEqual(state.health.repositories, ['acme/a', 'acme/b', 'acme/c'], 'base order, not the dashboard order');
    } finally {
      await r.orchestrator.shutdown(1_000);
      await server.close();
    }
  });

  it('criterion 5: without dashboard state the order is .env order, not customized, all sources env', async () => {
    const r = rig({ repos: 'acme/b,acme/a' });
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: r.orchestrator, logger: Logger.silent() });
    try {
      const state = JSON.parse((await request(server.port, 'GET', '/api/v1/state')).body);
      assert.equal(state.repository_order.source, 'env');
      assert.equal(state.repository_order.customized, false);
      assert.deepEqual(
        state.repository_order.repositories.map((entry: { name: string; rank: number; paused: boolean; source: string }) => [entry.name.toLowerCase(), entry.rank, entry.paused, entry.source]),
        [['acme/b', 1, false, 'env'], ['acme/a', 2, false, 'env']],
      );
      assert.deepEqual(state.health.repositories, ['acme/b', 'acme/a']);
    } finally {
      await server.close();
    }
  });

  it('criterion 5: health.repositories is null for an empty env list', async () => {
    const r = rig({ repos: undefined });
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: r.orchestrator, logger: Logger.silent() });
    try {
      const state = JSON.parse((await request(server.port, 'GET', '/api/v1/state')).body);
      assert.equal(state.health.repositories, null);
    } finally {
      await server.close();
    }
  });
});

describe('PUT and DELETE /api/v1/settings/repositories with the effective list (#690, independent)', () => {
  const withState = async (block: Record<string, unknown>, fn: (r: Rig, port: number, file: string) => Promise<void>) => {
    const logDir = tempDir();
    const file = seed(logDir, 'acme/a,acme/b', block);
    const r = rig({ repos: 'acme/a,acme/b', logDir });
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: r.orchestrator, logger: Logger.silent() });
    try {
      await fn(r, server.port, file);
    } finally {
      await r.orchestrator.shutdown(1_000);
      await server.close();
    }
  };

  it('criterion 6: PUT is a permutation of the effective list: an added repository is accepted, a removed or a missing one is refused', async () => {
    await withState({ repositories_added: ['acme/c'], repositories_removed: ['acme/b'] }, async (r, port, file) => {
      for (const order of [['acme/a', 'acme/b', 'acme/c'], ['acme/a'], ['acme/c', 'acme/b'], ['acme/a', 'acme/a', 'acme/c']]) {
        const res = await request(port, 'PUT', route, json, JSON.stringify({ order }));
        assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(order)} -> ${res.status}`);
      }
      assert.equal(readFile(file).repository_order, undefined, 'nothing stored by refused requests');

      const ok = await request(port, 'PUT', route, json, JSON.stringify({ order: ['acme/c', 'acme/a'] }));
      assert.equal(ok.status, 200);
      const body = JSON.parse(ok.body);
      assert.equal(body.changed, true);
      assert.equal(body.source, 'dashboard');
      assert.deepEqual(body.repositories.map((entry: { name: string }) => entry.name.toLowerCase()), ['acme/c', 'acme/a']);
      assert.deepEqual(names(r), ['acme/c', 'acme/a']);
      assert.deepEqual(lower(readFile(file).repository_order), ['acme/c', 'acme/a']);
      assert.deepEqual(lower(readFile(file).repositories_added), ['acme/c'], 'added kept');
      assert.deepEqual(lower(readFile(file).repositories_removed), ['acme/b'], 'removed kept');
    });
  });

  // Since #692 DELETE returns to GITHUB_REPOSITORY: order, pauses, added and removed repositories go.
  it('criterion 6: DELETE resets the order, the pauses and the added and removed repositories', async () => {
    await withState({ repositories_added: ['acme/c'], repositories_paused: ['acme/a'] }, async (r, port, file) => {
      assert.equal((await request(port, 'PUT', route, json, JSON.stringify({ order: ['acme/c', 'acme/b', 'acme/a'] }))).status, 200);
      assert.deepEqual(names(r), ['acme/c', 'acme/b', 'acme/a']);
      const del = await request(port, 'DELETE', route, json);
      assert.equal(del.status, 200);
      assert.equal(JSON.parse(del.body).changed, true);
      assert.deepEqual(entries(r), [['acme/a', 1, false, 'env'], ['acme/b', 2, false, 'env']]);
      const stored = readFile(file);
      assert.equal(stored.repository_order, undefined, 'order removed from the file');
      assert.equal(stored.repositories_paused, undefined);
      assert.equal(stored.repositories_added, undefined);
      assert.equal(JSON.parse((await request(port, 'DELETE', route, json)).body).changed, false);
    });
  });
});

describe('migration of the repository state after a change of GITHUB_REPOSITORY (#690, independent)', () => {
  it('criterion 7: the predecessor file is adopted once, written to the new file and not adopted again', async () => {
    const logDir = tempDir();
    seed(logDir, 'acme/a', { repositories_added: ['acme/b'], repositories_paused: ['acme/a'], repositories_env: ['acme/a'] });
    const ownFile = fileFor(logDir, 'acme/a,acme/z');
    assert.equal(fs.existsSync(ownFile), false);

    const first = rig({ repos: 'acme/a,acme/z', logDir, issues: [issueOf('acme/a', 1), issueOf('acme/b', 1), issueOf('acme/z', 1)] });
    assert.deepEqual(first.orchestrator.repositoryNames(), ['acme/a', 'acme/z', 'acme/b'], 'the added repository came over');
    assert.deepEqual(entries(first), [['acme/a', 1, true, 'env'], ['acme/z', 2, false, 'env'], ['acme/b', 3, false, 'dashboard']]);
    await first.orchestrator.tickNow();
    await until(() => runningIds(first).length === 2, 3_000, 'b and z running, a paused');
    assert.deepEqual(runningIds(first), ['acme/b#1', 'acme/z#1']);
    await first.orchestrator.shutdown(1_000);
    assert.ok(fs.existsSync(ownFile), 'the new file is written');
    const adopted = readFile(ownFile);
    assert.deepEqual(lower(adopted.repositories_added), ['acme/b']);
    assert.deepEqual(lower(adopted.repositories_paused), ['acme/a']);

    // Restart with the same env: the own file is the source (here still the adopted state).
    const again = rig({ repos: 'acme/a,acme/z', logDir });
    assert.deepEqual(entries(again), [['acme/a', 1, true, 'env'], ['acme/z', 2, false, 'env'], ['acme/b', 3, false, 'dashboard']]);
    await again.orchestrator.shutdown(1_000);

    // The operator resets the adopted state (empty own file): the predecessor must not come back.
    fs.writeFileSync(ownFile, JSON.stringify({ version: 1, model_holds: [] }));
    const reset = rig({ repos: 'acme/a,acme/z', logDir });
    assert.deepEqual(reset.orchestrator.repositoryNames(), ['acme/a', 'acme/z']);
    assert.deepEqual(entries(reset), [['acme/a', 1, false, 'env'], ['acme/z', 2, false, 'env']]);
    assert.equal(reset.orchestrator.snapshot().repository_order.customized, false);
    await reset.orchestrator.shutdown(1_000);
  });

  it('criterion 7: also with only one configured repository', async () => {
    const logDir = tempDir();
    seed(logDir, 'acme/a,acme/b', { repositories_paused: ['acme/a'], repositories_env: ['acme/a', 'acme/b'] });
    const r = rig({ repos: 'acme/a', logDir, issues: [issueOf('acme/a', 1)] });
    assert.deepEqual(entries(r), [['acme/a', 1, true, 'env']]);
    await r.orchestrator.tickNow();
    await r.orchestrator.tickNow();
    assert.equal(r.runner.sessions.length, 0, 'the adopted pause holds the only repository');
    const item = r.orchestrator.snapshot().queue.find((row) => row.issue_identifier === 'acme/a#1');
    assert.equal(item?.reason.code, 'repository_hold');
    await r.orchestrator.shutdown(1_000);
    assert.deepEqual(lower(readFile(fileFor(logDir, 'acme/a')).repositories_paused), ['acme/a'], 'written to the own file');
  });
});
