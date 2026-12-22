/**
 * Duration forecast ("Dauer-Prognose", docs/usage.md#duration-forecast-dauer-prognose): when an issue in an active column is likely
 * done, from the lead times of similar finished issues in the repository log.
 *
 * Pure: no file access, no clock, no tracker. The caller passes the log entries and "now". Two layers:
 * `buildDurationModel` reads the log once (the orchestrator caches it per log revision), `forecastDurations` turns the
 * model and the open issues into per-issue times and the total with a slot simulation, cheaply on every call.
 *
 * Not to be confused with the budget forecast (src/budget/forecast.ts), which predicts token limits.
 */
import type { HistoryEntry } from './history.ts';

/** Finished issues older than this many days are no comparison issues. */
export const DURATION_WINDOW_DAYS = 90;
/** A tier of the fallback chain applies from this many comparison values on. */
export const DURATION_MIN_ISSUES = 5;

const DAY_MS = 86_400_000;

/** Fallback chain: same complexity and type, same complexity, all finished issues. */
export type DurationTier = 'complexity_type' | 'complexity' | 'all';

/** Why an issue has no time. */
export type DurationReason =
  | 'insufficient_data'
  | 'paused'
  | 'model_hold'
  | 'dispatch_paused'
  | 'waiting_for_sub_issues'
  | 'not_dispatchable'
  | 'blocker_without_forecast'
  | 'blocker_cycle';

/** A finished issue Symphony handed off (merge or human review) inside the window. */
export interface ComparisonIssue {
  issue: string;
  complexity: string | null;
  type: string | null;
  handoffAt: number;
  /** Active time (waits for humans removed) from the first run_started to the handoff. */
  totalMs: number;
  /** Active time from the first entry into a column (normalized name) to the handoff. */
  stateMs: Map<string, number>;
}

/** What the log says about one issue: first start, column entries and waits for humans. */
export interface IssueTimeline {
  firstStartAt: number | null;
  entries: Map<string, number>;
  waits: Array<[number, number]>;
  openWait: number | null;
  handoffAt: number | null;
  complexity: string | null;
  type: string | null;
}

export interface DurationModel {
  /** The `now` the window was computed for. */
  builtAt: number;
  comparisons: ComparisonIssue[];
  timelines: Map<string, IssueTimeline>;
}

export interface DurationModelOptions {
  now: Date;
  activeStates: readonly string[];
  blockedStates: readonly string[];
  windowDays?: number;
  minIssues?: number;
}

const norm = (state: string) => state.trim().toLowerCase();

function emptyTimeline(): IssueTimeline {
  return { firstStartAt: null, entries: new Map(), waits: [], openWait: null, handoffAt: null, complexity: null, type: null };
}

function openWait(line: IssueTimeline, at: number): void {
  if (line.openWait === null) line.openWait = at;
}

function closeWait(line: IssueTimeline, at: number): void {
  if (line.openWait === null) return;
  if (at > line.openWait) line.waits.push([line.openWait, at]);
  line.openWait = null;
}

function enter(line: IssueTimeline, state: string, at: number): void {
  const key = norm(state);
  if (key !== '' && !line.entries.has(key)) line.entries.set(key, at);
}

/** Wall time from `from` to `to` minus the waits for humans (an open wait runs until `to`). */
export function activeMs(line: IssueTimeline, from: number, to: number): number {
  if (to <= from) return 0;
  let waited = 0;
  const waits = line.openWait === null ? line.waits : [...line.waits, [line.openWait, to] as [number, number]];
  for (const [start, end] of waits) {
    const overlap = Math.min(end, to) - Math.max(start, from);
    if (overlap > 0) waited += overlap;
  }
  return Math.max(0, to - from - waited);
}

/**
 * Reads the timelines of all issues and the comparison issues of the last `windowDays` days. Handoff = the last
 * result that left the active columns for a non-blocked column (e.g. In review, Done) or an auto_merge/merge_retried
 * outside the active columns, with no run_started after it. Waits for humans (Blocked, In review, pauses) are removed.
 */
