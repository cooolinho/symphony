import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { repoFolderName } from '../src/brain/vault.ts';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator, type RepositoriesResult } from '../src/orchestrator/orchestrator.ts';
import { runtimeStateFile } from '../src/orchestrator/runtime-state.ts';
import type { RepositorySetupCheck } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #692 (group 2, orchestrator actions on the repository list), written from the acceptance
// criteria and the public interface only.

const hanging = () =>
  new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

function makeCheck(repository: string, patch: Partial<RepositorySetupCheck> = {}): RepositorySetupCheck {
  return {
    repository,
    checked_at: '2026-12-22T10:00:00.000Z',
    access: { ok: true, permission: 'write', reason: null, message: 'access ok' },
    board: { reachable: true, title: 'Board', url: null, has_issues: true },
    labels: { missing: [] },
    hints: [],
    ...patch,
  };
}

const noAccess = (repository: string) =>
  makeCheck(repository, {
    access: { ok: false, permission: 'none', reason: 'not_found', message: `repository ${repository} was not found or the token has no access to it` },
    labels: null,
    board: { reachable: false, title: null, url: null, has_issues: null },
  });

interface Rig {
  orchestrator: Orchestrator;
  fake: FakeTracker;
  runner: FakeRunner;
  env: NodeJS.ProcessEnv;
  logDir: string;
  history: HistoryLog;
  lines: string[];
  checkCalls: string[];
  labelCalls: string[];
  stateFile: string;
  brainDir: string | null;
}

interface RigOptions {
  repos?: string;
  logDir?: string;
  issues?: ReturnType<typeof makeIssue>[];
  withCheck?: boolean;
  withLabels?: boolean;
  brain?: boolean;
  brainDir?: string;
  history?: HistoryLog;
}

const newHistory = () => {
  const dir = tempDir();
  return new HistoryLog(path.join(dir, 'repositories'), new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent()), Logger.silent());
};

function rig(options: RigOptions = {}): Rig {
  const env: NodeJS.ProcessEnv = { GITHUB_REPOSITORY: options.repos ?? 'owner/a,owner/b' };
  const logDir = options.logDir ?? tempDir();
  const brainDir = options.brain === true ? (options.brainDir ?? tempDir()) : null;
  const tracker = { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 't', repositories: '$GITHUB_REPOSITORY' } };
  const workflow = new StaticWorkflow(
    makeWorkflow(baseFront(tempDir(), { tracker, agent: { max_concurrent_agents: 5 }, ...(brainDir !== null ? { brain: { path: brainDir, enabled: true } } : {}) })),
  );
  const fake = new FakeTracker(options.issues ?? []);
  const checkCalls: string[] = [];
  const labelCalls: string[] = [];
  if (options.withCheck !== false) {
    fake.checkRepository = async (name) => {
      checkCalls.push(name);
      return makeCheck(name);
    };
  }
  if (options.withLabels !== false) {
    fake.createStandardLabels = async (name) => {
      labelCalls.push(name);
      return { created: ['symphony'], failures: [] };
    };
  }
  const runner = hanging();
  const lines: string[] = [];
  const logger = Logger.create({ sinks: [{ name: 'memory', write: (line: string) => lines.push(line) }], level: 'info' });
  const history = options.history ?? newHistory();
  const orchestrator = new Orchestrator({
    workflow,
    runner,
    logger,
    env,
    logDir,
    clock: new ManualClock(),
    timers: new ManualTimers(),
    createAdapter: () => fake,
    history,
  });
  const stateFile = runtimeStateFile(logDir, workflow.current.config.tracker, env) as string;
  return { orchestrator, fake, runner, env, logDir, history, lines, checkCalls, labelCalls, stateFile, brainDir };
}

type Ok = Extract<RepositoriesResult, { ok: true }>;
type Failed = { ok: false; reason: string; message?: string; check?: RepositorySetupCheck };

function ok(result: RepositoriesResult): Ok {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result as Ok;
}
function failed(result: RepositoriesResult, reason: string): Failed {
  assert.equal(result.ok, false, JSON.stringify(result));
  const failure = result as Failed;
  assert.equal(failure.reason, reason, JSON.stringify(result));
  return failure;
}

const issueOf = (repo: string, n: number, extra: Partial<ReturnType<typeof makeIssue>> = {}) => makeIssue({ id: `${repo}-${n}`, identifier: `${repo}#${n}`, ...extra });
const rows = (r: Rig) => r.orchestrator.snapshot().repository_order.repositories;
const names = (r: Rig) => rows(r).map((row) => row.name.toLowerCase());
const entries = (r: Rig) => rows(r).map((row) => [row.name.toLowerCase(), row.rank, row.paused, row.source]);
const runningIds = (r: Rig) => r.orchestrator.snapshot().running.map((row) => row.issue_identifier).sort();
const queueReason = (r: Rig, identifier: string) => r.orchestrator.snapshot().queue.find((row) => row.issue_identifier === identifier)?.reason.code;
const stored = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
const events = (r: Rig, repo: string, ...kinds: string[]) => readHistory(r.history.dir, repo).entries.filter((entry) => kinds.includes(entry.event));
const allEvents = (r: Rig) => ['owner/a', 'owner/b', 'owner/new', 'owner/secret', 'owner/zzz'].flatMap((repo) => events(r, repo, 'repository_added', 'repository_removed', 'repository_paused', 'repository_resumed', 'repository_order_changed'));
const split = (text: unknown) => String(text).split(',').map((name) => name.trim().toLowerCase());
const infoLine = (r: Rig, msg: string) => r.lines.find((line) => line.includes('level=info') && line.includes(`msg=${JSON.stringify(msg)}`));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

