import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory, type HistoryEntry } from '../src/history/history.ts';
import { startHttpServer, type HttpServerHandle } from '../src/http/server.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { Issue } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualClock, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Duration forecast (#682), HTTP side, written from the acceptance criteria: the forecast in /api/v1/state and
// /api/v1/<identifier>, no forecast for backlog issues, the log cache, slots and blockers in the total, and an
// unchanged /api/v1/budget. Fixed dates, ManualClock; the model is seeded through the HistoryLog write methods.

const NOW = new Date('2026-11-24T12:00:00Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LABELS = ['complexity: m', 'type: feature'];

type Obj = Record<string, any>;

function get(port: number, url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: url }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

interface Comparison {
  complexity: string | null;
  type: string | null;
  /** Minutes from the first run to the handoff, one entry per comparison issue. */
  minutes: number[];
  /** Name prefix; the issue is `acme/app#<prefix><i>`. */
  prefix: string;
}

/** Writes completed issues: run_started and run_finished (In progress) and a stage_result handing off to In review. */
function seed(history: HistoryLog, comparison: Comparison): void {
  comparison.minutes.forEach((minutes, i) => {
    const issue = `acme/app#${comparison.prefix}${i}`;
    const run = `${comparison.prefix}${i}`;
    const start = new Date(NOW.getTime() - (10 + i) * DAY);
    const end = new Date(start.getTime() + minutes * MIN);
    history.runStarted({ repo: 'acme/app', issue, title: 'Seed', state: 'In progress', attempt: null, model: null, role: 'developer', run, at: start });
    history.runFinished({
      repo: 'acme/app', issue, title: 'Seed', run, session: null, attempt: null, outcome: 'handed_off', role: 'developer', state: 'In progress', reason: 'done',
      turns: 1, startedAt: start, finishedAt: end, agentSeconds: 1, usage: {}, claudeEstimateUsd: null,
    } as never);
    history.stageResult({
      repo: 'acme/app', issue, run, role: 'developer', kind: 'implementation', verdict: 'done', round: null, target: 'In review', profile: null,
      complexity: comparison.complexity, ...(comparison.type !== null ? { type: comparison.type } : {}), findings: 0, at: end,
    });
  });
}

/** Five M/feature issues: 40, 50, 60, 70 and 80 minutes (median 60, P25 50, P75 70). */
const MEDIUM_FEATURES: Comparison = { complexity: 'M', type: 'feature', minutes: [40, 50, 60, 70, 80], prefix: 'mf' };
/** Five S/bugfix issues: 10 to 50 minutes. */
const SMALL_BUGFIXES: Comparison = { complexity: 'S', type: 'bugfix', minutes: [10, 20, 30, 40, 50], prefix: 'sb' };

interface Setup {
  comparisons?: Comparison[];
  /** On the board from the start; the first tick starts them. */
  issues: Issue[];
  /** Added after the first tick, so they wait behind the running issues. */
  later?: Issue[];
  slots?: number;
}

async function boot(setup: Setup) {
  const dir = tempDir();
  const history = new HistoryLog(path.join(dir, 'repositories'), new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent()), Logger.silent());
  for (const comparison of setup.comparisons ?? []) seed(history, comparison);
  const clock = new ManualClock();
  clock.wall = NOW.getTime();
  const tracker = new FakeTracker(setup.issues);
  const counter = { reads: 0 };
  const readHistoryEntries = (logs: string): HistoryEntry[] => {
    counter.reads++;
    return readHistory(logs, null).entries;
  };
  const workflow = new StaticWorkflow(
    makeWorkflow(
      baseFront(tempDir(), {
        tracker: { kind: 'github_project', active_states: ['Ready', 'In progress'], provider: { owner: 'acme', project_number: 1, token: 't' } },
        agent: { max_concurrent_agents: setup.slots ?? 1 },
      }),
    ),
  );
  const orchestrator = new Orchestrator({
    workflow, runner: new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' })))), logger: Logger.silent(), env: {}, logDir: null, history, clock,
    timers: new ManualTimers(), createAdapter: () => tracker, readHistoryEntries,
  });
  const server: HttpServerHandle = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
  /** One tick, then waits until every running session has written its run_started line (it is written after the tick returns). */
  const tick = async (): Promise<void> => {
    await orchestrator.tickNow();
    const started = () => new Set(readHistory(history.dir, null).entries.filter((entry) => entry.event === 'run_started').map((entry) => entry.fields.issue));
    await until(() => orchestrator.snapshot().running.every((run) => started().has(run.issue_identifier)), 3_000, 'run_started lines of the running issues');
  };
  await tick();
  for (const added of setup.later ?? []) tracker.issues.set(added.id, added);
  if ((setup.later ?? []).length > 0) await tick();
  const state = async (): Promise<Obj> => JSON.parse((await get(server.port, '/api/v1/state')).body);
  const detail = async (id: string) => get(server.port, `/api/v1/${encodeURIComponent(`acme/app#${id}`)}`);
  const close = async () => {
    await orchestrator.shutdown(1_000);
    await server.close();
  };
  return { orchestrator, server, tracker, history, clock, counter, tick, state, detail, close };
}

const issue = (id: string, state: string, over: Partial<Issue> = {}): Issue => makeIssue({ id, state, labels: LABELS, ...over });
const rowOf = (state: Obj, id: string): Obj => {
  const found = [...state.issues, ...state.blocked].find((row: Obj) => row.issue_identifier === `acme/app#${id}`);
  assert.ok(found, `state has a row for acme/app#${id}`);
  return found;
};
const near = (iso: string | null, expectedMs: number, toleranceMs = 5_000, what = 'time') => {
  assert.equal(typeof iso, 'string', what);
  assert.ok(Math.abs(Date.parse(iso as string) - expectedMs) <= toleranceMs, `${what}: ${iso} is not within ${toleranceMs} ms of ${new Date(expectedMs).toISOString()}`);
};

describe('duration forecast in the API (criteria a, b)', () => {
  it('gives a running issue an end time, the range and the basis', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')] });
    try {
      const forecast = rowOf(await t.state(), 'a').duration_forecast;
      assert.equal(forecast.reason, null);
      assert.equal(forecast.overdue, false);
      assert.equal(forecast.usual_seconds, 3600);
      assert.deepEqual(forecast.range, { p25_seconds: 3000, p75_seconds: 4200 });
      assert.equal(forecast.basis.tier, 'complexity_type');
      assert.equal(forecast.basis.issues, 5);
      assert.equal(forecast.basis.complexity, 'M');
      assert.equal(forecast.basis.type, 'feature');
      assert.equal(forecast.start_at, null, 'a running issue has no start');
      assert.ok(forecast.remaining_seconds > 0 && forecast.remaining_seconds <= 3600);
      near(forecast.eta, NOW.getTime() + forecast.remaining_seconds * 1000, 5_000, 'eta');
      near(forecast.eta, NOW.getTime() + HOUR, 10_000, 'eta is the usual duration after the start');
    } finally {
      await t.close();
    }
  });

  it('gives a Ready issue waiting for a slot a start and an end after the running issue', async () => {
    const t = await boot({
      comparisons: [MEDIUM_FEATURES],
      issues: [issue('a', 'In progress')],
      later: [issue('b', 'Ready')],
    });
    try {
      const state = await t.state();
      const a = rowOf(state, 'a').duration_forecast;
      const b = rowOf(state, 'b').duration_forecast;
      assert.equal(rowOf(state, 'b').section, 'next');
      assert.equal(b.reason, null);
      assert.equal(typeof b.eta, 'string');
      assert.equal(typeof b.start_at, 'string');
      assert.ok(Date.parse(b.start_at) >= Date.parse(a.eta) - 1_000, 'it starts when the only slot is free');
      assert.ok(Date.parse(b.eta) > Date.parse(b.start_at));
      assert.equal(b.basis.issues, 5);
      assert.equal(b.usual_seconds, 3600);
    } finally {
      await t.close();
    }
  });

  it('serves the same forecast for a running issue at /api/v1/<identifier>', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')], later: [issue('b', 'Ready')] });
    try {
      const state = await t.state();
      const res = await t.detail('a');
      assert.equal(res.status, 200);
      const forecast = JSON.parse(res.body).duration_forecast;
      assert.equal(typeof forecast?.eta, 'string', 'the detail carries the forecast');
      assert.deepEqual(forecast, rowOf(state, 'a').duration_forecast);
    } finally {
      await t.close();
    }
  });

  it('puts the total directly after blocked in the state and counts the issues with a time', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')], later: [issue('b', 'Ready')] });
    try {
      const state = await t.state();
      const keys = Object.keys(state);
      assert.equal(keys[keys.indexOf('blocked') + 1], 'duration_forecast');
      const total = state.duration_forecast;
      assert.equal(typeof total.generated_at, 'string');
      assert.equal(total.issues, 2);
      assert.equal(total.overdue, 0);
      assert.deepEqual(total.without, {});
      assert.equal(total.eta, rowOf(state, 'b').duration_forecast.eta, 'the total is the latest end');
      assert.ok(total.remaining_seconds > 0);
    } finally {
      await t.close();
    }
  });

  it('falls back from complexity+type to complexity to all issues', async () => {
    const t = await boot({
      comparisons: [MEDIUM_FEATURES, SMALL_BUGFIXES],
      slots: 3,
      issues: [
        issue('x', 'In progress'),
        issue('y', 'In progress', { labels: ['complexity: m', 'type: bugfix'] }),
        issue('z', 'In progress', { labels: ['complexity: l', 'type: feature'] }),
      ],
    });
    try {
      const state = await t.state();
      const x = rowOf(state, 'x').duration_forecast;
      const y = rowOf(state, 'y').duration_forecast;
      const z = rowOf(state, 'z').duration_forecast;
      assert.equal(x.basis.tier, 'complexity_type');
      assert.equal(x.usual_seconds, 3600);
      assert.equal(y.basis.tier, 'complexity', 'no five M bugfixes: same complexity');
      assert.equal(y.basis.issues, 5);
      assert.equal(y.usual_seconds, 3600);
      assert.equal(z.basis.tier, 'all', 'no five L issues: all comparison issues');
      assert.equal(z.basis.issues, 10);
      assert.equal(z.usual_seconds, 2700, 'median of 10, 20, 30, 40, 40, 50, 50, 60, 70, 80 minutes');
    } finally {
      await t.close();
    }
  });

  it('reads stage_result lines from before the type field as issues without a type', async () => {
    const t = await boot({
      comparisons: [{ complexity: 'M', type: null, minutes: [30, 40, 50, 60, 70], prefix: 'old' }],
      issues: [issue('a', 'In progress')],
    });
    try {
      const forecast = rowOf(await t.state(), 'a').duration_forecast;
      assert.equal(forecast.reason, null);
      assert.equal(forecast.basis.tier, 'complexity', 'no typed issue: the complexity tier');
      assert.equal(forecast.basis.issues, 5);
      assert.equal(forecast.usual_seconds, 3000);
    } finally {
      await t.close();
    }
  });

  it('gives a reason and no time without enough comparison issues; the total names them', async () => {
    const few: Comparison = { ...MEDIUM_FEATURES, minutes: [40, 50, 60, 70] };
    const t = await boot({ comparisons: [few], issues: [issue('a', 'In progress')], later: [issue('b', 'Ready')] });
    try {
      const state = await t.state();
      for (const id of ['a', 'b']) {
        const forecast = rowOf(state, id).duration_forecast;
        assert.equal(forecast.eta, null, id);
        assert.equal(forecast.remaining_seconds, null, id);
        assert.equal(forecast.reason, 'insufficient_data', id);
        assert.equal(forecast.basis, null, id);
      }
      assert.equal(state.duration_forecast.eta, null);
      assert.equal(state.duration_forecast.issues, 0);
      assert.deepEqual(state.duration_forecast.without, { insufficient_data: 2 });
      assert.equal((await t.detail('a')).status, 200);
      assert.equal(JSON.parse((await t.detail('a')).body).duration_forecast.reason, 'insufficient_data');
    } finally {
      await t.close();
    }
  });

  it('gives no forecast to a backlog issue, neither in the state nor in the total', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress'), issue('c', 'Backlog')] });
    try {
      const state = await t.state();
      const rows = [...state.issues, ...state.blocked, ...state.queue].map((row: Obj) => row.issue_identifier);
      assert.ok(!rows.includes('acme/app#c'), 'a backlog issue is not listed');
      assert.equal(state.duration_forecast.issues, 1);
      assert.deepEqual(state.duration_forecast.without, {});
      const res = await t.detail('c');
      if (res.status === 200) assert.equal(JSON.parse(res.body).duration_forecast ?? null, null);
      else assert.equal(res.status, 404);
    } finally {
      await t.close();
    }
  });

  it('shows an overdue running issue without a time, a rest of 0 and the usual duration', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')] });
    try {
      t.clock.advance(2 * HOUR);
      await t.tick();
      const state = await t.state();
      const forecast = rowOf(state, 'a').duration_forecast;
      assert.equal(forecast.overdue, true);
      assert.equal(forecast.eta, null);
      assert.equal(forecast.remaining_seconds, 0);
      assert.equal(forecast.reason, null);
      assert.equal(forecast.usual_seconds, 3600);
      assert.deepEqual(forecast.range, { p25_seconds: 3000, p75_seconds: 4200 });
      assert.equal(forecast.basis.issues, 5);
      assert.equal(state.duration_forecast.overdue, 1);
    } finally {
      await t.close();
    }
  });

  it('never reports a negative rest while a running issue ages', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')] });
    try {
      for (const step of [10 * MIN, 49 * MIN, 1 * MIN, 5 * HOUR]) {
        t.clock.advance(step);
        const forecast = rowOf(await t.state(), 'a').duration_forecast;
        assert.ok(forecast.remaining_seconds >= 0, `rest after ${step} ms`);
      }
    } finally {
      await t.close();
    }
  });
});

