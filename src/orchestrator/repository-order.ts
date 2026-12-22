import { configuredRepositories, isRepositoryName } from '../tracker/github-project/settings.ts';
import { issueRepositoryKey } from './eligibility.ts';
import type { TrackerConfig } from '../workflow/config.ts';

/**
 * Repository rank of an instance (#675): the order of `GITHUB_REPOSITORY` (`tracker.repositories`) by default, or the
 * order set on the dashboard (stored in the runtime state). The dispatch plan sorts by this rank after the column
 * (`dispatch_order: column_first`) and before priority and age.
 */

/** Where the effective order comes from: `.env` (`GITHUB_REPOSITORY`) or the dashboard override. */
export type RepositoryOrderSource = 'env' | 'dashboard';

/** The configured repositories (`owner/name`) in `.env` order, first spelling kept. */
export function configuredRepositoryOrder(tracker: Pick<TrackerConfig, 'provider'>, env: NodeJS.ProcessEnv): string[] {
  return configuredRepositories(tracker.provider.repositories, env).filter(isRepositoryName);
}

/**
 * The order that applies: without an override the configured order. With one, its entries that are still configured
 * (in its order, spelled as configured, no duplicates), then the configured repositories it misses, in `.env` order.
 * Repositories removed from `.env` drop out silently.
 */
export function effectiveRepositoryOrder(configured: readonly string[], override: readonly string[] | null): string[] {
  if (override === null) return [...configured];
  const byKey = new Map(configured.map((name) => [name.trim().toLowerCase(), name]));
  const order: string[] = [];
  const seen = new Set<string>();
  for (const entry of override) {
    const key = entry.trim().toLowerCase();
    const name = byKey.get(key);
    if (name === undefined || seen.has(key)) continue;
    seen.add(key);
    order.push(name);
  }
  for (const name of configured) {
    const key = name.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    order.push(name);
  }
  return order;
}

/**
 * Open issues per repository (#681): the unique rows (by `issue_id`) of the snapshot's `issues[]` and `blocked[]`, keyed
 * by the lowercased `owner/name` of the `issue_identifier`. Rows without a repository in the identifier are skipped.
 */
export function openIssueCounts(rows: Iterable<{ issue_id: string; issue_identifier: string }>): Map<string, number> {
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.issue_id)) continue;
    seen.add(row.issue_id);
    const key = issueRepositoryKey({ identifier: row.issue_identifier });
    if (key === '') continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * The repository list for the state API and the dashboard (#675, #690): `source` (`dashboard` while an order is set
 * for a non-empty `.env` list, else `env`), `customized` (`hasRepositoryOverrides`) and the effective repositories
 * with rank (from 1), pause and source. With `openIssues` each entry also carries `open_issues` (0 when it has none).
 */
export function repositoryOrderJson(
  env: readonly string[],
  overrides: RepositoryOverrides,
  openIssues?: ReadonlyMap<string, number>,
): {
  source: RepositoryOrderSource;
  customized: boolean;
  repositories: Array<{ name: string; rank: number; paused: boolean; source: RepositoryOrderSource; open_issues?: number }>;
} {
  return {
    source: env.length > 0 && overrides.order !== null ? 'dashboard' : 'env',
    customized: hasRepositoryOverrides(env, overrides),
    repositories: effectiveRepositories(env, overrides).map((entry) => ({
      ...entry,
      ...(openIssues === undefined ? {} : { open_issues: openIssues.get(entry.name.trim().toLowerCase()) ?? 0 }),
    })),
  };
}

/** True when both lists name the same repositories in the same order (case ignored). */
export function sameRepositoryOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, index) => name.trim().toLowerCase() === (b[index] ?? '').trim().toLowerCase());
}

export type RepositoryOrderUpdate = { ok: true; order: string[] } | { ok: false; message: string };

/**
 * Validates the body of `PUT /api/v1/settings/repositories`: an object with exactly the field `order`, a list of
 * repository names that is a permutation of the configured repositories (case ignored). The order comes back
 * lowercased.
 */
