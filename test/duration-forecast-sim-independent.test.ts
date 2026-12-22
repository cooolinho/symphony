import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';
import type { HistoryEntry } from '../src/history/history.ts';

// Independent tests for the open-issue forecast: running issues, holds, blockers, slots, dispatch order and the
// purity of the functions. History: five issues of complexity M and type feature that each took one hour in
// `In progress` (so the usual time is exactly 1h, P25 = P75 = 1h) unless a test says otherwise.

const load = () => import('../src/history/duration-forecast.ts');
type Open = import('../src/history/duration-forecast.ts').OpenIssue;

const NOW = new Date('2026-12-22T12:00:00Z');
const NOW_MS = NOW.getTime();
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const REPO = 'acme/app';
const ACTIVE = ['Design', 'In progress', 'Testing', 'Documentation', 'Agent review', 'Security review'];
const BLOCKED = ['Blocked'];
const LABELS = { complexity: 'M', type: 'feature' };

const id = (n: number) => `${REPO}#${n}`;
const at = (ms: number) => new Date(ms).toISOString();
const line = (ms: number, event: string, fields: Record<string, string>): HistoryEntry => ({ ts: at(ms), event, fields: { repo: REPO, ...fields } });
const sorted = (entries: HistoryEntry[]) => [...entries].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

function start(issue: string, state: string, ms: number, role = 'developer'): HistoryEntry {
  return line(ms, 'run_started', { issue, run: `r-${issue}-${ms}`, title: 'T', state, attempt: 'null', model: 'default', effort: 'default', role });
}

function stageResult(issue: string, ms: number, target: string, verdict = 'done', kind = 'implementation', role = 'developer'): HistoryEntry {
  return line(ms, 'stage_result', { issue, role, kind, verdict, target, complexity: LABELS.complexity, type: LABELS.type });
}

/** Five issues of 1h in `In progress` each, handed off to `In review`. */
function comparisons(duration = HOUR): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  for (let i = 1; i <= 5; i++) {
    const issue = id(i);
    const from = NOW_MS - 10 * DAY - i * 6 * HOUR;
    out.push(
      start(issue, 'In progress', from),
      line(from + duration, 'run_finished', { issue, run: `r-${issue}-${from}`, title: 'T', outcome: 'handed_off', role: 'developer', state: 'In review', reason: 'done' }),
      stageResult(issue, from + duration, 'In review'),
    );
  }
  return out;
}

function open(n: number, over: Partial<Open> = {}): Open {
  return { identifier: id(n), state: 'In progress', status: 'queued', holdsSlot: false, complexity: 'M', type: 'feature', hold: null, notBefore: null, blockers: [], ...over };
}

function running(n: number, over: Partial<Open> = {}): Open {
  return open(n, { status: 'running', holdsSlot: true, ...over });
}

/** Open issues that started in `In progress` `agoMs` ago (their own log lines). */
const startedAgo = (n: number, agoMs: number) => start(id(n), 'In progress', NOW_MS - agoMs);

async function run(entries: HistoryEntry[], issues: Open[], options: { now?: Date; slots?: number } = {}) {
  const mod = await load();
  const now = options.now ?? NOW;
  const model = mod.buildDurationModel(sorted(entries), { now, activeStates: ACTIVE, blockedStates: BLOCKED });
  return mod.forecastDurations(model, { now, slots: options.slots ?? 5, issues });
}

async function get(entries: HistoryEntry[], issues: Open[], n: number, options: { now?: Date; slots?: number } = {}) {
  const out = await run(entries, issues, options);
  const value = out.issues.get(id(n));
  assert.ok(value, `forecast for ${id(n)}`);
  return value;
}

