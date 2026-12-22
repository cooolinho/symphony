import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { AgentRunner, StartSessionParams } from '../src/agent/types.ts';
import { Logger } from '../src/log.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import type { Issue, IssueComment, TrackerAdapter } from '../src/tracker/types.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir } from './helpers.ts';

// #690 group 4 (independent): --dry-run, the brain preparation and the watchdog use the effective repository list.
// Modules under test are imported inside each test so that a missing export fails that one test only.

const TRACKER = { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 't', repositories: '$GITHUB_REPOSITORY' } } as never;
const stateFileOf = async (logDir: string, repos: string) => {
  const { runtimeStateFile } = await import('../src/orchestrator/runtime-state.ts');
  return runtimeStateFile(logDir, TRACKER, { GITHUB_REPOSITORY: repos }) as string;
};
async function seed(logDir: string, repos: string, block: Record<string, unknown>): Promise<string> {
  const file = await stateFileOf(logDir, repos);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, model_holds: [], ...block }));
  return file;
}
const NOW = new Date('2026-06-01T00:00:00Z');

describe('--dry-run uses the effective repository list (#690)', () => {
  it('dryRunRepositories: scope and order are the effective names; added last, removed excluded', async () => {
    const { dryRunRepositories } = await import('../src/service.ts');
    const logDir = tempDir();
    await seed(logDir, 'owner/a,owner/b', { repositories_added: ['Owner/New'], repositories_removed: ['owner/b'] });
    const result = dryRunRepositories(logDir, TRACKER, { GITHUB_REPOSITORY: 'owner/a,owner/b' }, Logger.silent(), NOW);
    assert.deepEqual(result.scope?.map((name) => name.toLowerCase()), ['owner/a', 'owner/new']);
    assert.deepEqual(result.order.map((name) => name.toLowerCase()), ['owner/a', 'owner/new']);
    assert.equal(result.paused.size, 0);
  });

  it('dryRunRepositories: order follows the stored order and paused holds the lowercase keys; the line names them and says set on the dashboard', async () => {
    const { dryRunRepositories } = await import('../src/service.ts');
    const logDir = tempDir();
    await seed(logDir, 'owner/a,owner/b', { repository_order: ['owner/b', 'owner/a'], repositories_paused: ['Owner/B'] });
    const result = dryRunRepositories(logDir, TRACKER, { GITHUB_REPOSITORY: 'owner/a,owner/b' }, Logger.silent(), NOW);
    assert.deepEqual(result.order, ['owner/b', 'owner/a']);
    assert.deepEqual([...result.paused], ['owner/b']);
    assert.ok(result.line);
    assert.match(result.line, /Repository order/);
    assert.match(result.line, /owner\/b, owner\/a/);
    assert.match(result.line, /paused/);
    assert.match(result.line, /set on the dashboard/);
  });

  it('dryRunRepositories: without stored state it is the .env list and nothing is said about a deviation', async () => {
    const { dryRunRepositories } = await import('../src/service.ts');
    const result = dryRunRepositories(tempDir(), TRACKER, { GITHUB_REPOSITORY: 'owner/a,owner/b' }, Logger.silent(), NOW);
    assert.deepEqual(result.scope, ['owner/a', 'owner/b']);
    assert.deepEqual(result.order, ['owner/a', 'owner/b']);
    assert.equal(result.paused.size, 0);
    assert.doesNotMatch(result.line ?? '', /set on the dashboard/);
    assert.doesNotMatch(result.line ?? '', /paused/);
  });

  it('dryRunRepositories: an empty .env list gives scope null and ignores the stored state', async () => {
    const { dryRunRepositories } = await import('../src/service.ts');
    const logDir = tempDir();
    await seed(logDir, '', { repositories_added: ['owner/new'], repositories_paused: ['owner/new'] });
    const result = dryRunRepositories(logDir, TRACKER, { GITHUB_REPOSITORY: '' }, Logger.silent(), NOW);
    assert.equal(result.scope, null);
    assert.equal(result.paused.size, 0);
    assert.deepEqual(result.order, []);
  });

  it('dryRunRepositories: without a log dir it works on the .env list', async () => {
    const { dryRunRepositories } = await import('../src/service.ts');
    const result = dryRunRepositories(null, TRACKER, { GITHUB_REPOSITORY: 'owner/a' }, Logger.silent(), NOW);
    assert.deepEqual(result.scope, ['owner/a']);
    assert.deepEqual(result.order, ['owner/a']);
  });

  it('dryRunPlan: a candidate of a paused repository waits with repository_hold, others are not held; default is no pause', async () => {
    const { dryRunPlan } = await import('../src/service.ts');
    const config = makeWorkflow(baseFront(tempDir(), { agent: { max_concurrent_agents: 5 } })).config;
    const issues = [makeIssue({ id: 'a1', identifier: 'owner/a#1', state: 'Todo' }), makeIssue({ id: 'b1', identifier: 'owner/b#1', state: 'Todo' })];
    const plan = dryRunPlan(issues, config, {}, new Map(), NOW, new Set(), ['owner/a', 'owner/b'], new Set(['owner/a']));
    const a = plan.find((item) => item.issueId === 'a1');
    const b = plan.find((item) => item.issueId === 'b1');
    assert.equal(a?.decision, 'wait');
    assert.equal(a?.reason.code, 'repository_hold');
    assert.equal(b?.decision, 'start');
    const unpaused = dryRunPlan(issues, config, {}, new Map(), NOW, new Set(), ['owner/a', 'owner/b']);
    assert.equal(unpaused.find((item) => item.issueId === 'a1')?.decision, 'start');
  });
});

