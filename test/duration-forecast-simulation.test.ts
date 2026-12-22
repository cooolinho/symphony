import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { forecastDurations, simulateDurations, type DurationEstimate, type DurationReason, type OpenIssue } from '../src/history/duration-forecast.ts';
import type { PlanItem } from '../src/orchestrator/dispatch-plan.ts';
import { durationOpenIssues } from '../src/orchestrator/duration-input.ts';

// #682: the total forecast follows dispatch order, slots and open blockers.
const NOW = new Date('2026-12-22T12:00:00Z');
const T = NOW.getTime();
const MIN = 60_000;

const estimate = (minutes: number, extra: Partial<DurationEstimate> = {}): DurationEstimate => ({
  tier: 'all',
  issues: 5,
  complexity: null,
  type: null,
  fromState: null,
  usualMs: minutes * MIN,
  p25Ms: minutes * MIN,
  p75Ms: minutes * MIN,
  elapsedMs: 0,
  remainingMs: minutes * MIN,
  overdue: false,
  ...extra,
});

const open = (identifier: string, extra: Partial<OpenIssue> = {}): OpenIssue => ({
  identifier,
  state: 'Ready',
  status: 'queued',
  holdsSlot: false,
  complexity: null,
  type: null,
  hold: null,
  notBefore: null,
  blockers: [],
  ...extra,
});

const simulate = (slots: number, issues: OpenIssue[], estimates: Record<string, DurationEstimate | { reason: DurationReason }>) =>
  simulateDurations({ now: NOW, slots, issues }, new Map(Object.entries(estimates)));
const window = (result: ReturnType<typeof simulate>, id: string) => {
  const f = result.get(id)!;
  return [f.startAt === null ? null : (f.startAt - T) / MIN, f.endAt === null ? null : (f.endAt - T) / MIN, f.reason];
};

