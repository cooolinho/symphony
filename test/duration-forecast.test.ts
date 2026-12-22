import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import {
  buildDurationModel,
  estimateDuration,
  forecastDurations,
  issueForecastJson,
  quantile,
  type DurationEstimate,
  type OpenIssue,
} from '../src/history/duration-forecast.ts';
import type { HistoryEntry } from '../src/history/history.ts';

// #682: duration forecast from the repository log.
const NOW = new Date('2026-12-22T12:00:00Z');
const MIN = 60_000;
const DAY = 86_400_000;
const ACTIVE = ['Ready', 'In progress', 'Testing', 'Agent review'];
const BLOCKED = ['Blocked'];

const e = (ms: number, event: string, fields: Record<string, string>): HistoryEntry => ({ ts: new Date(ms).toISOString(), event, fields: { repo: 'acme/app', ...fields } });

/** A finished issue: started in In progress, handed to In review `minutes` later, the handoff `ago` ms before NOW. */
function finished(id: string, minutes: number, opts: { complexity?: string | null; type?: string | null; ago?: number } = {}): HistoryEntry[] {
  const end = NOW.getTime() - (opts.ago ?? DAY);
  const start = end - minutes * MIN;
  const result: Record<string, string> = { issue: id, verdict: 'done', target: 'In review' };
  const complexity = opts.complexity === undefined ? 'M' : opts.complexity;
  const type = opts.type === undefined ? 'feature' : opts.type;
  if (complexity !== null) result.complexity = complexity;
  if (type !== null) result.type = type;
  return [e(start, 'run_started', { issue: id, state: 'In progress' }), e(end, 'stage_result', result)];
}

const model = (entries: HistoryEntry[]) => buildDurationModel(entries, { now: NOW, activeStates: ACTIVE, blockedStates: BLOCKED });
const ready = (complexity: string | null = 'M', type: string | null = 'feature') => ({ identifier: 'acme/app#100', state: 'Ready', complexity, type });
const estimate = (entries: HistoryEntry[], issue = ready()) => estimateDuration(model(entries), issue, NOW);
const est = (value: ReturnType<typeof estimate>) => {
  assert.ok(!('reason' in value), 'expected an estimate');
  return value as DurationEstimate;
};
const many = (minutes: number[], opts: Parameters<typeof finished>[2] = {}, prefix = 'c') => minutes.flatMap((m, i) => finished(`acme/app#${prefix}${i}`, m, opts));

describe('duration forecast: median and percentiles', () => {
  it('quantile interpolates linearly at (n-1)·q', () => {
    assert.equal(quantile([10, 20, 30, 40, 50], 0.5), 30);
    assert.equal(quantile([10, 20, 30, 40, 50], 0.25), 20);
    assert.equal(quantile([10, 20, 30, 40, 50], 0.75), 40);
    assert.equal(quantile([10, 20, 30, 40, 50, 60], 0.5), 35);
    assert.equal(quantile([10, 20, 30, 40, 50, 60], 0.25), 22.5);
    assert.equal(quantile([10, 20, 30, 40, 50, 60], 0.75), 47.5);
  });

  it('takes the median as forecast and P25/P75 as range: 10…50 min give 30, 20 and 40 min', () => {
    const value = est(estimate(many([50, 10, 40, 20, 30])));
    assert.deepEqual([value.usualMs / MIN, value.p25Ms / MIN, value.p75Ms / MIN], [30, 20, 40]);
    assert.deepEqual([value.tier, value.issues, value.complexity, value.type, value.fromState], ['complexity_type', 5, 'M', 'feature', null]);
  });

  it('interpolates with six values', () => {
    const value = est(estimate(many([10, 20, 30, 40, 50, 60])));
    assert.deepEqual([value.usualMs / MIN, value.p25Ms / MIN, value.p75Ms / MIN], [35, 22.5, 47.5]);
  });
});

