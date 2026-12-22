import { promises as fs } from 'node:fs';
import { errorMessage } from '../../util/errors.ts';
import { MOCKUP_PATH_TRAILER, type RenderedMockup, type RenderRequest } from '../../mockups/render.ts';
import { compileIgnoreGlobs, evaluateRollup } from './checks.ts';
import type { GithubGraphqlClient } from './client.ts';
import { assertNoGraphqlErrors } from './client.ts';
import { CHECKS_GRACE_MS, labelNames, nodes, obj, pullRequestGate, Stop, str, type Json } from './pull-request-gate.ts';
import { CREATE_COMMIT_ON_BRANCH_MUTATION, CREATE_PULL_REQUEST_MUTATION, CREATE_REF_MUTATION, MOCKUP_REPOSITORY_QUERY, REPOSITORY_QUERY, UPDATE_REF_MUTATION } from './queries.ts';
import type { AutoMergeSettings, MockupSettings } from './settings.ts';

/**
 * `publish_mockup_images`: HTML mockups of a concept as PNG images in the repository, for `/concept` to embed.
 *
 * Every image is one commit (GraphQL `createCommitOnBranch`, no git in the workspace) on `symphony/concept-images-<issue>`,
 * and that branch has a pull request into the base branch. The issues embed an image by the SHA of its commit:
 * GitHub keeps the commits of a pull request under `refs/pull/<n>/head` for good, so the link works at once, after a
 * squash merge and after the branch is deleted. Nothing goes to the base branch directly; once the pull request is
 * merged (by the gate below or by a human), the PNG lies next to its HTML file there.
 *
 * Each commit carries the image path and the source hash (`render-child.ts`) as trailers: a second call with unchanged
 * sources finds them and commits nothing.
 */

export { MOCKUP_PATH_TRAILER };
export const MOCKUP_SOURCE_TRAILER = 'Symphony-Mockup-Source';

export function mockupBranch(issueNumber: number): string {
  return `symphony/concept-images-${issueNumber}`;
}

/** The image path and source hash of a mockup commit message; null for any other commit. */
export function parseMockupTrailers(message: string): { path: string; source: string } | null {
  const path = new RegExp(`^${MOCKUP_PATH_TRAILER}:[ \\t]*(\\S.*?)[ \\t]*$`, 'm').exec(message)?.[1];
  const source = new RegExp(`^${MOCKUP_SOURCE_TRAILER}:[ \\t]*([0-9a-f]{64})[ \\t]*$`, 'm').exec(message)?.[1];
  return path === undefined || source === undefined ? null : { path, source };
}

export interface MockupRequest {
  /** `owner/name` of the concept issue's repository. */
  repository: string;
  issueNumber: number;
  /** Absolute path of the session's workspace. */
  workspacePath: string;
  conceptDir: string;
  paths: string[];
}

export interface MergeMockupRequest {
  repository: string;
  issueNumber: number;
  /** Labels of the concept issue (the opt-out label there keeps the pull request open). */
  issueLabels: string[];
}

export interface MockupFile {
  html: string;
  path: string;
  status: 'rendered' | 'unchanged' | 'existing' | 'failed';
  /** Commit that holds the image (embed with this SHA); null for `existing` (use the concept's commit) and `failed`. */
  commit: string | null;
  /** Workspace path of the rendered image for the Read tool, in this session only; null when nothing was rendered. */
  local_path: string | null;
  reason?: string;
}

export interface MockupPullRequest {
  number: number;
  url: string | null;
  state: 'open' | 'merged' | 'closed';
  note: string;
}

export interface MockupResult {
  files: MockupFile[];
  pull_request: MockupPullRequest | null;
  branch: string;
  base: string | null;
  warnings?: string[];
}