describe('duration forecast of open issues (independent)', () => {
  describe('running issues (criterion 4)', () => {
    it('gives the usual time minus the time already in the column', async () => {
      const value = await get([...comparisons(), startedAgo(100, 20 * MIN)], [running(100)], 100);
      assert.equal(value.reason, null);
      assert.equal(value.overdue, false);
      assert.equal(value.startAt, null);
      assert.equal(value.remainingMs, 40 * MIN);
      assert.equal(value.endAt, NOW_MS + 40 * MIN);
      assert.equal(value.estimate?.usualMs, HOUR);
      assert.equal(value.estimate?.p25Ms, HOUR);
      assert.equal(value.estimate?.p75Ms, HOUR);
      assert.equal(value.estimate?.tier, 'complexity_type');
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.fromState?.toLowerCase(), 'in progress');
    });

    it('shows an exceeded usual time as overdue without an end, and keeps usual, range and basis', async () => {
      const value = await get([...comparisons(), startedAgo(100, 90 * MIN)], [running(100)], 100);
      assert.equal(value.overdue, true);
      assert.equal(value.endAt, null);
      assert.equal(value.remainingMs, 0);
      assert.equal(value.reason, null);
      assert.equal(value.estimate?.usualMs, HOUR);
      assert.equal(value.estimate?.p25Ms, HOUR);
      assert.equal(value.estimate?.p75Ms, HOUR);
      assert.equal(value.estimate?.issues, 5);
    });

    it('is never negative, whatever the elapsed time', async () => {
      for (const minutes of [0, 1, 59, 60, 61, 120, 5000]) {
        const value = await get([...comparisons(), startedAgo(100, minutes * MIN)], [running(100)], 100);
        assert.ok((value.remainingMs ?? 0) >= 0, `${minutes} min elapsed`);
        if (minutes < 60) {
          assert.equal(value.overdue, false, `${minutes} min`);
          assert.equal(value.remainingMs, (60 - minutes) * MIN);
        }
        if (minutes > 60) {
          assert.equal(value.overdue, true, `${minutes} min`);
          assert.equal(value.endAt, null);
          assert.equal(value.remainingMs, 0);
        }
      }
    });

    it('leaves human waits out of the time already spent', async () => {
      // Started 3h ago, paused by the operator for 2h10 of it: 50 minutes of work.
      const paused = [
        startedAgo(100, 3 * HOUR),
        line(NOW_MS - 2 * HOUR - 30 * MIN, 'issue_paused', { issue: id(100), title: 'T', state: 'In progress', source: 'operator', previous: 'running' }),
        line(NOW_MS - 20 * MIN, 'issue_resumed', { issue: id(100), title: 'T', source: 'operator' }),
      ];
      const value = await get([...comparisons(), ...paused], [running(100)], 100);
      assert.equal(value.overdue, false);
      assert.equal(value.remainingMs, 10 * MIN, 'paused from 2h30 ago until 20 minutes ago: 3h - 2h10 = 50 min of work, 10 min left');
    });

    it('counts from the column the issue is in, using the time from entering that column', async () => {
      // Comparisons: 2h in In progress, then 1h in Testing (3h in all).
      const entries: HistoryEntry[] = [];
      for (let i = 1; i <= 5; i++) {
        const issue = id(i);
        const s = NOW_MS - 10 * DAY - i * 6 * HOUR;
        entries.push(
          start(issue, 'In progress', s),
          stageResult(issue, s + 2 * HOUR, 'Testing'),
          start(issue, 'Testing', s + 2 * HOUR, 'tester'),
          stageResult(issue, s + 3 * HOUR, 'In review', 'passed', 'test', 'tester'),
        );
      }
      const running100: HistoryEntry[] = [
        start(id(100), 'In progress', NOW_MS - 5 * HOUR),
        stageResult(id(100), NOW_MS - 20 * MIN, 'Testing'),
        start(id(100), 'Testing', NOW_MS - 20 * MIN, 'tester'),
      ];
      const value = await get([...entries, ...running100], [running(100, { state: 'Testing' })], 100);
      assert.equal(value.overdue, false);
      assert.equal(value.estimate?.usualMs, HOUR);
      assert.equal(value.estimate?.fromState?.toLowerCase(), 'testing');
      assert.equal(value.remainingMs, 40 * MIN);
      assert.equal(value.endAt, NOW_MS + 40 * MIN);
    });

    it('counts an overdue issue in the total and not in its end', async () => {
      const out = await run([...comparisons(), startedAgo(100, 2 * HOUR), startedAgo(101, 10 * MIN)], [running(100), running(101)]);
      assert.equal(out.total.overdue, 1);
      assert.equal(out.total.issues, 1);
      assert.equal(out.total.endAt, NOW_MS + 50 * MIN);
    });
  });

  describe('queued and retrying issues, slots and dispatch order (criterion 9)', () => {
    it('places queued issues one after the other on a single slot', async () => {
      const out = await run(comparisons(), [open(10), open(11), open(12)], { slots: 1 });
      const f = (n: number) => out.issues.get(id(n));
      assert.deepEqual([f(10)?.startAt, f(10)?.endAt], [NOW_MS, NOW_MS + HOUR]);
      assert.deepEqual([f(11)?.startAt, f(11)?.endAt], [NOW_MS + HOUR, NOW_MS + 2 * HOUR]);
      assert.deepEqual([f(12)?.startAt, f(12)?.endAt], [NOW_MS + 2 * HOUR, NOW_MS + 3 * HOUR]);
      assert.equal(f(10)?.remainingMs, HOUR);
      assert.equal(out.total.endAt, NOW_MS + 3 * HOUR);
      assert.equal(out.total.issues, 3);
      assert.equal(out.total.generatedAt, NOW_MS);
    });

    it('runs them side by side with more slots', async () => {
      const out = await run(comparisons(), [open(10), open(11), open(12)], { slots: 2 });
      const f = (n: number) => out.issues.get(id(n));
      assert.equal(f(10)?.startAt, NOW_MS);
      assert.equal(f(11)?.startAt, NOW_MS);
      assert.equal(f(12)?.startAt, NOW_MS + HOUR);
      assert.equal(out.total.endAt, NOW_MS + 2 * HOUR);
      const wide = await run(comparisons(), [open(10), open(11), open(12)], { slots: 3 });
      assert.equal(wide.total.endAt, NOW_MS + HOUR);
    });

    it('follows the order of the issues array as the dispatch order', async () => {
      const forward = await run(comparisons(), [open(10), open(11)], { slots: 1 });
      assert.equal(forward.issues.get(id(10))?.startAt, NOW_MS);
      assert.equal(forward.issues.get(id(11))?.startAt, NOW_MS + HOUR);
      const reverse = await run(comparisons(), [open(11), open(10)], { slots: 1 });
      assert.equal(reverse.issues.get(id(11))?.startAt, NOW_MS);
      assert.equal(reverse.issues.get(id(10))?.startAt, NOW_MS + HOUR);
    });

    it('keeps the slot of a running issue until its rest is over', async () => {
      const entries = [...comparisons(), startedAgo(100, 20 * MIN)];
      const one = await run(entries, [running(100), open(10)], { slots: 1 });
      assert.equal(one.issues.get(id(100))?.endAt, NOW_MS + 40 * MIN);
      assert.equal(one.issues.get(id(10))?.startAt, NOW_MS + 40 * MIN);
      assert.equal(one.issues.get(id(10))?.endAt, NOW_MS + 100 * MIN);
      const two = await run(entries, [running(100), open(10), open(11)], { slots: 2 });
      assert.equal(two.issues.get(id(10))?.startAt, NOW_MS);
      assert.equal(two.issues.get(id(11))?.startAt, NOW_MS + 40 * MIN);
      assert.equal(two.total.endAt, NOW_MS + 100 * MIN);
    });

    it('starts a retry no earlier than its due time', async () => {
      const due = new Date(NOW_MS + 30 * MIN);
      const value = await get(comparisons(), [open(10, { status: 'retrying', notBefore: due })], 10);
      assert.equal(value.startAt, due.getTime());
      assert.equal(value.endAt, due.getTime() + HOUR);
      assert.equal(value.remainingMs, 90 * MIN);
    });

    it('treats a due time in the past as now', async () => {
      const value = await get(comparisons(), [open(10, { status: 'retrying', notBefore: new Date(NOW_MS - 10 * MIN) })], 10);
      assert.equal(value.startAt, NOW_MS);
    });
  });

  describe('open blockers (criterion 9)', () => {
    it('starts a blocked issue no earlier than the end of its blocker, along a chain', async () => {
      // Dependents come first in the array: the simulation must not depend on that order.
      const issues = [open(12, { status: 'blocked', blockers: [id(11)] }), open(11, { status: 'blocked', blockers: [id(10)] }), open(10)];
      const out = await run(comparisons(), issues);
      const f = (n: number) => out.issues.get(id(n));
      assert.deepEqual([f(10)?.startAt, f(10)?.endAt], [NOW_MS, NOW_MS + HOUR]);
      assert.deepEqual([f(11)?.startAt, f(11)?.endAt], [NOW_MS + HOUR, NOW_MS + 2 * HOUR]);
      assert.deepEqual([f(12)?.startAt, f(12)?.endAt], [NOW_MS + 2 * HOUR, NOW_MS + 3 * HOUR]);
      assert.equal(out.total.endAt, NOW_MS + 3 * HOUR);
      assert.deepEqual(out.total.without, {});
    });

    it('waits for the end of a running blocker', async () => {
      const entries = [...comparisons(), startedAgo(100, 20 * MIN)];
      const out = await run(entries, [open(10, { status: 'blocked', blockers: [id(100)] }), running(100)]);
      assert.equal(out.issues.get(id(10))?.startAt, NOW_MS + 40 * MIN);
      assert.equal(out.issues.get(id(10))?.endAt, NOW_MS + 100 * MIN);
    });

    it('waits for the last of several blockers', async () => {
      const out = await run(comparisons(), [open(10), open(11), open(12, { status: 'blocked', blockers: [id(10), id(11)] })], { slots: 1 });
      assert.equal(out.issues.get(id(12))?.startAt, NOW_MS + 2 * HOUR);
    });

    it('does not let a blocked issue take a slot while it waits', async () => {
      // Dispatch order X (blocked by B), A, B on one slot: A runs first, then B, X only after B.
      const out = await run(comparisons(), [open(20, { status: 'blocked', blockers: [id(22)] }), open(21), open(22)], { slots: 1 });
      const f = (n: number) => out.issues.get(id(n));
      assert.equal(f(21)?.startAt, NOW_MS);
      assert.equal(f(22)?.startAt, NOW_MS + HOUR);
      assert.equal(f(20)?.startAt, NOW_MS + 2 * HOUR);
      assert.equal(out.total.endAt, NOW_MS + 3 * HOUR);
    });

    it('marks blockers in a cycle with blocker_cycle and finishes (and the others are unaffected)', async () => {
      const out = await run(comparisons(), [open(10, { status: 'blocked', blockers: [id(11)] }), open(11, { status: 'blocked', blockers: [id(10)] }), open(12)]);
      for (const n of [10, 11]) {
        const f = out.issues.get(id(n));
        assert.equal(f?.reason, 'blocker_cycle');
        assert.equal(f?.endAt, null);
        assert.equal(f?.startAt, null);
        assert.equal(f?.remainingMs, null);
      }
      assert.equal(out.issues.get(id(12))?.endAt, NOW_MS + HOUR);
      assert.deepEqual(out.total.without, { blocker_cycle: 2 });
      assert.equal(out.total.issues, 1);
      assert.equal(out.total.endAt, NOW_MS + HOUR);
    });

    it('handles a longer cycle and an issue that blocks itself', async () => {
      const out = await run(comparisons(), [
        open(10, { status: 'blocked', blockers: [id(12)] }),
        open(11, { status: 'blocked', blockers: [id(10)] }),
        open(12, { status: 'blocked', blockers: [id(11)] }),
        open(13, { status: 'blocked', blockers: [id(13)] }),
      ]);
      for (const n of [10, 11, 12, 13]) assert.equal(out.issues.get(id(n))?.reason, 'blocker_cycle', id(n));
      assert.equal(out.total.endAt, null);
      assert.equal(out.total.issues, 0);
      assert.deepEqual(out.total.without, { blocker_cycle: 4 });
    });

    it('marks an issue behind a cycle without hanging, with a reason and no time', async () => {
      const out = await run(comparisons(), [
        open(10, { status: 'blocked', blockers: [id(11)] }),
        open(11, { status: 'blocked', blockers: [id(10)] }),
        open(12, { status: 'blocked', blockers: [id(10)] }),
      ]);
      const behind = out.issues.get(id(12));
      assert.equal(behind?.endAt, null);
      assert.ok(behind?.reason === 'blocker_cycle' || behind?.reason === 'blocker_without_forecast', String(behind?.reason));
    });

    it('marks a blocker that is not open as blocker_without_forecast', async () => {
      const out = await run(comparisons(), [open(10, { status: 'blocked', blockers: [id(999)] }), open(11)]);
      const f = out.issues.get(id(10));
      assert.equal(f?.reason, 'blocker_without_forecast');
      assert.equal(f?.endAt, null);
      assert.equal(f?.remainingMs, null);
      assert.equal(out.issues.get(id(11))?.endAt, NOW_MS + HOUR);
      assert.deepEqual(out.total.without, { blocker_without_forecast: 1 });
    });

    it('marks an issue whose blocker has no time (paused) as blocker_without_forecast', async () => {
      const out = await run(comparisons(), [open(10, { status: 'paused', hold: 'paused' }), open(11, { status: 'blocked', blockers: [id(10)] })]);
      assert.equal(out.issues.get(id(10))?.reason, 'paused');
      assert.equal(out.issues.get(id(11))?.reason, 'blocker_without_forecast');
      assert.deepEqual(out.total.without, { paused: 1, blocker_without_forecast: 1 });
    });
  });

  describe('holds: reason instead of a time (criterion 7)', () => {
    it('gives paused, model-hold and dispatch-pause issues a reason and no time', async () => {
      const out = await run(comparisons(), [
        open(10, { status: 'paused', hold: 'paused' }),
        open(11, { hold: 'model_hold' }),
        open(12, { hold: 'dispatch_paused' }),
      ]);
      for (const [n, reason] of [[10, 'paused'], [11, 'model_hold'], [12, 'dispatch_paused']] as const) {
        const f = out.issues.get(id(n));
        assert.equal(f?.reason, reason);
        assert.equal(f?.endAt, null);
        assert.equal(f?.startAt, null);
        assert.equal(f?.remainingMs, null);
        assert.equal(f?.overdue, false);
      }
    });

    it('names them in the total, counts only those with a reason and does not let them hold up the total', async () => {
      const out = await run(comparisons(), [
        open(10, { status: 'paused', hold: 'paused' }),
        open(11, { status: 'paused', hold: 'paused' }),
        open(12, { hold: 'model_hold' }),
        open(13, { hold: 'dispatch_paused' }),
        open(14),
      ]);
      assert.deepEqual(out.total.without, { paused: 2, model_hold: 1, dispatch_paused: 1 });
      assert.equal(out.total.issues, 1);
      assert.equal(out.total.endAt, NOW_MS + HOUR);
      assert.equal(out.total.overdue, 0);
    });

    it('does not let a held issue use a slot', async () => {
      const out = await run(comparisons(), [open(10, { hold: 'model_hold' }), open(11, { hold: 'paused' }), open(12), open(13)], { slots: 1 });
      assert.equal(out.issues.get(id(12))?.startAt, NOW_MS);
      assert.equal(out.issues.get(id(13))?.startAt, NOW_MS + HOUR);
    });

    it('prefers the hold over missing data', async () => {
      const out = await run([], [open(10, { status: 'paused', hold: 'paused' }), open(11)]);
      assert.equal(out.issues.get(id(10))?.reason, 'paused');
      assert.equal(out.issues.get(id(11))?.reason, 'insufficient_data');
      assert.deepEqual(out.total.without, { paused: 1, insufficient_data: 1 });
      assert.equal(out.total.endAt, null);
    });

    it('reports a total without any time as eta null', async () => {
      const out = await run(comparisons(), [open(10, { hold: 'dispatch_paused' })]);
      assert.equal(out.total.endAt, null);
      assert.equal(out.total.issues, 0);
    });

    it('has an empty total for no open issues', async () => {
      const out = await run(comparisons(), []);
      assert.equal(out.issues.size, 0);
      assert.equal(out.total.endAt, null);
      assert.equal(out.total.issues, 0);
      assert.deepEqual(out.total.without, {});
    });
  });

  describe('purity: now is a parameter (criterion 10)', () => {
    it('does not read the clock', async () => {
      const mod = await load();
      const entries = sorted(comparisons());
      const issues = [open(10), open(11, { status: 'blocked', blockers: [id(10)] })];
      const now = mock.method(Date, 'now', () => {
        throw new Error('Date.now must not be called');
      });
      try {
        const model = mod.buildDurationModel(entries, { now: NOW, activeStates: ACTIVE, blockedStates: BLOCKED });
        const out = mod.forecastDurations(model, { now: NOW, slots: 1, issues });
        assert.equal(out.issues.get(id(11))?.endAt, NOW_MS + 2 * HOUR);
      } finally {
        now.mock.restore();
      }
      assert.equal(now.mock.callCount(), 0);
    });

    it('shifts the whole forecast with now (same history, later now)', async () => {
      const shift = 6 * HOUR;
      const later = new Date(NOW_MS + shift);
      const issues = [open(10), open(11, { status: 'blocked', blockers: [id(10)] })];
      const a = await run(comparisons(), issues, { slots: 1 });
      const b = await run(comparisons(), issues, { slots: 1, now: later });
      for (const n of [10, 11]) {
        assert.equal(b.issues.get(id(n))?.startAt, (a.issues.get(id(n))?.startAt ?? 0) + shift);
        assert.equal(b.issues.get(id(n))?.endAt, (a.issues.get(id(n))?.endAt ?? 0) + shift);
        assert.equal(b.issues.get(id(n))?.remainingMs, a.issues.get(id(n))?.remainingMs);
      }
      assert.equal(b.total.generatedAt, later.getTime());
      assert.equal(b.total.endAt, (a.total.endAt ?? 0) + shift);
    });

    it('measures a running issue against the given now', async () => {
      const entries = [...comparisons(), startedAgo(100, 20 * MIN)];
      const a = await get(entries, [running(100)], 100);
      const b = await get(entries, [running(100)], 100, { now: new Date(NOW_MS + 30 * MIN) });
      assert.equal(a.remainingMs, 40 * MIN);
      assert.equal(b.remainingMs, 10 * MIN);
      assert.equal(b.endAt, NOW_MS + 40 * MIN);
    });

    it('is deterministic and leaves the inputs untouched', async () => {
      const mod = await load();
      const entries = sorted([...comparisons(), startedAgo(100, 20 * MIN)]);
      for (const entry of entries) Object.freeze(entry.fields);
      Object.freeze(entries);
      const issues = [running(100), open(10, { status: 'retrying', notBefore: new Date(NOW_MS + MIN), blockers: [id(100)] })];
      for (const issue of issues) {
        Object.freeze(issue.blockers);
        Object.freeze(issue);
      }
      Object.freeze(issues);
      const options = { now: NOW, activeStates: Object.freeze([...ACTIVE]), blockedStates: Object.freeze([...BLOCKED]) };
      const model = mod.buildDurationModel(entries, options);
      const first = mod.forecastDurations(model, { now: NOW, slots: 1, issues });
      const second = mod.forecastDurations(model, { now: NOW, slots: 1, issues });
      assert.deepEqual([...second.issues], [...first.issues]);
      assert.deepEqual(second.total, first.total);
      assert.equal(entries.length, comparisons().length + 1);
    });
  });
});
