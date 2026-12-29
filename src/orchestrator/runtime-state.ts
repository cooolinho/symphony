import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../log.ts';
import { errorMessage } from '../util/errors.ts';
import { configuredRepositories } from '../tracker/github-project/settings.ts';
import type { TrackerConfig } from '../workflow/config.ts';
import {
  adoptRepositoryOverrides,
  NO_REPOSITORY_OVERRIDES,
  repositoryOrderOf,
  repositoryOverridesOf,
  repositoryOverridesStored,
  type RepositoryOverrides,
} from './repository-order.ts';
import { checkTimeoutsJson, checkTimeoutsOf, type CheckTimeoutsJson, type CheckTimeoutState } from './check-timeouts.ts';
import { limitOverrideJson, limitOverrideOf, NO_LIMIT_OVERRIDE, type AgentLimitOverride } from './limits.ts';

/** No session of `model` starts until `until`: the model hit its own usage limit. */
export interface ModelHold {
  /** Model family (`fable`, `opus`, `sonnet`, `haiku`). */
  model: string;
  /** `limit`: set by a model-scoped usage limit. */
  source: 'limit';
  since: Date;
  until: Date;
  /** The original Claude message. */
  text: string;
  /** The issue whose session hit the limit. */
  issueIdentifier: string | null;
  /** Repository of that issue, for the history log (`owner/name`, or `unknown`). */
  repo: string;
}

/** No session of `model` starts until the operator releases it (dashboard Pause on a model); no end of its own. */
export interface OperatorHold {
  model: string;
  since: Date;
}

/** Why a stored issue is paused; a budget pause is not stored (it is found again from the usage). */
export type PersistedPauseSource = 'operator' | 'continuations' | 'check_timeout';

/**
 * A paused issue. `operator`: it does not start until Resume, a terminal state or leaving the board. `continuations`
 * and `check_timeout`: also a change on the board lifts the pause (#706).
 */
export interface PersistedPause {
  issueId: string;
  identifier: string;
  url: string | null;
  since: Date;
  source: PersistedPauseSource;
  title: string | null;
  /** Column of the issue when it was paused; null when unknown. */
  state: string | null;
  /** `updated_at` the pause compares with; null while Symphony's own label and comment may still change it. */
  updatedAtMs: number | null;
  continuations: number;
  attempt: number | null;
  /** HEAD of the pull request at the pause; null when unknown. */
  remoteHead: string | null;
  /** The comment of a `check_timeout` pause was posted. */
  notified: boolean;
  /** When it was posted; null when it was not. */
  notifiedAt: Date | null;
}

/** Counters of an issue that is not finished: they survive a restart so that the limits still hold (#706). */
export interface IssueCounters {
  issueId: string;
  identifier: string;
  continuations: number;
  checkTimeouts: CheckTimeoutState | null;
}

/** Scheduling state that survives a restart. */
export interface RuntimeState {
  modelHolds: ModelHold[];
  operatorHolds: OperatorHold[];
  pausedIssues: PersistedPause[];
  issueCounters: IssueCounters[];
  /** Agent slots set on the dashboard; they take precedence over `WORKFLOW.md`. */
  settings: AgentLimitOverride;
  /**
   * Repository list set on the dashboard (#690): deviations from `GITHUB_REPOSITORY` (added, removed, paused, order).
   * Kept as stored even when they do not apply (an empty `.env` list ignores them).
   */
  repositories: RepositoryOverrides;
}

interface ModelHoldJson {
  model: string;
  source: 'limit';
  since: string;
  until: string;
  text: string;
  issue_identifier: string | null;
  repo: string;
}

/** Everything after `since` is optional: an older version writes operator pauses with the first four fields only. */
interface PausedIssueJson {
  issue_id: string;
  issue_identifier: string;
  issue_url: string | null;
  since: string;
  /** Missing = `operator`. */
  source?: PersistedPauseSource;
  title?: string | null;
  state?: string | null;
  updated_at?: string | null;
  continuations?: number;
  attempt?: number | null;
  remote_head?: string | null;
  notified?: boolean;
  notified_at?: string | null;
}

interface IssueCountersJson {
  issue_id: string;
  issue_identifier: string;
  continuations: number;
  check_timeouts?: CheckTimeoutsJson;
}