describe('adding a repository (#692, independent)', () => {
  it('criterion 1: an added repository is served from the next tick, stands last and the env stays untouched', async () => {
    const r = rig({ issues: [issueOf('owner/a', 1), issueOf('owner/new', 1)] });
    const envBefore = { ...r.env };
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'a running');
    assert.deepEqual(runningIds(r), ['owner/a#1'], 'the unknown repository is not served yet');
    assert.deepEqual([...(r.fake.scope ?? [])].sort(), ['owner/a', 'owner/b']);

    const result = ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    assert.equal(result.changed, true);
    assert.equal(result.source, r.orchestrator.snapshot().repository_order.source, 'same source as the snapshot');
    assert.equal(result.customized, r.orchestrator.snapshot().repository_order.customized);
    assert.deepEqual(
      result.repositories.map((row) => [row.name.toLowerCase(), row.rank, row.paused, row.source]),
      [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env'], ['owner/new', 3, false, 'dashboard']],
    );
    assert.deepEqual(entries(r), result.repositories.map((row) => [row.name.toLowerCase(), row.rank, row.paused, row.source]), 'the snapshot shows the same list');
    assert.deepEqual(r.orchestrator.repositoryNames().map((name) => name.toLowerCase()), ['owner/a', 'owner/b', 'owner/new']);
    assert.deepEqual(result.check, makeCheck('owner/new'), 'the check result is returned');

    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 2, 3_000, 'new running');
    assert.deepEqual(runningIds(r), ['owner/a#1', 'owner/new#1']);
    assert.ok((r.fake.scope ?? []).includes('owner/new'), 'the adapter fetches the new repository');
    assert.deepEqual(r.env, envBefore, 'the environment (.env) is not changed');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 1: the name is trimmed; without an adapter check the result has no check and the row stays unchecked', async () => {
    const r = rig({ withCheck: false });
    const result = ok(await r.orchestrator.addRepository({ name: '  owner/new  ' }));
    assert.equal(result.changed, true);
    assert.equal(result.check, undefined);
    assert.deepEqual(names(r), ['owner/a', 'owner/b', 'owner/new']);
    assert.equal(rows(r).find((row) => row.name.toLowerCase() === 'owner/new')?.name, 'owner/new', 'trimmed name');
    assert.ok(rows(r).every((row) => row.check === null));
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 2: the check result is cached on the row; every row has a check key, null before a check', async () => {
    const r = rig();
    assert.ok(rows(r).every((row) => 'check' in row && row.check === null), 'unchecked: null');
    const result = ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    assert.deepEqual(r.checkCalls, ['owner/new']);
    const row = rows(r).find((entry) => entry.name.toLowerCase() === 'owner/new');
    assert.deepEqual(row?.check, result.check);
    assert.equal(rows(r).find((entry) => entry.name === 'owner/a')?.check, null);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 2: without access it answers no_access with the access message and stores nothing', async () => {
    const r = rig({ issues: [issueOf('owner/a', 1)] });
    r.fake.checkRepository = async (name) => {
      r.checkCalls.push(name);
      return noAccess(name);
    };
    await r.orchestrator.tickNow();
    const scopeBefore = [...(r.fake.scope ?? [])].sort();
    const linesBefore = r.lines.length;
    const result = failed(await r.orchestrator.addRepository({ name: 'owner/secret' }), 'no_access');
    const expected = noAccess('owner/secret');
    assert.equal(result.message, expected.access.message);
    assert.deepEqual(result.check, expected);
    assert.deepEqual(r.checkCalls, ['owner/secret']);
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    assert.equal(r.orchestrator.snapshot().repository_order.source, 'env');
    assert.equal(fs.existsSync(r.stateFile), false, 'no state file');
    await r.orchestrator.tickNow();
    assert.deepEqual([...(r.fake.scope ?? [])].sort(), scopeBefore, 'no change of scope');
    assert.equal(allEvents(r).length, 0, 'no repository log line');
    assert.equal(r.lines.slice(linesBefore).some((line) => /secret/.test(line) && /added/.test(line)), false, 'no info line');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 3: missing labels and an empty board are hints in the check and do not prevent the add', async () => {
    const r = rig();
    const check = makeCheck('owner/new', { labels: { missing: ['symphony', 'model: opus'] }, board: { reachable: true, title: 'Board', url: null, has_issues: false }, hints: ['labels_missing', 'board_empty'] });
    r.fake.checkRepository = async () => check;
    const result = ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    assert.equal(result.changed, true);
    assert.deepEqual(result.check?.hints, ['labels_missing', 'board_empty']);
    assert.deepEqual(result.check?.labels, { missing: ['symphony', 'model: opus'] });
    assert.deepEqual(names(r), ['owner/a', 'owner/b', 'owner/new']);
    assert.deepEqual(rows(r).find((row) => row.name.toLowerCase() === 'owner/new')?.check?.hints, ['labels_missing', 'board_empty']);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: an existing repository (any case) and a wrong name are invalid, change nothing and never reach the tracker', async () => {
    const r = rig();
    const bodies: unknown[] = [
      { name: 'owner/a' },
      { name: 'OWNER/A' },
      { name: '  Owner/B ' },
      { name: 'solo' },
      { name: '' },
      { name: 'owner/' },
      { name: '/new' },
      { name: 'owner/.' },
      { name: 'owner/..' },
      { name: 'a/b/c' },
      { name: 42 },
      {},
      null,
      undefined,
      'owner/new',
    ];
    for (const body of bodies) {
      const result = failed(await r.orchestrator.addRepository(body), 'invalid');
      assert.ok(String(result.message).length > 0, `a message for ${JSON.stringify(body)}`);
    }
    assert.deepEqual(r.checkCalls, [], 'refused before the network');
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    assert.equal(fs.existsSync(r.stateFile), false);
    assert.equal(allEvents(r).length, 0);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: a check that names an existing repository (GitHub redirect) is invalid and stores nothing', async () => {
    const r = rig();
    r.fake.checkRepository = async () => makeCheck('Owner/A');
    failed(await r.orchestrator.addRepository({ name: 'owner/old-name' }), 'invalid');
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    assert.equal(fs.existsSync(r.stateFile), false);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 2: a failing check is a tracker_error with the repository check text and stores nothing', async () => {
    const r = rig();
    r.fake.checkRepository = async () => {
      throw new Error('boom');
    };
    const result = failed(await r.orchestrator.addRepository({ name: 'owner/new' }), 'tracker_error');
    assert.ok(String(result.message).includes('repository check failed: boom'), String(result.message));
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    assert.equal(fs.existsSync(r.stateFile), false);
    assert.equal(allEvents(r).length, 0);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 4: two concurrent adds of the same name: the second one is checked again after the first and is invalid', async () => {
    const r = rig();
    const gate = deferred();
    r.fake.checkRepository = async (name) => {
      r.checkCalls.push(name);
      await gate.promise;
      return makeCheck(name);
    };
    const first = r.orchestrator.addRepository({ name: 'owner/new' });
    const second = r.orchestrator.addRepository({ name: 'Owner/New' });
    await until(() => r.checkCalls.length === 2, 3_000, 'both checks started');
    gate.resolve();
    const results = await Promise.all([first, second]);
    assert.equal(results.filter((result) => result.ok).length, 1, JSON.stringify(results));
    assert.equal(results.filter((result) => !result.ok && result.reason === 'invalid').length, 1, JSON.stringify(results));
    assert.deepEqual(names(r), ['owner/a', 'owner/b', 'owner/new']);
    assert.equal(events(r, 'owner/new', 'repository_added').length, 1, 'one log entry');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 15: a shutdown while the check runs gives stopping and stores nothing', async () => {
    const r = rig();
    const gate = deferred();
    r.fake.checkRepository = async (name) => {
      r.checkCalls.push(name);
      await gate.promise;
      return makeCheck(name);
    };
    const pending = r.orchestrator.addRepository({ name: 'owner/new' });
    await until(() => r.checkCalls.length === 1, 3_000, 'check started');
    await r.orchestrator.shutdown(1_000);
    gate.resolve();
    assert.deepEqual(await pending, { ok: false, reason: 'stopping' });
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    const text = fs.existsSync(r.stateFile) ? fs.readFileSync(r.stateFile, 'utf8') : '';
    assert.equal(/owner\/new/i.test(text), false, 'not in the state file');
    assert.equal(events(r, 'owner/new', 'repository_added').length, 0);
  });

  it('criterion 16: prepareBrain creates Repos/<repo>/index.md for the added repository, not for a refused one', async () => {
    const r = rig({ brain: true });
    r.fake.checkRepository = async (name) => noAccess(name);
    const refused = failed(await r.orchestrator.addRepository({ name: 'owner/secret' }), 'no_access');
    assert.ok(refused.message);
    const brain = r.brainDir as string;
    assert.equal(fs.existsSync(path.join(brain, 'Repos', repoFolderName('owner/secret'))), false, 'nothing for the refused repository');

    r.fake.checkRepository = async (name) => makeCheck(name);
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    assert.ok(fs.existsSync(path.join(brain, 'Repos', repoFolderName('owner/new'), 'index.md')), 'index.md of the added repository');
    await r.orchestrator.shutdown(1_000);
  });
});

