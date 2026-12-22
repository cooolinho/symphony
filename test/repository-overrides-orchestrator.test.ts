import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { prepareBrain, repoFolderName } from '../src/brain/vault.ts';
import { startHttpServer } from '../src/http/server.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { runtimeStateFile } from '../src/orchestrator/runtime-state.ts';
import { dryRunPlan, dryRunRepositories } from '../src/service.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// #690: the effective repository list in adapter scope, tick, plan, force start, snapshot, dry run and brain.

const hanging = () =>
  new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

const tracker = (repositories = '$GITHUB_REPOSITORY') => ({ kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 'test-token', repositories } });

interface Rig {
  orchestrator: Orchestrator;
  tracker: FakeTracker;
  workflow: StaticWorkflow;
  env: NodeJS.ProcessEnv;
  lines: string[];
}

function rig(options: { repos: string; logDir?: string | null; issues?: ReturnType<typeof makeIssue>[]; agents?: number; fake?: FakeTracker }): Rig {
  const env: NodeJS.ProcessEnv = { GITHUB_REPOSITORY: options.repos };
  const workflow = new StaticWorkflow(makeWorkflow(baseFront(tempDir(), { tracker: tracker(), agent: { max_concurrent_agents: options.agents ?? 5 } })));
  const fake = options.fake ?? new FakeTracker(options.issues ?? []);
  const lines: string[] = [];
  const orchestrator = new Orchestrator({
    workflow,
    runner: hanging(),
    logger: Logger.create({ sinks: [{ name: 'memory', write: (line: string) => lines.push(line) }], level: 'info' }),
    env,
    logDir: options.logDir ?? null,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => fake,
  });
  return { orchestrator, tracker: fake, workflow, env, lines };
}

const issueOf = (repo: string, n: number) => makeIssue({ id: `${repo}-${n}`, identifier: `${repo}#${n}` });
const fileFor = (logDir: string, repos: string) => runtimeStateFile(logDir, { kind: 'github_project', provider: tracker().provider } as never, { GITHUB_REPOSITORY: repos }) as string;
function seed(logDir: string, repos: string, block: Record<string, unknown>): string {
  const file = fileFor(logDir, repos);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, model_holds: [], ...block }));
  return file;
}
const runningIds = (r: Rig) => r.orchestrator.snapshot().running.map((row) => row.issue_identifier);
const rowOf = (r: Rig, identifier: string) => r.orchestrator.snapshot().issues.find((row) => row.issue_identifier === identifier);

