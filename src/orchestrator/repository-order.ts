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
 * The order for the state API and the dashboard: `source` and the repositories with their rank (from 1). With
 * `openIssues` each entry also carries `open_issues` (0 when the repository has none).
 */
export function repositoryOrderJson(
  configured: readonly string[],
  override: readonly string[] | null,
  openIssues?: ReadonlyMap<string, number>,
): { source: RepositoryOrderSource; repositories: Array<{ name: string; rank: number; open_issues?: number }> } {
  return {
    source: override === null ? 'env' : 'dashboard',
    repositories: effectiveRepositoryOrder(configured, override).map((name, index) => ({
      name,
      rank: index + 1,
      ...(openIssues === undefined ? {} : { open_issues: openIssues.get(name.trim().toLowerCase()) ?? 0 }),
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