interface RuntimeStateJson {
  version: 1;
  model_holds: ModelHoldJson[];
  operator_holds?: Array<{ model: string; since: string }>;
  paused_issues?: PausedIssueJson[];
  /** Written only when not empty. */
  issue_counters?: IssueCountersJson[];
  settings?: {
    max_concurrent_agents: number | null;
    max_concurrent_agents_by_state: Record<string, number>;
    reserved_slots_by_role?: Record<string, number>;
  };
  /** Written only while the dashboard overrides the order of `GITHUB_REPOSITORY`. */
  repository_order?: string[];
  /** Repositories added on the dashboard (spelling kept); written only when not empty. */
  repositories_added?: string[];
  /** `.env` repositories removed on the dashboard (lowercased); written only when not empty. */
  repositories_removed?: string[];
  /** Repositories paused on the dashboard (lowercased); written only when not empty. */
  repositories_paused?: string[];
  /**
   * The `.env` list (lowercased) when the file was written, only while one of the four repository fields is written:
   * the overlap for the take-over after a change of `GITHUB_REPOSITORY`.
   */
  repositories_env?: string[];
}

const MAX_NAME_LENGTH = 100;

/**
 * The state file of this instance: `<logDir>/state/<repositories>.json`, named after the configured repositories
 * because several instances can share one log directory. Null without a log directory (state stays in memory).
 */
export function runtimeStateFile(logDir: string | null, tracker: Pick<TrackerConfig, 'kind' | 'provider'>, env: NodeJS.ProcessEnv): string | null {
  if (logDir === null) return null;
  return path.join(logDir, 'state', `${instanceName(tracker, env)}.json`);
}

