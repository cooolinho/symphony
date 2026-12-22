import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PricingStore } from '../src/costs/pricing.ts';
import { HistoryLog, readHistory, type HistoryEntry } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { tempDir } from './helpers.ts';

// Independent tests for the duration model: type on stage_result lines, the fallback chain, waits for humans,
// regular completions only, the 90-day window and the percentiles. Times are fixed UTC instants.

const load = () => import('../src/history/duration-forecast.ts');

const NOW = new Date('2026-12-22T12:00:00Z');
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const REPO = 'acme/app';
const ACTIVE = ['Design', 'In progress', 'Testing', 'Documentation', 'Agent review', 'Security review'];
const BLOCKED = ['Blocked'];

const id = (n: number) => `${REPO}#${n}`;
const at = (ms: number) => new Date(ms).toISOString();

function line(ms: number, event: string, fields: Record<string, string>): HistoryEntry {
  return { ts: at(ms), event, fields: { repo: REPO, ...fields } };
}

interface Labels {
  complexity?: string | null;
  type?: string | null;
}

function label(labels: Labels): Record<string, string> {
  const out: Record<string, string> = {};
  if (labels.complexity) out.complexity = labels.complexity;
  if (labels.type) out.type = labels.type;
  return out;
}

/** A session: run_started in `state`, and run_finished (handed_off into `to`). */
function session(issue: string, state: string, role: string, from: number, to: number, outcome = 'handed_off', endState = state): HistoryEntry[] {
  const run = `r-${issue}-${from}`;
  return [
    line(from, 'run_started', { issue, run, title: 'T', state, attempt: 'null', model: 'default', effort: 'default', role }),
    line(to, 'run_finished', { issue, run, title: 'T', outcome, role, state: endState, reason: 'done' }),
  ];
}

function result(issue: string, ms: number, target: string, labels: Labels, verdict = 'done', kind = 'implementation', role = 'developer'): HistoryEntry {
  return line(ms, 'stage_result', { issue, role, kind, verdict, target, ...label(labels) });
}

/** Issue that starts in `In progress` at `start` and is handed to `In review` after `duration`. */
function finished(n: number, start: number, duration: number, labels: Labels = { complexity: 'M', type: 'feature' }): HistoryEntry[] {
  const issue = id(n);
  return [...session(issue, 'In progress', 'developer', start, start + duration, 'handed_off', 'In review'), result(issue, start + duration, 'In review', labels)];
}

const sorted = (entries: HistoryEntry[]) => [...entries].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

/** `count` finished issues, numbered from `first`, handed off `ageDays` days ago, each taking `duration`. */
function batch(first: number, count: number, duration: number, labels: Labels, ageDays = 10): HistoryEntry[] {
  const out: HistoryEntry[] = [];
  for (let i = 0; i < count; i++) out.push(...finished(first + i, NOW.getTime() - ageDays * DAY - i * 2 * HOUR - duration, duration, labels));
  return out;
}

function openIssue(over: Partial<import('../src/history/duration-forecast.ts').OpenIssue> = {}): import('../src/history/duration-forecast.ts').OpenIssue {
  return {
    identifier: id(900),
    state: 'In progress',
    status: 'queued',
    holdsSlot: false,
    complexity: 'M',
    type: 'feature',
    hold: null,
    notBefore: null,
    blockers: [],
    ...over,
  };
}

async function forecast(entries: HistoryEntry[], issues: Array<ReturnType<typeof openIssue>>, options: { now?: Date; slots?: number; windowDays?: number } = {}) {
  const mod = await load();
  const now = options.now ?? NOW;
  const model = mod.buildDurationModel(sorted(entries), {
    now,
    activeStates: ACTIVE,
    blockedStates: BLOCKED,
    ...(options.windowDays === undefined ? {} : { windowDays: options.windowDays }),
  });
  return mod.forecastDurations(model, { now, slots: options.slots ?? 5, issues });
}

async function one(entries: HistoryEntry[], issue = openIssue(), options: Parameters<typeof forecast>[2] = {}) {
  const out = await forecast(entries, [issue], options);
  const value = out.issues.get(issue.identifier);
  assert.ok(value, 'the open issue has a forecast');
  return { value, total: out.total };
}