function request(port: number, method: string, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('effective repository list on the orchestrator (#690)', () => {
  it('without stored state: scope equals the .env list, customized false', async () => {
    const r = rig({ repos: 'owner/a,owner/b' });
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.scope, ['owner/a', 'owner/b']);
    const snap = r.orchestrator.snapshot();
    assert.equal(snap.repository_order.customized, false);
    assert.deepEqual(snap.repository_order.repositories.map((entry) => [entry.name, entry.paused, entry.source]), [
      ['owner/a', false, 'env'],
      ['owner/b', false, 'env'],
    ]);
    assert.deepEqual(snap.health.repositories, ['owner/a', 'owner/b']);
    await r.orchestrator.shutdown(1_000);
  });

  it('added and removed repositories set the adapter scope, the tick, the state API and health.repositories', async () => {
    const logDir = tempDir();
    seed(logDir, 'owner/a,owner/b', { repositories_added: ['owner/new'], repositories_removed: ['owner/b'], repositories_env: ['owner/a', 'owner/b'] });
    const r = rig({ repos: 'owner/a,owner/b', logDir, agents: 5, issues: [issueOf('owner/a', 1), issueOf('owner/b', 1), issueOf('owner/new', 1)] });
    await r.orchestrator.tickNow();
    assert.deepEqual(r.tracker.scope, ['owner/a', 'owner/new']);
    await until(() => runningIds(r).length === 2, 3_000, 'two running');
    assert.deepEqual(runningIds(r).sort(), ['owner/a#1', 'owner/new#1'], 'the removed repository starts nothing');
    const snap = r.orchestrator.snapshot();
    assert.equal(snap.repository_order.customized, true);
    assert.equal(snap.repository_order.source, 'env');
    assert.deepEqual(snap.repository_order.repositories.map((entry) => [entry.name, entry.rank, entry.paused, entry.source]), [
      ['owner/a', 1, false, 'env'],
      ['owner/new', 2, false, 'dashboard'],
    ]);
    assert.deepEqual(snap.health.repositories, ['owner/a', 'owner/new']);
    assert.deepEqual(r.orchestrator.repositoryNames(), ['owner/a', 'owner/new']);
    await r.orchestrator.shutdown(1_000);
  });

  it('a paused repository starts nothing: repository_hold in the plan, forceStart and HTTP force refuse with repository_held', async () => {
    const logDir = tempDir();
    seed(logDir, 'owner/a,owner/b', { repositories_paused: ['owner/b'], repositories_env: ['owner/a', 'owner/b'] });
    const r = rig({ repos: 'owner/a,owner/b', logDir, issues: [issueOf('owner/a', 1), issueOf('owner/b', 1)] });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'one running');
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/a#1']);
    assert.deepEqual(r.tracker.scope, ['owner/a', 'owner/b'], 'a paused repository stays in scope (its issues are listed)');
    assert.equal(rowOf(r, 'owner/b#1')?.reason?.code, 'repository_hold');
    assert.match(rowOf(r, 'owner/b#1')?.reason?.text ?? '', /owner\/b paused by the operator/);
    assert.deepEqual(r.orchestrator.snapshot().repository_order.repositories.map((entry) => [entry.name, entry.paused]), [
      ['owner/a', false],
      ['owner/b', true],
    ]);

    const forced = await r.orchestrator.forceStart('owner/b#1');
    assert.equal(forced.ok, false);
    assert.ok(!forced.ok && forced.reason === 'repository_held');
    assert.ok(!forced.ok && forced.reason === 'repository_held' && forced.repository === 'owner/b');

    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: r.orchestrator, logger: Logger.silent() });
    try {
      const res = await request(server.port, 'POST', `/api/v1/${encodeURIComponent('owner/b#1')}/force`);
      assert.equal(res.status, 409);
      assert.equal(JSON.parse(res.body).error.code, 'repository_held');
      const state = JSON.parse((await request(server.port, 'GET', '/api/v1/state')).body);
      assert.equal(state.repository_order.customized, true);
      assert.deepEqual(state.repository_order.repositories.map((entry: { paused: boolean; source: string }) => [entry.paused, entry.source]), [
        [false, 'env'],
        [true, 'env'],
      ]);
    } finally {
      await server.close();
    }
    assert.deepEqual(runningIds(r), ['owner/a#1']);
    await r.orchestrator.shutdown(1_000);
  });

  it('forceStart names the paused repository before a model hold (same order as the plan)', async () => {
    const logDir = tempDir();
    seed(logDir, 'owner/a,owner/b', { repositories_paused: ['owner/b'] });
    const r = rig({ repos: 'owner/a,owner/b', logDir, issues: [makeIssue({ id: 'owner/b-1', identifier: 'owner/b#1', labels: ['model: fable'] })] });
    assert.ok((await r.orchestrator.holdModel('fable')).ok);
    await r.orchestrator.tickNow();
    assert.equal(rowOf(r, 'owner/b#1')?.reason?.code, 'repository_hold');
    const forced = await r.orchestrator.forceStart('owner/b#1');
    assert.ok(!forced.ok && forced.reason === 'repository_held', JSON.stringify(forced));
    await r.orchestrator.shutdown(1_000);
  });

  it('two instances in one log directory keep their own state files', async () => {
    const logDir = tempDir();
    const both = seed(logDir, 'owner/a,owner/b', { repositories_paused: ['owner/a'], repositories_env: ['owner/a', 'owner/b'] });
    const other = seed(logDir, 'owner/c', { repositories_added: ['owner/d'], repositories_env: ['owner/c'] });
    assert.equal(path.basename(both), 'owner_a+owner_b.json');
    const first = rig({ repos: 'owner/a,owner/b', logDir });
    const second = rig({ repos: 'owner/c', logDir });
    assert.deepEqual(first.orchestrator.repositoryNames(), ['owner/a', 'owner/b']);
    assert.deepEqual(first.orchestrator.snapshot().repository_order.repositories.map((entry) => entry.paused), [true, false]);
    assert.deepEqual(second.orchestrator.repositoryNames(), ['owner/c', 'owner/d']);
    // A restart restores the same lists.
    await first.orchestrator.shutdown(1_000);
    await second.orchestrator.shutdown(1_000);
    assert.deepEqual(rig({ repos: 'owner/a,owner/b', logDir }).orchestrator.snapshot().repository_order.repositories.map((entry) => entry.paused), [true, false]);
    assert.deepEqual(rig({ repos: 'owner/c', logDir }).orchestrator.repositoryNames(), ['owner/c', 'owner/d']);
    assert.deepEqual(JSON.parse(fs.readFileSync(other, 'utf8')).repositories_added, ['owner/d']);
  });

  it('takes the block over after GITHUB_REPOSITORY shrinks to one repository, once', async () => {
    const logDir = tempDir();
    seed(logDir, 'owner/a,owner/b', { repositories_added: ['owner/new'], repositories_paused: ['owner/new'], repositories_env: ['owner/a', 'owner/b'] });
    const r = rig({ repos: 'owner/a', logDir });
    assert.deepEqual(r.orchestrator.repositoryNames(), ['owner/a', 'owner/new']);
    assert.ok(r.lines.some((line) => /taken over from the previous state file/.test(line)), 'the take-over is logged');
    const own = fileFor(logDir, 'owner/a');
    assert.equal(path.basename(own), 'owner_a.json');
    const json = JSON.parse(fs.readFileSync(own, 'utf8'));
    assert.deepEqual([json.repositories_added, json.repositories_paused, json.repositories_env], [['owner/new'], ['owner/new'], ['owner/a']]);
    await r.orchestrator.shutdown(1_000);
    const again = rig({ repos: 'owner/a', logDir });
    assert.ok(!again.lines.some((line) => /taken over/.test(line)), 'not taken over again');
    assert.ok(again.lines.some((line) => /restored/.test(line) && /owner\/new/.test(line)));
  });

  it('an empty .env list serves the whole board: no scope call, health.repositories null, the stored block stays', async () => {
    const logDir = tempDir();
    const file = seed(logDir, '', { repositories_added: ['owner/x'], repositories_paused: ['owner/a'] });
    const r = rig({ repos: '', logDir, issues: [issueOf('owner/a', 1)] });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'runs');
    assert.equal(r.tracker.scopeCalls, 0);
    const snap = r.orchestrator.snapshot();
    assert.equal(snap.health.repositories, null);
    assert.equal(snap.repository_order.customized, false);
    assert.deepEqual(r.orchestrator.repositoryNames(), []);
    await r.orchestrator.shutdown(1_000);
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual([json.repositories_added, json.repositories_paused], [['owner/x'], ['owner/a']]);
  });

  it('PUT orders the effective list and refuses a removed repository; reset keeps the list and the pause', async () => {
    const logDir = tempDir();
    seed(logDir, 'owner/a,owner/b,owner/c', { repositories_removed: ['owner/c'], repositories_added: ['owner/d'], repositories_paused: ['owner/a'] });
    const r = rig({ repos: 'owner/a,owner/b,owner/c', logDir });
    assert.equal((await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a', 'owner/c'] })).ok, false, 'a removed repository is refused');
    const put = await r.orchestrator.updateRepositoryOrder({ order: ['owner/d', 'owner/b', 'owner/a'] });
    assert.ok(put.ok && put.changed && put.customized);
    assert.deepEqual(r.orchestrator.snapshot().repository_order.repositories.map((entry) => entry.name), ['owner/d', 'owner/b', 'owner/a']);
    const reset = await r.orchestrator.resetRepositoryOrder();
    assert.ok(reset.ok);
    const snap = r.orchestrator.snapshot().repository_order;
    assert.equal(snap.source, 'env');
    assert.deepEqual(snap.repositories.map((entry) => [entry.name, entry.paused]), [
      ['owner/a', true],
      ['owner/b', false],
      ['owner/d', false],
    ]);
    await r.orchestrator.shutdown(1_000);
  });

  it('dry run: the same scope, order and pause as the tick', async () => {
    const logDir = tempDir();
    seed(logDir, 'owner/a,owner/b', { repositories_added: ['owner/new'], repositories_removed: ['owner/b'], repositories_paused: ['owner/a'], repository_order: ['owner/new', 'owner/a'] });
    const env = { GITHUB_REPOSITORY: 'owner/a,owner/b' };
    const r = rig({ repos: 'owner/a,owner/b', logDir, issues: [issueOf('owner/a', 1), issueOf('owner/new', 1)] });
    const config = r.workflow.current.config;
    const result = dryRunRepositories(logDir, config.tracker, env, Logger.silent(), new Date('2026-06-01T00:00:00Z'));
    assert.deepEqual(result.scope, ['owner/a', 'owner/new']);
    assert.deepEqual(result.order, ['owner/new', 'owner/a']);
    assert.deepEqual([...result.paused], ['owner/a']);
    assert.equal(result.line, 'Repository order: owner/new, owner/a (paused: owner/a) (set on the dashboard)');
    const plan = dryRunPlan([...r.tracker.issues.values()], config, r.tracker, new Map(), new Date('2026-06-01T00:00:00Z'), new Set(), result.order, result.paused);
    assert.equal(plan.find((item) => item.identifier === 'owner/a#1')?.reason.code, 'repository_hold');
    assert.equal(plan.find((item) => item.identifier === 'owner/new#1')?.reason.code, 'ready');
    assert.equal(dryRunRepositories(logDir, config.tracker, { GITHUB_REPOSITORY: '' }, Logger.silent(), new Date()).scope, null, 'empty .env: no scope');
    await r.orchestrator.shutdown(1_000);
  });

  it('brain: prepareBrain gets the effective list (an added repository gets its folder, a removed one none)', async () => {
    const logDir = tempDir();
    seed(logDir, 'owner/a,owner/b', { repositories_added: ['owner/new'], repositories_removed: ['owner/b'] });
    const r = rig({ repos: 'owner/a,owner/b', logDir });
    const vault = path.join(tempDir(), 'brain');
    await prepareBrain({ enabled: true, path: vault, clashWindowMs: 600000, obsidianUrl: '' }, r.orchestrator.repositoryNames(), Logger.silent());
    assert.ok(fs.existsSync(path.join(vault, 'Repos', repoFolderName('owner/new'), 'index.md')));
    assert.ok(fs.existsSync(path.join(vault, 'Repos', repoFolderName('owner/a'), 'index.md')));
    assert.equal(fs.existsSync(path.join(vault, 'Repos', repoFolderName('owner/b'))), false);
    const service = fs.readFileSync(new URL('../src/service.ts', import.meta.url), 'utf8');
    assert.match(service, /orchestrator\.repositoryNames\(\)/, 'the service passes the effective list');
    await r.orchestrator.shutdown(1_000);
  });
});