export function applyRepositoryOrderUpdate(body: unknown, configured: readonly string[]): RepositoryOrderUpdate {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, message: 'the body must be a JSON object' };
  const fields = body as Record<string, unknown>;
  const unknown = Object.keys(fields).filter((key) => key !== 'order');
  if (unknown.length > 0) return { ok: false, message: `unknown field ${unknown[0]}; use order` };
  if (!('order' in fields)) return { ok: false, message: 'set order: the list of all configured repositories, best first' };
  const raw = fields.order;
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string')) {
    return { ok: false, message: 'order must be a list of repository names (owner/name)' };
  }
  const known = new Set(configured.map((name) => name.trim().toLowerCase()));
  const listed = configured.join(', ');
  if (known.size < 2) return { ok: false, message: 'a repository order needs at least two configured repositories' };
  const order: string[] = [];
  for (const entry of raw as string[]) {
    const key = entry.trim().toLowerCase();
    if (!known.has(key)) return { ok: false, message: `${entry} is not a configured repository; use ${listed}` };
    if (order.includes(key)) return { ok: false, message: `${entry} is listed twice` };
    order.push(key);
  }
  const missing = configured.filter((name) => !order.includes(name.trim().toLowerCase()));
  if (missing.length > 0) return { ok: false, message: `order misses ${missing.join(', ')}; list every configured repository` };
  return { ok: true, order };
}

/** A stored order: non-empty strings, trimmed, lowercased, without duplicates; null for anything else. */
export function repositoryOrderOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const order: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    const key = entry.trim().toLowerCase();
    if (key === '') return null;
    if (!order.includes(key)) order.push(key);
  }
  return order.length > 0 ? order : null;
}

/**
 * The repository list set on the dashboard (#690), stored as deviations from `GITHUB_REPOSITORY`: repositories added
 * (spelling kept), `.env` repositories removed, repositories paused (no new session starts) and the order. `removed`,
 * `paused` and `order` hold lowercased keys. The `.env` list stays the base: a changed `.env` shows through.
 */
export interface RepositoryOverrides {
  added: string[];
  removed: string[];
  paused: string[];
  /** Lowercased, best first; null = the base order (`.env`, then added). */
  order: string[] | null;
}

export const NO_REPOSITORY_OVERRIDES: RepositoryOverrides = Object.freeze({ added: [], removed: [], paused: [], order: null }) as RepositoryOverrides;

/** One repository of the effective list: its rank (from 1), whether it is paused and where it comes from. */
export interface EffectiveRepository {
  name: string;
  rank: number;
  paused: boolean;
  source: RepositoryOrderSource;
}

function repositoryKey(name: string): string {
  return name.trim().toLowerCase();
}

/** True when the overrides hold anything at all (even entries that do not apply to the current `.env` list). */
export function repositoryOverridesStored(overrides: RepositoryOverrides): boolean {
  return overrides.order !== null || overrides.added.length > 0 || overrides.removed.length > 0 || overrides.paused.length > 0;
}

/**
 * The base list in base order: the `.env` entries not removed (source `env`), then the added entries that are neither
 * in `.env` nor removed (source `dashboard`); case ignored, first spelling kept. An empty `.env` list (the instance
 * serves every repository of the board) gives `[]`. Removals that would empty the list are ignored.
 */
function repositoryBase(env: readonly string[], overrides: RepositoryOverrides): Array<{ name: string; source: RepositoryOrderSource }> {
  if (env.length === 0) return [];
  const envKeys = new Set(env.map(repositoryKey));
  const build = (removed: ReadonlySet<string>): Array<{ name: string; source: RepositoryOrderSource }> => {
    const seen = new Set<string>();
    const base: Array<{ name: string; source: RepositoryOrderSource }> = [];
    for (const name of env) {
      const key = repositoryKey(name);
      if (seen.has(key) || removed.has(key)) continue;
      seen.add(key);
      base.push({ name: name.trim(), source: 'env' });
    }
    for (const name of overrides.added) {
      const key = repositoryKey(name);
      if (seen.has(key) || envKeys.has(key) || removed.has(key) || !isRepositoryName(name.trim())) continue;
      seen.add(key);
      base.push({ name: name.trim(), source: 'dashboard' });
    }
    return base;
  };
  const base = build(new Set(overrides.removed.map(repositoryKey)));
  return base.length > 0 ? base : build(new Set());
}