describe('total forecast: slots and blockers (criterion g)', () => {
  it('queues Ready issues behind the single slot, in dispatch order', async () => {
    const t = await boot({
      comparisons: [MEDIUM_FEATURES],
      issues: [issue('a', 'In progress')],
      later: [issue('b', 'Ready', { priority: 1 }), issue('c', 'Ready', { priority: 2 })],
    });
    try {
      const state = await t.state();
      const a = rowOf(state, 'a').duration_forecast;
      const b = rowOf(state, 'b').duration_forecast;
      const c = rowOf(state, 'c').duration_forecast;
      assert.ok(Date.parse(a.eta) < Date.parse(b.eta), 'the first waiting issue ends after the running one');
      assert.ok(Date.parse(b.eta) < Date.parse(c.eta), 'the second waiting issue ends after the first');
      assert.ok(Date.parse(b.start_at) >= Date.parse(a.eta) - 1_000);
      assert.ok(Date.parse(c.start_at) >= Date.parse(b.eta) - 1_000);
      near(c.eta, NOW.getTime() + 3 * HOUR, 10_000, 'three issues of 1 h one after the other');
      assert.equal(state.duration_forecast.eta, c.eta);
      assert.equal(state.duration_forecast.issues, 3);
    } finally {
      await t.close();
    }
  });

  it('starts an issue with an open blocker only after the blocker ends', async () => {
    const t = await boot({
      comparisons: [MEDIUM_FEATURES],
      slots: 2,
      issues: [
        issue('a', 'In progress'),
        issue('d', 'Ready', {
          dispatchable: false,
          native_ref: { dispatch_note: 'blocked by acme/app#a' },
          blocked_by: [{ id: 'a', identifier: 'acme/app#a', state: 'In progress' }],
        }),
      ],
    });
    try {
      const state = await t.state();
      const a = rowOf(state, 'a').duration_forecast;
      const blocked = state.blocked.find((row: Obj) => row.issue_identifier === 'acme/app#d');
      assert.ok(blocked, 'the blocked issue is listed in blocked[]');
      const d = blocked.duration_forecast;
      assert.equal(d.reason, null);
      assert.ok(Date.parse(d.start_at) >= Date.parse(a.eta) - 1_000, 'it starts after the blocker ends although a slot is free');
      assert.ok(Date.parse(d.eta) > Date.parse(a.eta));
      assert.equal(state.duration_forecast.eta, d.eta);
      assert.equal(state.duration_forecast.issues, 2);
    } finally {
      await t.close();
    }
  });
});

