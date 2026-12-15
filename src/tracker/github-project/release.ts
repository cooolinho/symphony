import { errorMessage } from '../../util/errors.ts';
import { TrackerError } from '../types.ts';
import type { GithubGraphqlClient } from './client.ts';
import { assertNoGraphqlErrors } from './client.ts';
import { labelNames, nodes, obj, pullRequestGate, Stop, str, type Json } from './pull-request-gate.ts';
import {
  BRANCH_QUERY,
  CREATE_PULL_REQUEST_MUTATION,
  RELEASE_BRANCH_PULL_REQUESTS_QUERY,
  RELEASE_REPOSITORY_QUERY,
  UPDATE_PULL_REQUEST_MUTATION,
} from './queries.ts';
import type { ReleaseSettings } from './settings.ts';
import { restBase } from './statuses.ts';

/**
 * `publish_release`: turns a merged-ready version bump into a release. Every step first checks whether it is already
 * done, so a call after an interruption (a session that ended, a `pending` result) continues where the last one stopped:
 *
 * 1. preconditions: a valid version above the highest `v*` tag, a bump pull request into the base branch that changes
 *    only the declared version files and the changelog, no opt-out label;
 * 2. merge the bump pull request into the base branch (its checks must pass);
 * 3. with a base branch other than the default branch: open (or reuse) the pull request base -> default branch titled
 *    `Release vX.Y.Z` and merge it (its checks must pass);
 * 4. create the tag and the GitHub release on that merge commit.
 *
 * In a repository with the staging branch (`tracker.provider.staging`) it only prepares the release: the branch
 * `release/vX.Y.Z` is the staging branch plus the version bump, its pull request goes into the default branch, and a
 * human merges it and pushes the tag. Symphony checks that the pull request carries nothing that was not on the staging
 * branch, writes its title and body, and waits for the checks; it merges and tags nothing.
 */

export const CHANGELOG_FILE = 'CHANGELOG.md';
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/;
/** GitHub's compare API lists at most this many files. */
const COMPARE_FILES_LIMIT = 300;

export interface ReleaseRequest {
  /** `owner/name` of the release issue's repository. */
  repository: string;
  /** The release issue (its labels can stop the release). */
  issueNumber: number;
  /** `X.Y.Z` or `vX.Y.Z`. */
  version: string;
  /** The version-bump pull request into the base branch (with a staging branch: into the default branch). */
  pullRequest: number;
  /** Release notes (Markdown): the body of the release pull request and of the GitHub release. */
  notes: string;
  /** Files the bump changes besides CHANGELOG.md (package.json, composer.json, …); nothing else may change. */
  files: string[];
}

export type ReleaseStatus = 'published' | 'prepared' | 'pending' | 'failed';
export type ReleaseStep = 'preconditions' | 'prepare' | 'merge_bump' | 'merge_release' | 'tag';

export interface ReleaseResult {
  status: ReleaseStatus;
  /** The step the call ended in (the last one on success). */
  step: ReleaseStep;
  reason: string;
  tag: string | null;
  release_url: string | null;
  /** Pull requests merged in this call or found merged. */
  merged: { bump: number | null; release: number | null };
  /** `prepared` only: the pull request a human merges, and the branches around it. */
  prepared?: { pull_request: number; url: string | null; merged: boolean; default_branch: string; staging_branch: string; base_branch: string };
  /** What to do next, for the agent. */
  next: string;
  /** Board column of the release issue after the call (set once the release is published). */
  issue_status?: string;
  /** Problems after the release was published (report comment, closing, moving the issue). */
  warnings?: string[];
}

/** Heading of the report comment Symphony posts on the release issue; the release skill looks for it. */
export const RELEASE_REPORT_HEADING = '## Release Report';