/** The effective repository list (#690): base list ranked by `effectiveRepositoryOrder`, with pause and source. */
export function effectiveRepositories(env: readonly string[], overrides: RepositoryOverrides): EffectiveRepository[] {
  const base = repositoryBase(env, overrides);
  const sources = new Map(base.map((entry) => [repositoryKey(entry.name), entry.source]));
  const paused = new Set(overrides.paused.map(repositoryKey));
  return effectiveRepositoryOrder(
    base.map((entry) => entry.name),
    overrides.order,
  ).map((name, index) => {
    const key = repositoryKey(name);
    return { name, rank: index + 1, paused: paused.has(key), source: sources.get(key) ?? 'env' };
  });
}

/** The effective repository names in base order (`.env` order, then added), without rank; `[]` for an empty `.env`. */
export function repositoryBaseNames(env: readonly string[], overrides: RepositoryOverrides): string[] {
  return repositoryBase(env, overrides).map((entry) => entry.name);
}

/** The lowercased keys of the paused repositories of the effective list. */
export function pausedRepositoryKeys(env: readonly string[], overrides: RepositoryOverrides): Set<string> {
  return new Set(effectiveRepositories(env, overrides).filter((entry) => entry.paused).map((entry) => repositoryKey(entry.name)));
}

/**
 * True when the dashboard changes anything for this `.env` list: an order is set, the effective list differs from
 * `.env`, or a listed repository is paused. Always false for an empty `.env` list.
 */
export function hasRepositoryOverrides(env: readonly string[], overrides: RepositoryOverrides): boolean {
  if (env.length === 0) return false;
  if (overrides.order !== null) return true;
  const envKeys = [...new Set(env.map(repositoryKey))];
  const baseKeys = repositoryBaseNames(env, overrides).map(repositoryKey);
  if (envKeys.length !== baseKeys.length || envKeys.some((key, index) => key !== baseKeys[index])) return true;
  return effectiveRepositories(env, overrides).some((entry) => entry.paused);
}

/**
 * Cleans a block taken over from a neighbour state file for this `.env` list: `removed` keeps only `.env` keys,
 * `added` only valid names outside `.env` (no duplicates), `paused` only keys of the effective list, and the order
 * becomes the effective names in rank order (lowercased) or stays null.
 */
export function adoptRepositoryOverrides(env: readonly string[], previous: RepositoryOverrides): RepositoryOverrides {
  const envKeys = new Set(env.map(repositoryKey));
  const removed = [...new Set(previous.removed.map(repositoryKey).filter((key) => envKeys.has(key)))];
  const added: string[] = [];
  const addedKeys = new Set<string>();
  for (const name of previous.added) {
    const key = repositoryKey(name);
    if (envKeys.has(key) || addedKeys.has(key) || !isRepositoryName(name.trim())) continue;
    addedKeys.add(key);
    added.push(name.trim());
  }
  // Removals that would empty the list are dropped (they would be ignored anyway).
  const kept = [...envKeys].filter((key) => !removed.includes(key)).length + added.length;
  const lists: RepositoryOverrides = { added, removed: kept > 0 ? removed : [], paused: [], order: null };
  const baseNames = repositoryBaseNames(env, lists);
  const baseKeys = new Set(baseNames.map(repositoryKey));
  const paused = [...new Set(previous.paused.map(repositoryKey).filter((key) => baseKeys.has(key)))];
  const order = previous.order === null ? null : effectiveRepositoryOrder(baseNames, previous.order).map(repositoryKey);
  return { ...lists, paused, order };
}