describe('the repository log is not re-read on every poll (criterion c)', () => {
  it('reads the log once for repeated state calls, queue changes and running time', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')] });
    try {
      const first = await t.state();
      const reads = t.counter.reads;
      assert.ok(reads >= 1, 'the forecast needed the log');
      assert.equal(first.duration_forecast.issues, 1);

      await t.state();
      await t.state();
      await t.detail('a');
      assert.equal(t.counter.reads, reads, 'repeated calls without a change read the log no more');

      // a queue change: a new Ready issue is forecast without reading the log
      t.tracker.issues.set('b', issue('b', 'Ready'));
      await t.tick();
      const queued = await t.state();
      assert.equal(t.counter.reads, reads, 'a queue change does not read the log');
      const b = rowOf(queued, 'b').duration_forecast;
      assert.equal(b.reason, null);
      assert.equal(typeof b.eta, 'string');
      assert.equal(queued.duration_forecast.issues, 2);

      // time passes on the same UTC day: the rest of the running issue shrinks, still no read
      const before = rowOf(queued, 'a').duration_forecast.remaining_seconds;
      t.clock.advance(10 * MIN);
      const later = await t.state();
      assert.equal(t.counter.reads, reads, 'time passing does not read the log');
      assert.ok(before - rowOf(later, 'a').duration_forecast.remaining_seconds >= 9 * 60, 'the rest shrank by about ten minutes');
    } finally {
      await t.close();
    }
  });

  it('reads the log again after a line was written, and uses it', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')] });
    try {
      const first = rowOf(await t.state(), 'a').duration_forecast;
      assert.equal(first.basis.issues, 5);
      const reads = t.counter.reads;

      seed(t.history, { complexity: 'M', type: 'feature', minutes: [100], prefix: 'late' });
      const second = rowOf(await t.state(), 'a').duration_forecast;
      assert.equal(t.counter.reads, reads + 1, 'one new read after the log changed');
      assert.equal(second.basis.issues, 6, 'the new comparison issue is in the model');

      await t.state();
      await t.state();
      assert.equal(t.counter.reads, reads + 1, 'and then it is cached again');
    } finally {
      await t.close();
    }
  });

  it('reads the log again on a new UTC day (the 90-day window moves)', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')] });
    try {
      await t.state();
      const reads = t.counter.reads;
      t.clock.advance(13 * HOUR); // 2026-11-25T01:00Z
      await t.state();
      assert.equal(t.counter.reads, reads + 1);
      await t.state();
      assert.equal(t.counter.reads, reads + 1);
    } finally {
      await t.close();
    }
  });

  it('exposes revision on the HistoryLog: it grows with every written line', () => {
    const dir = tempDir();
    const history = new HistoryLog(path.join(dir, 'repositories'), new PricingStore(path.join(dir, 'model-costs.yml'), Logger.silent()), Logger.silent());
    const start = history.revision;
    assert.equal(typeof start, 'number');
    history.note('acme/app', 'settings_changed', { a: '1' });
    const one = history.revision;
    assert.ok(one > start);
    history.note('acme/app', 'settings_changed', { a: '2' });
    assert.ok(history.revision > one);
  });
});