export function buildDurationModel(entries: readonly HistoryEntry[], options: DurationModelOptions): DurationModel {
  const now = options.now.getTime();
  const windowMs = (options.windowDays ?? DURATION_WINDOW_DAYS) * DAY_MS;
  const active = new Set(options.activeStates.map(norm));
  const blocked = new Set(options.blockedStates.map(norm));
  const isActive = (state: string | undefined) => state !== undefined && active.has(norm(state));
  const isBlocked = (state: string | undefined) => state !== undefined && blocked.has(norm(state));
  const timelines = new Map<string, IssueTimeline>();
  const sorted = [...entries].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));

  /** A column the issue was moved to by a result (or a recorded move like it). */
  const target = (line: IssueTimeline, to: string | undefined, at: number, waitOnly: boolean) => {
    if (to === undefined || to === '') return;
    if (isActive(to)) enter(line, to, at);
    else if (isBlocked(to) || waitOnly) openWait(line, at);
    else {
      line.handoffAt = at;
      openWait(line, at);
    }
  };

  for (const entry of sorted) {
    const issue = entry.fields.issue;
    if (issue === undefined || issue === '') continue;
    const at = Date.parse(entry.ts);
    if (!Number.isFinite(at)) continue;
    let line = timelines.get(issue);
    const fields = entry.fields;
    switch (entry.event) {
      case 'run_started':
        line ??= emptyTimeline();
        line.firstStartAt ??= at;
        closeWait(line, at);
        line.handoffAt = null;
        if (fields.state !== undefined) enter(line, fields.state, at);
        break;
      case 'stage_result': {
        line ??= emptyTimeline();
        if (fields.complexity !== undefined && fields.complexity !== '') line.complexity = fields.complexity.toUpperCase();
        if (fields.type !== undefined && fields.type !== '') line.type = fields.type.toLowerCase();
        const verdict = fields.verdict ?? '';
        target(line, fields.target, at, verdict === 'blocked' || verdict === 'needs_info');
        break;
      }
      case 'stage_skipped':
      case 'transition_recovered':
        if (line === undefined) continue;
        target(line, fields.to, at, false);
        break;
      case 'missing_result':
        if (line === undefined) continue;
        target(line, fields.to, at, true);
        break;
      case 'issue_paused':
        if (line === undefined) continue;
        openWait(line, at);
        break;
      case 'issue_resumed':
        if (line === undefined) continue;
        closeWait(line, at);
        break;
      case 'merge_retried':
      case 'auto_merge':
        if (line === undefined) continue;
        // The wait since the handoff was a wait for checks or the merge itself: it counts.
        line.openWait = null;
        if (isActive(fields.status)) {
          line.handoffAt = null;
          enter(line, fields.status as string, at);
        } else if (isBlocked(fields.status)) {
          // A failed merge sent the issue to a blocked column (auto_merge.on_conflict/on_checks_failed): no handoff.
          line.handoffAt = null;
          openWait(line, at);
        } else {
          line.handoffAt = at;
          openWait(line, at);
        }
        break;
      default:
        continue;
    }
    timelines.set(issue, line);
  }

  const comparisons: ComparisonIssue[] = [];
  for (const [issue, line] of timelines) {
    const { firstStartAt, handoffAt } = line;
    if (firstStartAt === null || handoffAt === null || handoffAt < now - windowMs || handoffAt > now) continue;
    const stateMs = new Map<string, number>();
    for (const [state, at] of line.entries) if (at <= handoffAt) stateMs.set(state, activeMs(line, at, handoffAt));
    comparisons.push({ issue, complexity: line.complexity, type: line.type, handoffAt, totalMs: activeMs(line, firstStartAt, handoffAt), stateMs });
  }
  return { builtAt: now, comparisons, timelines };
}

