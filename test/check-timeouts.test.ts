import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { Logger } from '../src/log.ts';
import { abortedStep, attemptOf, checkTimeoutsJson, checkTimeoutsOf, renderCheckTimeoutComment, sameStand, type CheckTimeoutState } from '../src/orchestrator/check-timeouts.ts';
import { createGuard, type CheckRecord, type GuardDecision, type GuardParams } from '../src/orchestrator/guard.ts';
import { RuntimeStateStore, type PersistedPause, type RuntimeState } from '../src/orchestrator/runtime-state.ts';
import { dryRunPlan } from '../src/service.ts';
import { WorkspaceManager } from '../src/workspace/manager.ts';
import { baseFront, makeIssue, makeWorkflow, renderPage, tempDir } from './helpers.ts';
import { run, scriptContext } from './helpers/fake-dom.ts';
import { dashboardState, issueDetail, issueRow } from './helpers/page-fixtures.ts';

// The parts of the pause after two entry-check timeouts (#706); the scenarios are in check-timeout-pause.test.ts.

const record = (over: Partial<CheckRecord> = {}): CheckRecord => ({
  target: 'Agent review',
  name: 'tests',
  role: 'developer',
  sha: 'a'.repeat(40),
  ok: false,
  result: 'check_timeout',
  timedOut: true,
  exitCode: null,
  durationMs: 1_800_000,
  finishedAt: new Date('2026-12-01T10:00:00Z'),
  ...over,
});
const STATE: CheckTimeoutState = {
  column: 'in progress',
  heads: ['a'.repeat(40), 'b'.repeat(40)],
  attempts: [attemptOf(record({ steps: [{ name: 'tests', duration_s: 1752, result: 'timed out (aborted)' }], load: { '1m': 9.5, '5m': 8, '15m': null, cpus: 4 } }), 3)],
};

describe('counting entry-check timeouts', () => {
  it('compares HEADs: an unknown one never ends the count', () => {
    assert.equal(sameStand(STATE, 'b'.repeat(40)), true);
    assert.equal(sameStand(STATE, null), true);
    assert.equal(sameStand({ heads: [] }, 'c'.repeat(40)), true);
    assert.equal(sameStand(STATE, 'c'.repeat(40)), false);
  });

  it('names the step the timeout aborted', () => {
    assert.equal(abortedStep({ steps: [{ name: 'lint', duration_s: 3, result: 'ok' }, { name: 'tests', duration_s: 65, result: 'timed out (aborted)' }] }), 'tests (1m05s, timed out (aborted))');
    assert.equal(abortedStep({}), null);
  });

  it('survives JSON; anything unusable starts the count again', () => {
    assert.deepEqual(checkTimeoutsOf(JSON.parse(JSON.stringify(checkTimeoutsJson(STATE)))), STATE);
    for (const broken of [null, 'x', {}, { column: 'a', attempts: [] }, { column: 'a', attempts: [{ target: 'x', at: 'no date', duration_ms: 1 }] }]) {
      assert.equal(checkTimeoutsOf(broken), null, JSON.stringify(broken));
    }
  });
});

describe('the comment of a check_timeout pause', () => {
  it('writes unknown for every missing value, and mentions nobody without a mention', () => {
    const body = renderCheckTimeoutComment({ mention: null, column: null, head: null, attempts: [attemptOf(record({ name: null }), 1)] });
    assert.doesNotMatch(body, /@/);
    assert.match(body, /- Column: unknown, move to `Agent review`/);
    assert.match(body, /- Commit: unknown/);
    assert.match(body, /\| 1 \| 2026-12-01T10:00:00\.000Z \| 30m00s \| unknown \| unknown \| 1 \|/);
  });

  it('takes text from the check for text: no mention, no broken table', () => {
    const attempt = attemptOf(record({ steps: [{ name: 'a | `b` @everyone', duration_s: 1, result: 'x' }] }), 2);
    const row = renderCheckTimeoutComment({ mention: 'ops', column: 'Todo', head: 'c'.repeat(40), attempts: [attempt] }).split('\n').find((line) => line.startsWith('| 1 '));
    assert.equal(row, "| 1 | 2026-12-01T10:00:00.000Z | 30m00s | `a / 'b' @everyone (1s, x)` | unknown | 2 |");
  });
});