describe('GET /api/v1/budget stays unchanged (criteria d, e)', () => {
  const unix = (ms: number) => Math.floor((NOW.getTime() + ms) / 1000);
  const five = (ago: number, utilization: number, reset: number) => ({
    at: new Date(NOW.getTime() - ago).toISOString(), run_id: 'r1', issue: 'acme/app#9', role: 'developer', model: null,
    rate_limit_info: { rateLimitType: 'five_hour', status: 'allowed', resetsAt: unix(reset), unifiedWindows: { five_hour: { utilization, resetsAt: unix(reset) } } },
  });
  const paths = (value: unknown, prefix = ''): string[] =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).flatMap(([key, child]) => paths(child, `${prefix}.${key}`)) : [prefix];

  it('has the same shape as before and no duration field', async () => {
    const logDir = tempDir();
    fs.mkdirSync(path.join(logDir, 'budget'));
    const lines = [five(4 * HOUR, 0.2, HOUR), five(20 * MIN, 0.7, HOUR), five(0, 0.8, HOUR)];
    fs.writeFileSync(path.join(logDir, 'budget', 'rate-limits.jsonl'), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
    const clock = new ManualClock();
    clock.wall = NOW.getTime();
    const orchestrator = new Orchestrator({
      workflow: new StaticWorkflow(makeWorkflow(baseFront(tempDir()))), runner: new FakeRunner(), logger: Logger.silent(), env: {}, logDir, clock,
      timers: new ManualTimers(), createAdapter: () => new FakeTracker(),
    });
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      const res = await get(server.port, '/api/v1/budget');
      assert.equal(res.status, 200);
      const body = JSON.parse(res.body);
      assert.deepEqual(Object.keys(body).sort(), ['five_hour', 'generated_at', 'seven_day']);
      assert.deepEqual(
        paths(body).sort(),
        [
          '.five_hour.alert', '.five_hour.burn_rate_per_min', '.five_hour.forecast.eta', '.five_hour.forecast.limit_source', '.five_hour.forecast.limit_tokens',
          '.five_hour.percent', '.five_hour.percent_source', '.five_hour.resets_at', '.five_hour.sdk.event_at', '.five_hour.sdk.resets_at', '.five_hour.sdk.status',
          '.five_hour.sdk.utilization', '.five_hour.used_tokens', '.five_hour.utilization_rate_per_min', '.five_hour.window', '.generated_at',
          '.seven_day.alert', '.seven_day.burn_rate_per_min', '.seven_day.forecast', '.seven_day.percent', '.seven_day.percent_source', '.seven_day.resets_at',
          '.seven_day.sdk', '.seven_day.used_tokens', '.seven_day.utilization_rate_per_min', '.seven_day.window',
        ],
      );
      assert.doesNotMatch(paths(body).join(' '), /duration/i);
      const series = JSON.parse((await get(server.port, '/api/v1/budget/five-hour?range=window')).body);
      assert.doesNotMatch(paths(series).join(' '), /duration/i);
    } finally {
      await server.close();
    }
  });

  it('keeps the budget forecast out of the duration forecast: no budget field in the duration total', async () => {
    const t = await boot({ comparisons: [MEDIUM_FEATURES], issues: [issue('a', 'In progress')] });
    try {
      const state = await t.state();
      assert.deepEqual(Object.keys(state.duration_forecast).sort(), ['eta', 'generated_at', 'issues', 'overdue', 'remaining_seconds', 'without']);
      assert.deepEqual(Object.keys(rowOf(state, 'a').duration_forecast).sort(), ['basis', 'eta', 'overdue', 'range', 'reason', 'remaining_seconds', 'start_at', 'usual_seconds']);
      assert.equal(state.forecast, undefined, 'no top-level forecast key that could collide with the budget forecast');
      assert.equal(state.budget, undefined);
    } finally {
      await t.close();
    }
  });
});