describe('duration forecast: fallback chain', () => {
  it('uses complexity and type with five comparison issues', () => {
    assert.equal(est(estimate(many([10, 20, 30, 40, 50]))).tier, 'complexity_type');
  });

  it('falls back to the complexity with four of the same type', () => {
    const value = est(estimate([...many([10, 20, 30, 40]), ...finished('acme/app#b', 50, { type: 'bugfix' })]));
    assert.deepEqual([value.tier, value.issues, value.complexity, value.type], ['complexity', 5, 'M', null]);
  });

  it('falls back to all finished issues with four of the same complexity', () => {
    const value = est(estimate([...many([10, 20, 30, 40]), ...finished('acme/app#l', 50, { complexity: 'L' })]));
    assert.deepEqual([value.tier, value.issues, value.complexity, value.type], ['all', 5, null, null]);
  });

  it('gives no forecast and the reason with fewer than five issues', () => {
    assert.deepEqual(estimate(many([10, 20, 30, 40])), { reason: 'insufficient_data' });
    assert.deepEqual(estimate([]), { reason: 'insufficient_data' });
  });

  it('reads lines without a type: they count as type unknown (complexity and all only)', () => {
    const entries = many([10, 20, 30, 40, 50], { type: null });
    const m = model(entries);
    assert.ok(m.comparisons.every((c) => c.type === null));
    assert.equal(est(estimateDuration(m, ready(), NOW)).tier, 'complexity');
    assert.equal(est(estimateDuration(m, ready('M', null), NOW)).tier, 'complexity');
    assert.equal(est(estimateDuration(m, ready(null, null), NOW)).tier, 'all');
  });
});

describe('duration forecast: 90-day window', () => {
  it('counts a handoff 89 days ago and not one 91 days ago', () => {
    const recent = many([10, 20, 30, 40]);
    assert.deepEqual(estimate([...recent, ...finished('acme/app#old', 50, { ago: 91 * DAY })]), { reason: 'insufficient_data' });
    assert.equal(est(estimate([...recent, ...finished('acme/app#old', 50, { ago: 89 * DAY })])).issues, 5);
  });
});

describe('duration forecast: lead time without waits for humans', () => {
  const t0 = NOW.getTime() - 10 * DAY;
  const at = (minutes: number) => t0 + minutes * MIN;
  const total = (entries: HistoryEntry[], id = 'acme/app#1') => {
    const found = model(entries).comparisons.find((c) => c.issue === id);
    return found === undefined ? null : found.totalMs / MIN;
  };
  const start = (minutes: number, state = 'In progress') => e(at(minutes), 'run_started', { issue: 'acme/app#1', state });
  const result = (minutes: number, target: string, verdict = 'done') => e(at(minutes), 'stage_result', { issue: 'acme/app#1', verdict, target });

  it('leaves out the time in Blocked until the next run_started', () => {
    assert.equal(total([start(0), result(10, 'Blocked', 'blocked'), start(70), result(80, 'In review')]), 20);
  });

  it('leaves out an operator pause until the resume', () => {
    const paused = e(at(10), 'issue_paused', { issue: 'acme/app#1', source: 'operator' });
    const resumed = e(at(40), 'issue_resumed', { issue: 'acme/app#1' });
    assert.equal(total([start(0), paused, resumed, result(50, 'In review')]), 20);
  });

  it('leaves out In review until the issue comes back', () => {
    assert.equal(total([start(0), result(10, 'In review'), start(100), result(110, 'In review')]), 20);
  });

  it('leaves out Blocked after a missing result', () => {
    const missing = e(at(10), 'missing_result', { issue: 'acme/app#1', role: 'developer', from: 'In progress', to: 'Blocked' });
    assert.equal(total([start(0), missing, start(60), result(70, 'In review')]), 20);
  });

  it('counts the waits for slots, checks and review rounds', () => {
    // Testing -> In progress (review round) -> waiting for a slot: all of it counts.
    assert.equal(total([start(0), result(10, 'Testing'), start(30, 'Testing'), result(40, 'In progress'), start(90), result(100, 'In review')]), 100);
  });

  it('counts the wait for checks before a merge (merge_retried, auto_merge)', () => {
    const retried = e(at(30), 'merge_retried', { issue: 'acme/app#1', merged: 'true', status: 'Done' });
    assert.equal(total([start(0), result(10, 'In review'), retried]), 30);
    const merged = e(at(12), 'auto_merge', { issue: 'acme/app#1', merged: 'true', status: 'Done' });
    assert.equal(total([start(0), result(10, 'In review'), merged]), 12);
  });

  it('only counts issues handed off regularly', () => {
    // Stopped without a handoff.
    assert.equal(total([start(0), e(at(20), 'run_finished', { issue: 'acme/app#1', outcome: 'stopped' })]), null);
    // The last result sent the issue to Blocked; a blocked verdict is never a handoff.
    assert.equal(total([start(0), result(10, 'Blocked', 'blocked')]), null);
    assert.equal(total([start(0), result(10, 'In review', 'needs_info')]), null);
    // auto_merge or merge_retried sent it back to an active column.
    assert.equal(total([start(0), result(10, 'In review'), e(at(11), 'auto_merge', { issue: 'acme/app#1', merged: 'false', status: 'In progress' })]), null);
    assert.equal(total([start(0), result(10, 'In review'), e(at(30), 'merge_retried', { issue: 'acme/app#1', merged: 'false', status: 'In progress' })]), null);
    // A failed merge sent it to Blocked (auto_merge.on_conflict / on_checks_failed): not handed off.
    assert.equal(total([start(0), result(10, 'In review'), e(at(11), 'auto_merge', { issue: 'acme/app#1', merged: 'false', status: 'Blocked' })]), null);
    assert.equal(total([start(0), result(10, 'In review'), e(at(30), 'merge_retried', { issue: 'acme/app#1', merged: 'false', status: 'Blocked' })]), null);
    // Back from Blocked and handed off again: the Blocked time is left out.
    assert.equal(total([start(0), result(10, 'In review'), e(at(11), 'auto_merge', { issue: 'acme/app#1', merged: 'false', status: 'Blocked' }), start(100), result(110, 'In review')]), 21);
    // A result without run_started (no first start) is no comparison either.
    assert.equal(total([result(10, 'In review')]), null);
  });

  it('keeps the active time per column from its first entry', () => {
    const m = model([start(0), result(10, 'Testing'), start(30, 'Testing'), result(40, 'In review')]);
    const c = m.comparisons[0]!;
    assert.deepEqual([c.stateMs.get('in progress')! / MIN, c.stateMs.get('testing')! / MIN], [40, 30]);
  });
});