/** Quantile of ascending values with linear interpolation: position (n-1)·q. */
export function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = (sorted.length - 1) * q;
  const lower = Math.floor(pos);
  const a = sorted[lower] as number;
  const b = sorted[Math.min(lower + 1, sorted.length - 1)] as number;
  return a + (pos - lower) * (b - a);
}

export interface DurationEstimate {
  tier: DurationTier;
  /** Comparison values in the tier. */
  issues: number;
  complexity: string | null;
  type: string | null;
  /** Column the values count from; null = from the first start (issue not started yet). */
  fromState: string | null;
  usualMs: number;
  p25Ms: number;
  p75Ms: number;
  /** Own active time in the column so far; 0 when not started. */
  elapsedMs: number;
  remainingMs: number;
  overdue: boolean;
}

export interface DurationIssueRef {
  identifier: string;
  state: string;
  complexity: string | null;
  type: string | null;
}

/** Usual duration of the issue from its current column (or from the start), with the fallback chain. */
export function estimateDuration(
  model: DurationModel,
  issue: DurationIssueRef,
  now: Date,
  minIssues = DURATION_MIN_ISSUES,
): DurationEstimate | { reason: 'insufficient_data' } {
  const line = model.timelines.get(issue.identifier);
  const started = line !== undefined && line.firstStartAt !== null;
  const state = norm(issue.state);
  const complexity = issue.complexity === null ? null : issue.complexity.toUpperCase();
  const type = issue.type === null ? null : issue.type.toLowerCase();
  const sample = (c: ComparisonIssue) => (started ? c.stateMs.get(state) : c.totalMs);
  const tiers: Array<{ tier: DurationTier; match: (c: ComparisonIssue) => boolean; complexity: string | null; type: string | null }> = [];
  if (complexity !== null && type !== null) tiers.push({ tier: 'complexity_type', match: (c) => c.complexity === complexity && c.type === type, complexity, type });
  if (complexity !== null) tiers.push({ tier: 'complexity', match: (c) => c.complexity === complexity, complexity, type: null });
  tiers.push({ tier: 'all', match: () => true, complexity: null, type: null });
  for (const tier of tiers) {
    const values = model.comparisons
      .filter(tier.match)
      .map(sample)
      .filter((value): value is number => value !== undefined)
      .sort((a, b) => a - b);
    if (values.length < minIssues) continue;
    const usualMs = quantile(values, 0.5);
    const entered = started ? line.entries.get(state) : undefined;
    const elapsedMs = entered === undefined ? 0 : activeMs(line as IssueTimeline, entered, now.getTime());
    return {
      tier: tier.tier,
      issues: values.length,
      complexity: tier.complexity,
      type: tier.type,
      fromState: started ? issue.state : null,
      usualMs,
      p25Ms: quantile(values, 0.25),
      p75Ms: quantile(values, 0.75),
      elapsedMs,
      remainingMs: Math.max(0, usualMs - elapsedMs),
      overdue: elapsedMs > 0 && elapsedMs >= usualMs,
    };
  }
  return { reason: 'insufficient_data' };
}

/** An issue the forecast covers: running, queued, retrying, paused or held by blockers. */
export interface OpenIssue {
  identifier: string;
  state: string;
  status: 'running' | 'queued' | 'retrying' | 'paused' | 'blocked';
  /** A running session that counts against the slots (not one started in an extra slot). */
  holdsSlot: boolean;
  complexity: string | null;
  type: string | null;
  /** Why the issue gets no time whatever the data says (pause, model hold, …); null otherwise. */
  hold: DurationReason | null;
  /** Earliest start (a retry's due time); null = now. */
  notBefore: Date | null;
  /** Identifiers of open blockers; the issue starts after they end. */
  blockers: string[];
}

export interface IssueDurationForecast {
  identifier: string;
  /** Simulated start; null for running issues and issues without a time. */
  startAt: number | null;
  endAt: number | null;
  remainingMs: number | null;
  overdue: boolean;
  estimate: DurationEstimate | null;
  reason: DurationReason | null;
}

