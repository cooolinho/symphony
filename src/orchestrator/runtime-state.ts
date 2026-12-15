import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../log.ts';
import { errorMessage } from '../util/errors.ts';
import { configuredRepositories } from '../tracker/github-project/settings.ts';
import type { TrackerConfig } from '../workflow/config.ts';
import { repositoryOrderOf } from './repository-order.ts';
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

/** An issue the operator paused: it does not start until Resume, a terminal state or leaving the board. */
export interface OperatorPause {
  issueId: string;
  identifier: string;
  url: string | null;
  since: Date;
}

/** Scheduling state that survives a restart. */
export interface RuntimeState {
  modelHolds: ModelHold[];
  operatorHolds: OperatorHold[];
  pausedIssues: OperatorPause[];
  /** Agent slots set on the dashboard; they take precedence over `WORKFLOW.md`. */
  settings: AgentLimitOverride;
  /** Repository order set on the dashboard (lowercased, best first); null = the order of `GITHUB_REPOSITORY`. */
  repositoryOrder: string[] | null;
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

interface RuntimeStateJson {
  version: 1;
  model_holds: ModelHoldJson[];
  operator_holds?: Array<{ model: string; since: string }>;
  paused_issues?: Array<{ issue_id: string; issue_identifier: string; issue_url: string | null; since: string }>;
  settings?: {
    max_concurrent_agents: number | null;
    max_concurrent_agents_by_state: Record<string, number>;
    reserved_slots_by_role?: Record<string, number>;
  };
  /** Written only while the dashboard overrides the order of `GITHUB_REPOSITORY`. */
  repository_order?: string[];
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
    const empty: RuntimeState = { modelHolds: [], operatorHolds: [], pausedIssues: [], settings: NO_LIMIT_OVERRIDE, repositoryOrder: null };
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
    const pausedIssues = Array.isArray(parsed.paused_issues) ? parsed.paused_issues.map(operatorPauseOf) : [];
    return {
      modelHolds: holds.filter((hold): hold is ModelHold => hold !== null && hold.until.getTime() > now.getTime()),
      operatorHolds: operatorHolds.filter((hold): hold is OperatorHold => hold !== null),
      pausedIssues: pausedIssues.filter((pause): pause is OperatorPause => pause !== null),
      settings: limitOverrideOf(parsed.settings),
      repositoryOrder: repositoryOrderOf(parsed.repository_order),
    };
  }

  /**
   * The repository order of a neighbour state file, for the first start after `GITHUB_REPOSITORY` changed: the file is
   * named after the repositories, so a changed list starts a new one. Null when this instance's own file exists (or
   * there is no file), else the stored `repository_order` of the other file in the state folder that names the most
   * configured repositories (ties: the newest file). Only the order moves over; holds, slots and pauses do not.
   */
  previousRepositoryOrder(configured: readonly string[]): string[] | null {
    if (this.file === null || fs.existsSync(this.file)) return null;
    const wanted = new Set(configured.map((name) => name.trim().toLowerCase()));
    const dir = path.dirname(this.file);
    let names: string[];
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.json') && path.join(dir, name) !== this.file);
    } catch {
      return null;
    }
    let best: { order: string[]; shared: number; mtime: number } | null = null;
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RuntimeStateJson> | null;
        if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1) continue;
        const order = repositoryOrderOf(parsed.repository_order);
        if (order === null) continue;
        const shared = order.filter((entry) => wanted.has(entry)).length;
        if (shared === 0) continue;
        const mtime = fs.statSync(file).mtimeMs;
        if (best === null || shared > best.shared || (shared === best.shared && mtime > best.mtime)) best = { order, shared, mtime };
      } catch {
        // An unreadable neighbour is skipped.
      }
    }
    return best?.order ?? null;
  }

  save(state: RuntimeState): void {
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
      paused_issues: state.pausedIssues.map((pause) => ({
        issue_id: pause.issueId,
        issue_identifier: pause.identifier,
        issue_url: pause.url,
        since: pause.since.toISOString(),
      })),
      settings: limitOverrideJson(state.settings),
      ...(state.repositoryOrder === null ? {} : { repository_order: [...state.repositoryOrder] }),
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

function operatorPauseOf(value: unknown): OperatorPause | null {
  if (value === null || typeof value !== 'object') return null;
  const pause = value as { issue_id?: unknown; issue_identifier?: unknown; issue_url?: unknown; since?: unknown };
  const since = dateOf(pause.since);
  if (typeof pause.issue_id !== 'string' || pause.issue_id === '' || typeof pause.issue_identifier !== 'string' || since === null) return null;
  return { issueId: pause.issue_id, identifier: pause.issue_identifier, url: typeof pause.issue_url === 'string' ? pause.issue_url : null, since };
}