describe('duration forecast: running issues', () => {
  const comparisons = many([10, 20, 30, 40, 50]);
  const running = (minutesAgo: number): OpenIssue => ({
    identifier: 'acme/app#7',
    state: 'In progress',
    status: 'running',
    holdsSlot: true,
    complexity: 'M',
    type: 'feature',
    hold: null,
    notBefore: null,
    blockers: [],
  });
  const withStart = (minutesAgo: number) => [...comparisons, e(NOW.getTime() - minutesAgo * MIN, 'run_started', { issue: 'acme/app#7', state: 'In progress' })];

  it('forecasts the rest from the current column: median minus the time already in it', () => {
    const forecast = forecastDurations(model(withStart(10)), { now: NOW, slots: 2, issues: [running(10)] });
    const f = forecast.issues.get('acme/app#7')!;
    assert.equal(f.remainingMs, 20 * MIN);
    assert.equal(f.endAt, NOW.getTime() + 20 * MIN);
    assert.equal(f.estimate?.fromState, 'In progress');
    const json = issueForecastJson(f, NOW)!;
    assert.deepEqual([json.eta, json.remaining_seconds, json.overdue, json.start_at], [new Date(NOW.getTime() + 20 * MIN).toISOString(), 1200, false, null]);
    assert.deepEqual(json.range, { p25_seconds: 1200, p75_seconds: 2400 });
    assert.deepEqual(json.basis, { tier: 'complexity_type', issues: 5, complexity: 'M', type: 'feature', from_state: 'In progress' });
  });

  it('never goes negative: past the usual duration it is overdue without an eta', () => {
    const forecast = forecastDurations(model(withStart(50)), { now: NOW, slots: 2, issues: [running(50)] });
    const json = issueForecastJson(forecast.issues.get('acme/app#7'), NOW)!;
    assert.deepEqual([json.eta, json.remaining_seconds, json.overdue, json.usual_seconds, json.reason], [null, 0, true, 1800, null]);
    assert.equal(forecast.total.overdue, 1);
  });
});

describe('duration forecast: purity', () => {
  it('reads no files, no clock and no tracker', () => {
    const source = fs.readFileSync(new URL('../src/history/duration-forecast.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /node:fs|from 'fs'|Date\.now\(|new Date\(\)|process\./);
    const imports = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
    assert.deepEqual(imports, ['./history.ts']);
  });

  it('gives the same result for the same input and now', () => {
    const entries = many([10, 20, 30, 40, 50]);
    const issues: OpenIssue[] = [{ identifier: 'acme/app#9', state: 'Ready', status: 'queued', holdsSlot: false, complexity: 'M', type: 'feature', hold: null, notBefore: null, blockers: [] }];
    const a = forecastDurations(model(entries), { now: NOW, slots: 1, issues });
    const b = forecastDurations(model(entries), { now: NOW, slots: 1, issues });
    assert.deepEqual([...a.issues.values()], [...b.issues.values()]);
    assert.deepEqual(a.total, b.total);
  });
});
