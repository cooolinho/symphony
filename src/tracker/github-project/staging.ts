import { errorMessage } from '../../util/errors.ts';
import { TrackerError } from '../types.ts';
import { evaluateRollup, compileIgnoreGlobs } from './checks.ts';
import type { GithubGraphqlClient } from './client.ts';
import { assertNoGraphqlErrors } from './client.ts';
import { labelNames, nodes, obj, pullRequestGate, Stop, str, type Json } from './pull-request-gate.ts';
import { CREATE_PULL_REQUEST_MUTATION, CREATE_REF_MUTATION, STAGING_REPOSITORY_QUERY, UPDATE_PULL_REQUEST_MUTATION, UPDATE_REF_MUTATION } from './queries.ts';
import type { StagingSettings } from './settings.ts';

/**
 * `publish_staging`: brings the base branch to the staging branch as one package. The repository's own workflow deploys
 * a push to the staging branch; Symphony only merges.
 *
 * The package is a snapshot: the branch `symphony/staging-<issue>` on the base branch's head. So the checks, the
 * overview and the merge all mean the same commit while the agents keep merging into the base branch, and GitHub's
 * "delete head branches" deletes the snapshot instead of the base branch. The merge is always a merge commit: after a
 * squash the next package would conflict with its own predecessor.
 */

export const STAGING_REPORT_HEADING = '## Staging Report';

export interface StagingRequest {
  /** `owner/name` of the staging issue's repository. */
  repository: string;
  issueNumber: number;
  /** One line for the pull request title; the merge commit carries it too. */
  title: string;
  /** Overview of the package (Markdown): the body of the pull request. */
  notes: string;
}

export interface StagingResult {
  status: 'published' | 'pending' | 'failed';
  reason: string;
  pull_request: number | null;
  pull_request_url: string | null;
  /** Commit of the base branch the package consists of. */
  commit: string | null;
  /** What to do next, for the agent. */
  next: string;
  /** Board column of the staging issue after the call (set once the package is merged). */
  issue_status?: string;
  /** Problems after the merge (report comment, closing, moving the issue). */
  warnings?: string[];
}

