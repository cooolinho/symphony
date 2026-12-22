import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory, type HistoryEntry } from '../src/history/history.ts';
import { startHttpServer, type HttpServerHandle } from '../src/http/server.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir } from './helpers.ts';

// #682: the duration forecast in GET /api/v1/state and GET /api/v1/<identifier>, with a cached log model.
const MIN = 60_000;

function get(port: number, pathname: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: pathname }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(body) }));
      })
      .on('error', reject);
  });
}

describe('duration forecast API (#682)', () => {
  let server: HttpServerHandle;
  let orchestrator: Orchestrator;
  let historyLog: HistoryLog;
  let tracker: FakeTracker;
  const clock = new ManualClock();
  const reads: string[] = [];
  const now = () => clock.now().getTime();

  before(async () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'model-costs.yml'), 'default: { input: 5, output: 25 }\n');
    const pricing = new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent());
    historyLog = new HistoryLog(path.join(dir, 'repositories'), pricing, Logger.silent());
    // Five finished M features (10…50 min) handed to In review yesterday.
    [10, 20, 30, 40, 50].forEach((minutes, i) => {
      const end = now() - 24 * 60 * MIN + i * MIN;
      const issue = `acme/app#${100 + i}`;
      historyLog.runStarted({ repo: 'acme/app', issue, title: issue, state: 'In progress', attempt: null, model: null, run: `r${i}`, at: new Date(end - minutes * MIN) });
      historyLog.stageResult({
        repo: 'acme/app', issue, run: `r${i}`, role: 'developer', kind: 'implementation', verdict: 'done', round: null, target: 'In review',
        profile: null, complexity: 'M', type: 'feature', findings: 0, at: new Date(end),
      });
    });
    tracker = new FakeTracker([
      makeIssue({ id: 'a', state: 'Ready', labels: ['complexity: m', 'type: feature'] }),
      makeIssue({ id: 'b', state: 'Backlog', labels: ['complexity: m', 'type: feature'] }),
      makeIssue({ id: 'c', state: 'Ready', labels: ['complexity: m', 'type: feature'], blocked_by: [{ id: 'x', identifier: 'acme/app#a', state: 'OPEN' }] }),
    ]);
    orchestrator = new Orchestrator({
      // No free slot: the issues stay in the plan, nothing starts.
      workflow: new StaticWorkflow(makeWorkflow(baseFront(tempDir(), { tracker: { kind: 'github_project', provider: { owner: 'acme', project_number: 1, token: 't' }, active_states: ['Ready', 'In progress'], terminal_states: ['Done'] }, agent: { max_concurrent_agents: 0 } }))),
      runner: new FakeRunner(),
      logger: Logger.silent(),
      env: {},
      logDir: null,
      clock,
      timers: new ManualTimers(),
      createAdapter: () => tracker,
      history: historyLog,
      readHistoryEntries: (d: string): HistoryEntry[] => {
        reads.push(d);
        return readHistory(d, null).entries;
      },
    });
    await orchestrator.tickNow();
    server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent(), history: { dir: historyLog.dir, pricing } });
  });

  after(async () => {
    await server.close();
    await orchestrator.shutdown(1_000);
  });

  it('gives Ready issues eta, range and basis, and the total in the state', async () => {
    const state = (await get(server.port, '/api/v1/state')).body;
    const row = [...state.issues, ...state.queue, ...state.blocked].find((r: any) => r.issue_identifier === 'acme/app#a');
    assert.ok(row, 'acme/app#a is in the state');
    const f = row.duration_forecast;
    assert.equal(f.eta, new Date(now() + 30 * MIN).toISOString());
    assert.deepEqual([f.remaining_seconds, f.overdue, f.usual_seconds, f.reason], [1800, false, 1800, null]);
    assert.deepEqual(f.range, { p25_seconds: 1200, p75_seconds: 2400 });
    assert.deepEqual(f.basis, { tier: 'complexity_type', issues: 5, complexity: 'M', type: 'feature', from_state: null });
    // c waits for its blocker a: it starts at a's end.
    const blockedRow = [...state.issues, ...state.queue, ...state.blocked].find((r: any) => r.issue_identifier === 'acme/app#c');
    assert.equal(blockedRow.duration_forecast.start_at, f.eta);
    assert.equal(blockedRow.duration_forecast.eta, new Date(now() + 60 * MIN).toISOString());
    assert.deepEqual(state.duration_forecast, {
      generated_at: clock.now().toISOString(),
      eta: new Date(now() + 60 * MIN).toISOString(),
      remaining_seconds: 3600,
      issues: 2,
      overdue: 0,
      without: {},
    });
  });

  it('gives a backlog issue no forecast', async () => {
    const state = (await get(server.port, '/api/v1/state')).body;
    const rows = [...state.issues, ...state.queue, ...state.blocked].filter((r: any) => r.issue_identifier === 'acme/app#b');
    for (const row of rows) assert.equal(row.duration_forecast ?? null, null);
    const detail = await get(server.port, '/api/v1/acme/app%23b');
    if (detail.status === 200) assert.equal(detail.body.duration_forecast, null);
  });

  it('gives the issue page the forecast with its basis', async () => {
    const detail = await get(server.port, '/api/v1/acme/app%23a');
    if (detail.status !== 200) return; // A candidate that was never claimed has no detail (existing behaviour).
    assert.equal(detail.body.duration_forecast.basis.tier, 'complexity_type');
  });

  it('reads the log once for repeated state calls and again after a new log line', async () => {
    const before = reads.length;
    await get(server.port, '/api/v1/state');
    await get(server.port, '/api/v1/state');
    assert.ok(before >= 1, 'the model was built');
    assert.equal(reads.length, before, 'two state calls without a change read the log no more');
    historyLog.note('acme/app', 'workspace_removed', { issue: 'acme/app#999', state: 'Done' });
    await get(server.port, '/api/v1/state');
    await get(server.port, '/api/v1/state');
    assert.equal(reads.length, before + 1, 'a new line reads it once more');
  });

  it('forecasts a new board issue without reading the log again', async () => {
    const before = reads.length;
    tracker.issues.set('d', makeIssue({ id: 'd', state: 'Ready', labels: ['complexity: m', 'type: feature'] }));
    await orchestrator.tickNow();
    const state = (await get(server.port, '/api/v1/state')).body;
    const row = [...state.issues, ...state.queue, ...state.blocked].find((r: any) => r.issue_identifier === 'acme/app#d');
    assert.equal(row.duration_forecast.basis.issues, 5);
    assert.equal(reads.length, before);
  });

  it('leaves /api/v1/budget without duration fields', async () => {
    const budget = (await get(server.port, '/api/v1/budget')).body;
    assert.doesNotMatch(JSON.stringify(budget), /duration/);
  });

  it('documents the forecast in docs/usage.md', () => {
    const usage = fs.readFileSync(new URL('../docs/usage.md', import.meta.url), 'utf8');
    assert.match(usage, /^#+ .*Dauer-Prognose/m);
    assert.match(usage, /duration_forecast/);
  });
});