describe('the guard with a timeout count', () => {
  function setup(command: string, timeoutMs: number, hooks: Partial<NonNullable<GuardParams['timeouts']>> = {}) {
    const root = tempDir();
    const config = makeWorkflow(baseFront(root, { checks: { timeout_ms: timeoutMs, on_enter: { Review: command } } })).config;
    const workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace);
    const calls: string[] = [];
    const events: string[] = [];
    const guard = createGuard({
      role: null,
      config,
      workspace: { path: workspace, key: 'ws', createdNow: false },
      issue: () => ({ id: '1', identifier: 'acme/app#1' }),
      manager: new WorkspaceManager({ root, hooks: config.hooks, workflowDir: root }, { PATH: process.env.PATH }, Logger.silent()),
      signal: new AbortController().signal,
      onEvent: (event) => events.push(event),
      timeouts: {
        started: () => undefined,
        head: async () => 'a'.repeat(40),
        blocked: () => false,
        integrated: (sha) => void calls.push(`integrated ${sha}`),
        timedOut: () => calls.push('timedOut') >= 2,
        passed: () => void calls.push('passed'),
        reached: () => false,
        ...hooks,
      },
    });
    return { guard, calls, events, workspace };
  }
  const message = (decision: GuardDecision) => (decision.allow ? null : decision.message);

  it('reports timeouts and passed gates, but neither exit 75 nor a failed check', async () => {
    const passed = setup('exit 0', 10_000);
    assert.equal((await passed.guard('Review')).allow, true);
    assert.deepEqual(passed.calls, ['passed']);
    for (const command of ['exit 75', 'exit 1']) {
      const other = setup(command, 10_000);
      assert.equal((await other.guard('Review')).allow, false);
      assert.deepEqual(other.calls, [], command);
    }
  });

  it('asks for one more try after the first timeout and to stop after the second', async () => {
    const slow = setup('sleep 5', 200);
    assert.match(message(await slow.guard('Review')) ?? '', /set_status again once/);
    assert.match(message(await slow.guard('Review')) ?? '', /timed out again after \d+s[\s\S]*do not call set_status again[\s\S]*end your turn now/);
  });

  it('refuses a blocked move without running the check', async () => {
    const h = setup('touch ran', 10_000, { blocked: () => true });
    const decision = await h.guard('Review');
    assert.equal(decision.allow ? null : decision.category, 'check_timeout');
    assert.match(message(decision) ?? '', /already timed out twice on this commit/);
    assert.equal(fs.existsSync(path.join(h.workspace, 'ran')), false);
    assert.deepEqual(h.events, ['checks_refused']);
  });
});

describe('pauses and counters in the runtime state file', () => {
  const NOW = new Date('2026-12-01T12:00:00Z');
  const store = () => new RuntimeStateStore(path.join(tempDir(), 'state', 'x.json'), Logger.silent());
  const pause = (over: Partial<PersistedPause>): PersistedPause => ({
    issueId: '1', identifier: 'acme/app#1', url: null, since: NOW, source: 'check_timeout', title: 'T', state: 'In progress', updatedAtMs: NOW.getTime(),
    continuations: 1, attempt: 2, remoteHead: 'a'.repeat(40), notified: true, notifiedAt: new Date('2026-12-01T10:00:00Z'), ...over,
  });

  it('come back as they were written', () => {
    const file = store();
    const state: RuntimeState = {
      ...file.load(NOW),
      pausedIssues: [pause({}), pause({ issueId: '2', source: 'continuations', remoteHead: null, notified: false, notifiedAt: null })],
      issueCounters: [{ issueId: '1', identifier: 'acme/app#1', continuations: 1, checkTimeouts: STATE }, { issueId: '3', identifier: 'acme/app#3', continuations: 4, checkTimeouts: null }],
    };
    file.save(state);
    const loaded = file.load(NOW);
    assert.deepEqual(loaded.pausedIssues, state.pausedIssues);
    assert.deepEqual(loaded.issueCounters, state.issueCounters);
  });

  it('an operator pause keeps the format older versions read', () => {
    const file = store();
    file.save({ ...file.load(NOW), pausedIssues: [pause({ source: 'operator', continuations: 0 })] });
    const json = JSON.parse(fs.readFileSync(file.file!, 'utf8'));
    assert.deepEqual(json.paused_issues, [{ issue_id: '1', issue_identifier: 'acme/app#1', issue_url: null, since: NOW.toISOString() }]);
    assert.equal('issue_counters' in json, false);
  });

  it('old files load; unknown sources and unusable counters are dropped', () => {
    const file = store();
    const old = { issue_id: '1', issue_identifier: 'acme/app#1', issue_url: null, since: NOW.toISOString() };
    fs.mkdirSync(path.dirname(file.file!), { recursive: true });
    fs.writeFileSync(file.file!, JSON.stringify({ version: 1, model_holds: [], paused_issues: [old, { ...old, issue_id: '2', source: 'later' }], issue_counters: [null, 5, { issue_id: '3' }] }));
    const loaded = file.load(NOW);
    assert.deepEqual(loaded.pausedIssues.map((entry) => [entry.issueId, entry.source]), [['1', 'operator']]);
    assert.deepEqual(loaded.issueCounters, []);
    fs.writeFileSync(file.file!, JSON.stringify({ version: 1, model_holds: [] }));
    assert.deepEqual([file.load(NOW).pausedIssues, file.load(NOW).issueCounters], [[], []]);
  });

  it('--dry-run names the stored reason', () => {
    const plan = dryRunPlan([makeIssue({ id: '1' })], makeWorkflow(baseFront(tempDir())).config, {}, new Map(), NOW, new Map([['1', pause({})]]));
    assert.match(plan[0]?.reason.text ?? '', /entry check timed out twice/);
  });
});