describe('--dry-run end to end (#690)', () => {
  const original = githubProjectFactory.create;
  afterEach(() => {
    githubProjectFactory.create = original;
  });

  async function run(repos: string, logDir: string | null, fake: FakeTracker): Promise<string> {
    const { dryRun } = await import('../src/service.ts');
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, 'WORKFLOW.md'),
      ['---', 'tracker:', '  kind: github_project', '  provider:', '    owner: owner', '    project_number: 1', '    token: t', '    repositories: $GITHUB_REPOSITORY', 'workspace:', `  root: ${path.join(dir, 'ws')}`, '---', 'prompt'].join('\n'),
    );
    githubProjectFactory.create = () => fake as never;
    const chunks: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    // Only text is captured; binary frames of the test runner's own event stream pass through.
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (typeof chunk !== 'string') return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
      chunks.push(chunk);
      return true;
    }) as typeof process.stdout.write;
    let status: number;
    try {
      status = await dryRun({ workflowPath: path.join(dir, 'WORKFLOW.md'), env: { GITHUB_REPOSITORY: repos }, envFile: null, logLevel: 'error', logDir });
    } finally {
      process.stdout.write = write;
    }
    const output = chunks.join('');
    assert.equal(status, 0, output);
    return output;
  }

  it('scopes the adapter to the effective list, reports the order line and the repository_hold reason', async () => {
    const logDir = tempDir();
    await seed(logDir, 'owner/a,owner/b', { repositories_added: ['owner/new'], repositories_removed: ['owner/b'], repositories_paused: ['owner/a'] });
    const fake = new FakeTracker([
      makeIssue({ id: 'a1', identifier: 'owner/a#1', state: 'Todo' }),
      makeIssue({ id: 'b1', identifier: 'owner/b#1', state: 'Todo' }),
      makeIssue({ id: 'n1', identifier: 'owner/new#1', state: 'Todo' }),
    ]);
    const output = await run('owner/a,owner/b', logDir, fake);
    assert.deepEqual(fake.scope, ['owner/a', 'owner/new']);
    assert.match(output, /Repository order/);
    assert.match(output, /set on the dashboard/);
    assert.match(output, /repository owner\/a paused/);
    assert.doesNotMatch(output, /owner\/b#1/);
    assert.match(output, /owner\/new#1/);
  });

  it('with an empty .env list the scope is not set and the stored state is ignored', async () => {
    const logDir = tempDir();
    await seed(logDir, '', { repositories_paused: ['owner/a'] });
    const fake = new FakeTracker([makeIssue({ id: 'a1', identifier: 'owner/a#1', state: 'Todo' })]);
    const output = await run('', logDir, fake);
    assert.equal(fake.scopeCalls, 0);
    assert.doesNotMatch(output, /repository owner\/a paused/);
  });
});