describe('duration forecast: slot simulation', () => {
  it('places three waiting issues on two slots in dispatch order', () => {
    const result = simulate(2, [open('A'), open('B'), open('C')], { A: estimate(30), B: estimate(10), C: estimate(20) });
    assert.deepEqual(window(result, 'A'), [0, 30, null]);
    assert.deepEqual(window(result, 'B'), [0, 10, null]);
    // C takes the slot B frees after 10 minutes.
    assert.deepEqual(window(result, 'C'), [10, 30, null]);
  });

  it('respects the input order, not the length', () => {
    const result = simulate(1, [open('B'), open('A')], { A: estimate(10), B: estimate(50) });
    assert.deepEqual(window(result, 'B'), [0, 50, null]);
    assert.deepEqual(window(result, 'A'), [50, 60, null]);
  });

  it('running issues hold their slot until their rest is over; overdue ones free it now', () => {
    const issues = [open('R', { status: 'running', holdsSlot: true, state: 'In progress' }), open('A')];
    let result = simulate(1, issues, { R: estimate(30, { remainingMs: 15 * MIN, elapsedMs: 15 * MIN }), A: estimate(10) });
    assert.deepEqual(window(result, 'R'), [null, 15, null]);
    assert.deepEqual(window(result, 'A'), [15, 25, null]);
    result = simulate(1, issues, { R: estimate(30, { remainingMs: 0, elapsedMs: 40 * MIN, overdue: true }), A: estimate(10) });
    assert.equal(result.get('R')!.overdue, true);
    assert.equal(result.get('R')!.remainingMs, 0);
    assert.equal(result.get('R')!.endAt, null);
    assert.deepEqual(window(result, 'A'), [0, 10, null]);
  });

  it('a forced running session (extra slot) holds no slot', () => {
    const issues = [open('R', { status: 'running', holdsSlot: false }), open('A')];
    const result = simulate(1, issues, { R: estimate(30), A: estimate(10) });
    assert.deepEqual(window(result, 'A'), [0, 10, null]);
  });

  it('starts an issue after its blockers end: chain C ← B ← A', () => {
    const issues = [open('C', { status: 'blocked', blockers: ['B'] }), open('B', { status: 'blocked', blockers: ['A'] }), open('A')];
    const result = simulate(3, issues, { A: estimate(10), B: estimate(20), C: estimate(5) });
    assert.deepEqual(window(result, 'A'), [0, 10, null]);
    assert.deepEqual(window(result, 'B'), [10, 30, null]);
    assert.deepEqual(window(result, 'C'), [30, 35, null]);
  });

  it('waits for a retry until its due time', () => {
    const result = simulate(2, [open('A', { status: 'retrying', notBefore: new Date(T + 25 * MIN) })], { A: estimate(10) });
    assert.deepEqual(window(result, 'A'), [25, 35, null]);
  });

  it('names paused, held and dispatch-paused issues and leaves them out of the total', () => {
    const model = { builtAt: T, comparisons: [], timelines: new Map() };
    const issues = [
      open('P', { status: 'paused', hold: 'paused' }),
      open('H', { hold: 'model_hold' }),
      open('D', { hold: 'dispatch_paused' }),
    ];
    // No comparison data at all: everything without a time, but each with its own reason.
    const forecast = forecastDurations(model, { now: NOW, slots: 1, issues });
    assert.deepEqual([...forecast.issues.values()].map((f) => f.reason), ['paused', 'model_hold', 'dispatch_paused']);
    assert.deepEqual(forecast.total.without, { paused: 1, model_hold: 1, dispatch_paused: 1 });
    assert.equal(forecast.total.endAt, null);
  });

  it('a pause does not stop the total of the other issues', () => {
    const result = simulate(1, [open('P', { status: 'paused', hold: 'paused' }), open('A')], { P: estimate(60), A: estimate(10) });
    assert.deepEqual(window(result, 'P'), [null, null, 'paused']);
    assert.equal(result.get('P')!.estimate?.usualMs, 60 * MIN);
    assert.deepEqual(window(result, 'A'), [0, 10, null]);
  });

  it('a cycle A ↔ B ends with blocker_cycle instead of hanging', () => {
    const issues = [open('A', { status: 'blocked', blockers: ['B'] }), open('B', { status: 'blocked', blockers: ['A'] }), open('C')];
    const result = simulate(1, issues, { A: estimate(10), B: estimate(10), C: estimate(10) });
    assert.deepEqual([window(result, 'A')[2], window(result, 'B')[2]], ['blocker_cycle', 'blocker_cycle']);
    assert.deepEqual(window(result, 'C'), [0, 10, null]);
  });

  it('an unknown blocker or one without a time gives blocker_without_forecast', () => {
    const issues = [open('A', { status: 'blocked', blockers: ['X'] }), open('B', { status: 'blocked', blockers: ['?'] }), open('N'), open('C', { status: 'blocked', blockers: ['N'] })];
    const result = simulate(1, issues, { A: estimate(10), B: estimate(10), N: { reason: 'insufficient_data' }, C: estimate(10) });
    assert.deepEqual([window(result, 'A')[2], window(result, 'B')[2], window(result, 'N')[2], window(result, 'C')[2]], [
      'blocker_without_forecast',
      'blocker_without_forecast',
      'insufficient_data',
      'blocker_without_forecast',
    ]);
  });

  it('the total is the latest end and counts the issues with a time', () => {
    const model = { builtAt: T, comparisons: [], timelines: new Map() };
    const forecast = forecastDurations(model, { now: NOW, slots: 1, issues: [] });
    assert.deepEqual([forecast.total.endAt, forecast.total.issues], [null, 0]);
  });
});

const item = (identifier: string, extra: Partial<PlanItem> = {}): PlanItem => ({
  issueId: `id-${identifier}`,
  identifier,
  state: 'Ready',
  group: 'next',
  position: 1,
  kind: 'new',
  decision: 'start',
  reason: { code: 'ready', text: 'starts at the next poll' },
  dueAt: null,
  model: null,
  priority: null,
  ...extra,
});

