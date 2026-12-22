import { sleep } from '../../util/async.ts';
import { anyCheckPassed, compileIgnoreGlobs, describeChecks, evaluateRollup } from './checks.ts';
import type { GithubGraphqlClient } from './client.ts';
import { assertNoGraphqlErrors } from './client.ts';
import { MERGE_PULL_REQUEST_MUTATION, RELEASE_PULL_REQUEST_QUERY } from './queries.ts';
import type { ReleaseSettings } from './settings.ts';

/**
 * Waiting for a pull request's checks and merging it, shared by `publish_release` (`release.ts`) and `publish_staging`
 * (`staging.ts`). Both run in one tool call with a deadline: what is not decided by then ends as `pending`, and the next
 * call continues.
 */

export type Json = Record<string, unknown>;

/** A push between the read and the merge: the next read sees the new head and its checks. */
const HEAD_MOVED = /head branch was modified|head ref.*(?:changed|modified)|expected head oid/i;
/** GitHub needs a moment to register the checks of a new pull request; without any by then, none will come. */
export const CHECKS_GRACE_MS = 120_000;

export function obj(value: unknown): Json | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

export function nodes(connection: unknown): Json[] {
  const list = obj(connection)?.nodes;
  return Array.isArray(list) ? (list.map(obj).filter((n) => n !== null) as Json[]) : [];
}

export function labelNames(connection: unknown): string[] {
  return nodes(obj(connection)?.labels).map((label) => String(label.name ?? '').trim().toLowerCase());
}

export function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Thrown inside a flow to end the call with a result. */
export class Stop extends Error {
  readonly status: 'pending' | 'failed';
  readonly reason: string;

  constructor(status: 'pending' | 'failed', reason: string) {
    super(reason);
    this.status = status;
    this.reason = reason;
  }
}

export interface GateOptions {
  client: GithubGraphqlClient;
  /** `owner/name`. */
  repository: string;
  settings: Pick<ReleaseSettings, 'method' | 'waitMs' | 'pollMs' | 'ignore'>;
  /**
   * At least one check must have run and passed. Without one (no checks, or all skipped) the pull request waits for
   * `CHECKS_GRACE_MS` after it was opened, then fails. False takes that as green (a repository without CI).
   */
  requireChecks?: boolean;
  /** What to do about a conflict, appended to the reason. */
  conflictHint?: string;
  /** Injected for tests. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
}

export interface PullRequestGate {
  read(number: number): Promise<Json | null>;
  /** Waits (until the call's deadline) for the checks of pull request `number`; returns it open and green, or merged. */
  waitUntilGreen(number: number): Promise<Json>;
  /** Waits for the checks, then merges; returns the pull request merged. */
  /** `body` replaces the commit message body GitHub would write (left out: GitHub's default). */
  mergeWhenGreen(number: number, headline: string, body?: string): Promise<Json>;
  /** One poll interval, or what is left until the deadline; stops with `pending` and `reason` when nothing is left. */
  pause(reason: string): Promise<void>;
}

/** The deadline starts here: create one gate per tool call. */
export function pullRequestGate(options: GateOptions): PullRequestGate {
  const { client, repository, settings } = options;
  const wait = options.sleep ?? ((ms: number) => sleep(ms));
  const now = options.now ?? Date.now;
  const deadline = now() + settings.waitMs;
  const ignore = compileIgnoreGlobs(settings.ignore);
  const [owner, name] = repository.split('/');

  async function read(number: number): Promise<Json | null> {
    const response = await client.request<Json>(RELEASE_PULL_REQUEST_QUERY, { owner, name, number });
    assertNoGraphqlErrors(response.errors, (error) => error.type === 'NOT_FOUND');
    return obj(obj(obj(response.data)?.repository)?.pullRequest);
  }

  async function pause(reason: string): Promise<void> {
    const left = deadline - now();
    if (left <= 0) throw new Stop('pending', reason);
    await wait(Math.min(settings.pollMs, left));
  }

  /** The open pull request once nothing speaks against it, the merged one, or the reason to wait. */
  function judge(number: number, pr: Json | null): Json | string {
    if (pr === null) throw new Stop('failed', `pull request #${number} does not exist`);
    if (pr.merged === true) return pr;
    if (pr.state !== 'OPEN') throw new Stop('failed', `pull request #${number} is closed without being merged`);
    if (pr.mergeable === 'CONFLICTING') {
      throw new Stop('failed', `pull request #${number} has conflicts with \`${String(pr.baseRefName)}\`${options.conflictHint !== undefined ? `; ${options.conflictHint}` : ''}`);
    }
    const checks = evaluateRollup(pr.commits, repository, ignore);
    if (checks.state === 'failure') throw new Stop('failed', `the checks of pull request #${number} failed: ${describeChecks(checks.failing)}`);
    if (checks.state === 'pending') return `the checks of pull request #${number} are still running (${describeChecks(checks.pending)})`;
    if (options.requireChecks === true && !anyCheckPassed(pr.commits, repository, ignore)) {
      const opened = Date.parse(String(pr.createdAt ?? ''));
      if (Number.isNaN(opened) || now() - opened >= CHECKS_GRACE_MS) {
        throw new Stop('failed', `no check ran for pull request #${number} (none there, or all skipped); the repository needs a CI that really tests pull requests into \`${String(pr.baseRefName)}\``);
      }
      return `no check has run yet for pull request #${number}`;
    }
    if (pr.mergeable === 'UNKNOWN') return `GitHub has not computed yet whether pull request #${number} can be merged`;
    return pr;
  }

  async function waitUntilGreen(number: number): Promise<Json> {
    for (;;) {
      const verdict = judge(number, await read(number));
      if (typeof verdict !== 'string') return verdict;
      await pause(verdict);
    }
  }

  async function mergeWhenGreen(number: number, headline: string, body?: string): Promise<Json> {
    for (;;) {
      const pr = await waitUntilGreen(number);
      if (pr.merged === true) return pr;
      const result = await client.request<Json>(MERGE_PULL_REQUEST_MUTATION, {
        pullRequestId: pr.id,
        expectedHeadOid: pr.headRefOid,
        method: settings.method,
        headline,
        ...(body !== undefined ? { body } : {}),
      });
      if (result.errors.length === 0) {
        const after = await read(number);
        if (after?.merged === true) return after;
        await pause(`pull request #${number} is not shown as merged yet`);
      } else {
        const message = result.errors.map((e) => e.message).join('; ');
        if (!HEAD_MOVED.test(message)) throw new Stop('failed', `GitHub refused to merge pull request #${number}: ${message}`);
        await pause(`the head of pull request #${number} changed while merging`);
      }
    }
  }

  return { read, waitUntilGreen, mergeWhenGreen, pause };
}