export interface TotalDurationForecast {
  generatedAt: number;
  /** The latest end of all issues with a time; null without any. */
  endAt: number | null;
  issues: number;
  overdue: number;
  without: Partial<Record<DurationReason, number>>;
}

/**
 * Start and end per open issue. Running issues hold their slot until now + remaining (an overdue one, or one without
 * an estimate, frees it now). The others are placed in input order (the dispatch order) as soon as their blockers have
 * an end: start = max(now, notBefore, blocker ends, a free slot). Blockers that are not open or have no time give
 * `blocker_without_forecast`; what is left when a pass makes no progress is a cycle.
 */
export function simulateDurations(
  input: { now: Date; slots: number; issues: readonly OpenIssue[] },
  estimates: ReadonlyMap<string, DurationEstimate | { reason: DurationReason }>,
): Map<string, IssueDurationForecast> {
  const now = input.now.getTime();
  const out = new Map<string, IssueDurationForecast>();
  const byId = new Map<string, OpenIssue>();
  for (const issue of input.issues) if (!byId.has(issue.identifier)) byId.set(issue.identifier, issue);
  const estimateOf = (id: string): DurationEstimate | null => {
    const value = estimates.get(id);
    return value === undefined || 'reason' in value ? null : value;
  };
  const noTime = (issue: OpenIssue, reason: DurationReason) =>
    out.set(issue.identifier, { identifier: issue.identifier, startAt: null, endAt: null, remainingMs: null, overdue: false, estimate: estimateOf(issue.identifier), reason });

  const pool: number[] = [];
  /** End per issue that has one; an overdue running issue ends "now". */
  const ends = new Map<string, number>();
  const waiting: OpenIssue[] = [];
  for (const issue of byId.values()) {
    const estimate = estimateOf(issue.identifier);
    if (issue.status === 'running') {
      if (estimate === null) {
        noTime(issue, 'insufficient_data');
        if (issue.holdsSlot) pool.push(now);
        continue;
      }
      const endAt = estimate.overdue ? null : now + estimate.remainingMs;
      out.set(issue.identifier, {
        identifier: issue.identifier,
        startAt: null,
        endAt,
        remainingMs: estimate.overdue ? 0 : estimate.remainingMs,
        overdue: estimate.overdue,
        estimate,
        reason: null,
      });
      ends.set(issue.identifier, endAt ?? now);
      if (issue.holdsSlot) pool.push(endAt ?? now);
      continue;
    }
    if (issue.hold !== null) noTime(issue, issue.hold);
    else if (estimate === null) noTime(issue, 'insufficient_data');
    else waiting.push(issue);
  }
  while (pool.length < Math.max(1, input.slots)) pool.push(now);

  let pending = waiting;
  while (pending.length > 0) {
    const next: OpenIssue[] = [];
    let progress = false;
    for (const issue of pending) {
      const dead = issue.blockers.some((id) => {
        if (id === issue.identifier) return false;
        const blocker = byId.get(id);
        const result = out.get(id);
        return blocker === undefined || (result !== undefined && !ends.has(id));
      });
      if (dead) {
        noTime(issue, 'blocker_without_forecast');
        progress = true;
        continue;
      }
      if (!issue.blockers.every((id) => ends.has(id))) {
        next.push(issue);
        continue;
      }
      const estimate = estimateOf(issue.identifier) as DurationEstimate;
      let earliest = Math.max(now, issue.notBefore?.getTime() ?? now);
      for (const id of issue.blockers) earliest = Math.max(earliest, ends.get(id) as number);
      // The slot that frees up last before the start, else the one that frees up first.
      let slot = -1;
      for (let i = 0; i < pool.length; i++) {
        const free = pool[i] as number;
        if (free <= earliest && (slot === -1 || free > (pool[slot] as number))) slot = i;
      }
      if (slot === -1) for (let i = 0; i < pool.length; i++) if (slot === -1 || (pool[i] as number) < (pool[slot] as number)) slot = i;
      const startAt = Math.max(earliest, pool[slot] as number);
      const endAt = startAt + estimate.remainingMs;
      pool[slot] = endAt;
      ends.set(issue.identifier, endAt);
      out.set(issue.identifier, { identifier: issue.identifier, startAt, endAt, remainingMs: endAt - now, overdue: false, estimate, reason: null });
      progress = true;
    }
    if (!progress) {
      for (const issue of next) noTime(issue, 'blocker_cycle');
      break;
    }
    pending = next;
  }
  return out;
}