export type RepositoryOverrideChange =
  | { ok: true; changed: boolean; overrides: RepositoryOverrides }
  | { ok: false; reason: 'invalid' | 'not_found'; message: string };

/** Adds a repository to the effective list (a removed `.env` repository comes back); it ranks last under an order. */
export function addRepositoryOverride(env: readonly string[], overrides: RepositoryOverrides, name: string): RepositoryOverrideChange {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!isRepositoryName(trimmed)) return { ok: false, reason: 'invalid', message: `${String(name)} is not a repository name; use owner/name` };
  if (env.length === 0) {
    return { ok: false, reason: 'invalid', message: 'this instance serves every repository of the board; set GITHUB_REPOSITORY first' };
  }
  const key = repositoryKey(trimmed);
  if (repositoryBaseNames(env, overrides).some((entry) => repositoryKey(entry) === key)) {
    return { ok: false, reason: 'invalid', message: `${trimmed} is already in the repository list` };
  }
  const inEnv = env.some((entry) => repositoryKey(entry) === key);
  const next: RepositoryOverrides = {
    added: inEnv ? overrides.added.filter((entry) => repositoryKey(entry) !== key) : [...overrides.added.filter((entry) => repositoryKey(entry) !== key), trimmed],
    removed: overrides.removed.filter((entry) => repositoryKey(entry) !== key),
    paused: [...overrides.paused],
    order: overrides.order === null ? null : [...overrides.order.filter((entry) => repositoryKey(entry) !== key), key],
  };
  return { ok: true, changed: true, overrides: next };
}

/** Removes a repository from the effective list; its pause and its order entry go with it. The last one stays. */
export function removeRepositoryOverride(env: readonly string[], overrides: RepositoryOverrides, name: string): RepositoryOverrideChange {
  const key = typeof name === 'string' ? repositoryKey(name) : '';
  const base = repositoryBaseNames(env, overrides);
  if (!base.some((entry) => repositoryKey(entry) === key)) return { ok: false, reason: 'not_found', message: `${String(name)} is not in the repository list` };
  if (base.length <= 1) {
    return {
      ok: false,
      reason: 'invalid',
      message: 'the last repository cannot be removed (an empty list would serve every repository of the board); use reset',
    };
  }
  const inEnv = env.some((entry) => repositoryKey(entry) === key);
  const order = overrides.order === null ? null : overrides.order.filter((entry) => repositoryKey(entry) !== key);
  const next: RepositoryOverrides = {
    added: overrides.added.filter((entry) => repositoryKey(entry) !== key),
    removed: inEnv ? [...overrides.removed.filter((entry) => repositoryKey(entry) !== key), key] : [...overrides.removed],
    paused: overrides.paused.filter((entry) => repositoryKey(entry) !== key),
    order: order === null || order.length === 0 ? null : order,
  };
  return { ok: true, changed: true, overrides: next };
}

/** Pauses a repository of the effective list: none of its issues starts a new session. */
export function pauseRepositoryOverride(env: readonly string[], overrides: RepositoryOverrides, name: string): RepositoryOverrideChange {
  const key = typeof name === 'string' ? repositoryKey(name) : '';
  if (!repositoryBaseNames(env, overrides).some((entry) => repositoryKey(entry) === key)) {
    return { ok: false, reason: 'not_found', message: `${String(name)} is not in the repository list` };
  }
  if (overrides.paused.some((entry) => repositoryKey(entry) === key)) return { ok: true, changed: false, overrides };
  return { ok: true, changed: true, overrides: { ...overrides, added: [...overrides.added], removed: [...overrides.removed], paused: [...overrides.paused, key] } };
}

