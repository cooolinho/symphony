import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../log.ts';
import { errorMessage } from '../util/errors.ts';

/**
 * Adding the labels of an issue's `Labels:` line (`parseLabelsLine`) that the issue lacks. A declared label Symphony
 * once saw on the issue, or added itself, is "settled" and never added again: whoever removes it by hand keeps it off.
 */

const key = (name: string) => name.trim().toLowerCase();

export interface LabelSyncPlan {
  /** The new settled names (lowercased): settled before and still declared, plus declared names the issue carries. */
  settled: string[];
  /** Declared names outside the settled ones, as the line writes them: to be added when the repository has them. */
  pending: string[];
}

export function planLabelSync(input: {
  declared: readonly string[];
  current: readonly string[];
  settled: readonly string[];
  ignore?: (name: string) => boolean;
}): LabelSyncPlan {
  const declared = input.declared.filter((name) => key(name) !== '' && !(input.ignore?.(name) ?? false));
  const current = new Set(input.current.map(key));
  const before = new Set(input.settled.map(key));
  const settled: string[] = [];
  const pending: string[] = [];
  const seen = new Set<string>();
  for (const name of declared) {
    const lower = key(name);
    if (seen.has(lower)) continue;
    seen.add(lower);
    if (before.has(lower) || current.has(lower)) settled.push(lower);
    else pending.push(name.trim());
  }
  return { settled, pending };
}

interface StoreFile {
  version: 1;
  issues: Record<string, string[]>;
}

/** File name of a repository's store: `owner/name` → `owner_name.json` (like the repository log). */
export function labelStoreFileName(repo: string): string {
  return `${repo.replace(/\//g, '_').replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

/**
 * The settled names per issue, one file per repository (`<dir>/<owner>_<name>.json`), so they survive a restart and a
 * changed repository list. Loaded on first use; `flush` writes the changed files (atomic replace). Without a directory
 * everything stays in memory. Disk errors are logged once and never fail the caller.
 */
export class LabelSyncStore {
  readonly dir: string | null;
  #logger: Logger;
  #repos = new Map<string, Map<string, string[]>>();
  #dirty = new Set<string>();
  #failing = false;

  constructor(dir: string | null, logger: Logger) {
    this.dir = dir;
    this.#logger = logger;
  }

  settled(repo: string, identifier: string): readonly string[] {
    return this.#load(repo).get(identifier) ?? [];
  }

  /** Replaces the issue's settled names; an empty list drops the entry. Nothing changes (or gets written) for the same list. */
  set(repo: string, identifier: string, names: readonly string[]): void {
    const issues = this.#load(repo);
    const next = [...new Set(names.map(key).filter((name) => name !== ''))];
    const before = issues.get(identifier) ?? [];
    // The order does not matter: the same names in another order are no change and write nothing.
    if (before.length === next.length && next.every((name) => before.includes(name))) return;
    if (next.length === 0) issues.delete(identifier);
    else issues.set(identifier, next);
    this.#dirty.add(repo);
  }

  flush(): void {
    const dirty = [...this.#dirty];
    this.#dirty.clear();
    if (this.dir === null) return;
    for (const repo of dirty) {
      const issues = this.#repos.get(repo);
      if (issues === undefined) continue;
      const file = path.join(this.dir, labelStoreFileName(repo));
      const json: StoreFile = { version: 1, issues: Object.fromEntries([...issues].sort(([a], [b]) => a.localeCompare(b))) };
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`);
        fs.renameSync(tmp, file);
        this.#failing = false;
      } catch (error) {
        if (!this.#failing) this.#logger.warn('cannot write the label sync state', { file, error: errorMessage(error) });
        this.#failing = true;
      }
    }
  }

  #load(repo: string): Map<string, string[]> {
    let issues = this.#repos.get(repo);
    if (issues !== undefined) return issues;
    issues = new Map();
    this.#repos.set(repo, issues);
    if (this.dir === null) return issues;
    const file = path.join(this.dir, labelStoreFileName(repo));
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.#logger.warn('cannot read the label sync state; starting without it', { file, error: errorMessage(error) });
      }
      return issues;
    }
    let parsed: Partial<StoreFile> | null;
    try {
      parsed = JSON.parse(text) as Partial<StoreFile> | null;
    } catch (error) {
      this.#logger.warn('ignoring an unreadable label sync state', { file, error: errorMessage(error) });
      return issues;
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.version !== 1 || parsed.issues === null || typeof parsed.issues !== 'object') {
      this.#logger.warn('ignoring a label sync state of an unknown version', { file });
      return issues;
    }
    for (const [identifier, names] of Object.entries(parsed.issues)) {
      if (!Array.isArray(names)) continue;
      const valid = names.filter((name): name is string => typeof name === 'string' && name.trim() !== '').map(key);
      if (valid.length > 0) issues.set(identifier, valid);
    }
    return issues;
  }
}