describe('checks.timeout_mention', () => {
  const mention = (value: unknown) => makeWorkflow(baseFront(tempDir(), { checks: { timeout_mention: value } })).config;
  it('takes a login or a team, with or without @; empty is unset', () => {
    assert.equal(mention('@octo-cat').checks.timeoutMention, 'octo-cat');
    assert.equal(mention('acme/ops').checks.timeoutMention, 'acme/ops');
    assert.equal(mention('').checks.timeoutMention, undefined);
  });
  it('rejects anything else', () => {
    assert.throws(() => mention('two people'), /checks\.timeout_mention must be a GitHub login or org\/team/);
  });
});

describe('the dashboard names the timeout as the reason of the pause', () => {
  const paused = { source: 'check_timeout', continuations: 2, paused_at: '2026-10-30T11:50:00Z', check_timeout: { count: 2, target: 'Agent review', check: 'tests' } };

  it('Tasks page: not review rounds, although the issue has needs-human', () => {
    const row = issueRow({ issue_id: '5', issue_identifier: 'acme/app#5', section: 'paused', status: 'paused', running: null, stages: [], reason: { code: 'paused', text: 'x' }, paused, labels: ['needs-human'], review_rounds: 3 });
    const page = renderPage(TASKS_HTML, dashboardState({ issues: [row] }));
    const texts = page.query('#col-paused .task-reason').map((node) => node.textContent);
    assert.equal(texts.length, 1);
    assert.match(texts[0] ?? '', /Eingangsprüfung 2× in der Zeitgrenze · Betreiber benachrichtigt/);
    assert.doesNotMatch(texts[0] ?? '', /Review-Runden|Fortsetzungen/);
  });

  it('alerts: with the label and, when setting it failed, without', () => {
    const context = scriptContext(BASE_JS, ALERTS_JS);
    for (const labels of [['needs-human'], []]) {
      context.__s = { health: {}, issues: [{ issue_identifier: 'a#1', title: 't', labels, review_rounds: 3, paused }] };
      const list = JSON.parse(JSON.stringify(run(context, 'alerts(__s, null)')));
      assert.deepEqual(list.map((alert: { kind: string; text: string }) => [alert.kind, alert.text]), [
        ['needs_human', 'Eingangsprüfung zweimal in Folge an der Zeitgrenze abgebrochen; pausiert, bis du sie fortsetzt.'],
      ]);
    }
  });

  it('issue page: status box and trace', () => {
    const events = [{ seq: 1, at: '2026-10-30T11:50:00Z', kind: 'lifecycle', event: 'issue_paused', level: 'warn', message: 'paused: the entry check timed out twice', detail: { source: 'check_timeout' } }];
    const page = renderPage(AGENT_HTML, { detail: issueDetail({ status: 'paused', running: null, paused }), events, dirty: true }, { url: 'http://127.0.0.1/issue?id=acme%2Fapp%231' });
    assert.match(page.$('alert').textContent, /Entry check timed out/);
    assert.match(page.$('alert').textContent, /"tests" for "Agent review" timed out twice in a row/);
    assert.doesNotMatch(page.$('alert').textContent, /continuation/);
    assert.match(page.$('timeline').textContent, /ENTRY CHECK TIMED OUT/);
  });

  it('log lines name every reason of a pause', () => {
    const context = scriptContext(BASE_JS);
    const line = (entry: Record<string, unknown>) => {
      context.__e = { event: 'issue_paused', state: 'Todo', continuations: '3', ...entry };
      return String(run(context, 'describeLogEntry(__e)'));
    };
    assert.match(line({ source: 'check_timeout', target: 'Agent review' }), /the entry check for "Agent review" timed out twice/);
    assert.match(line({ source: 'operator' }), /by the operator/);
    assert.match(line({ source: 'budget' }), /cost budget/);
    assert.match(line({}), /after 3 continuation/);
  });
});