export interface StagingDeps {
  client: GithubGraphqlClient;
  settings: StagingSettings;
  baseBranch: string;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function snapshotBranch(issueNumber: number): string {
  return `symphony/staging-${issueNumber}`;
}

/** The report comment for a merged package. */
export function stagingReport(result: StagingResult, request: Pick<StagingRequest, 'notes'>, branch: string): string {
  return [
    STAGING_REPORT_HEADING,
    '',
    `**Merged into \`${branch}\`:** #${result.pull_request}${result.commit !== null ? ` (${result.commit.slice(0, 7)})` : ''}`,
    `The push to \`${branch}\` starts the repository's deploy workflow; Symphony does not wait for it.`,
    '',
    request.notes.trim(),
  ].join('\n');
}

export async function publishStaging(deps: StagingDeps, request: StagingRequest): Promise<StagingResult> {
  const { client, settings, baseBranch: base } = deps;
  const staging = settings.branch;
  const snapshot = snapshotBranch(request.issueNumber);
  const [owner, name] = request.repository.split('/');
  const gate = pullRequestGate({
    client,
    repository: request.repository,
    settings: { ...settings, method: 'MERGE' },
    requireChecks: true,
    conflictHint: `\`${staging}\` has commits of its own: merge it back into \`${base}\` first`,
    sleep: deps.sleep,
    now: deps.now,
  });
  let number: number | null = null;
  let url: string | null = null;
  let commit: string | null = null;
  const done = (status: StagingResult['status'], reason: string, next: string): StagingResult => ({
    status,
    reason,
    pull_request: number,
    pull_request_url: url,
    commit,
    next,
  });

  try {
    const title = request.title.trim().replace(/\s+/g, ' ');
    if (title === '') throw new Stop('failed', 'the title is empty');
    if (request.notes.trim() === '') throw new Stop('failed', 'the notes are empty');
    const response = await client.request<Json>(STAGING_REPOSITORY_QUERY, {
      owner,
      name,
      issue: request.issueNumber,
      base,
      staging,
      snapshot,
      qualifiedBase: `refs/heads/${base}`,
      qualifiedStaging: `refs/heads/${staging}`,
      qualifiedSnapshot: `refs/heads/${snapshot}`,
    });
    assertNoGraphqlErrors(response.errors);
    const repository = obj(obj(response.data)?.repository);
    const repositoryId = str(repository?.id);
    if (repository === null || repositoryId === null) throw new Stop('failed', `repository ${request.repository} is not accessible`);
    if (str(obj(repository.defaultBranchRef)?.name) === staging) throw new Stop('failed', `\`${staging}\` is the default branch; a staging package never goes there`);
    const optOut = settings.optOutLabel.trim().toLowerCase();
    if (labelNames(repository.issue).includes(optOut)) throw new Stop('failed', `the staging issue has the label "${settings.optOutLabel}"`);
    const head = str(obj(obj(repository.base)?.target)?.oid);
    if (head === null) throw new Stop('failed', `the repository has no branch \`${base}\``);
    if (obj(repository.staging) === null) {
      throw new Stop('failed', `the repository has no branch \`${staging}\`; a human creates it once, e.g. \`git push origin origin/${base}:refs/heads/${staging}\` (this can already start a deploy)`);
    }
    const existing = obj(repository.snapshot);
    const snapshotId = str(existing?.id);
    const snapshotHead = str(obj(existing?.target)?.oid);
    // Seen from the snapshot: commits the base branch has on top, and commits it does not have at all.
    const ahead = Number(obj(existing?.compare)?.aheadBy ?? 0);
    const foreign = Number(obj(existing?.compare)?.behindBy ?? 0);

    const open = nodes(repository.open)[0];
    let fresh = false;
    if (open !== undefined && typeof open.number === 'number') {
      number = open.number;
      url = str(open.url);
      commit = snapshotHead;
      if (foreign > 0) throw new Stop('failed', `\`${snapshot}\` has ${foreign} commit(s) that are not in \`${base}\`; a package carries only merged work. Close pull request #${number} and delete the branch`);
      // A package that failed is renewed once the base branch has moved on, e.g. with the fix.
      if (ahead > 0 && snapshotId !== null && (await stuck(number))) {
        await write(UPDATE_REF_MUTATION, { refId: snapshotId, oid: head, force: false }, `move \`${snapshot}\``);
        await write(UPDATE_PULL_REQUEST_MUTATION, { pullRequestId: open.id, title, body: body() }, `update pull request #${number}`);
        commit = head;
        fresh = true;
      }
    } else {
      if (Number(obj(obj(repository.staging)?.compare)?.aheadBy ?? 0) === 0) {
        const merged = nodes(repository.merged)[0];
        if (merged === undefined) throw new Stop('failed', `\`${staging}\` already contains everything in \`${base}\`; there is nothing to deliver`);
        number = typeof merged.number === 'number' ? merged.number : null;
        url = str(merged.url);
        commit = str(merged.headRefOid);
        return done('published', `pull request #${number} is merged into ${staging} already`, NEXT_PUBLISHED);
      }
      // A leftover of an earlier package of this issue is moved, whatever it points to.
      if (snapshotId === null) await write(CREATE_REF_MUTATION, { repositoryId, name: `refs/heads/${snapshot}`, oid: head }, `create \`${snapshot}\``);
      else if (snapshotHead !== head) await write(UPDATE_REF_MUTATION, { refId: snapshotId, oid: head, force: true }, `move \`${snapshot}\``);
      const created = await write(CREATE_PULL_REQUEST_MUTATION, { repositoryId, base: staging, head: snapshot, title, body: body(), draft: false }, 'open the staging pull request');
      const pullRequest = obj(obj(created?.createPullRequest)?.pullRequest);
      if (typeof pullRequest?.number !== 'number') throw new Stop('failed', 'GitHub created no staging pull request');
      number = pullRequest.number;
      url = str(pullRequest.url);
      commit = head;
      fresh = true;
    }

    // The head commit may still show only the checks of its push; those of the pull request register a moment later.
    if (fresh) await gate.pause(`pull request #${number} is open, its checks are starting`);
    const current = await gate.read(number);
    if (current !== null && labelNames(current).includes(optOut)) throw new Stop('failed', `pull request #${number} has the label "${settings.optOutLabel}"`);
    if (current?.isDraft === true) throw new Stop('failed', `pull request #${number} is a draft`);
    await gate.mergeWhenGreen(number, `${title} (#${number})`);
    return done('published', `pull request #${number} is merged into ${staging}`, NEXT_PUBLISHED);
  } catch (error) {
    if (error instanceof Stop) {
      const next =
        error.status === 'pending'
          ? 'Call publish_staging again with the same arguments; it continues where it stopped.'
          : 'Explain the reason on the issue and move it to Blocked; once fixed, a new run continues where this one stopped.';
      return done(error.status, error.reason, next);
    }
    const message = error instanceof TrackerError ? error.message : errorMessage(error);
    return done('failed', `publish_staging failed: ${message}`, 'Explain the reason on the issue and move it to Blocked.');
  }

  function body(): string {
    return `${request.notes.trim()}\n\nStaging issue: #${request.issueNumber}`;
  }

  /** Failing checks or a conflict: waiting does not help, a newer base branch may. */
  async function stuck(pullRequest: number): Promise<boolean> {
    const pr = await gate.read(pullRequest);
    if (pr === null || pr.state !== 'OPEN') return false;
    return pr.mergeable === 'CONFLICTING' || evaluateRollup(pr.commits, request.repository, compileIgnoreGlobs(settings.ignore)).state === 'failure';
  }

  async function write(mutation: string, variables: Json, what: string): Promise<Json | null> {
    const result = await client.request<Json>(mutation, variables);
    if (result.errors.length > 0) throw new Stop('failed', `GitHub refused to ${what}: ${result.errors.map((e) => e.message).join('; ')}`);
    return obj(result.data);
  }
}

const NEXT_PUBLISHED = 'Nothing is left to do: Symphony posted the report and closed the issue. End your turn.';
