import { envReferenceName, resolveEnvReference } from '../../util/env.ts';
import { compileGlob } from '../../workflow/glob.ts';
import type { TrackerErrorCategory } from '../types.ts';

export const KIND = 'github_project';
export const DEFAULT_ENDPOINT = 'https://api.github.com/graphql';
export const DEFAULT_STATUS_FIELD = 'Status';
/** Column `create_sub_issue` puts new sub-issues in: a human moves them on, so it must not be an active column. */
export const DEFAULT_SUB_ISSUE_STATUS = 'Backlog';
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Label on a pull request or its issue that keeps `auto_merge` from merging it. */
export const DEFAULT_OPT_OUT_LABEL = 'manual-merge';
const MERGE_METHODS = { squash: 'SQUASH', merge: 'MERGE', rebase: 'REBASE' } as const;
/** Checked in order when `token` is omitted. */
export const TOKEN_FALLBACK_ENV = ['GITHUB_TOKEN', 'GH_TOKEN'] as const;
/** Every variable GitHub tooling (git, gh) reads credentials from; stripped from child processes. */
export const GITHUB_SECRET_ENV = ['GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_ENTERPRISE_TOKEN'] as const;

const PROJECT_URL = /^https?:\/\/[^/]+\/(?:users|orgs)\/([^/\s]+)\/projects\/(\d+)\/?(?:[?#].*)?$/;
const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;

/** A project number ("10") or project URL (which also names the owner); null for anything else. */
export function parseProjectReference(text: string): { number: number; owner: string | null } | null {
  const trimmed = text.trim();
  const url = PROJECT_URL.exec(trimmed);
  const number = url !== null ? Number(url[2]) : /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return { number, owner: url?.[1] ?? null };
}

/** True for an `owner/name` repository reference. */
export function isRepositoryName(name: string): boolean {
  return REPOSITORY.test(name);
}

/** Splits a comma or space separated repository list ("owner/a, owner/b") into its entries. */
export function splitRepositoryList(text: string): string[] {
  return text.split(/[\s,]+/).filter((entry) => entry !== '');
}

/**
 * The repositories a `repositories` setting names: resolves a `$VAR` reference (whole value and list entries),
 * splits strings by comma/space and drops empty, non-string and duplicate entries (case-insensitive; the first
 * spelling and the configuration order stay). No validation.
 */
export function configuredRepositories(raw: unknown, env: NodeJS.ProcessEnv): string[] {
  const value = resolveEnvReference(raw, env);
  const entries = Array.isArray(value)
    ? value.map((entry) => resolveEnvReference(entry, env))
    : typeof value === 'string'
      ? splitRepositoryList(value)
      : [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const name = entry.trim();
    if (name === '' || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
  }
  return names;
}

/** `auto_merge`: Symphony merges an issue's pull request into the base branch when the issue enters `onEnter`. */
export interface AutoMergeSettings {
  /** Column whose successful `set_status` (entry checks passed) triggers the merge. */
  onEnter: string;
  /** Column the issue moves to after the merge; null = the first terminal state. */
  doneState: string | null;
  /** Column for a pull request that conflicts with the base branch; null leaves the issue in `onEnter`. */
  onConflict: string | null;
  method: (typeof MERGE_METHODS)[keyof typeof MERGE_METHODS];
  optOutLabel: string;
  /** Column for a pull request whose checks fail; null = `onConflict` (and with that null too, it stays). */
  onChecksFailed: string | null;
  checks: MergeCheckSettings;
}

/** `auto_merge.checks`: how the merge gate treats the checks of the pull request's head commit. */
export interface MergeCheckSettings {
  /** Wait for pending checks (label `awaiting-checks`, retried every poll); false leaves the issue for a human. */
  wait: boolean;
  /** How long an issue waits in `onEnter` for pending checks before a human takes over. */
  timeoutMs: number;
  /** Check names (or `owner/repo:name`) the gate disregards; globs, matched case-insensitively. */
  ignore: string[];
  /** Send-backs for failing checks per issue; the next failure leaves the issue for a human (`needs-human`). */
  maxSendBacks: number;
}

export const DEFAULT_MERGE_CHECKS: MergeCheckSettings = { wait: true, timeoutMs: 3_600_000, ignore: [], maxSendBacks: 2 };

/**
 * `release`: the opt-in for the `publish_release` tool of a role with `publishes_releases`. Unlike `auto_merge`, it
 * merges into the repository's default branch (base branch -> default branch) and tags a GitHub release.
 */
export interface ReleaseSettings {
  /** Merge method of the version-bump pull request and of the release pull request (gitflow: a merge commit). */
  method: (typeof MERGE_METHODS)[keyof typeof MERGE_METHODS];
  /** How long one `publish_release` call waits for pending checks in total before it returns `pending` (keep it below the tool timeout). */
  waitMs: number;
  /** How often it reads the checks again while they are pending. */
  pollMs: number;
  /** Check names (or `owner/repo:name`) the release gate disregards; globs, matched case-insensitively. */
  ignore: string[];
  /** Label on the release issue or a pull request that stops the release before anything reaches the default branch. */
  optOutLabel: string;
  /** Column the release issue moves to once the release is published (Symphony closes it; agents never move there). */
  doneState: string;
  /** Column for a release that is only prepared (repository with a staging branch) and waits for a human's merge and tag. */
  reviewState: string;
}

/**
 * `staging`: the opt-in for the `publish_staging` tool of a role with `publishes_staging`. It merges a snapshot of the
 * base branch into the staging branch. A repository takes part by having that branch; there `publish_release` only
 * prepares a release from it, and a human merges and tags.
 */
export interface StagingSettings {
  branch: string;
  /** As in `ReleaseSettings`, per `publish_staging` call. */
  waitMs: number;
  pollMs: number;
  ignore: string[];
  /** Label on the staging issue or its pull request that stops the package before the merge. */
  optOutLabel: string;
  /** Column the staging issue moves to once the package is merged. */
  doneState: string;
}

/**
 * `mockups`: the opt-in for the `publish_mockup_images` tool of a role with `publishes_mockups` (`/concept`). It renders
 * HTML mockups of a concept in a sealed-off Chromium and commits the images to `symphony/concept-images-<issue>` through
 * the API, with a pull request into the base branch (`mockups.ts`).
 */
export interface MockupSettings {
  /** Mockups one call renders at most; the rest come back as `limit`. */
  maxFiles: number;
  /** Time limit of one mockup. */
  timeoutMs: number;
  /** Render time of one call in total; a mockup that would not fit any more comes back as `budget`. */
  budgetMs: number;
  /** As in `ReleaseSettings`, for the call with `merge: true`. */
  waitMs: number;
  pollMs: number;
  ignore: string[];
}

export const DEFAULT_MOCKUP_MAX_FILES = 20;
export const MOCKUP_MAX_FILES_LIMIT = 50;
export const DEFAULT_MOCKUP_TIMEOUT_MS = 20_000;
export const DEFAULT_MOCKUP_BUDGET_MS = 150_000;
/** One tool call must end well before `claude.stall_timeout_ms` (300 s by default) stops the run. */
export const MOCKUP_BUDGET_LIMIT_MS = 240_000;

export const DEFAULT_STAGING_BRANCH = 'staging';
export const DEFAULT_RELEASE_WAIT_MS = 240_000;
export const DEFAULT_RELEASE_POLL_MS = 20_000;
export const DEFAULT_RELEASE_DONE_STATE = 'Done';
export const DEFAULT_RELEASE_REVIEW_STATE = 'In review';

export interface GithubProjectSettings {
  owner: string;
  projectNumber: number;
  token: string;
  /** Where the token came from (an env var name or "literal"); never the token itself. */
  tokenSource: string;
  endpoint: string;
  statusField: string;
  priorityField: string | null;
  /** Lowercased `owner/name` entries; null means every repository on the board is in scope. */
  repositories: Set<string> | null;
  assignee: string | null;
  respectBlockers: boolean;
  respectSubIssues: boolean;
  /** Board column for sub-issues created by the `create_sub_issue` tool. */
  subIssueStatus: string;
  /** Branch agents branch from and open pull requests against; null = the repository's default branch. */
  baseBranch: string | null;
  /** null = never merge (a human does). */
  autoMerge: AutoMergeSettings | null;
  /** null = no role may publish a release (`publish_release` refuses). */
  release: ReleaseSettings | null;
  /** null = no staging branch: `publish_staging` refuses, and releases are published right away. */
  staging: StagingSettings | null;
  /** null = HTML mockups are not rendered (`publish_mockup_images` is not offered). */
  mockups: MockupSettings | null;
  requestTimeoutMs: number;
  requestRetries: number;
}

export interface SettingsResult {
  settings: GithubProjectSettings | null;
  errors: string[];
  category: TrackerErrorCategory;
}

/** A provider value after `$VAR` resolution, with the variable name kept for error messages. */
function read(provider: Record<string, unknown>, key: string, env: NodeJS.ProcessEnv): { value: unknown; ref: string | null } {
  const raw = provider[key];
  return { value: resolveEnvReference(raw, env), ref: envReferenceName(raw) };
}

function text(value: unknown): string | null {
  if (typeof value === 'number') return String(value);
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function describe(key: string, ref: string | null): string {
  return ref === null ? `tracker.provider.${key}` : `tracker.provider.${key} ($${ref})`;
}

/**
 * Parses `tracker.provider` for kind github_project. Every key accepts a whole-value `$VAR`
 * reference (unset or empty counts as omitted). See docs/adapters/github-project.md.
 */
export function parseSettings(provider: Record<string, unknown>, env: NodeJS.ProcessEnv): SettingsResult {
  const errors: string[] = [];
  let category: TrackerErrorCategory = 'invalid_tracker_config';

  // repositories: a list or a comma/space separated string of owner/name entries.
  const repos = read(provider, 'repositories', env);
  let repositories: Set<string> | null = null;
  let firstRepository: string | null = null;
  if (repos.value !== undefined && repos.value !== null) {
    const entries = Array.isArray(repos.value)
      ? repos.value.map((entry) => resolveEnvReference(entry, env))
      : typeof repos.value === 'string'
        ? splitRepositoryList(repos.value)
        : null;
    const names = entries?.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map((e) => e.trim());
    if (names === undefined || names.length === 0 || names.some((name) => !isRepositoryName(name))) {
      errors.push(`${describe('repositories', repos.ref)} must be "owner/name" entries (comma-separated or a list)`);
    } else {
      repositories = new Set(names.map((name) => name.toLowerCase()));
      firstRepository = names[0] ?? null;
    }
  }

  // project_number: a number, or a project URL that also names the owner.
  const number = read(provider, 'project_number', env);
  let projectNumber = Number.NaN;
  let urlOwner: string | null = null;
  const numberText = text(number.value);
  const urlMatch = numberText === null ? null : PROJECT_URL.exec(numberText);
  if (urlMatch !== null) {
    urlOwner = urlMatch[1] ?? null;
    projectNumber = Number(urlMatch[2]);
  } else if (numberText !== null && /^\d+$/.test(numberText)) {
    projectNumber = Number(numberText);
  }
  if (!Number.isSafeInteger(projectNumber) || projectNumber <= 0) {
    errors.push(
      numberText === null
        ? `${describe('project_number', number.ref)} is required (the number in https://github.com/users/<owner>/projects/<number>)`
        : `${describe('project_number', number.ref)} must be a project number or project URL (got ${JSON.stringify(numberText)})`,
    );
  }

  // owner: explicit, else from the project URL, else the owner of the first repository.
  const ownerValue = read(provider, 'owner', env);
  const owner = text(ownerValue.value) ?? urlOwner ?? firstRepository?.split('/')[0] ?? null;
  if (owner === null) {
    errors.push('tracker.provider.owner is required: set it, use a project URL, or set repositories (the board owner defaults to the repository owner)');
  }

  // token: explicit `$VAR` (or literal), else GITHUB_TOKEN / GH_TOKEN.
  let token = '';
  let tokenSource = '';
  const tokenRef = envReferenceName(provider.token);
  if (tokenRef !== null) {
    token = env[tokenRef] ?? '';
    tokenSource = tokenRef;
    if (token === '') {
      errors.push(`tracker.provider.token references $${tokenRef}, which is unset or empty`);
      category = 'missing_tracker_secret';
    }
  } else if (typeof provider.token === 'string' && provider.token.trim() !== '') {
    token = provider.token.trim();
    tokenSource = 'literal';
  } else if (provider.token !== undefined && provider.token !== null) {
    errors.push('tracker.provider.token must be a string such as $GITHUB_TOKEN');
  } else {
    for (const name of TOKEN_FALLBACK_ENV) {
      if (env[name]) {
        token = env[name] as string;
        tokenSource = name;
        break;
      }
    }
    if (token === '') {
      errors.push(`no GitHub token: set tracker.provider.token (e.g. $GITHUB_TOKEN) or export ${TOKEN_FALLBACK_ENV.join(' or ')}`);
      category = 'missing_tracker_secret';
    }
  }

  const endpoint = text(read(provider, 'endpoint', env).value) ?? DEFAULT_ENDPOINT;
  if (!/^https?:\/\//.test(endpoint)) errors.push('tracker.provider.endpoint must be an http(s) URL');
  const statusField = text(read(provider, 'status_field', env).value) ?? DEFAULT_STATUS_FIELD;
  const priorityField = text(read(provider, 'priority_field', env).value);
  const assignee = text(read(provider, 'assignee', env).value);

  let respectBlockers = true;
  const blockers = read(provider, 'respect_blockers', env).value;
  if (blockers !== undefined && blockers !== null) {
    if (blockers === true || blockers === 'true') respectBlockers = true;
    else if (blockers === false || blockers === 'false') respectBlockers = false;
    else errors.push('tracker.provider.respect_blockers must be true or false');
  }

  let respectSubIssues = true;
  const subIssues = read(provider, 'respect_sub_issues', env).value;
  if (subIssues !== undefined && subIssues !== null) {
    if (subIssues === true || subIssues === 'true') respectSubIssues = true;
    else if (subIssues === false || subIssues === 'false') respectSubIssues = false;
    else errors.push('tracker.provider.respect_sub_issues must be true or false');
  }

  const subIssueStatus = text(read(provider, 'sub_issue_status', env).value) ?? DEFAULT_SUB_ISSUE_STATUS;
  const baseBranch = text(read(provider, 'base_branch', env).value);
  const autoMerge = parseAutoMerge(provider.auto_merge, env, baseBranch, errors);
  const release = parseRelease(provider.release, env, errors);
  const staging = parseStaging(provider.staging, env, baseBranch, errors);
  const mockups = parseMockups(provider.mockups, env, errors);

  let requestTimeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS;
  const timeout = text(read(provider, 'request_timeout_ms', env).value);
  if (timeout !== null) {
    const parsed = Number(timeout);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) errors.push('tracker.provider.request_timeout_ms must be a positive integer');
    else requestTimeoutMs = parsed;
  }

  let requestRetries = 2;
  const retries = text(read(provider, 'request_retries', env).value);
  if (retries !== null) {
    if (!/^\d+$/.test(retries)) errors.push('tracker.provider.request_retries must be an integer >= 0');
    else requestRetries = Number(retries);
  }

  if (errors.length > 0 || owner === null) return { settings: null, errors, category };
  return {
    settings: {
      owner,
      projectNumber,
      token,
      tokenSource,
      endpoint,
      statusField,
      priorityField,
      repositories,
      assignee,
      respectBlockers,
      respectSubIssues,
      subIssueStatus,
      baseBranch,
      autoMerge,
      release,
      staging,
      mockups,
      requestTimeoutMs,
      requestRetries,
    },
    errors: [],
    category,
  };
}

/** `auto_merge` (a map); null when it is omitted or not enabled. Problems go to `errors`. */
function parseAutoMerge(raw: unknown, env: NodeJS.ProcessEnv, baseBranch: string | null, errors: string[]): AutoMergeSettings | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('tracker.provider.auto_merge must be a map');
    return null;
  }
  const section = raw as Record<string, unknown>;
  const known = new Set(['enabled', 'on_enter', 'done_state', 'on_conflict', 'on_checks_failed', 'method', 'opt_out_label', 'checks']);
  for (const key of Object.keys(section)) {
    if (!known.has(key)) errors.push(`tracker.provider.auto_merge.${key} is not a known key (allowed: ${[...known].join(', ')})`);
  }
  const field = (key: string) => read(section, key, env);
  const enabled = field('enabled').value;
  if (enabled === undefined || enabled === null || enabled === false || enabled === 'false') return null;
  if (enabled !== true && enabled !== 'true') {
    errors.push('tracker.provider.auto_merge.enabled must be true or false');
    return null;
  }
  // Merging into the default branch stays a human decision for auto_merge: it only serves a separate integration branch.
  // Releases into the default branch have their own opt-in (`release`, see parseRelease).
  if (baseBranch === null) errors.push('tracker.provider.auto_merge needs tracker.provider.base_branch (it never merges into the default branch)');
  const onEnter = text(field('on_enter').value);
  if (onEnter === null) errors.push('tracker.provider.auto_merge.on_enter is required (the column that triggers the merge, e.g. "In review")');
  const methodName = (text(field('method').value) ?? 'squash').toLowerCase();
  const method = MERGE_METHODS[methodName as keyof typeof MERGE_METHODS];
  if (method === undefined) errors.push(`tracker.provider.auto_merge.method must be squash, merge or rebase (got ${JSON.stringify(methodName)})`);
  const checks = parseMergeChecks(section.checks, env, errors);
  if (onEnter === null || method === undefined || checks === null) return null;
  return {
    onEnter,
    doneState: text(field('done_state').value),
    onConflict: text(field('on_conflict').value),
    method,
    optOutLabel: text(field('opt_out_label').value) ?? DEFAULT_OPT_OUT_LABEL,
    onChecksFailed: text(field('on_checks_failed').value),
    checks,
  };
}

/** The map of an opt-in section (`release`, `staging`) when it is enabled; null when it is omitted or off. */
function enabledSection(raw: unknown, prefix: string, keys: string[], env: NodeJS.ProcessEnv, errors: string[]): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${prefix} must be a map`);
    return null;
  }
  const section = raw as Record<string, unknown>;
  for (const key of Object.keys(section)) {
    if (!keys.includes(key)) errors.push(`${prefix}.${key} is not a known key (allowed: ${keys.join(', ')})`);
  }
  const enabled = read(section, 'enabled', env).value;
  if (enabled === undefined || enabled === null || enabled === false || enabled === 'false' || enabled === '') return null;
  if (enabled !== true && enabled !== 'true') {
    errors.push(`${prefix}.enabled must be true or false`);
    return null;
  }
  return section;
}

/** `checks` of `release` and `staging`: how long one tool call waits for pending checks, and which it disregards. */
function parseWaitChecks(checks: unknown, prefix: string, env: NodeJS.ProcessEnv, errors: string[]): Pick<ReleaseSettings, 'waitMs' | 'pollMs' | 'ignore'> {
  const result = { waitMs: DEFAULT_RELEASE_WAIT_MS, pollMs: DEFAULT_RELEASE_POLL_MS, ignore: [] as string[] };
  if (checks === undefined || checks === null) return result;
  if (typeof checks !== 'object' || Array.isArray(checks)) {
    errors.push(`${prefix}.checks must be a map`);
    return result;
  }
  const section = checks as Record<string, unknown>;
  const known = new Set(['wait_ms', 'poll_ms', 'ignore']);
  for (const key of Object.keys(section)) {
    if (!known.has(key)) errors.push(`${prefix}.checks.${key} is not a known key (allowed: ${[...known].join(', ')})`);
  }
  const integer = (key: string, min: number): number | null => {
    const value = text(read(section, key, env).value);
    if (value === null) return null;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min) {
      errors.push(`${prefix}.checks.${key} must be an integer >= ${min}`);
      return null;
    }
    return parsed;
  };
  result.waitMs = integer('wait_ms', 0) ?? result.waitMs;
  result.pollMs = integer('poll_ms', 1000) ?? result.pollMs;
  result.ignore = parseGlobList(read(section, 'ignore', env).value, env, `${prefix}.checks.ignore`, errors);
  return result;
}

/** `release` (a map); null when it is omitted or not enabled. Problems go to `errors`. */
function parseRelease(raw: unknown, env: NodeJS.ProcessEnv, errors: string[]): ReleaseSettings | null {
  const prefix = 'tracker.provider.release';
  const before = errors.length;
  const section = enabledSection(raw, prefix, ['enabled', 'method', 'opt_out_label', 'done_state', 'review_state', 'checks'], env, errors);
  if (section === null) return null;
  const methodName = (text(read(section, 'method', env).value) ?? 'merge').toLowerCase();
  const method = MERGE_METHODS[methodName as keyof typeof MERGE_METHODS];
  if (method === undefined) errors.push(`${prefix}.method must be squash, merge or rebase (got ${JSON.stringify(methodName)})`);
  const result: ReleaseSettings = {
    method: method ?? MERGE_METHODS.merge,
    ...parseWaitChecks(section.checks, prefix, env, errors),
    optOutLabel: text(read(section, 'opt_out_label', env).value) ?? DEFAULT_OPT_OUT_LABEL,
    doneState: text(read(section, 'done_state', env).value) ?? DEFAULT_RELEASE_DONE_STATE,
    reviewState: text(read(section, 'review_state', env).value) ?? DEFAULT_RELEASE_REVIEW_STATE,
  };
  return errors.length > before ? null : result;
}

/** `staging` (a map); null when it is omitted or not enabled. Problems go to `errors`. */
function parseStaging(raw: unknown, env: NodeJS.ProcessEnv, baseBranch: string | null, errors: string[]): StagingSettings | null {
  const prefix = 'tracker.provider.staging';
  const before = errors.length;
  const section = enabledSection(raw, prefix, ['enabled', 'branch', 'opt_out_label', 'done_state', 'checks'], env, errors);
  if (section === null) return null;
  const branch = text(read(section, 'branch', env).value) ?? DEFAULT_STAGING_BRANCH;
  if (baseBranch === null) errors.push(`${prefix} needs tracker.provider.base_branch (the branch a package is taken from)`);
  else if (baseBranch === branch) errors.push(`${prefix}.branch must differ from tracker.provider.base_branch (both are ${JSON.stringify(branch)})`);
  const result: StagingSettings = {
    branch,
    ...parseWaitChecks(section.checks, prefix, env, errors),
    optOutLabel: text(read(section, 'opt_out_label', env).value) ?? DEFAULT_OPT_OUT_LABEL,
    doneState: text(read(section, 'done_state', env).value) ?? DEFAULT_RELEASE_DONE_STATE,
  };
  return errors.length > before ? null : result;
}

/** `mockups` (a map); null when it is omitted or not enabled. Problems go to `errors`. */
export function parseMockups(raw: unknown, env: NodeJS.ProcessEnv, errors: string[]): MockupSettings | null {
  const prefix = 'tracker.provider.mockups';
  const before = errors.length;
  const section = enabledSection(raw, prefix, ['enabled', 'max_files', 'timeout_ms', 'budget_ms', 'checks'], env, errors);
  if (section === null) return null;
  const integer = (key: string, fallback: number, min: number, max: number, why = ''): number => {
    const value = text(read(section, key, env).value);
    if (value === null) return fallback;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      errors.push(`${prefix}.${key} must be an integer from ${min} to ${max}${why}`);
      return fallback;
    }
    return parsed;
  };
  const maxFiles = integer('max_files', DEFAULT_MOCKUP_MAX_FILES, 1, MOCKUP_MAX_FILES_LIMIT);
  const budgetMs = integer('budget_ms', DEFAULT_MOCKUP_BUDGET_MS, 1000, MOCKUP_BUDGET_LIMIT_MS, ' (one call must end before claude.stall_timeout_ms)');
  const timeoutMs = integer('timeout_ms', DEFAULT_MOCKUP_TIMEOUT_MS, 1000, budgetMs);
  const result: MockupSettings = { maxFiles, timeoutMs, budgetMs, ...parseWaitChecks(section.checks, prefix, env, errors) };
  if (result.waitMs > MOCKUP_BUDGET_LIMIT_MS) errors.push(`${prefix}.checks.wait_ms must be at most ${MOCKUP_BUDGET_LIMIT_MS} (one call must end before claude.stall_timeout_ms)`);
  return errors.length > before ? null : result;
}

/** A list of globs, or a comma/space separated string (so `$VAR` works); invalid entries go to `errors`. */
function parseGlobList(value: unknown, env: NodeJS.ProcessEnv, path: string, errors: string[]): string[] {
  const entries = Array.isArray(value)
    ? value.map((entry) => resolveEnvReference(entry, env))
    : typeof value === 'string'
      ? splitRepositoryList(value)
      : value === undefined || value === null
        ? []
        : null;
  if (entries === null || entries.some((entry) => typeof entry !== 'string')) {
    errors.push(`${path} must be a list of check names or globs (e.g. "owner/repo:ci")`);
    return [];
  }
  const globs: string[] = [];
  for (const entry of entries as string[]) {
    const glob = entry.trim();
    if (glob === '') continue;
    try {
      compileGlob(glob);
      globs.push(glob);
    } catch (error) {
      errors.push(`${path}: ${JSON.stringify(glob)} is not a valid glob (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return globs;
}

/** `auto_merge.checks` (a map; omitted = the defaults); null after an error, which goes to `errors`. */
function parseMergeChecks(raw: unknown, env: NodeJS.ProcessEnv, errors: string[]): MergeCheckSettings | null {
  if (raw === undefined || raw === null) return { ...DEFAULT_MERGE_CHECKS };
  const prefix = 'tracker.provider.auto_merge.checks';
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${prefix} must be a map`);
    return null;
  }
  const section = raw as Record<string, unknown>;
  const known = new Set(['wait', 'timeout_ms', 'ignore', 'max_send_backs']);
  const before = errors.length;
  for (const key of Object.keys(section)) {
    if (!known.has(key)) errors.push(`${prefix}.${key} is not a known key (allowed: ${[...known].join(', ')})`);
  }
  const result: MergeCheckSettings = { ...DEFAULT_MERGE_CHECKS, ignore: [] };

  const wait = read(section, 'wait', env).value;
  if (wait === true || wait === 'true') result.wait = true;
  else if (wait === false || wait === 'false') result.wait = false;
  else if (wait !== undefined && wait !== null && wait !== '') errors.push(`${prefix}.wait must be true or false`);

  const integer = (key: string, min: number): number | null => {
    const value = text(read(section, key, env).value);
    if (value === null) return null;
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < min) {
      errors.push(`${prefix}.${key} must be an integer >= ${min}`);
      return null;
    }
    return parsed;
  };
  result.timeoutMs = integer('timeout_ms', 1) ?? result.timeoutMs;
  result.maxSendBacks = integer('max_send_backs', 0) ?? result.maxSendBacks;

  result.ignore = parseGlobList(read(section, 'ignore', env).value, env, `${prefix}.ignore`, errors);
  return errors.length > before ? null : result;
}

export function secretEnvironmentNames(provider: Record<string, unknown>): string[] {
  const names = new Set<string>(GITHUB_SECRET_ENV);
  const ref = envReferenceName(provider.token);
  if (ref !== null) names.add(ref);
  return [...names];
}