/** The report comment for a published release. */
export function releaseReport(result: ReleaseResult, request: Pick<ReleaseRequest, 'notes'>): string {
  const lines = [RELEASE_REPORT_HEADING, ''];
  lines.push(`**Released:** ${result.release_url !== null ? `[${result.tag}](${result.release_url})` : String(result.tag)}`);
  if (result.merged.bump !== null) lines.push(`**Version bump:** #${result.merged.bump}`);
  if (result.merged.release !== null) lines.push(`**Release pull request:** #${result.merged.release}`);
  lines.push('', request.notes.trim());
  return lines.join('\n');
}

/** Heading of the comment for a release that waits for a human's merge and tag. */
export const RELEASE_PREPARED_HEADING = '## Release Prepared';

/** The comment for a prepared release: what a human does now. */
export function preparedReport(result: ReleaseResult, request: Pick<ReleaseRequest, 'notes'>): string {
  const { tag, prepared } = result;
  if (prepared === undefined) throw new Error('the release is not prepared');
  const main = prepared.default_branch;
  const steps = [
    ...(prepared.merged ? [] : [`Merge #${prepared.pull_request} into \`${main}\` with a **merge commit** (no squash).`]),
    `Tag that merge commit. The tag is the approval for production:\n\n   \`\`\`bash\n   git fetch origin && git tag -a ${tag} -m "${tag}" origin/${main} && git push origin ${tag}\n   \`\`\`\n`,
    ...(prepared.base_branch !== main ? [`Merge \`${main}\` back into \`${prepared.base_branch}\` with a pull request, so the changelog and the tag reach the next release.`] : []),
  ];
  return [
    RELEASE_PREPARED_HEADING,
    '',
    `**${tag}** is ready: pull request #${prepared.pull_request} holds the state of \`${prepared.staging_branch}\` plus the version bump, and its checks passed. Symphony merged nothing and set no tag.`,
    '',
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    '',
    request.notes.trim(),
  ].join('\n');
}

export interface ReleaseDeps {
  client: GithubGraphqlClient;
  settings: ReleaseSettings;
  /** `tracker.provider.base_branch`; null = the bump pull request targets the default branch. */
  baseBranch: string | null;
  /** `tracker.provider.staging.branch`; a repository that has it only gets its releases prepared. Null: never. */
  stagingBranch?: string | null;
  rest: { fetch: typeof fetch; endpoint: string; token: string; timeoutMs: number };
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** `[major, minor, patch]` of `vX.Y.Z` / `X.Y.Z`; null for anything else. */
export function parseVersion(text: string): [number, number, number] | null {
  const match = VERSION.exec(text.trim());
  if (match === null) return null;
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])] as [number, number, number];
  return parts.every(Number.isSafeInteger) ? parts : null;
}

export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The highest `vX.Y.Z` among tag names (other tags are ignored); null without one. */
export function highestVersionTag(tags: readonly string[]): string | null {
  let best: { tag: string; version: [number, number, number] } | null = null;
  for (const tag of tags) {
    if (!tag.startsWith('v')) continue;
    const version = parseVersion(tag);
    if (version !== null && (best === null || compareVersions(version, best.version) > 0)) best = { tag, version };
  }
  return best?.tag ?? null;
}