export interface DurationForecast {
  issues: Map<string, IssueDurationForecast>;
  total: TotalDurationForecast;
}

/** Estimates and simulation for the open issues, plus the total ("everything open done at about …"). */
export function forecastDurations(model: DurationModel, input: { now: Date; slots: number; issues: readonly OpenIssue[]; minIssues?: number }): DurationForecast {
  const estimates = new Map<string, DurationEstimate | { reason: DurationReason }>();
  for (const issue of input.issues) {
    if (!estimates.has(issue.identifier)) estimates.set(issue.identifier, estimateDuration(model, issue, input.now, input.minIssues));
  }
  const issues = simulateDurations(input, estimates);
  const without: Partial<Record<DurationReason, number>> = {};
  let endAt: number | null = null;
  let withTime = 0;
  let overdue = 0;
  for (const forecast of issues.values()) {
    if (forecast.overdue) overdue++;
    if (forecast.reason !== null) without[forecast.reason] = (without[forecast.reason] ?? 0) + 1;
    if (forecast.endAt !== null) {
      withTime++;
      endAt = endAt === null ? forecast.endAt : Math.max(endAt, forecast.endAt);
    }
  }
  return { issues, total: { generatedAt: input.now.getTime(), endAt, issues: withTime, overdue, without } };
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const seconds = (ms: number) => Math.round(ms / 1000);

/** `duration_forecast` of an issue row in GET /api/v1/state and GET /api/v1/<identifier>. */
export function issueForecastJson(forecast: IssueDurationForecast | undefined | null, now: Date) {
  if (forecast === undefined || forecast === null) return null;
  const estimate = forecast.estimate;
  return {
    eta: iso(forecast.endAt),
    start_at: iso(forecast.startAt),
    remaining_seconds: forecast.overdue ? 0 : forecast.endAt === null ? null : Math.max(0, seconds(forecast.endAt - now.getTime())),
    overdue: forecast.overdue,
    usual_seconds: estimate === null ? null : seconds(estimate.usualMs),
    range: estimate === null ? null : { p25_seconds: seconds(estimate.p25Ms), p75_seconds: seconds(estimate.p75Ms) },
    basis:
      estimate === null
        ? null
        : { tier: estimate.tier, issues: estimate.issues, complexity: estimate.complexity, type: estimate.type, from_state: estimate.fromState },
    reason: forecast.reason,
  };
}

export type IssueForecastJson = ReturnType<typeof issueForecastJson>;

/** `duration_forecast` at the top of GET /api/v1/state. */
export function totalForecastJson(total: TotalDurationForecast) {
  return {
    generated_at: new Date(total.generatedAt).toISOString(),
    eta: iso(total.endAt),
    remaining_seconds: total.endAt === null ? null : Math.max(0, seconds(total.endAt - total.generatedAt)),
    issues: total.issues,
    overdue: total.overdue,
    without: { ...total.without },
  };
}

/** The hold a dispatch plan reason code means for the forecast; null = the issue can be placed. */
export function planCodeHold(code: string): DurationReason | null {
  switch (code) {
    case 'paused':
    case 'repository_hold':
      return 'paused';
    case 'model_hold':
      return 'model_hold';
    case 'session_limit':
      return 'dispatch_paused';
    case 'waiting_for_sub_issues':
      return 'waiting_for_sub_issues';
    case 'missing_label':
      return 'not_dispatchable';
    default:
      return null;
  }
}