describe('duration forecast model (independent)', () => {
  describe('type on stage_result lines (criterion 1)', () => {
    function logWith() {
      const dir = tempDir();
      const file = path.join(dir, 'model-costs.yml');
      fs.writeFileSync(file, 'default: { input: 5, output: 25 }\n');
      return new HistoryLog(path.join(dir, 'repositories'), new PricingStore(file, Logger.silent()), Logger.silent());
    }
    const base = (issue: string, ms: number) => ({
      repo: REPO,
      issue,
      run: 'r1',
      role: 'developer',
      kind: 'implementation',
      verdict: 'done',
      round: null,
      target: 'In review',
      profile: null,
      complexity: 'M',
      findings: 0,
      at: new Date(ms),
    });

    it('writes the type of the issue onto the stage_result line', () => {
      const log = logWith();
      log.stageResult({ ...base(id(1), Date.parse('2026-12-01T10:00:00Z')), type: 'bugfix' });
      const text = fs.readFileSync(log.fileFor(REPO), 'utf8');
      assert.match(text, /event=stage_result .*\btype=bugfix\b/);
      const [entry] = readHistory(log.dir, REPO).entries;
      assert.equal(entry?.fields.type, 'bugfix');
      assert.equal(entry?.fields.complexity, 'M');
    });

    it('writes no type field when the type is unknown, and such a line is still read', () => {
      const log = logWith();
      log.stageResult({ ...base(id(1), Date.parse('2026-12-01T10:00:00Z')), type: null });
      log.stageResult(base(id(2), Date.parse('2026-12-01T11:00:00Z')));
      const text = fs.readFileSync(log.fileFor(REPO), 'utf8');
      assert.doesNotMatch(text, /\btype=/);
      const entries = readHistory(log.dir, REPO).entries;
      assert.equal(entries.length, 2);
      assert.equal(entries[0]?.fields.type, undefined);
      assert.equal(entries[0]?.fields.verdict, 'done');
    });

    it('exposes a revision that grows with every appended line', () => {
      const log = logWith();
      const before = log.revision;
      assert.equal(typeof before, 'number');
      log.stageResult(base(id(1), Date.parse('2026-12-01T10:00:00Z')));
      const one = log.revision;
      assert.ok(one > before);
      log.note(REPO, 'issue_paused', { issue: id(1) });
      assert.ok(log.revision > one);
    });

    it('feeds a log written by HistoryLog (with type) through the model into a forecast', async () => {
      const log = logWith();
      const start = Date.parse('2026-12-01T00:00:00Z');
      for (let i = 0; i < 5; i++) {
        const issue = id(i + 1);
        const from = start + i * DAY;
        log.runStarted({ repo: REPO, issue, title: 'T', state: 'In progress', attempt: null, model: null, role: 'developer', run: `r${i}`, at: new Date(from) });
        log.stageResult({ ...base(issue, from + 2 * HOUR), type: 'feature', target: 'In review' });
        log.runFinished({
          repo: REPO, issue, title: 'T', run: `r${i}`, session: null, attempt: null, outcome: 'handed_off', role: 'developer', state: 'In review', reason: 'done', turns: 1,
          startedAt: new Date(from), finishedAt: new Date(from + 2 * HOUR), agentSeconds: 1, usage: {}, claudeEstimateUsd: null,
        });
      }
      const entries = readHistory(log.dir, REPO).entries;
      const { value } = await one(entries);
      assert.equal(value.reason, null);
      assert.equal(value.estimate?.tier, 'complexity_type');
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.type, 'feature');
      assert.equal(value.estimate?.usualMs, 2 * HOUR);
    });
  });

  describe('fallback chain (criterion 2)', () => {
    it('uses tier 1 with five issues of the same complexity and type', async () => {
      const { value } = await one(batch(1, 5, HOUR, { complexity: 'M', type: 'feature' }));
      assert.equal(value.reason, null);
      assert.equal(value.estimate?.tier, 'complexity_type');
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.complexity, 'M');
      assert.equal(value.estimate?.type, 'feature');
      assert.equal(value.estimate?.usualMs, HOUR);
    });

    it('falls from tier 1 to tier 2 with four issues of that type, counting issues of unknown type', async () => {
      const entries = [...batch(1, 4, HOUR, { complexity: 'M', type: 'feature' }), ...batch(10, 1, HOUR, { complexity: 'M', type: null })];
      const { value } = await one(entries);
      assert.equal(value.estimate?.tier, 'complexity');
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.complexity, 'M');
    });

    it('never counts a log without type in tier complexity_type, only in complexity and all', async () => {
      const untyped = batch(1, 5, HOUR, { complexity: 'M', type: null });
      const typed = await one(untyped, openIssue({ type: 'feature' }));
      assert.equal(typed.value.estimate?.tier, 'complexity');
      assert.equal(typed.value.estimate?.issues, 5);
      const unknown = await one(untyped, openIssue({ type: null }));
      assert.equal(unknown.value.estimate?.tier, 'complexity');
      const other = await one(untyped, openIssue({ complexity: 'XL', type: null }));
      assert.equal(other.value.estimate?.tier, 'all');
      assert.equal(other.value.estimate?.issues, 5);
    });

    it('picks the tier per open issue and uses that tier values (3h median over 1h and 5h; 5h over three groups)', async () => {
      const entries = [
        ...batch(1, 5, HOUR, { complexity: 'M', type: 'feature' }),
        ...batch(10, 5, 5 * HOUR, { complexity: 'M', type: 'bugfix' }),
        ...batch(20, 5, 9 * HOUR, { complexity: 'L', type: 'feature' }),
      ];
      const out = await forecast(entries, [
        openIssue({ identifier: id(901), complexity: 'M', type: 'feature' }),
        openIssue({ identifier: id(902), complexity: 'M', type: 'bugfix' }),
        openIssue({ identifier: id(903), complexity: 'M', type: 'refactor' }),
        openIssue({ identifier: id(904), complexity: 'L', type: 'refactor' }),
        openIssue({ identifier: id(905), complexity: 'XL', type: 'feature' }),
        openIssue({ identifier: id(906), complexity: null, type: null }),
      ]);
      const est = (n: number) => out.issues.get(id(n))?.estimate;
      assert.deepEqual([est(901)?.tier, est(901)?.issues, est(901)?.usualMs], ['complexity_type', 5, HOUR]);
      assert.deepEqual([est(902)?.tier, est(902)?.issues, est(902)?.usualMs], ['complexity_type', 5, 5 * HOUR]);
      assert.deepEqual([est(903)?.tier, est(903)?.issues, est(903)?.usualMs], ['complexity', 10, 3 * HOUR]);
      assert.deepEqual([est(904)?.tier, est(904)?.issues, est(904)?.usualMs], ['complexity', 5, 9 * HOUR]);
      assert.deepEqual([est(905)?.tier, est(905)?.issues, est(905)?.usualMs], ['all', 15, 5 * HOUR]);
      assert.deepEqual([est(906)?.tier, est(906)?.issues, est(906)?.usualMs], ['all', 15, 5 * HOUR]);
    });

    it('gives no forecast and the reason insufficient_data with only four comparison issues', async () => {
      const { value, total } = await one(batch(1, 4, HOUR, { complexity: 'M', type: 'feature' }));
      assert.equal(value.reason, 'insufficient_data');
      assert.equal(value.endAt, null);
      assert.equal(value.remainingMs, null);
      assert.equal(value.estimate, null);
      assert.equal(total.endAt, null);
      assert.equal(total.issues, 0);
      assert.deepEqual(total.without, { insufficient_data: 1 });
    });

    it('gives no forecast without any history', async () => {
      const { value } = await one([]);
      assert.equal(value.reason, 'insufficient_data');
      assert.equal(value.endAt, null);
    });
  });

  describe('waits for humans are not measured (criterion 3)', () => {
    /** One finished issue whose time is 2h of active work plus a 3h human wait of the given shape. */
    function withWait(n: number, shape: 'blocked' | 'in_review' | 'pause'): HistoryEntry[] {
      const issue = id(n);
      const start = NOW.getTime() - 10 * DAY - n * 8 * HOUR;
      const labels = { complexity: 'M', type: 'feature' };
      if (shape === 'blocked') {
        return [
          ...session(issue, 'In progress', 'developer', start, start + HOUR, 'handed_off', 'Blocked'),
          result(issue, start + HOUR, 'Blocked', labels, 'blocked'),
          ...session(issue, 'In progress', 'developer', start + 4 * HOUR, start + 5 * HOUR, 'handed_off', 'In review'),
          result(issue, start + 5 * HOUR, 'In review', labels),
        ];
      }
      if (shape === 'in_review') {
        return [
          ...session(issue, 'In progress', 'developer', start, start + HOUR, 'handed_off', 'In review'),
          result(issue, start + HOUR, 'In review', labels),
          ...session(issue, 'In progress', 'developer', start + 4 * HOUR, start + 5 * HOUR, 'handed_off', 'In review'),
          result(issue, start + 5 * HOUR, 'In review', labels),
        ];
      }
      return [
        ...session(issue, 'In progress', 'developer', start, start + 5 * HOUR, 'handed_off', 'In review'),
        line(start + HOUR, 'issue_paused', { issue, title: 'T', state: 'In progress', source: 'operator', previous: 'running' }),
        line(start + 4 * HOUR, 'issue_resumed', { issue, title: 'T', source: 'operator' }),
        result(issue, start + 5 * HOUR, 'In review', labels),
      ];
    }

    for (const [shape, text] of [
      ['blocked', 'a stay in Blocked'],
      ['in_review', 'a stay in In review until the issue comes back'],
      ['pause', 'an operator pause (issue_paused until issue_resumed)'],
    ] as const) {
      it(`leaves out ${text}`, async () => {
        const entries = [1, 2, 3, 4, 5].flatMap((n) => withWait(n, shape));
        const { value } = await one(entries);
        assert.equal(value.reason, null);
        assert.equal(value.estimate?.issues, 5);
        assert.equal(value.estimate?.usualMs, 2 * HOUR, `3h of waiting are not part of the 5h between start and handoff`);
      });
    }

    it('counts waits for a slot and review rounds as lead time', async () => {
      const entries = [1, 2, 3, 4, 5].flatMap((n) => {
        const issue = id(n);
        const s = NOW.getTime() - 10 * DAY - n * 8 * HOUR;
        const labels = { complexity: 'M', type: 'feature' };
        return [
          ...session(issue, 'In progress', 'developer', s, s + HOUR, 'handed_off', 'Agent review'),
          result(issue, s + HOUR, 'Agent review', labels),
          // 30 minutes waiting for a free slot, then the review round that sends the issue back
          ...session(issue, 'Agent review', 'reviewer', s + 90 * MIN, s + 2 * HOUR, 'handed_off', 'In progress'),
          result(issue, s + 2 * HOUR, 'In progress', labels, 'changes_needed', 'review', 'reviewer'),
          ...session(issue, 'In progress', 'developer', s + 150 * MIN, s + 3 * HOUR, 'handed_off', 'Agent review'),
          result(issue, s + 3 * HOUR, 'Agent review', labels),
          ...session(issue, 'Agent review', 'reviewer', s + 3 * HOUR, s + 4 * HOUR, 'handed_off', 'In review'),
          result(issue, s + 4 * HOUR, 'In review', labels, 'approved', 'review', 'reviewer'),
        ];
      });
      const { value } = await one(entries);
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.usualMs, 4 * HOUR);
    });
  });

  describe('only regularly completed issues are comparison issues (criterion 5)', () => {
    const labels = { complexity: 'M', type: 'feature' };
    /** Issues that never reached a regular handoff; each ran 20h so that they would move the median. */
    function junk(): HistoryEntry[] {
      const start = (n: number) => NOW.getTime() - 20 * DAY - n * DAY;
      return [
        // stopped by the operator, no result at all
        ...session(id(101), 'In progress', 'developer', start(1), start(1) + 20 * HOUR, 'stopped'),
        // failed run, never recovered
        ...session(id(102), 'In progress', 'developer', start(2), start(2) + 20 * HOUR, 'failed'),
        // last result sent it to Blocked (verdict blocked)
        ...session(id(103), 'In progress', 'developer', start(3), start(3) + 20 * HOUR, 'handed_off', 'Blocked'),
        result(id(103), start(3) + 20 * HOUR, 'Blocked', labels, 'blocked'),
        // analysis ended with needs_info, handed to Blocked
        ...session(id(104), 'Design', 'architect', start(4), start(4) + 20 * HOUR, 'handed_off', 'Blocked'),
        result(id(104), start(4) + 20 * HOUR, 'Blocked', labels, 'needs_info', 'analysis', 'architect'),
        // still open: started, no handoff
        ...session(id(105), 'In progress', 'developer', start(5), start(5) + 20 * HOUR, 'continuing'),
      ];
    }

    it('does not count stopped, failed, blocked, needs_info and unfinished issues', async () => {
      const { value } = await one([...batch(1, 5, HOUR, labels), ...junk()]);
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.usualMs, HOUR);
    });

    it('gives insufficient_data when the regular ones are only four, whatever the rest is', async () => {
      const { value } = await one([...batch(1, 4, HOUR, labels), ...junk()]);
      assert.equal(value.reason, 'insufficient_data');
      assert.equal(value.estimate, null);
    });

    it('counts an issue handed off by the automatic merge', async () => {
      const merged = [1, 2, 3, 4, 5].flatMap((n) => {
        const issue = id(n);
        const s = NOW.getTime() - 10 * DAY - n * 8 * HOUR;
        return [
          ...session(issue, 'In progress', 'developer', s, s + HOUR, 'handed_off', 'In review'),
          result(issue, s + HOUR, 'In review', labels),
          line(s + HOUR, 'auto_merge', { issue, title: 'T', merged: 'true', status: 'merged', reason: 'null' }),
        ];
      });
      const { value } = await one(merged);
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.usualMs, HOUR);
    });
  });

  describe('window and percentiles (criterion 6)', () => {
    const labels = { complexity: 'M', type: 'feature' };
    /** Five issues taking 10, 20, 30, 40 and 50 minutes, handed off 10 to 50 days ago. */
    function fiveValues(): HistoryEntry[] {
      const out: HistoryEntry[] = [];
      for (let i = 1; i <= 5; i++) out.push(...finished(i, NOW.getTime() - (10 * i) * DAY - i * 10 * MIN, i * 10 * MIN, labels));
      return out;
    }

    it('gives median, P25 and P75 of 10..50 minutes as 30, 20 and 40 minutes', async () => {
      const { value } = await one(fiveValues());
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.usualMs, 30 * MIN);
      assert.equal(value.estimate?.p25Ms, 20 * MIN);
      assert.equal(value.estimate?.p75Ms, 40 * MIN);
    });

    it('is independent of the order of the issues in the log', async () => {
      const reversed = [...fiveValues()].reverse();
      const { value } = await one(reversed);
      assert.deepEqual([value.estimate?.p25Ms, value.estimate?.usualMs, value.estimate?.p75Ms], [20 * MIN, 30 * MIN, 40 * MIN]);
    });

    it('interpolates linearly between neighbours for an even count (documented definition)', async () => {
      const entries: HistoryEntry[] = [];
      for (let i = 1; i <= 6; i++) entries.push(...finished(i, NOW.getTime() - 10 * DAY - i * HOUR, i * 10 * MIN, labels));
      const { value } = await one(entries);
      assert.equal(value.estimate?.issues, 6);
      assert.equal(value.estimate?.usualMs, 35 * MIN);
      assert.equal(value.estimate?.p25Ms, 22.5 * MIN);
      assert.equal(value.estimate?.p75Ms, 47.5 * MIN);
      const lo = value.estimate?.p25Ms ?? 0;
      assert.ok(lo > 20 * MIN && lo < 30 * MIN);
    });

    it('ignores completions older than 90 days', async () => {
      const old: HistoryEntry[] = [];
      for (let i = 0; i < 3; i++) old.push(...finished(50 + i, NOW.getTime() - (91 + i) * DAY, 20 * HOUR, labels));
      const { value } = await one([...fiveValues(), ...old]);
      assert.equal(value.estimate?.issues, 5);
      assert.equal(value.estimate?.usualMs, 30 * MIN);
      assert.equal(value.estimate?.p75Ms, 40 * MIN);
    });

    it('counts completions 89 days ago but not 91 days ago (so four in the window are too few)', async () => {
      const inside = [...batch(1, 5, HOUR, labels, 89)];
      assert.equal((await one(inside)).value.estimate?.issues, 5);
      const outside = [...batch(1, 5, HOUR, labels, 91)];
      assert.equal((await one(outside)).value.reason, 'insufficient_data');
      const mixed = [...batch(1, 4, HOUR, labels, 5), ...batch(10, 5, HOUR, labels, 100)];
      assert.equal((await one(mixed)).value.reason, 'insufficient_data');
    });

    it('measures the window by the handoff, not by the start', async () => {
      const entries: HistoryEntry[] = [];
      for (let i = 0; i < 5; i++) {
        const handoff = NOW.getTime() - 5 * DAY - i * HOUR;
        entries.push(...finished(i + 1, handoff - 95 * DAY, 95 * DAY, labels));
      }
      const { value } = await one(entries);
      assert.equal(value.estimate?.issues, 5);
    });

    it('follows now: later the same completions leave the window', async () => {
      const entries = batch(1, 5, HOUR, labels, 10);
      assert.equal((await one(entries, openIssue(), { now: NOW })).value.estimate?.issues, 5);
      const later = new Date(NOW.getTime() + 100 * DAY);
      assert.equal((await one(entries, openIssue(), { now: later })).value.reason, 'insufficient_data');
    });

    it('honours windowDays', async () => {
      const entries = [...batch(1, 5, HOUR, labels, 10), ...batch(10, 5, 9 * HOUR, labels, 60)];
      const wide = await one(entries);
      assert.equal(wide.value.estimate?.issues, 10);
      const narrow = await one(entries, openIssue(), { windowDays: 30 });
      assert.equal(narrow.value.estimate?.issues, 5);
      assert.equal(narrow.value.estimate?.usualMs, HOUR);
    });
  });
});