/** Changed files outside `allowed` (and CHANGELOG.md); paths compared without a leading `./`. */
export function unexpectedFiles(changed: readonly string[], allowed: readonly string[]): string[] {
  const clean = (path: string) => path.trim().replace(/^\.\//, '');
  const permitted = new Set([...allowed.map(clean), CHANGELOG_FILE]);
  return changed.filter((path) => !permitted.has(clean(path)));
}

export async function publishRelease(deps: ReleaseDeps, request: ReleaseRequest): Promise<ReleaseResult> {
  const { client, settings } = deps;
  const gate = pullRequestGate({ client, repository: request.repository, settings, sleep: deps.sleep, now: deps.now });
  const optOut = settings.optOutLabel.trim().toLowerCase();
  const [owner, name] = request.repository.split('/');
  const merged: ReleaseResult['merged'] = { bump: null, release: null };
  let step: ReleaseStep = 'preconditions';
  let tag: string | null = null;

  const done = (status: ReleaseStatus, reason: string, releaseUrl: string | null, next: string): ReleaseResult => ({
    status,
    step,
    reason,
    tag,
    release_url: releaseUrl,
    merged,
    next,
  });

  try {
    const version = parseVersion(request.version);
    if (version === null) throw new Stop('failed', `"${request.version}" is not a version of the form X.Y.Z`);
    tag = `v${version.join('.')}`;
    if (request.notes.trim() === '') throw new Stop('failed', 'the release notes are empty');

    const repoResponse = await client.request<Json>(RELEASE_REPOSITORY_QUERY, {
      owner,
      name,
      issue: request.issueNumber,
      tag,
      qualifiedTag: `refs/tags/${tag}`,
    });
    assertNoGraphqlErrors(repoResponse.errors);
    const repository = obj(obj(repoResponse.data)?.repository);
    const repositoryId = str(repository?.id);
    const defaultBranch = str(obj(repository?.defaultBranchRef)?.name);
    if (repository === null || repositoryId === null || defaultBranch === null) {
      throw new Stop('failed', `repository ${request.repository} is not accessible or has no default branch`);
    }
    const existingRelease = str(obj(repository.release)?.url);
    if (existingRelease !== null) {
      step = 'tag';
      return done('published', `the GitHub release ${tag} exists already`, existingRelease, 'Nothing is left to do: Symphony closed the issue. End your turn.');
    }
    const staging = await stagingBranch();
    // A prepared release is merged by a human anyway, so the opt-out label has nothing to stop there.
    if (staging === null && labelNames(repository.issue).includes(optOut)) throw new Stop('failed', `the release issue has the label "${settings.optOutLabel}"`);
    const last = highestVersionTag(nodes(repository.refs).map((ref) => String(ref.name ?? '')));
    const lastVersion = last === null ? null : parseVersion(last);
    if (lastVersion !== null && compareVersions(version, lastVersion) <= 0) {
      throw new Stop('failed', `${tag} is not higher than the last release ${last}`);
    }
    // Only the newest 100 tags are read: an older tag of the same name still stops the release.
    if (obj(repository.ref) !== null) {
      throw new Stop('failed', `the tag ${tag} exists already without a GitHub release (tagged by hand?); pick a higher version or release that tag by hand`);
    }
    const base = deps.baseBranch ?? defaultBranch;
    if (staging !== null) return await prepare(staging, defaultBranch, base);

    // Step 2: the version bump into the base branch.
    step = 'merge_bump';
    let bump = await gate.read(request.pullRequest);
    if (bump === null) throw new Stop('failed', `pull request #${request.pullRequest} does not exist`);
    if (bump.baseRefName !== base) throw new Stop('failed', `pull request #${request.pullRequest} targets \`${String(bump.baseRefName)}\`, not the base branch \`${base}\``);
    const files = obj(bump.files);
    const changed = nodes(files).map((file) => String(file.path ?? ''));
    const total = typeof files?.totalCount === 'number' ? files.totalCount : changed.length;
    if (total > changed.length) throw new Stop('failed', `pull request #${request.pullRequest} changes ${total} files; a version bump changes only a few`);
    const extra = unexpectedFiles(changed, request.files);
    if (extra.length > 0) {
      throw new Stop(
        'failed',
        `pull request #${request.pullRequest} changes files other than the declared version files and ${CHANGELOG_FILE}: ${extra.join(', ')}. ` +
          'A release must not carry code past the review; move those changes to their own issue',
      );
    }
    if (bump.merged === true) {
      merged.bump = request.pullRequest;
    } else if (bump.state !== 'OPEN') {
      throw new Stop('failed', `pull request #${request.pullRequest} is closed without being merged`);
    } else {
      if (labelNames(bump).includes(optOut)) throw new Stop('failed', `pull request #${request.pullRequest} has the label "${settings.optOutLabel}"`);
      if (bump.isDraft === true) throw new Stop('failed', `pull request #${request.pullRequest} is a draft`);
      bump = await gate.mergeWhenGreen(request.pullRequest, `${tag}: Version (#${request.pullRequest})`);
      merged.bump = request.pullRequest;
    }
    let target = str(obj(bump.mergeCommit)?.oid);

    // Step 3: base branch -> default branch.
    if (base !== defaultBranch) {
      step = 'merge_release';
      const title = `Release ${tag}`;
      const branches = await client.request<Json>(RELEASE_BRANCH_PULL_REQUESTS_QUERY, { owner, name, head: base, base: defaultBranch });
      assertNoGraphqlErrors(branches.errors);
      const branchRepo = obj(obj(branches.data)?.repository);
      const previous = nodes(branchRepo?.merged).find((pr) => String(pr.title ?? '').trim() === title);
      if (previous !== undefined) {
        merged.release = typeof previous.number === 'number' ? previous.number : null;
        target = str(obj(previous.mergeCommit)?.oid) ?? target;
      } else {
        let number = nodes(branchRepo?.open)[0]?.number;
        if (typeof number !== 'number') {
          const created = await client.request<Json>(CREATE_PULL_REQUEST_MUTATION, {
            repositoryId,
            base: defaultBranch,
            head: base,
            title,
            body: request.notes,
            draft: false,
          });
          if (created.errors.length > 0) throw new Stop('failed', `GitHub refused the release pull request: ${created.errors.map((e) => e.message).join('; ')}`);
          number = obj(obj(obj(created.data)?.createPullRequest)?.pullRequest)?.number;
          if (typeof number !== 'number') throw new Stop('failed', 'GitHub created no release pull request');
        }
        const release = await gate.mergeWhenGreen(number, `${title} (#${number})`);
        merged.release = number;
        target = str(obj(release.mergeCommit)?.oid);
      }
    }

    // Step 4: tag and GitHub release.
    step = 'tag';
    const url = await createRelease(tag, target, request.notes);
    return done('published', `${tag} is released`, url, 'Nothing is left to do: Symphony posted the report and closed the issue. End your turn.');
  } catch (error) {
    if (error instanceof Stop) {
      const next =
        error.status === 'pending'
          ? 'Call publish_release again with the same arguments; it continues where it stopped.'
          : 'Explain the reason on the issue and move it to Blocked; once fixed, a new run continues where this one stopped.';
      return done(error.status, error.reason, null, next);
    }
    const message = error instanceof TrackerError ? error.message : errorMessage(error);
    return done('failed', `publish_release failed: ${message}`, null, 'Explain the reason on the issue and move it to Blocked.');
  }

  /** The configured staging branch if this repository has it, else null (the release is published right away). */
  async function stagingBranch(): Promise<string | null> {
    const branch = deps.stagingBranch ?? null;
    if (branch === null) return null;
    const response = await client.request<Json>(BRANCH_QUERY, { owner, name, qualifiedName: `refs/heads/${branch}` });
    assertNoGraphqlErrors(response.errors);
    return obj(obj(obj(response.data)?.repository)?.ref) !== null ? branch : null;
  }

  /** Checks the release pull request into the default branch and leaves the merge and the tag to a human. */
  async function prepare(staging: string, defaultBranch: string, base: string): Promise<ReleaseResult> {
    step = 'prepare';
    const number = request.pullRequest;
    const head = `release/${tag}`;
    const title = `Release ${tag}`;
    const body = `${request.notes.trim()}\n\nCloses #${request.issueNumber}`;
    const strict = pullRequestGate({
      client,
      repository: request.repository,
      settings,
      requireChecks: true,
      conflictHint: `merge \`${defaultBranch}\` back into \`${base}\`, bring that to \`${staging}\` with a /staging issue, then release again`,
      sleep: deps.sleep,
      now: deps.now,
    });
    const pr = await strict.read(number);
    if (pr === null) throw new Stop('failed', `pull request #${number} does not exist`);
    if (pr.baseRefName !== defaultBranch) {
      throw new Stop('failed', `pull request #${number} targets \`${String(pr.baseRefName)}\`; with the staging branch \`${staging}\` a release goes from \`${head}\` straight into \`${defaultBranch}\``);
    }
    // Never the staging or base branch itself: GitHub's "delete head branches" would delete it after the merge.
    if (pr.headRefName !== head) throw new Stop('failed', `pull request #${number} comes from \`${String(pr.headRefName)}\`, not from \`${head}\``);
    if (pr.merged !== true && pr.state !== 'OPEN') throw new Stop('failed', `pull request #${number} is closed without being merged`);
    if (pr.merged !== true) {
      const extra = unexpectedFiles(await filesOnTopOf(staging, head), request.files);
      if (extra.length > 0) {
        throw new Stop(
          'failed',
          `\`${head}\` changes files that are not on \`${staging}\` besides the declared version files and ${CHANGELOG_FILE}: ${extra.join(', ')}. ` +
            `Branch it from \`origin/${staging}\`: a release only carries what was on staging`,
        );
      }
      if (pr.isDraft === true) throw new Stop('failed', `pull request #${number} is a draft`);
      const updated = await client.request<Json>(UPDATE_PULL_REQUEST_MUTATION, { pullRequestId: pr.id, title, body });
      if (updated.errors.length > 0) throw new Stop('failed', `GitHub refused to update pull request #${number}: ${updated.errors.map((e) => e.message).join('; ')}`);
    }
    const green = await strict.waitUntilGreen(number);
    const isMerged = green.merged === true;
    return {
      ...done(
        'prepared',
        isMerged ? `pull request #${number} is merged; a human pushes the tag ${tag}` : `pull request #${number} is ready; a human merges it and pushes the tag ${tag}`,
        null,
        'Nothing is left to do: Symphony posted what the human does now and handed the issue over. End your turn; do not merge and do not tag.',
      ),
      prepared: { pull_request: number, url: str(green.url), merged: isMerged, default_branch: defaultBranch, staging_branch: staging, base_branch: base },
    };
  }

  /** Files `head` changes on top of its common ancestor with `branch` (REST; GraphQL cannot compare files of two refs). */
  async function filesOnTopOf(branch: string, head: string): Promise<string[]> {
    const { rest } = deps;
    const range = `${encodeURIComponent(branch)}...${encodeURIComponent(head)}`;
    const response = await rest.fetch(`${restBase(rest.endpoint)}/repos/${request.repository}/compare/${range}`, {
      headers: { Authorization: `Bearer ${rest.token}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(rest.timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) throw new Stop('failed', `GitHub could not compare \`${branch}\` with \`${head}\`: HTTP ${response.status} ${text.slice(0, 200)}`);
    const files = obj(JSON.parse(text))?.files;
    if (!Array.isArray(files)) throw new Stop('failed', `GitHub returned no files for \`${branch}...${head}\``);
    if (files.length >= COMPARE_FILES_LIMIT) throw new Stop('failed', `\`${head}\` changes ${files.length} or more files on top of \`${branch}\`; a version bump changes only a few`);
    // A rename counts with both names, so moving a file does not hide it behind a version file's name.
    return files.map(obj).flatMap((file) => [str(file?.filename), str(file?.previous_filename)].filter((path) => path !== null));
  }

  /** REST `POST /repos/{repo}/releases`, creating the tag on `target` (null: the default branch). Returns the release's URL. */
  async function createRelease(tagName: string, target: string | null, notes: string): Promise<string | null> {
    const { rest } = deps;
    const response = await rest.fetch(`${restBase(rest.endpoint)}/repos/${request.repository}/releases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rest.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag_name: tagName, name: tagName, body: notes, ...(target !== null ? { target_commitish: target } : {}) }),
      signal: AbortSignal.timeout(rest.timeoutMs),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) throw new Stop('failed', `GitHub refused the release ${tagName}: HTTP ${response.status} ${text.slice(0, 200)}`);
    try {
      return str(obj(JSON.parse(text))?.html_url);
    } catch {
      return null;
    }
  }
}