describe('duration forecast: open issues from the dispatch plan', () => {
  const labels: Record<string, string[]> = { 'a#2': ['Complexity: M', 'Type: feature'] };
  const blockers: Record<string, Array<{ id: string | null; identifier: string | null; state: string | null }>> = {
    'a#5': [
      { id: '1', identifier: 'a#2', state: 'OPEN' },
      { id: '2', identifier: 'a#9', state: 'CLOSED' },
      { id: '3', identifier: 'a#8', state: 'Done' },
      { id: '4', identifier: null, state: 'OPEN' },
    ],
    'a#6': [{ id: '2', identifier: 'a#9', state: 'MERGED' }],
  };
  const build = (plan: PlanItem[], running: Array<{ identifier: string; state: string; labels: string[]; forced: boolean }> = []) =>
    durationOpenIssues({
      running,
      plan,
      issueOf: (p) => ({ labels: labels[p.identifier] ?? [], blocked_by: blockers[p.identifier] ?? [] }),
      terminalStates: ['Done'],
    });

  it('keeps the order: running first, then the plan; leaves out inactive issues and duplicates', () => {
    const result = build(
      [item('a#2'), item('a#1'), item('a#3', { reason: { code: 'inactive', text: 'left' }, group: 'waiting' }), item('a#1')],
      [{ identifier: 'a#1', state: 'In progress', labels: ['Complexity: S'], forced: false }, { identifier: 'a#4', state: 'Testing', labels: [], forced: true }],
    );
    assert.deepEqual(result.map((i) => [i.identifier, i.status, i.holdsSlot]), [
      ['a#1', 'running', true],
      ['a#4', 'running', false],
      ['a#2', 'queued', false],
    ]);
    assert.deepEqual([result[0]!.complexity, result[2]!.complexity, result[2]!.type], ['S', 'M', 'feature']);
  });

  it('maps the plan reasons to holds', () => {
    const result = build([
      item('a#10', { group: 'paused', kind: 'paused', reason: { code: 'paused', text: 'paused' } }),
      item('a#11', { reason: { code: 'model_hold', text: 'model on hold' } }),
      item('a#12', { reason: { code: 'session_limit', text: 'new sessions paused' } }),
      item('a#13', { reason: { code: 'waiting_for_sub_issues', text: 'sub-issues' } }),
      item('a#14', { group: 'blocked', reason: { code: 'missing_label', text: 'label' } }),
      item('a#15', { reason: { code: 'no_free_slot', text: 'busy' } }),
      item('a#16', { group: 'waiting', kind: 'failure', reason: { code: 'backoff', text: 'retry' }, dueAt: new Date(T + MIN) }),
    ]);
    assert.deepEqual(result.map((i) => [i.identifier, i.status, i.hold]), [
      ['a#10', 'paused', 'paused'],
      ['a#11', 'queued', 'model_hold'],
      ['a#12', 'queued', 'dispatch_paused'],
      ['a#13', 'queued', 'waiting_for_sub_issues'],
      ['a#14', 'blocked', 'not_dispatchable'],
      ['a#15', 'queued', null],
      ['a#16', 'retrying', null],
    ]);
    assert.equal(result[6]!.notBefore?.getTime(), T + MIN);
  });

  it('takes the open blockers of a blocked issue; without open ones it is not dispatchable', () => {
    const blocked = { group: 'blocked' as const, reason: { code: 'blocked' as const, text: 'blocked by a#2' } };
    const result = build([item('a#5', blocked), item('a#6', blocked)]);
    assert.deepEqual([result[0]!.blockers, result[0]!.hold], [['a#2', '?'], null]);
    assert.deepEqual([result[1]!.blockers, result[1]!.hold], [[], 'not_dispatchable']);
  });
});
