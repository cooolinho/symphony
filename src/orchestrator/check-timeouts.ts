// Counts how often in a row the entry check of an issue timed out on the same commit (#706). A check that timed out twice
// on one HEAD will time out a third time: the orchestrator then pauses the issue and tells the operator instead of
// spending another hour of check runtime. Pure functions; the orchestrator keeps the state and the guard feeds it.
import type { CheckLoad, CheckRecord } from './guard.ts';

/** Timeouts in a row on the same commit that pause the issue. */
export const CHECK_TIMEOUT_LIMIT = 2;
/** How long after Symphony's own label and comment a board change is taken for their echo and does not lift the pause. */
export const CHECK_TIMEOUT_SETTLE_MS = 30_000;
/** The refresh that closes this window, so that it does not last until a later poll. */
export const CHECK_TIMEOUT_SETTLE_TICK_MS = CHECK_TIMEOUT_SETTLE_MS + 50;
/** How often a paused issue's HEAD (workspace and pull request) is looked up. */
export const CHECK_TIMEOUT_HEAD_POLL_MS = 60_000;
/** Commits remembered per count: the HEAD of the first timeout plus the merge commits of `checks.integrate_base`. */
export const CHECK_TIMEOUT_MAX_HEADS = 20;

/** One timed-out run of an entry check. */
export interface CheckTimeoutAttempt {
  /** Column the agent wanted to move the issue to. */
  target: string;
  /** The check's name; null for a plain script. */
  name: string | null;
  role: string;
  sha: string | null;
  durationMs: number;
  /** The step the timeout aborted, with its runtime; null when the check printed no steps. */
  step: string | null;
  load: CheckLoad | null;
  /** Most entry checks that ran at the same time in this Symphony instance, this one included. */
  parallel: number;
  at: Date;
}

/** The count of one issue: consecutive timeouts on the same commit in the same column. */
export interface CheckTimeoutState {
  /** Normalized column the issue was in. */
  column: string;
  /** Commits that count as the same HEAD; empty when none was known. */
  heads: string[];
  attempts: CheckTimeoutAttempt[];
  /** HEAD of the pull request when the first counted check started; null or absent when unknown. */
  remoteHead?: string | null;
}

/** What the guard and the turn loop ask and tell the count of their issue. */
export interface CheckTimeoutHooks {
  /** The checks of a gate start now. */
  started(): void;
  /** The workspace HEAD; null outside git. */
  head(): Promise<string | null>;
  /** True when the check already timed out {@link CHECK_TIMEOUT_LIMIT} times on this HEAD and must not run again. */
  blocked(head: string | null): boolean;
  /** `checks.integrate_base` made this merge commit: it counts as the same HEAD. */
  integrated(sha: string): void;
  /** Counts a timeout; true when it reached the limit. */
  timedOut(check: CheckRecord, head: string | null): boolean;
  /** The whole gate passed. */
  passed(): void;
  /** True when the limit is reached: the session ends without another turn. */
  reached(): boolean;
}

/** `29m12s` / `45s`. */
export function formatSeconds(ms: number): string {
  const total = Math.round(ms / 1000);
  return total >= 60 ? `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s` : `${total}s`;
}

/** True unless `head` is known to be another commit than the counted ones. */
export function sameStand(state: Pick<CheckTimeoutState, 'heads'>, head: string | null): boolean {
  return head === null || state.heads.length === 0 || state.heads.includes(head);
}

/** The step a timeout aborted: the last one that did not end `ok`, else the last one; null without steps. */
export function abortedStep(check: Pick<CheckRecord, 'steps'>): string | null {
  const steps = check.steps ?? [];
  const step = steps.findLast((entry) => entry.result !== 'ok') ?? steps.at(-1);
  return step === undefined ? null : `${step.name} (${formatSeconds(step.duration_s * 1000)}, ${step.result})`;
}

export function attemptOf(check: CheckRecord, parallel: number): CheckTimeoutAttempt {
  return {
    target: check.target,
    name: check.name,
    role: check.role,
    sha: check.sha,
    durationMs: check.durationMs,
    step: abortedStep(check),
    load: check.load ?? null,
    parallel,
    at: check.finishedAt,
  };
}

/** Text from check output or the workflow inside a table cell or a sentence: one line, no table or mention syntax. */
function cell(text: string): string {
  const plain = text.replace(/\s+/g, ' ').replaceAll('`', "'").replaceAll('|', '/').trim();
  return plain === '' ? 'unknown' : `\`${plain}\``;
}

function loadText(load: CheckLoad | null): string {
  if (load === null) return 'unknown';
  const value = (number: number | null) => (number === null ? 'unknown' : String(number));
  return `${value(load['1m'])} / ${value(load['5m'])} / ${value(load['15m'])} (${value(load.cpus)} CPUs)`;
}