describe('the brain preparation gets the effective list (#690)', () => {
  const hanging = () =>
    new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

  async function orchestratorFor(repos: string, logDir: string | null) {
    const { Orchestrator } = await import('../src/orchestrator/orchestrator.ts');
    return new Orchestrator({
      workflow: new StaticWorkflow(makeWorkflow(baseFront(tempDir(), { tracker: (TRACKER as { provider: object }).provider && { kind: 'github_project', provider: (TRACKER as any).provider } }))),
      runner: hanging(),
      logger: Logger.silent(),
      env: { GITHUB_REPOSITORY: repos },
      logDir,
      clock: new ManualClock(),
      timers: new ManualTimers(),
      createAdapter: () => new FakeTracker(),
    });
  }

  it('repositoryNames(): env order, then added; removed excluded; empty for an empty .env list', async () => {
    const logDir = tempDir();
    await seed(logDir, 'owner/a,owner/b,owner/c', { repositories_added: ['owner/new'], repositories_removed: ['owner/b'] });
    const o = await orchestratorFor('owner/a,owner/b,owner/c', logDir);
    assert.deepEqual(o.repositoryNames(), ['owner/a', 'owner/c', 'owner/new']);
    await o.shutdown(1_000);
    const empty = await orchestratorFor('', null);
    assert.deepEqual(empty.repositoryNames(), []);
    await empty.shutdown(1_000);
  });

  it('prepareBrain with repositoryNames() creates the folder of an added repository and none for a removed one', async () => {
    const { prepareBrain, repoFolderName } = await import('../src/brain/vault.ts');
    const logDir = tempDir();
    await seed(logDir, 'owner/a,owner/b', { repositories_added: ['owner/new'], repositories_removed: ['owner/b'] });
    const o = await orchestratorFor('owner/a,owner/b', logDir);
    const vault = path.join(tempDir(), 'brain');
    await prepareBrain({ enabled: true, path: vault, clashWindowMs: 600000, obsidianUrl: '' }, o.repositoryNames(), Logger.silent());
    assert.ok(fs.existsSync(path.join(vault, 'Repos', repoFolderName('owner/a'))));
    assert.ok(fs.existsSync(path.join(vault, 'Repos', repoFolderName('owner/new'))));
    assert.equal(fs.existsSync(path.join(vault, 'Repos', repoFolderName('owner/b'))), false);
    await o.shutdown(1_000);
  });
});