function instanceName(tracker: Pick<TrackerConfig, 'kind' | 'provider'>, env: NodeJS.ProcessEnv): string {
  const repositories = [...new Set(configuredRepositories(tracker.provider.repositories, env).map((e) => e.toLowerCase()))].sort();
  const base = repositories.length > 0 ? repositories.join('+') : (tracker.kind ?? 'symphony');
  const name = base.replace(/\//g, '_').replace(/[^a-z0-9._+-]/gi, '_');
  if (name.length <= MAX_NAME_LENGTH) return name;
  return `${name.slice(0, MAX_NAME_LENGTH - 13)}-${createHash('sha256').update(base).digest('hex').slice(0, 12)}`;
}

/**
 * Reads and writes the runtime state file (atomic replace). Without a file everything stays in memory. A missing
 * or unreadable file is an empty state; disk errors are logged once and never fail the caller.
 */
export class RuntimeStateStore {
  readonly file: string | null;
  #logger: Logger;
  #failing = false;

  constructor(file: string | null, logger: Logger) {
    this.file = file;
    this.#logger = logger;
  }

  /** The stored state; holds that ended before `now` are dropped. */
  load(now: Date): RuntimeState {
    const empty: RuntimeState = { modelHolds: [], operatorHolds: [], pausedIssues: [], issueCounters: [], settings: NO_LIMIT_OVERRIDE, repositories: { ...NO_REPOSITORY_OVERRIDES } };
    if (this.file === null) return empty;
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#logger.warn('cannot read the runtime state; starting without it', { file: this.file, error: errorMessage(error) });
      }
      return empty;
    }
    let parsed: Partial<RuntimeStateJson>;
    try {
      parsed = JSON.parse(text) as Partial<RuntimeStateJson>;
    } catch (error) {
      this.#logger.warn('ignoring an unreadable runtime state', { file: this.file, error: errorMessage(error) });
      return empty;
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) {
      this.#logger.warn('ignoring a runtime state of an unknown version', { file: this.file });
      return empty;
    }
    const holds = Array.isArray(parsed.model_holds) ? parsed.model_holds.map(holdOf) : [];
    const operatorHolds = Array.isArray(parsed.operator_holds) ? parsed.operator_holds.map(operatorHoldOf) : [];
    const pausedIssues = Array.isArray(parsed.paused_issues) ? parsed.paused_issues.map(pauseOf) : [];
    const issueCounters = Array.isArray(parsed.issue_counters) ? parsed.issue_counters.map(countersOf) : [];
    return {
      modelHolds: holds.filter((hold): hold is ModelHold => hold !== null && hold.until.getTime() > now.getTime()),
      operatorHolds: operatorHolds.filter((hold): hold is OperatorHold => hold !== null),
      pausedIssues: pausedIssues.filter((pause): pause is PersistedPause => pause !== null),
      issueCounters: issueCounters.filter((counters): counters is IssueCounters => counters !== null),
      settings: limitOverrideOf(parsed.settings),
      repositories: repositoryOverridesOf(parsed),
    };
  }

  /**
   * The repository block of a neighbour state file, for the first start after `GITHUB_REPOSITORY` changed: the file is
   * named after the repositories, so a changed list starts a new one. Null when this instance's own file exists, there
   * is no file or the `.env` list is empty; else the repository block (added, removed, paused, order) of the other file
   * in the state folder whose `repositories_env` (old files: `repository_order`) names the most configured
   * repositories (ties: the newest file). Only the repository block moves over; holds, slots and pauses do not.
   */
  previousRepositoryOverrides(configured: readonly string[]): RepositoryOverrides | null {
    if (this.file === null || configured.length === 0 || fs.existsSync(this.file)) return null;
    const wanted = new Set(configured.map((name) => name.trim().toLowerCase()));
    const dir = path.dirname(this.file);
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.json') && path.join(dir, name) !== this.file);
    } catch {
      return null;
    }
    let best: { overrides: RepositoryOverrides; shared: number; mtime: number } | null = null;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RuntimeStateJson> | null;
        if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) continue;
        const overrides = repositoryOverridesOf(parsed);
        if (!repositoryOverridesStored(overrides)) continue;
        const env = repositoryOrderOf(parsed.repositories_env) ?? overrides.order ?? [];
        const shared = env.filter((entry) => wanted.has(entry)).length;
        if (shared === 0) continue;
        const mtime = fs.statSync(file).mtimeMs;
        if (best === null || shared > best.shared || (shared === best.shared && mtime > best.mtime)) best = { overrides, shared, mtime };
      } catch {
        // An unreadable neighbour is skipped.
      }
    }
    return best?.overrides ?? null;
  }

  /**
   * The repository overrides that apply at start (shared by the orchestrator, `--dry-run` and the watchdog): the stored
   * block when it holds anything (`adopted: false`, also for an empty `.env` list, which ignores it); for an empty
   * `.env` list nothing; else the cleaned block of the previous state file (`adoptRepositoryOverrides`,
   * `adopted: true`), or nothing.
   */
  repositoryOverrides(loaded: RepositoryOverrides, configured: readonly string[]): { overrides: RepositoryOverrides; adopted: boolean } {
    if (repositoryOverridesStored(loaded)) return { overrides: loaded, adopted: false };
    if (configured.length === 0) return { overrides: { ...NO_REPOSITORY_OVERRIDES }, adopted: false };
    const previous = this.previousRepositoryOverrides(configured);
    if (previous === null) return { overrides: { ...NO_REPOSITORY_OVERRIDES }, adopted: false };
    const overrides = adoptRepositoryOverrides(configured, previous);
    return { overrides, adopted: repositoryOverridesStored(overrides) };
  }

  /** Writes the state; `configured` is the `.env` list, stored as `repositories_env` beside a repository block. */
  save(state: RuntimeState, configured: readonly string[] = []): void {
    if (this.file === null) return;
    const json: RuntimeStateJson = {
      version: 1,
      model_holds: state.modelHolds.map((hold) => ({
        model: hold.model,
        source: hold.source,
        since: hold.since.toISOString(),
        until: hold.until.toISOString(),
        text: hold.text,
        issue_identifier: hold.issueIdentifier,
        repo: hold.repo,
      })),
      operator_holds: state.operatorHolds.map((hold) => ({ model: hold.model, since: hold.since.toISOString() })),
      paused_issues: state.pausedIssues.map(pauseJson),
      ...(state.issueCounters.length === 0 ? {} : { issue_counters: state.issueCounters.map(countersJson) }),
      settings: limitOverrideJson(state.settings),
      ...repositoryFields(state.repositories, configured),
    };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`);
      fs.renameSync(tmp, this.file);
      this.#failing = false;
    } catch (error) {
      if (!this.#failing) this.#logger.warn('cannot write the runtime state', { file: this.file, error: errorMessage(error) });
      this.#failing = true;
    }
  }
}

function repositoryFields(
  overrides: RepositoryOverrides,
  configured: readonly string[],
): Pick<RuntimeStateJson, 'repository_order' | 'repositories_added' | 'repositories_removed' | 'repositories_paused' | 'repositories_env'> {
  const fields = {
    ...(overrides.order === null ? {} : { repository_order: [...overrides.order] }),
    ...(overrides.added.length === 0 ? {} : { repositories_added: [...overrides.added] }),
    ...(overrides.removed.length === 0 ? {} : { repositories_removed: [...overrides.removed] }),
    ...(overrides.paused.length === 0 ? {} : { repositories_paused: [...overrides.paused] }),
  };
  if (Object.keys(fields).length === 0 || configured.length === 0) return fields;
  return { ...fields, repositories_env: [...new Set(configured.map((name) => name.trim().toLowerCase()))] };
}

function holdOf(value: unknown): ModelHold | null {
  if (value === null || typeof value !== 'object') return null;
  const hold = value as Partial<ModelHoldJson>;
  if (typeof hold.model !== 'string' || hold.model === '' || hold.source !== 'limit') return null;
  const since = new Date(typeof hold.since === 'string' ? hold.since : Number.NaN);
  const until = new Date(typeof hold.until === 'string' ? hold.until : Number.NaN);
  if (!Number.isFinite(since.getTime()) || !Number.isFinite(until.getTime())) return null;
  return {
    model: hold.model,
    source: 'limit',
    since,
    until,
    text: typeof hold.text === 'string' ? hold.text : '',
    issueIdentifier: typeof hold.issue_identifier === 'string' ? hold.issue_identifier : null,
    repo: typeof hold.repo === 'string' ? hold.repo : 'unknown',
  };
}

function dateOf(value: unknown): Date | null {
  const date = new Date(typeof value === 'string' ? value : Number.NaN);
  return Number.isFinite(date.getTime()) ? date : null;
}

function operatorHoldOf(value: unknown): OperatorHold | null {
  if (value === null || typeof value !== 'object') return null;
  const hold = value as { model?: unknown; since?: unknown };
  const since = dateOf(hold.since);
  if (typeof hold.model !== 'string' || hold.model === '' || since === null) return null;
  return { model: hold.model, since };
}

function pauseJson(pause: PersistedPause): PausedIssueJson {
  const base = { issue_id: pause.issueId, issue_identifier: pause.identifier, issue_url: pause.url, since: pause.since.toISOString() };
  if (pause.source === 'operator') return pause.continuations > 0 ? { ...base, continuations: pause.continuations } : base;
  return {
    ...base,
    source: pause.source,
    title: pause.title,
    state: pause.state,
    updated_at: pause.updatedAtMs === null ? null : new Date(pause.updatedAtMs).toISOString(),
    continuations: pause.continuations,
    attempt: pause.attempt,
    ...(pause.source === 'check_timeout' ? { remote_head: pause.remoteHead, notified: pause.notified, notified_at: pause.notifiedAt?.toISOString() ?? null } : {}),
  };
}

function countersJson(counters: IssueCounters): IssueCountersJson {
  return {
    issue_id: counters.issueId,
    issue_identifier: counters.identifier,
    continuations: counters.continuations,
    ...(counters.checkTimeouts === null ? {} : { check_timeouts: checkTimeoutsJson(counters.checkTimeouts) }),
  };
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

/** A pause; null for an unusable entry or a source a newer version wrote (the issue then simply runs again). */
function pauseOf(value: unknown): PersistedPause | null {
  if (value === null || typeof value !== 'object') return null;
  const pause = value as { [K in keyof PausedIssueJson]?: unknown };
  const since = dateOf(pause.since);
  if (typeof pause.issue_id !== 'string' || pause.issue_id === '' || typeof pause.issue_identifier !== 'string' || since === null) return null;
  const source = pause.source ?? 'operator';
  if (source !== 'operator' && source !== 'continuations' && source !== 'check_timeout') return null;
  return {
    issueId: pause.issue_id,
    identifier: pause.issue_identifier,
    url: typeof pause.issue_url === 'string' ? pause.issue_url : null,
    since,
    source,
    title: typeof pause.title === 'string' ? pause.title : null,
    state: typeof pause.state === 'string' ? pause.state : null,
    updatedAtMs: dateOf(pause.updated_at)?.getTime() ?? null,
    continuations: countOf(pause.continuations),
    attempt: countOf(pause.attempt) || null,
    remoteHead: typeof pause.remote_head === 'string' ? pause.remote_head : null,
    notified: pause.notified === true,
    notifiedAt: dateOf(pause.notified_at),
  };
}

function countersOf(value: unknown): IssueCounters | null {
  if (value === null || typeof value !== 'object') return null;
  const counters = value as { [K in keyof IssueCountersJson]?: unknown };
  if (typeof counters.issue_id !== 'string' || counters.issue_id === '') return null;
  const continuations = countOf(counters.continuations);
  const checkTimeouts = checkTimeoutsOf(counters.check_timeouts);
  if (continuations === 0 && checkTimeouts === null) return null;
  return {
    issueId: counters.issue_id,
    identifier: typeof counters.issue_identifier === 'string' ? counters.issue_identifier : counters.issue_id,
    continuations,
    checkTimeouts,
  };
}