export interface MockupDeps {
  client: GithubGraphqlClient;
  settings: MockupSettings;
  /** `tracker.provider.base_branch`; null = the repository's default branch. */
  baseBranch: string | null;
  autoMerge: AutoMergeSettings | null;
  render: (request: RenderRequest) => Promise<RenderedMockup[]>;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface MockupCommit {
  oid: string;
  path: string;
  source: string;
  /** The pull request that holds the commit; null for a commit only on the branch. */
  pullRequest: Json | null;
}

const OPEN_NOTE = 'open: a human merges it; until then the images are reachable through their commit';

export async function publishMockupImages(deps: MockupDeps, request: MockupRequest): Promise<MockupResult> {
  const branch = mockupBranch(request.issueNumber);
  const rendered = await deps.render({ workspacePath: request.workspacePath, conceptDir: request.conceptDir, paths: request.paths });
  const files: MockupFile[] = rendered.map((file) => ({
    html: file.html,
    path: file.path,
    status: file.status,
    commit: null,
    local_path: file.localPath,
    ...(file.reason !== undefined ? { reason: file.reason } : {}),
  }));
  const pending = rendered.flatMap((file, index) => (file.status === 'rendered' ? [{ file, result: files[index] as MockupFile }] : []));
  if (pending.length === 0) return { files, pull_request: null, branch, base: deps.baseBranch };

  const warnings: string[] = [];
  let base: string | null = deps.baseBranch;
  let pullRequest: MockupPullRequest | null = null;
  const done = new Set<MockupFile>();
  try {
    base ??= await defaultBranch(deps.client, request.repository, branch);
    const repository = await readRepository(deps.client, request.repository, base, branch);
    const repositoryId = str(repository.id);
    const baseHead = str(obj(obj(repository.base)?.target)?.oid);
    if (repositoryId === null || baseHead === null) throw new Error(`the repository has no branch \`${base}\``);
    const pulls = ownPullRequests(repository, base);
    const images = obj(repository.images);
    const imagesId = str(images?.id);
    let head = str(obj(images?.target)?.oid);
    const commits = mockupCommits(obj(images?.target), pulls);
    const open = pulls.find((pr) => pr.state === 'OPEN') ?? null;

    // Unchanged sources: the newest commit of the image already holds them.
    const toCommit: typeof pending = [];
    const unchanged = new Map<MockupFile, MockupCommit>();
    for (const entry of pending) {
      const latest = commits.find((commit) => commit.path === entry.file.path);
      if (latest !== undefined && latest.source === entry.file.source) {
        Object.assign(entry.result, { status: 'unchanged', commit: latest.oid });
        unchanged.set(entry.result, latest);
      } else {
        toCommit.push(entry);
      }
    }
    // The branch starts again from the base branch: it is gone, or it still holds a merged or closed pull request.
    const fresh = toCommit.length > 0 && (imagesId === null || head === null || (open === null && pulls[0] !== undefined && head === str(pulls[0].headRefOid)));
    if (fresh) {
      // An unchanged image of a pull request closed without merge would miss the new one: commit it again.
      for (const entry of pending) {
        if (unchanged.get(entry.result)?.pullRequest?.state === 'CLOSED') {
          unchanged.delete(entry.result);
          Object.assign(entry.result, { status: 'rendered', commit: null });
          toCommit.push(entry);
        }
      }
    }
    for (const [result, latest] of unchanged) {
      done.add(result);
      if (latest.pullRequest !== null) pullRequest ??= describePullRequest(latest.pullRequest);
    }
    // Unchanged images whose commits are only on the branch, in no pull request: an earlier call could not open it.
    const unopened = open === null && [...unchanged.values()].some((commit) => commit.pullRequest === null);
    if (toCommit.length === 0 && !unopened) return finish();

    if (toCommit.length === 0) {
      // Nothing to commit; only the pull request below is missing.
    } else if (imagesId === null || head === null) {
      await write(CREATE_REF_MUTATION, { repositoryId, name: `refs/heads/${branch}`, oid: baseHead }, `create \`${branch}\``);
      head = baseHead;
    } else if (fresh) {
      // The branch of a merged or closed pull request: start the next one from the base branch.
      await write(UPDATE_REF_MUTATION, { refId: imagesId, oid: baseHead, force: true }, `move \`${branch}\``);
      head = baseHead;
    }

    let committed = 0;
    for (const { file, result } of toCommit) {
      try {
        const contents = (await fs.readFile(file.file as string)).toString('base64');
        const data = await write(
          CREATE_COMMIT_ON_BRANCH_MUTATION,
          {
            repository: request.repository,
            branch,
            expectedHeadOid: head,
            headline: `Mockup image ${file.path} (#${request.issueNumber})`,
            body: `Rendered from ${file.html} by Symphony (publish_mockup_images).\n\n${MOCKUP_PATH_TRAILER}: ${file.path}\n${MOCKUP_SOURCE_TRAILER}: ${file.source}`,
            additions: [{ path: file.path, contents }],
          },
          `commit ${file.path}`,
        );
        const oid = str(obj(obj(data?.createCommitOnBranch)?.commit)?.oid);
        if (oid === null) throw new Error('GitHub returned no commit');
        head = oid;
        committed += 1;
        Object.assign(result, { commit: oid });
      } catch (error) {
        Object.assign(result, { status: 'failed', local_path: null, reason: `github: ${errorMessage(error)}` });
      }
      done.add(result);
    }

    if (open !== null) {
      pullRequest = describePullRequest(open);
    } else if (committed > 0 || unopened) {
      try {
        const created = await write(
          CREATE_PULL_REQUEST_MUTATION,
          { repositoryId, base, head: branch, title: `Mockup images for concept #${request.issueNumber}`, body: pullRequestBody(request.issueNumber, base), draft: false },
          'open the pull request of the images',
        );
        const pr = obj(obj(created?.createPullRequest)?.pullRequest);
        if (typeof pr?.number !== 'number') throw new Error('GitHub created no pull request');
        pullRequest = { number: pr.number, url: str(pr.url), state: 'open', note: OPEN_NOTE };
      } catch (error) {
        warnings.push(`the images are committed to \`${branch}\`, but its pull request into \`${base}\` could not be opened: ${errorMessage(error)}`);
      }
    }
    return finish();
  } catch (error) {
    for (const { result } of pending) {
      if (!done.has(result)) Object.assign(result, { status: 'failed', local_path: null, reason: `github: ${errorMessage(error)}` });
    }
    return finish();
  }

  function finish(): MockupResult {
    return { files, pull_request: pullRequest, branch, base, ...(warnings.length > 0 ? { warnings } : {}) };
  }

  async function write(mutation: string, variables: Json, what: string): Promise<Json | null> {
    const result = await deps.client.request<Json>(mutation, variables);
    if (result.errors.length > 0) throw new Error(`GitHub refused to ${what}: ${result.errors.map((e) => e.message).join('; ')}`);
    return obj(result.data);
  }
}

/**
 * `publish_mockup_images` with `merge: true`: merges the open pull request of the images through the gate of
 * `publish_staging`, when `auto_merge` is on, the base branch is not the default branch and no opt-out label is set.
 * Otherwise, and when the checks do not finish within `checks.wait_ms`, the pull request stays open with the reason.
 */
export async function mergeMockupPullRequest(deps: MockupDeps, request: MergeMockupRequest): Promise<MockupResult> {
  const branch = mockupBranch(request.issueNumber);
  let base: string | null = deps.baseBranch;
  try {
    base ??= await defaultBranch(deps.client, request.repository, branch);
    const repository = await readRepository(deps.client, request.repository, base, branch);
    const pulls = ownPullRequests(repository, base);
    const open = pulls.find((pr) => pr.state === 'OPEN');
    const result = (pullRequest: MockupPullRequest | null, warnings: string[] = []): MockupResult => ({
      files: [],
      pull_request: pullRequest,
      branch,
      base,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    if (open === undefined) {
      return result(pulls[0] === undefined ? null : describePullRequest(pulls[0]), pulls[0] === undefined ? [`\`${branch}\` has no pull request; nothing to merge`] : []);
    }
    const number = open.number as number;
    const url = str(open.url);
    const stays = (note: string): MockupResult => result({ number, url, state: 'open', note });
    const branchHead = str(obj(obj(repository.images)?.target)?.oid);
    if (branchHead === null || str(open.headRefOid) !== branchHead) {
      return stays(`open: its head is not the head of \`${branch}\`, a human merges it`);
    }
    const autoMerge = deps.autoMerge;
    if (autoMerge === null) return stays('open: auto_merge is off, a human merges it');
    if (base === str(obj(repository.defaultBranchRef)?.name)) return stays(`open: \`${base}\` is the default branch, a human merges it`);
    const optOut = autoMerge.optOutLabel.trim().toLowerCase();
    if (labelNames(open).includes(optOut) || request.issueLabels.some((label) => label.trim().toLowerCase() === optOut)) {
      return stays(`open: the label "${autoMerge.optOutLabel}" keeps it for a human`);
    }
    const now = deps.now ?? Date.now;
    const gate = pullRequestGate({
      client: deps.client,
      repository: request.repository,
      settings: { method: autoMerge.method, waitMs: deps.settings.waitMs, pollMs: deps.settings.pollMs, ignore: deps.settings.ignore },
      requireChecks: false,
      sleep: deps.sleep,
      now,
    });
    try {
      // A new pull request shows its checks only after a moment; without any by then, it has none.
      const ignore = compileIgnoreGlobs(deps.settings.ignore);
      for (;;) {
        const pr = await gate.read(number);
        const opened = Date.parse(String(pr?.createdAt ?? ''));
        if (pr === null || evaluateRollup(pr.commits, request.repository, ignore).state !== 'none' || Number.isNaN(opened) || now() - opened >= CHECKS_GRACE_MS) break;
        await gate.pause(`open: no check has run yet for pull request #${number}`);
      }
      await gate.mergeWhenGreen(number, `Mockup images for concept #${request.issueNumber} (#${number})`, mergeBody(open, request.issueNumber));
      return result({ number, url, state: 'merged', note: `merged into \`${base}\`` });
    } catch (error) {
      if (error instanceof Stop) return stays(`open: ${error.reason}`);
      throw error;
    }
  } catch (error) {
    return { files: [], pull_request: null, branch, base, warnings: [`the pull request of the images could not be merged: ${errorMessage(error)}`] };
  }
}

async function defaultBranch(client: GithubGraphqlClient, repository: string, branch: string): Promise<string> {
  const [owner, name] = repository.split('/');
  const response = await client.request<Json>(REPOSITORY_QUERY, { owner, name, head: branch });
  assertNoGraphqlErrors(response.errors);
  const found = str(obj(obj(obj(response.data)?.repository)?.defaultBranchRef)?.name);
  if (found === null) throw new Error(`repository ${repository} has no default branch`);
  return found;
}

async function readRepository(client: GithubGraphqlClient, repository: string, base: string, branch: string): Promise<Json> {
  const [owner, name] = repository.split('/');
  const response = await client.request<Json>(MOCKUP_REPOSITORY_QUERY, {
    owner,
    name,
    branch,
    qualifiedBase: `refs/heads/${base}`,
    qualifiedBranch: `refs/heads/${branch}`,
  });
  assertNoGraphqlErrors(response.errors);
  const found = obj(obj(response.data)?.repository);
  if (found === null) throw new Error(`repository ${repository} is not accessible`);
  return found;
}

/**
 * The pull requests of the images branch that Symphony opened: from this repository (not a fork with a branch of the
 * same name, which anyone can open) and into the base branch. Newest first.
 */
function ownPullRequests(repository: Json, base: string): Json[] {
  return nodes(repository.pullRequests).filter((pr) => pr.isCrossRepository === false && pr.baseRefName === base);
}

/**
 * The mockup commits, newest first: the branch's history (it holds commits whose pull request could not be opened), then
 * the commits of the branch's pull requests (newest first, commits from the end; merged ones outlive the branch).
 * A commit of the history belongs to the pull request that lists it or whose head the branch still is, whatever its
 * state; null only when no pull request holds it.
 */
function mockupCommits(head: Json | null, pulls: Json[]): MockupCommit[] {
  const found: MockupCommit[] = [];
  const add = (commit: Json | null, pullRequest: Json | null): void => {
    const oid = str(commit?.oid);
    const trailers = parseMockupTrailers(String(commit?.message ?? ''));
    if (oid !== null && trailers !== null) found.push({ oid, ...trailers, pullRequest });
  };
  const holder = new Map<string, Json>();
  for (const pullRequest of [...pulls].reverse()) {
    for (const node of nodes(pullRequest.commits)) {
      const oid = str(obj(node.commit)?.oid);
      if (oid !== null) holder.set(oid, pullRequest);
    }
  }
  const headOid = str(head?.oid);
  const atHead = headOid === null ? null : (pulls.find((pr) => str(pr.headRefOid) === headOid) ?? null);
  for (const commit of nodes(obj(head?.history))) add(commit, holder.get(String(commit.oid)) ?? atHead);
  for (const pullRequest of pulls) {
    for (const node of nodes(pullRequest.commits).reverse()) add(obj(node.commit), pullRequest);
  }
  return found;
}

/**
 * The message body of the merge: one `Symphony-Mockup-Path` line per image, so a squash merge keeps them whatever
 * the repository's default message, and a later call sees that Symphony rendered the image (and renders it again).
 */
function mergeBody(pr: Json, issueNumber: number): string {
  const paths = new Set<string>();
  for (const node of nodes(pr.commits)) {
    const trailers = parseMockupTrailers(String(obj(node.commit)?.message ?? ''));
    if (trailers !== null) paths.add(trailers.path);
  }
  return [`Rendered by Symphony from the HTML mockups of concept #${issueNumber}.`, '', ...[...paths].sort().map((p) => `${MOCKUP_PATH_TRAILER}: ${p}`)].join('\n');
}

function describePullRequest(pr: Json): MockupPullRequest {
  const state = pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open';
  const note =
    state === 'merged'
      ? `merged into \`${String(pr.baseRefName)}\``
      : state === 'closed'
        ? 'closed without merge: the images are reachable through their commit, but not in the base branch'
        : OPEN_NOTE;
  return { number: Number(pr.number), url: str(pr.url), state, note };
}

function pullRequestBody(issueNumber: number, base: string): string {
  return [
    `Images rendered by Symphony from the HTML mockups of concept #${issueNumber} (\`publish_mockup_images\`).`,
    '',
    `Each commit adds one PNG next to its HTML file; the issues of the concept embed it by the commit's SHA. Merging puts the images into \`${base}\`, so developers find them in their checkout.`,
  ].join('\n');
}