describe('the watchdog follows the effective repository list (#690)', () => {
  const VIEWER = 'symphony-bot';
  const CLOCK = new Date('2026-11-12T12:00:00Z');
  const MISSING = '**Stage ended without a result.** The developer session for "In progress" ended without calling `report_result` (after 20 turns)';

  async function rig(repositories: string, stateFile: string | null | undefined, repos: string[]) {
    const { WatchdogPoller } = await import('../src/watchdog/poller.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'symphony-wd-indep-'));
    const prompt = path.join(dir, 'watchdog.md');
    fs.writeFileSync(prompt, 'Diagnose {{ issue.identifier }}');
    const config = resolveConfig(
      {
        tracker: { kind: 'github_project', active_states: ['Ready', 'In progress', 'Agent review'], terminal_states: ['Done'], provider: { repositories } },
        workspace: { root: path.join(dir, 'workspaces') },
        watchdog: { mode: 'act', prompt, settle_ms: 0 },
      },
      { workflowPath: path.join(dir, 'WORKFLOW.md'), env: {}, trackerDefaults },
    );
    const issues: Issue[] = repos.map((repo, index) => ({
      id: `item-${repo}`,
      native_ref: { status_updated_at: '2026-11-12T11:00:00.000Z' },
      identifier: `${repo}#${index + 1}`,
      title: 'Fix it',
      description: 'desc',
      priority: null,
      state: 'Blocked',
      branch_name: null,
      url: `https://example.test/${repo}/${index + 1}`,
      assignee_id: null,
      labels: [],
      blocked_by: [],
      dispatchable: true,
      created_at: null,
      updated_at: null,
    }));
    const commentsOf = new Map<string, IssueComment[]>(
      issues.map((issue) => [issue.id, [{ author: VIEWER, body: MISSING, createdAt: new Date('2026-11-12T11:00:00Z'), url: 'https://example.test/c1' }]]),
    );
    let scope: string[] | null = null;
    const scopes: Array<string[] | null> = [];
    const repoOf = (issue: Issue) => issue.identifier.split('#')[0]!.toLowerCase();
    const visible = () => issues.filter((issue) => scope === null || scope.includes(repoOf(issue)));
    const adapter = {
      setRepositoryScope: (list: readonly string[] | null) => {
        scope = list === null ? null : list.map((name) => name.toLowerCase());
        scopes.push(scope === null ? null : [...scope]);
      },
      kind: 'fake',
      fetchIssuesByStates: async () => visible(),
      fetchIssuesByIds: async () => visible(),
      agentToolSpecs: () => [],
      issueRepository: (issue: Issue) => repoOf(issue),
      readComments: async (issue: Issue) => [...(commentsOf.get(issue.id) ?? [])],
      viewerLogin: async () => VIEWER,
      readResults: async () => [],
      postComment: async (issue: Issue, body: string) => {
        const list = commentsOf.get(issue.id) ?? [];
        list.push({ author: VIEWER, body, createdAt: CLOCK, url: `https://example.test/c${list.length + 1}` });
        return { url: null };
      },
      setStatus: async (_issue: Issue, column: string) => ({ previous: 'Blocked', status: column }),
      addLabels: async (_issue: Issue, names: string[]) => ({ added: names, created: [], unknown: [] }),
    } satisfies TrackerAdapter;
    const diagnosed: string[] = [];
    const runner: AgentRunner = {
      startSession: async (params: StartSessionParams) => ({
        threadId: 't',
        pid: null,
        runTurn: async (text: string) => {
          diagnosed.push(text);
          const tool = params.tools.find((spec) => spec.name === 'report_diagnosis');
          await tool?.execute(
            { cause: 'missing_result', evidence: ['commits pushed'], cause_gone: true, fixable_in_target: false, comment: 'Finish.', target_column: 'In progress', confidence: 'high' },
            params.toolContext(),
          );
          params.onEvent({ event: 'turn_completed', timestamp: new Date(), pid: null, threadId: 't', turnId: '1', sessionId: 't-1', turnCount: 1, costUsd: 0.1 });
          return { ok: true, turnId: '1', resultText: '' };
        },
        stop: async () => {},
      }),
    };
    const poller = new WatchdogPoller({
      config: () => config,
      adapter,
      runner,
      logger: Logger.silent(),
      env: { PATH: '/bin' },
      secretNames: [],
      logDir: path.join(dir, 'state'),
      stateDir: path.join(dir, 'watchdog'),
      fetch: (async () => new Response('{}', { status: 503 })) as typeof fetch,
      now: () => CLOCK,
      readBase: null,
      ...(stateFile !== undefined ? { runtimeStateFile: stateFile } : {}),
    });
    const { runtimeStateFile } = await import('../src/orchestrator/runtime-state.ts');
    return { poller, scopes, diagnosed, config, dir, file: typeof stateFile === 'string' ? stateFile : (runtimeStateFile(dir, config.tracker, {}) as string) };
  }
  const write = (file: string, block: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, model_holds: [], ...block }));
  };
  const seeded = async (repositories: string, repos: string[], block: Record<string, unknown>) => {
    const probe = await rig(repositories, undefined, repos);
    write(probe.file, block);
    return rig(repositories, probe.file, repos);
  };

  it('a paused repository gets no diagnosis session, a free one does', async () => {
    const t = await seeded('o/r,o/s', ['o/r', 'o/s'], { repositories_paused: ['o/r'] });
    await t.poller.tick();
    assert.equal(t.diagnosed.length, 1);
    assert.match(t.diagnosed[0]!, /o\/s#2/);
  });

  it('a removed repository is out of scope and gets no diagnosis; the scope is the effective list', async () => {
    const t = await seeded('o/r,o/s', ['o/r', 'o/s'], { repositories_removed: ['o/s'] });
    await t.poller.tick();
    assert.deepEqual(t.scopes, [['o/r']]);
    assert.equal(t.diagnosed.length, 1);
    assert.match(t.diagnosed[0]!, /o\/r#1/);
  });

  it('a repository added in the state file is served', async () => {
    const t = await seeded('o/r', ['o/r', 'o/t'], { repositories_added: ['o/t'], repositories_paused: ['o/r'] });
    await t.poller.tick();
    assert.deepEqual(t.scopes, [['o/r', 'o/t']]);
    assert.equal(t.diagnosed.length, 1);
    assert.match(t.diagnosed[0]!, /o\/t#2/);
  });

  it('without a runtime state file (absent or null) nothing changes: no scope call, all issues diagnosed', async () => {
    for (const file of [undefined, null]) {
      const t = await rig('o/r,o/s', file, ['o/r', 'o/s']);
      await t.poller.tick();
      assert.deepEqual(t.scopes, []);
      assert.equal(t.diagnosed.length, 2);
    }
  });

  it('a missing state file at the given path leaves the .env list in effect', async () => {
    const t = await rig('o/r,o/s', path.join(os.tmpdir(), 'symphony-wd-indep-missing', 'none.json'), ['o/r', 'o/s']);
    await t.poller.tick();
    assert.equal(t.diagnosed.length, 2);
    assert.ok(t.scopes.every((scope) => scope === null || scope.join() === 'o/r,o/s'));
  });

  it('an empty .env list ignores the stored state: no scope call and no pause', async () => {
    const t = await seeded('', ['o/r'], { repositories_paused: ['o/r'], repositories_removed: ['o/r'] });
    await t.poller.tick();
    assert.deepEqual(t.scopes, []);
    assert.equal(t.diagnosed.length, 1);
  });

  it('state changes between two ticks take effect on the second tick', async () => {
    const t = await seeded('o/r,o/s', ['o/r', 'o/s'], { repositories_paused: ['o/r', 'o/s'] });
    await t.poller.tick();
    assert.equal(t.diagnosed.length, 0, 'both paused');
    write(t.file, { repositories_paused: ['o/r'] });
    await t.poller.tick();
    assert.equal(t.diagnosed.length, 1, 'o/s resumed');
    assert.match(t.diagnosed[0]!, /o\/s#2/);
    write(t.file, { repositories_removed: ['o/s'] });
    await t.poller.tick();
    assert.equal(t.diagnosed.length, 2, 'o/r no longer paused');
    assert.match(t.diagnosed[1]!, /o\/r#1/);
    assert.deepEqual(t.scopes.at(-1), ['o/r']);
  });
});