/** Resumes a paused repository of the effective list. */
export function resumeRepositoryOverride(env: readonly string[], overrides: RepositoryOverrides, name: string): RepositoryOverrideChange {
  const key = typeof name === 'string' ? repositoryKey(name) : '';
  if (!repositoryBaseNames(env, overrides).some((entry) => repositoryKey(entry) === key)) {
    return { ok: false, reason: 'not_found', message: `${String(name)} is not in the repository list` };
  }
  if (!overrides.paused.some((entry) => repositoryKey(entry) === key)) return { ok: true, changed: false, overrides };
  return {
    ok: true,
    changed: true,
    overrides: { ...overrides, added: [...overrides.added], removed: [...overrides.removed], paused: overrides.paused.filter((entry) => repositoryKey(entry) !== key) },
  };
}

function stringListOf(value: unknown, lowercase: boolean): string[] {
  if (!Array.isArray(value)) return [];
  const list: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    const key = trimmed.toLowerCase();
    if (trimmed === '' || seen.has(key)) continue;
    seen.add(key);
    list.push(lowercase ? key : trimmed);
  }
  return list;
}

/**
 * The repository block of a stored state file, tolerant: `repository_order` as `repositoryOrderOf` reads it, the
 * lists `repositories_added` (spelling kept), `repositories_removed` and `repositories_paused` (lowercased) from their
 * non-empty strings, trimmed, without duplicates. Missing or invalid fields are empty.
 */
export function repositoryOverridesOf(json: unknown): RepositoryOverrides {
  if (json === null || typeof json !== 'object') return { added: [], removed: [], paused: [], order: null };
  const fields = json as Record<string, unknown>;
  return {
    added: stringListOf(fields.repositories_added, false),
    removed: stringListOf(fields.repositories_removed, true),
    paused: stringListOf(fields.repositories_paused, true),
    order: repositoryOrderOf(fields.repository_order),
  };
}

/** What changed between two effective lists (#692), as names; `paused`/`resumed` only for repositories in both. */
export interface RepositoryListChanges {
  added: string[];
  removed: string[];
  paused: string[];
  resumed: string[];
}

/** Compares two effective lists by lowercased key: repositories added, removed, paused and resumed (in list order). */
export function repositoryListChanges(before: readonly EffectiveRepository[], after: readonly EffectiveRepository[]): RepositoryListChanges {
  const old = new Map(before.map((entry) => [repositoryKey(entry.name), entry]));
  const now = new Map(after.map((entry) => [repositoryKey(entry.name), entry]));
  const changes: RepositoryListChanges = { added: [], removed: [], paused: [], resumed: [] };
  for (const entry of after) {
    const previous = old.get(repositoryKey(entry.name));
    if (previous === undefined) changes.added.push(entry.name);
    else if (!previous.paused && entry.paused) changes.paused.push(entry.name);
    else if (previous.paused && !entry.paused) changes.resumed.push(entry.name);
  }
  for (const entry of before) if (!now.has(repositoryKey(entry.name))) changes.removed.push(entry.name);
  return changes;
}

/**
 * Validates the body of `POST /api/v1/settings/repositories` (#692): an object with exactly the field `name`, a
 * string. The name itself is checked by `addRepositoryOverride`.
 */
export function parseAddRepositoryBody(body: unknown): { ok: true; name: string } | { ok: false; message: string } {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, message: 'the body must be a JSON object' };
  const fields = body as Record<string, unknown>;
  const unknown = Object.keys(fields).filter((key) => key !== 'name');
  if (unknown.length > 0) return { ok: false, message: `unknown field ${unknown[0]}; use name` };
  if (!('name' in fields)) return { ok: false, message: 'set name: the repository to add (owner/name)' };
  if (typeof fields.name !== 'string') return { ok: false, message: 'name must be a repository name (owner/name)' };
  return { ok: true, name: fields.name };
}

/** True for a repository name (`owner/name`) whose parts are not `.` or `..` (they would name a path, not a repository). */
export function isAddableRepositoryName(name: string): boolean {
  const trimmed = name.trim();
  return isRepositoryName(trimmed) && trimmed.split('/').every((part) => part !== '.' && part !== '..');
}