/** The one comment an issue gets when it is paused; missing values read `unknown`. */
export function renderCheckTimeoutComment(params: {
  /** GitHub login or `org/team` without `@`; null = nobody is mentioned. */
  mention: string | null;
  /** The issue's column. */
  column: string | null;
  attempts: readonly CheckTimeoutAttempt[];
  head: string | null;
}): string {
  const last = params.attempts.at(-1);
  const check = last === undefined ? 'unknown' : last.name === null ? 'the check script (no name)' : cell(last.name);
  const intro = `the entry check timed out twice in a row on the same commit. Symphony does not run it a third time and paused this issue.`;
  return [
    '**Symphony: paused, the entry check keeps timing out**',
    '',
    params.mention === null ? `${intro.charAt(0).toUpperCase()}${intro.slice(1)}` : `@${params.mention}: ${intro}`,
    '',
    `- Column: ${params.column === null ? 'unknown' : cell(params.column)}, move to ${last === undefined ? 'unknown' : cell(last.target)}`,
    `- Check: ${check}`,
    `- Commit: ${params.head === null ? 'unknown' : `\`${params.head}\``}`,
    '',
    '| Attempt | Ended | Duration | Aborted step | Host load 1/5/15 min | Entry checks at the same time |',
    '| --- | --- | --- | --- | --- | --- |',
    ...params.attempts.map(
      (attempt, index) =>
        `| ${index + 1} | ${attempt.at.toISOString()} | ${formatSeconds(attempt.durationMs)} | ` +
        `${attempt.step === null ? 'unknown' : cell(attempt.step)} | ${loadText(attempt.load)} | ${attempt.parallel} |`,
    ),
    '',
    'This is a runtime limit, not a finding about the change. If the check needs more time, raise `checks.timeout_ms` ' +
      'first; if the host was overloaded, wait until it is quieter.',
    '',
    '**To resume:** press *Resume* for this issue on the Symphony dashboard, change the issue on the board (for example ' +
      'move it to another column), or push a new commit to its pull request. The count then starts again at 1.',
  ].join('\n');
}

export interface CheckTimeoutsJson {
  column: string;
  heads: string[];
  remote_head?: string;
  attempts: Array<{
    target: string;
    name: string | null;
    role: string;
    sha: string | null;
    duration_ms: number;
    step: string | null;
    load: CheckLoad | null;
    parallel: number;
    at: string;
  }>;
}

export function checkTimeoutsJson(state: CheckTimeoutState): CheckTimeoutsJson {
  return {
    column: state.column,
    heads: [...state.heads],
    ...(typeof state.remoteHead === 'string' ? { remote_head: state.remoteHead } : {}),
    attempts: state.attempts.map((attempt) => ({
      target: attempt.target,
      name: attempt.name,
      role: attempt.role,
      sha: attempt.sha,
      duration_ms: attempt.durationMs,
      step: attempt.step,
      load: attempt.load,
      parallel: attempt.parallel,
      at: attempt.at.toISOString(),
    })),
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const finite = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

function attemptFrom(value: unknown): CheckTimeoutAttempt | null {
  if (!isObject(value) || typeof value.target !== 'string' || typeof value.at !== 'string') return null;
  const at = new Date(value.at);
  const durationMs = finite(value.duration_ms);
  if (Number.isNaN(at.getTime()) || durationMs === null) return null;
  const load = isObject(value.load)
    ? { '1m': finite(value.load['1m']), '5m': finite(value.load['5m']), '15m': finite(value.load['15m']), cpus: finite(value.load.cpus) }
    : null;
  return {
    target: value.target,
    name: textOrNull(value.name),
    role: textOrNull(value.role) ?? '',
    sha: textOrNull(value.sha),
    durationMs,
    step: textOrNull(value.step),
    load,
    parallel: finite(value.parallel) ?? 1,
    at,
  };
}

/** Reads a persisted count; null when it is not one (the count then starts again). */
export function checkTimeoutsOf(value: unknown): CheckTimeoutState | null {
  if (!isObject(value) || typeof value.column !== 'string' || !Array.isArray(value.attempts)) return null;
  const heads: unknown[] = Array.isArray(value.heads) ? value.heads : [];
  const attempts = value.attempts.map(attemptFrom);
  if (attempts.length === 0 || attempts.some((attempt) => attempt === null)) return null;
  return {
    column: value.column,
    heads: heads.filter((head): head is string => typeof head === 'string' && head !== '').slice(-CHECK_TIMEOUT_MAX_HEADS),
    attempts: attempts.filter((attempt) => attempt !== null),
    ...(typeof value.remote_head === 'string' ? { remoteHead: value.remote_head } : {}),
  };
}