describe('removing, pausing and resuming (#692, independent)', () => {
  it('criterion 7: an .env repository can be removed (any case), is no longer served, and the reset brings it back', async () => {
    const r = rig({ issues: [issueOf('owner/a', 1), issueOf('owner/b', 1)] });
    const removed = ok(await r.orchestrator.removeRepository('OWNER/B'));
    assert.equal(removed.changed, true);
    assert.equal(removed.source, r.orchestrator.snapshot().repository_order.source);
    assert.deepEqual(removed.repositories.map((row) => row.name.toLowerCase()), ['owner/a']);
    assert.deepEqual(names(r), ['owner/a']);
    assert.deepEqual(r.orchestrator.repositoryNames().map((name) => name.toLowerCase()), ['owner/a']);
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'a running');
    await r.orchestrator.tickNow();
    assert.deepEqual(runningIds(r), ['owner/a#1'], 'no session for the removed repository');
    assert.deepEqual([...(r.fake.scope ?? [])], ['owner/a']);

    const reset = ok(await r.orchestrator.resetRepositories());
    assert.equal(reset.changed, true);
    assert.equal(reset.source, 'env');
    assert.deepEqual(reset.repositories.map((row) => [row.name.toLowerCase(), row.rank, row.paused, row.source]), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 2, 3_000, 'b running again');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 7: unknown names are not_found, a removed one is not_found as well', async () => {
    const r = rig();
    failed(await r.orchestrator.removeRepository('owner/zzz'), 'not_found');
    failed(await r.orchestrator.pauseRepository('owner/zzz'), 'not_found');
    failed(await r.orchestrator.resumeRepository('owner/zzz'), 'not_found');
    ok(await r.orchestrator.removeRepository('owner/b'));
    failed(await r.orchestrator.removeRepository('owner/b'), 'not_found');
    failed(await r.orchestrator.pauseRepository('owner/b'), 'not_found');
    assert.deepEqual(names(r), ['owner/a']);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 8: the last repository cannot be removed', async () => {
    const r = rig({ repos: 'owner/a' });
    const single = failed(await r.orchestrator.removeRepository('owner/a'), 'invalid');
    assert.ok(String(single.message).length > 0);
    assert.deepEqual(names(r), ['owner/a']);
    assert.equal(fs.existsSync(r.stateFile), false);

    const two = rig();
    ok(await two.orchestrator.removeRepository('owner/a'));
    failed(await two.orchestrator.removeRepository('owner/b'), 'invalid');
    assert.deepEqual(names(two), ['owner/b']);
    // An added repository is removable again, the .env one stays.
    ok(await two.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await two.orchestrator.removeRepository('owner/b'));
    failed(await two.orchestrator.removeRepository('owner/new'), 'invalid');
    assert.deepEqual(names(two), ['owner/new']);
    await r.orchestrator.shutdown(1_000);
    await two.orchestrator.shutdown(1_000);
  });

  it('criterion 7: removing an added repository takes it out of the list and the stored state', async () => {
    const r = rig();
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    const result = ok(await r.orchestrator.removeRepository('owner/new'));
    assert.equal(result.changed, true);
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    await r.orchestrator.shutdown(1_000);
    const second = rig({ logDir: r.logDir });
    assert.deepEqual(names(second), ['owner/a', 'owner/b']);
    await second.orchestrator.shutdown(1_000);
  });

  it('criterion 6: pause and resume change the row, answer changed false when nothing changes and then store and log nothing', async () => {
    const r = rig({ issues: [issueOf('owner/a', 1), issueOf('owner/b', 1)] });
    const paused = ok(await r.orchestrator.pauseRepository('OWNER/A'));
    assert.equal(paused.changed, true);
    assert.deepEqual(paused.repositories.map((row) => [row.name.toLowerCase(), row.paused]), [['owner/a', true], ['owner/b', false]]);
    assert.equal(paused.source, r.orchestrator.snapshot().repository_order.source);
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'b running');
    assert.deepEqual(runningIds(r), ['owner/b#1'], 'a paused repository starts nothing');
    assert.equal(queueReason(r, 'owner/a#1'), 'repository_hold');

    const file = fs.readFileSync(r.stateFile, 'utf8');
    const mtime = fs.statSync(r.stateFile).mtimeMs;
    const lines = r.lines.length;
    const eventCount = allEvents(r).length;
    const again = ok(await r.orchestrator.pauseRepository('owner/a'));
    assert.equal(again.changed, false);
    assert.equal(fs.readFileSync(r.stateFile, 'utf8'), file);
    assert.equal(fs.statSync(r.stateFile).mtimeMs, mtime);
    assert.equal(r.lines.length, lines, 'no info line');
    assert.equal(allEvents(r).length, eventCount, 'no repository log line');

    const resumed = ok(await r.orchestrator.resumeRepository('owner/a'));
    assert.equal(resumed.changed, true);
    assert.deepEqual(resumed.repositories.map((row) => row.paused), [false, false]);
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 2, 3_000, 'a runs after resume');

    const afterResume = fs.readFileSync(r.stateFile, 'utf8');
    const lines2 = r.lines.length;
    const events2 = allEvents(r).length;
    assert.equal(ok(await r.orchestrator.resumeRepository('owner/a')).changed, false);
    assert.equal(fs.readFileSync(r.stateFile, 'utf8'), afterResume);
    assert.equal(r.lines.length, lines2);
    assert.equal(allEvents(r).length, events2);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('persistence and reset (#692, independent)', () => {
  it('criterion 9: added, removed and paused repositories survive a restart; the check cache and the file name do not change', async () => {
    const logDir = tempDir();
    const first = rig({ logDir });
    const envBefore = { ...first.env };
    ok(await first.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await first.orchestrator.removeRepository('owner/b'));
    ok(await first.orchestrator.pauseRepository('owner/a'));
    assert.ok(first.orchestrator.snapshot().repository_order.repositories.some((row) => row.check !== null), 'the first instance caches the check');
    assert.deepEqual(fs.readdirSync(path.join(logDir, 'state')), ['owner_a+owner_b.json'], 'the state file keeps its name, no second file');
    assert.equal(first.stateFile, path.join(logDir, 'state', 'owner_a+owner_b.json'));
    await first.orchestrator.shutdown(1_000);
    assert.deepEqual(first.env, envBefore, 'the environment is not changed');
    assert.deepEqual(fs.readdirSync(path.join(logDir, 'state')), ['owner_a+owner_b.json']);

    const second = rig({ logDir, issues: [issueOf('owner/a', 1), issueOf('owner/b', 1), issueOf('owner/new', 1)] });
    assert.deepEqual(entries(second), [['owner/a', 1, true, 'env'], ['owner/new', 2, false, 'dashboard']]);
    assert.deepEqual(second.orchestrator.repositoryNames().map((name) => name.toLowerCase()), ['owner/a', 'owner/new']);
    assert.ok(rows(second).every((row) => row.check === null), 'the check cache is not persisted');
    await second.orchestrator.tickNow();
    await until(() => runningIds(second).length === 1, 3_000, 'new running');
    await second.orchestrator.tickNow();
    assert.deepEqual(runningIds(second), ['owner/new#1'], 'a is paused, b is removed');
    assert.equal(queueReason(second, 'owner/a#1'), 'repository_hold');
    ok(await second.orchestrator.resumeRepository('owner/a'));
    await second.orchestrator.shutdown(1_000);

    const third = rig({ logDir });
    assert.deepEqual(entries(third), [['owner/a', 1, false, 'env'], ['owner/new', 2, false, 'dashboard']]);
    const reset = ok(await third.orchestrator.resetRepositories());
    assert.equal(reset.changed, true);
    await third.orchestrator.shutdown(1_000);

    const fourth = rig({ logDir });
    assert.deepEqual(entries(fourth), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
    assert.equal(fourth.orchestrator.snapshot().repository_order.customized, false);
    assert.deepEqual(fs.readdirSync(path.join(logDir, 'state')), ['owner_a+owner_b.json']);
    await fourth.orchestrator.shutdown(1_000);
  });

  it('criterion 10: reset restores list, pauses and order of the .env and persists it', async () => {
    const logDir = tempDir();
    const r = rig({ logDir });
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await r.orchestrator.removeRepository('owner/b'));
    ok(await r.orchestrator.pauseRepository('owner/a'));
    ok(await r.orchestrator.updateRepositoryOrder({ order: ['owner/new', 'owner/a'] }));
    assert.deepEqual(entries(r), [['owner/new', 1, false, 'dashboard'], ['owner/a', 2, true, 'env']]);

    const reset = ok(await r.orchestrator.resetRepositories());
    assert.equal(reset.changed, true);
    assert.equal(reset.source, 'env');
    assert.equal(reset.customized, false);
    assert.deepEqual(reset.repositories.map((row) => [row.name.toLowerCase(), row.rank, row.paused, row.source]), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
    assert.deepEqual(entries(r), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
    await r.orchestrator.shutdown(1_000);
    const second = rig({ logDir });
    assert.deepEqual(entries(second), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
    await second.orchestrator.shutdown(1_000);
  });

  it('criterion 10: reset without a deviation answers changed false and neither stores nor logs', async () => {
    const r = rig();
    const none = ok(await r.orchestrator.resetRepositories());
    assert.equal(none.changed, false);
    assert.equal(none.source, 'env');
    assert.equal(none.customized, false);
    assert.equal(fs.existsSync(r.stateFile), false, 'nothing stored');
    assert.equal(r.lines.length, 0, 'no log line');
    assert.equal(allEvents(r).length, 0);

    ok(await r.orchestrator.pauseRepository('owner/a'));
    ok(await r.orchestrator.resetRepositories());
    const file = fs.readFileSync(r.stateFile, 'utf8');
    const mtime = fs.statSync(r.stateFile).mtimeMs;
    const lines = r.lines.length;
    const eventCount = allEvents(r).length;
    assert.equal(ok(await r.orchestrator.resetRepositories()).changed, false);
    assert.equal(fs.readFileSync(r.stateFile, 'utf8'), file);
    assert.equal(fs.statSync(r.stateFile).mtimeMs, mtime);
    assert.equal(r.lines.length, lines);
    assert.equal(allEvents(r).length, eventCount);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 10: resetRepositoryOrder resets the list, the pauses and the order too', async () => {
    const r = rig();
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await r.orchestrator.pauseRepository('owner/b'));
    ok(await r.orchestrator.updateRepositoryOrder({ order: ['owner/new', 'owner/b', 'owner/a'] }));
    const reset = ok(await r.orchestrator.resetRepositoryOrder());
    assert.equal(reset.changed, true);
    assert.equal(reset.source, 'env');
    assert.deepEqual(entries(r), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
    assert.equal(ok(await r.orchestrator.resetRepositoryOrder()).changed, false);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('repository log and info lines (#692, independent)', () => {
  it('criterion 11: add, pause, resume and remove each write one repository log entry and one info line', async () => {
    const r = rig({ issues: [issueOf('owner/a', 1)] });
    await r.orchestrator.tickNow();
    await until(() => runningIds(r).length === 1, 3_000, 'a running');

    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await r.orchestrator.pauseRepository('owner/a'));
    ok(await r.orchestrator.resumeRepository('owner/a'));
    ok(await r.orchestrator.removeRepository('owner/b'));

    const cases: Array<[string, string, string, string]> = [
      // repo, event, message, repositories after the change
      ['owner/new', 'repository_added', 'repository owner/new added on the dashboard', 'owner/a, owner/b, owner/new'],
      ['owner/a', 'repository_paused', 'repository owner/a paused on the dashboard', 'owner/a, owner/b, owner/new'],
      ['owner/a', 'repository_resumed', 'repository owner/a resumed on the dashboard', 'owner/a, owner/b, owner/new'],
      ['owner/b', 'repository_removed', 'repository owner/b removed on the dashboard', 'owner/a, owner/new'],
    ];
    for (const [repo, event, message, list] of cases) {
      const logged = events(r, repo, event);
      assert.equal(logged.length, 1, `${event} once in the log of ${repo}`);
      assert.equal(logged[0]?.fields.source, 'dashboard', event);
      assert.deepEqual(split(logged[0]?.fields.repositories), split(list), event);
      assert.equal(String(logged[0]?.fields.repositories).trim(), list, `${event}: ranked list as "owner/a, owner/b"`);
      assert.equal(/order/i.test(`${logged[0]?.event} ${Object.keys(logged[0]?.fields ?? {}).join(' ')}`), false, `${event}: no "order" in the entry`);

      const line = infoLine(r, message);
      assert.ok(line, `info line: ${message}\n${r.lines.join('\n')}`);
      assert.ok(line?.includes(`repository=${repo}`), line);
      assert.ok(line?.includes('source=dashboard'), line);
      assert.ok(line?.includes(`repositories=${JSON.stringify(list)}`), line);
      assert.ok(line?.includes('running=1'), line);
      assert.equal(/order/i.test(line ?? ''), false, 'no "order" in the line');
      assert.equal(r.lines.filter((entry) => entry.includes(`msg=${JSON.stringify(message)}`)).length, 1, 'exactly one line');
    }
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 11: no log entry or info line for an invalid or unchanged action', async () => {
    const r = rig();
    const before = r.lines.length;
    failed(await r.orchestrator.addRepository({ name: 'owner/a' }), 'invalid');
    failed(await r.orchestrator.removeRepository('owner/zzz'), 'not_found');
    ok(await r.orchestrator.resumeRepository('owner/a'));
    assert.equal(r.lines.length, before);
    assert.equal(allEvents(r).length, 0);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 11: reset writes one entry and one line per difference (restored, dropped, resumed), source reset', async () => {
    const r = rig();
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await r.orchestrator.removeRepository('owner/b'));
    ok(await r.orchestrator.pauseRepository('owner/a'));
    const before = r.lines.length;
    const historyBefore = { b: events(r, 'owner/b', 'repository_added').length, n: events(r, 'owner/new', 'repository_removed').length, a: events(r, 'owner/a', 'repository_resumed').length };
    ok(await r.orchestrator.resetRepositories());

    const expected: Array<[string, string, string]> = [
      ['owner/b', 'repository_added', 'repository owner/b added by the reset to .env'],
      ['owner/new', 'repository_removed', 'repository owner/new removed by the reset to .env'],
      ['owner/a', 'repository_resumed', 'repository owner/a resumed by the reset to .env'],
    ];
    for (const [repo, event, message] of expected) {
      const logged = events(r, repo, event).filter((entry) => entry.fields.source === 'reset');
      assert.equal(logged.length, 1, `${event} for ${repo} with source reset`);
      const line = r.lines.slice(before).find((entry) => entry.includes('level=info') && entry.includes(`msg=${JSON.stringify(message)}`));
      assert.ok(line, `info line: ${message}\n${r.lines.slice(before).join('\n')}`);
      assert.ok(line?.includes('source=reset'), line);
      assert.ok(line?.includes(`repository=${repo}`), line);
      assert.ok(line?.includes('running=0'), line);
    }
    assert.equal(historyBefore.b, 0);
    assert.equal(historyBefore.n, 0);
    assert.equal(historyBefore.a, 0);
    // The final list is in the entry of the restored repository.
    assert.equal(String(events(r, 'owner/b', 'repository_added')[0]?.fields.repositories).trim(), 'owner/a, owner/b');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 11: a reset that only changes the order still writes repository_order_changed with source reset, old and new', async () => {
    const r = rig();
    ok(await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] }));
    ok(await r.orchestrator.resetRepositories());
    for (const repo of ['owner/a', 'owner/b']) {
      const changes = events(r, repo, 'repository_order_changed');
      assert.equal(changes.length, 2, repo);
      const last = changes[1];
      assert.equal(last?.fields.source, 'reset');
      assert.deepEqual(split(last?.fields.old), ['owner/b', 'owner/a']);
      assert.deepEqual(split(last?.fields.new), ['owner/a', 'owner/b']);
    }
    assert.equal(events(r, 'owner/a', 'repository_added', 'repository_removed', 'repository_resumed').length, 0, 'no list difference, no list entry');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 11: a reset that changes list and order writes the order change as well', async () => {
    const r = rig();
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await r.orchestrator.updateRepositoryOrder({ order: ['owner/new', 'owner/b', 'owner/a'] }));
    ok(await r.orchestrator.resetRepositories());
    const resets = events(r, 'owner/a', 'repository_order_changed').filter((entry) => entry.fields.source === 'reset');
    assert.equal(resets.length, 1);
    assert.deepEqual(split(resets[0]?.fields.new), ['owner/a', 'owner/b']);
    assert.equal(events(r, 'owner/new', 'repository_removed').filter((entry) => entry.fields.source === 'reset').length, 1);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('checkRepository (#692, independent)', () => {
  it('criterion 12: caches the check on the row of a listed repository and changes nothing else', async () => {
    const r = rig();
    const listBefore = entries(r);
    const result = ok(await r.orchestrator.checkRepository('owner/a'));
    assert.equal(result.changed, false);
    assert.deepEqual(result.check, makeCheck('owner/a'));
    assert.deepEqual(r.checkCalls, ['owner/a']);
    assert.deepEqual(rows(r).find((row) => row.name === 'owner/a')?.check, makeCheck('owner/a'));
    assert.equal(rows(r).find((row) => row.name === 'owner/b')?.check, null);
    assert.deepEqual(entries(r), listBefore, 'same list');
    assert.equal(result.source, 'env');
    assert.equal(result.customized, false);
    assert.equal(fs.existsSync(r.stateFile), false, 'no state file');
    assert.equal(r.lines.length, 0, 'no log line');
    assert.equal(allEvents(r).length, 0, 'no repository log entry');

    // The cache is not persisted.
    const second = rig({ logDir: r.logDir });
    assert.ok(rows(second).every((row) => row.check === null));
    await r.orchestrator.shutdown(1_000);
    await second.orchestrator.shutdown(1_000);
  });

  it('criterion 12: a state file that exists is not touched by a check', async () => {
    const r = rig();
    ok(await r.orchestrator.pauseRepository('owner/a'));
    const file = fs.readFileSync(r.stateFile, 'utf8');
    const mtime = fs.statSync(r.stateFile).mtimeMs;
    const lines = r.lines.length;
    ok(await r.orchestrator.checkRepository('owner/b'));
    assert.equal(fs.readFileSync(r.stateFile, 'utf8'), file);
    assert.equal(fs.statSync(r.stateFile).mtimeMs, mtime);
    assert.equal(r.lines.length, lines);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 12: also works for a name outside the list, answers the check and does not cache it', async () => {
    const r = rig();
    const result = ok(await r.orchestrator.checkRepository('owner/zzz'));
    assert.equal(result.changed, false);
    assert.deepEqual(result.check, makeCheck('owner/zzz'));
    assert.deepEqual(names(r), ['owner/a', 'owner/b']);
    assert.ok(rows(r).every((row) => row.check === null));
    // If it were cached, the stale result would show on the row after an add without a check.
    delete r.fake.checkRepository;
    ok(await r.orchestrator.addRepository({ name: 'owner/zzz' }));
    assert.equal(rows(r).find((row) => row.name.toLowerCase() === 'owner/zzz')?.check, null);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 12: a failed access is still a result (ok true) and is cached', async () => {
    const r = rig();
    r.fake.checkRepository = async (name) => noAccess(name);
    const result = ok(await r.orchestrator.checkRepository('owner/b'));
    assert.equal(result.changed, false);
    assert.equal(result.check?.access.ok, false);
    assert.equal(rows(r).find((row) => row.name === 'owner/b')?.check?.access.ok, false);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 12: an invalid name, an adapter without checkRepository and an error', async () => {
    const r = rig();
    for (const name of ['', 'solo', 'owner/', 'owner/..']) failed(await r.orchestrator.checkRepository(name), 'invalid');
    assert.deepEqual(r.checkCalls, []);

    r.fake.checkRepository = async () => {
      throw new Error('boom');
    };
    const error = failed(await r.orchestrator.checkRepository('owner/a'), 'tracker_error');
    assert.ok(String(error.message).includes('repository check failed: boom'), String(error.message));
    assert.ok(rows(r).every((row) => row.check === null));

    delete r.fake.checkRepository;
    failed(await r.orchestrator.checkRepository('owner/a'), 'invalid');
    assert.equal(r.lines.length, 0);
    await r.orchestrator.shutdown(1_000);
  });
});

describe('createRepositoryLabels (#692, independent)', () => {
  it('criterion 5: creates the missing labels with the spelling of the list, re-checks and caches the new check', async () => {
    const r = rig({ repos: 'Owner/A,owner/b' });
    let missing = ['symphony', 'model: opus'];
    r.fake.checkRepository = async (name) => makeCheck(name, { labels: { missing: [...missing] }, hints: missing.length > 0 ? ['labels_missing'] : [] });
    r.fake.createStandardLabels = async (name) => {
      r.labelCalls.push(name);
      const created = missing;
      missing = [];
      return { created, failures: [] };
    };
    const listName = rows(r)[0]?.name as string;
    assert.equal(listName.toLowerCase(), 'owner/a');
    const result = ok(await r.orchestrator.createRepositoryLabels('owner/a'));
    assert.deepEqual(r.labelCalls, [listName], 'called once with the spelling of the list');
    assert.deepEqual(result.labels, { created: ['symphony', 'model: opus'], failures: [] });
    assert.deepEqual(result.check?.labels, { missing: [] }, 'the check ran again after the creation');
    assert.deepEqual(result.check?.hints, []);
    assert.deepEqual(rows(r)[0]?.check, result.check, 'cached');
    assert.equal(r.orchestrator.snapshot().repository_order.source, 'env', 'the list is untouched');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 5: failures are passed on in labels', async () => {
    const r = rig();
    r.fake.createStandardLabels = async () => ({ created: ['symphony'], failures: ['model: opus: forbidden'] });
    const result = ok(await r.orchestrator.createRepositoryLabels('owner/b'));
    assert.deepEqual(result.labels, { created: ['symphony'], failures: ['model: opus: forbidden'] });
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 5: only for repositories of the effective list, otherwise not_found and no call', async () => {
    const r = rig();
    failed(await r.orchestrator.createRepositoryLabels('owner/zzz'), 'not_found');
    ok(await r.orchestrator.removeRepository('owner/b'));
    failed(await r.orchestrator.createRepositoryLabels('owner/b'), 'not_found');
    assert.deepEqual(r.labelCalls, []);
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await r.orchestrator.createRepositoryLabels('owner/new'));
    assert.deepEqual(r.labelCalls, ['owner/new']);
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 5: an adapter without createStandardLabels is invalid, an error is a tracker_error', async () => {
    const r = rig();
    r.fake.createStandardLabels = async () => {
      throw new Error('boom');
    };
    const error = failed(await r.orchestrator.createRepositoryLabels('owner/a'), 'tracker_error');
    assert.ok(String(error.message).includes('boom'), String(error.message));
    delete r.fake.createStandardLabels;
    failed(await r.orchestrator.createRepositoryLabels('owner/a'), 'invalid');
    await r.orchestrator.shutdown(1_000);
  });

  it('criterion 5: a failing re-check only warns: the result has labels and no check', async () => {
    const r = rig();
    r.fake.checkRepository = async () => {
      throw new Error('check down');
    };
    const result = ok(await r.orchestrator.createRepositoryLabels('owner/a'));
    assert.deepEqual(result.labels, { created: ['symphony'], failures: [] });
    assert.equal(result.check, undefined);
    assert.ok(r.lines.some((line) => line.includes('level=warn')), 'a warning is logged');
    await r.orchestrator.shutdown(1_000);
  });
});

describe('stopping (#692, independent)', () => {
  it('criterion 15: all seven methods and updateRepositoryOrder answer stopping after shutdown and do nothing', async () => {
    const r = rig();
    await r.orchestrator.shutdown(1_000);
    const stopping = { ok: false, reason: 'stopping' };
    assert.deepEqual(await r.orchestrator.addRepository({ name: 'owner/new' }), stopping);
    assert.deepEqual(await r.orchestrator.removeRepository('owner/b'), stopping);
    assert.deepEqual(await r.orchestrator.pauseRepository('owner/a'), stopping);
    assert.deepEqual(await r.orchestrator.resumeRepository('owner/a'), stopping);
    assert.deepEqual(await r.orchestrator.resetRepositories(), stopping);
    assert.deepEqual(await r.orchestrator.checkRepository('owner/a'), stopping);
    assert.deepEqual(await r.orchestrator.createRepositoryLabels('owner/a'), stopping);
    assert.deepEqual(await r.orchestrator.updateRepositoryOrder({ order: ['owner/b', 'owner/a'] }), stopping);
    assert.deepEqual(await r.orchestrator.resetRepositoryOrder(), stopping);
    assert.deepEqual(r.checkCalls, []);
    assert.deepEqual(r.labelCalls, []);
    assert.deepEqual(entries(r), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
  });

  it('criterion 15: stopping wins over an invalid body', async () => {
    const r = rig();
    await r.orchestrator.shutdown(1_000);
    assert.deepEqual(await r.orchestrator.addRepository(null), { ok: false, reason: 'stopping' });
    assert.deepEqual(await r.orchestrator.addRepository({ name: 'owner/a' }), { ok: false, reason: 'stopping' });
  });
});

describe('the .env is never written (#692, independent)', () => {
  it('criterion 17: after every action the environment object is unchanged and no .env file appears in the working directory', async () => {
    const dotenv = path.join(process.cwd(), '.env');
    const existed = fs.existsSync(dotenv);
    const content = existed ? fs.readFileSync(dotenv, 'utf8') : null;
    const r = rig();
    const before = { ...r.env };
    ok(await r.orchestrator.addRepository({ name: 'owner/new' }));
    ok(await r.orchestrator.removeRepository('owner/b'));
    ok(await r.orchestrator.pauseRepository('owner/a'));
    ok(await r.orchestrator.resetRepositories());
    assert.deepEqual(r.env, before);
    assert.equal(fs.existsSync(dotenv), existed);
    if (content !== null) assert.equal(fs.readFileSync(dotenv, 'utf8'), content);
    await r.orchestrator.shutdown(1_000);
  });
});
