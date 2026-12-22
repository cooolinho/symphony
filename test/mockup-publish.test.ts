import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import type { RenderedMockup, RenderRequest } from '../src/mockups/render.ts';
import type { GithubGraphqlClient, GraphqlResponse } from '../src/tracker/github-project/client.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import { mergeMockupPullRequest, mockupBranch, parseMockupTrailers, publishMockupImages, type MockupDeps, type MockupRequest } from '../src/tracker/github-project/mockups.ts';
import { parseMockups, type AutoMergeSettings, type MockupSettings } from '../src/tracker/github-project/settings.ts';
import type { Issue, ToolResult } from '../src/tracker/types.ts';

type Json = Record<string, unknown>;

interface FakeCommit {
  oid: string;
  message: string;
  files: Record<string, string>;
}

interface FakePr {
  number: number;
  base: string;
  head: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  createdAt: number;
  labels: string[];
  body: string;
  title: string;
  /** Commits of a merged or closed pull request (GitHub keeps them under refs/pull/<n>/head). */
  frozen?: FakeCommit[];
  headOid?: string;
  /** Opened from a fork with a branch of the same name. */
  fork?: boolean;
  checks: 'SUCCESS' | 'PENDING' | 'FAILURE' | 'none';
}

/** Branches as lists of commits and pull requests, behind the GraphQL client. */
class FakeRepo {
  clock = Date.parse('2026-12-01T00:00:00Z');
  defaultBranch = 'main';
  #next = 0;
  branches = new Map<string, FakeCommit[]>([
    ['main', [{ oid: 'base0', message: 'init', files: {} }]],
    ['develop', [{ oid: 'base0', message: 'init', files: {} }, { oid: 'base1', message: 'feature', files: {} }]],
  ]);
  prs: FakePr[] = [];
  ops: string[] = [];
  commits: Json[] = [];
  merges: Json[] = [];
  /** Operation name -> error message for the next call of it. */
  failNext = new Map<string, string>();

  head(branch: string): string {
    return (this.branches.get(branch)?.at(-1) as FakeCommit).oid;
  }

  client(): GithubGraphqlClient {
    return { request: async <T>(query: string, variables: Json) => this.graphql(query, variables) as GraphqlResponse<T> } as unknown as GithubGraphqlClient;
  }

  #prCommits(pr: FakePr): FakeCommit[] {
    if (pr.frozen !== undefined) return pr.frozen;
    const base = new Set((this.branches.get(pr.base) ?? []).map((c) => c.oid));
    return (this.branches.get(pr.head) ?? []).filter((c) => !base.has(c.oid));
  }

  #headOid(pr: FakePr): string {
    return pr.headOid ?? (this.branches.has(pr.head) ? this.head(pr.head) : (this.#prCommits(pr).at(-1)?.oid ?? 'gone'));
  }

  merge(pr: FakePr, deleteBranch = true): void {
    pr.frozen = this.#prCommits(pr);
    pr.headOid = this.#headOid(pr);
    pr.state = 'MERGED';
    const target = this.branches.get(pr.base) as FakeCommit[];
    target.push({ oid: `merge-${pr.number}`, message: 'merge', files: Object.assign({}, ...pr.frozen.map((c) => c.files)) });
    if (deleteBranch) this.branches.delete(pr.head);
  }

  graphql(query: string, variables: Json): { data: Json | null; errors: Array<{ message: string; type?: string }> } {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
    this.ops.push(op);
    const failure = this.failNext.get(op);
    if (failure !== undefined) {
      this.failNext.delete(op);
      return { data: null, errors: [{ message: failure }] };
    }
    const ok = (data: Json) => ({ data, errors: [] });
    switch (op) {
      case 'SymphonyRepository':
        return ok({ repository: { id: 'R_1', defaultBranchRef: { name: this.defaultBranch } } });
      case 'SymphonyMockupRepository': {
        const branch = String(variables.branch);
        const base = String(variables.qualifiedBase).replace('refs/heads/', '');
        assert.equal(String(variables.qualifiedBranch), `refs/heads/${branch}`);
        const pulls = this.prs.filter((pr) => pr.head === branch).sort((a, b) => b.createdAt - a.createdAt);
        return ok({
          repository: {
            id: 'R_1',
            defaultBranchRef: { name: this.defaultBranch },
            base: this.branches.has(base) ? { target: { oid: this.head(base) } } : null,
            images: this.branches.has(branch)
              ? { id: `REF_${branch}`, target: { oid: this.head(branch), history: { nodes: [...(this.branches.get(branch) as FakeCommit[])].reverse().map((c) => ({ oid: c.oid, message: c.message })) } } }
              : null,
            pullRequests: {
              nodes: pulls.map((pr) => ({
                id: `PR_${pr.number}`,
                number: pr.number,
                url: `https://github.com/acme/app/pull/${pr.number}`,
                state: pr.state,
                createdAt: new Date(pr.createdAt).toISOString(),
                baseRefName: pr.base,
                headRefOid: this.#headOid(pr),
                isCrossRepository: pr.fork === true,
                labels: { nodes: pr.labels.map((name) => ({ name })) },
                commits: { nodes: this.#prCommits(pr).map((c) => ({ commit: { oid: c.oid, message: c.message } })) },
              })),
            },
          },
        });
      }
      case 'SymphonyCreateRef': {
        const source = [...this.branches.values()].find((commits) => commits.at(-1)?.oid === variables.oid);
        assert.ok(source !== undefined);
        this.branches.set(String(variables.name).replace('refs/heads/', ''), [...source]);
        return ok({ createRef: { ref: { name: variables.name } } });
      }
      case 'SymphonyUpdateRef': {
        const branch = String(variables.refId).replace('REF_', '');
        const source = [...this.branches.values()].find((commits) => commits.at(-1)?.oid === variables.oid);
        assert.ok(source !== undefined && variables.force === true);
        this.branches.set(branch, [...source]);
        return ok({ updateRef: { ref: { name: branch } } });
      }
      case 'SymphonyCreateCommitOnBranch': {
        const branch = String(variables.branch);
        const commits = this.branches.get(branch);
        if (commits === undefined) return { data: null, errors: [{ message: `branch ${branch} does not exist` }] };
        if (commits.at(-1)?.oid !== variables.expectedHeadOid) return { data: null, errors: [{ message: 'Expected branch to point to another commit' }] };
        const additions = variables.additions as Array<{ path: string; contents: string }>;
        const oid = `c${++this.#next}`.padEnd(40, '0');
        const files = Object.fromEntries(additions.map((a) => [a.path, Buffer.from(a.contents, 'base64').toString()]));
        commits.push({ oid, message: `${String(variables.headline)}\n\n${String(variables.body)}`, files });
        this.commits.push({ ...variables, oid });
        return ok({ createCommitOnBranch: { commit: { oid } } });
      }
      case 'SymphonyCreatePullRequest': {
        const pr: FakePr = {
          number: 100 + this.prs.length,
          base: String(variables.base),
          head: String(variables.head),
          state: 'OPEN',
          createdAt: (this.clock += 1000),
          labels: [],
          title: String(variables.title),
          body: String(variables.body),
          checks: 'SUCCESS',
        };
        this.prs.push(pr);
        return ok({ createPullRequest: { pullRequest: { number: pr.number, url: `https://github.com/acme/app/pull/${pr.number}`, title: pr.title, isDraft: false } } });
      }
      case 'SymphonyReleasePullRequest': {
        const pr = this.prs.find((p) => p.number === variables.number);
        if (pr === undefined) return { data: { repository: { pullRequest: null } }, errors: [{ message: 'nope', type: 'NOT_FOUND' }] };
        const run = pr.checks === 'PENDING' ? { status: 'IN_PROGRESS', conclusion: null } : { status: 'COMPLETED', conclusion: pr.checks };
        return ok({
          repository: {
            pullRequest: {
              id: `PR_${pr.number}`,
              number: pr.number,
              url: `https://github.com/acme/app/pull/${pr.number}`,
              title: pr.title,
              state: pr.state,
              merged: pr.state === 'MERGED',
              isDraft: false,
              createdAt: new Date(pr.createdAt).toISOString(),
              baseRefName: pr.base,
              headRefName: pr.head,
              headRefOid: this.#headOid(pr),
              mergeable: 'MERGEABLE',
              mergeCommit: null,
              labels: { nodes: pr.labels.map((name) => ({ name })) },
              files: { totalCount: 0, nodes: [] },
              commits: {
                nodes: [
                  {
                    commit: {
                      oid: this.#headOid(pr),
                      statusCheckRollup:
                        pr.checks === 'none'
                          ? null
                          : { state: pr.checks, contexts: { totalCount: 1, nodes: [{ __typename: 'CheckRun', name: 'ci', ...run, detailsUrl: null, annotations: { nodes: [] } }] } },
                    },
                  },
                ],
              },
            },
          },
        });
      }
      case 'SymphonyMergePullRequest': {
        const pr = this.prs.find((p) => `PR_${p.number}` === variables.pullRequestId) as FakePr;
        assert.equal(variables.expectedHeadOid, this.#headOid(pr));
        this.merges.push({ pr: pr.number, method: variables.method, headline: variables.headline, body: variables.body });
        this.merge(pr);
        return ok({ mergePullRequest: { pullRequest: { number: pr.number, merged: true } } });
      }
      default:
        throw new Error(`unexpected GraphQL operation ${op}`);
    }
  }
}

const SETTINGS: MockupSettings = { maxFiles: 20, timeoutMs: 20_000, budgetMs: 150_000, waitMs: 60_000, pollMs: 20_000, ignore: [] };
const AUTO_MERGE: AutoMergeSettings = {
  onEnter: 'In review',
  doneState: null,
  onConflict: null,
  method: 'SQUASH',
  optOutLabel: 'manual-merge',
  onChecksFailed: null,
  checks: { waitForChecks: true, timeoutMs: 60_000, ignore: [] },
} as unknown as AutoMergeSettings;
const REQUEST: MockupRequest = { repository: 'acme/app', issueNumber: 42, workspacePath: '/ws', conceptDir: 'docs/shop', paths: ['docs/shop/checkout.html', 'docs/shop/cart.html'] };

/** A renderer stand-in: every HTML file renders to `png of <name>` with the source hash from `sources` (default `a…`). */
function fakeRender(sources: Record<string, string | { failed: string }> = {}): { render: (request: RenderRequest) => Promise<RenderedMockup[]>; calls: RenderRequest[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mockup-publish-'));
  const calls: RenderRequest[] = [];
  return {
    calls,
    render: async (request) => {
      calls.push(request);
      return request.paths.map((html) => {
        const png = html.replace(/\.html?$/, '.png');
        const source = sources[html] ?? 'a'.repeat(64);
        if (typeof source !== 'string') return { html, path: png, status: 'failed', localPath: null, file: null, source: null, reason: source.failed };
        if (source === 'existing') return { html, path: png, status: 'existing', localPath: null, file: null, source: null };
        const file = path.join(dir, path.basename(png));
        fs.writeFileSync(file, `png of ${html}`);
        return { html, path: png, status: 'rendered', localPath: `.issue-assets/mockups/${png}`, file, source };
      });
    },
  };
}

function deps(repo: FakeRepo, render = fakeRender().render, extra: Partial<MockupDeps> = {}): MockupDeps {
  return {
    client: repo.client(),
    settings: SETTINGS,
    baseBranch: 'develop',
    autoMerge: AUTO_MERGE,
    render,
    now: () => repo.clock,
    sleep: async (ms) => {
      repo.clock += ms;
    },
    ...extra,
  };
}

describe('publishMockupImages', () => {
  it('commits each rendered image next to its HTML file on the concept branch and opens one pull request', async () => {
    const repo = new FakeRepo();
    const result = await publishMockupImages(deps(repo), REQUEST);
    assert.equal(result.branch, 'symphony/concept-images-42');
    assert.equal(result.base, 'develop');
    assert.deepEqual(
      result.files.map((f) => [f.html, f.path, f.status, f.local_path]),
      [
        ['docs/shop/checkout.html', 'docs/shop/checkout.png', 'rendered', '.issue-assets/mockups/docs/shop/checkout.png'],
        ['docs/shop/cart.html', 'docs/shop/cart.png', 'rendered', '.issue-assets/mockups/docs/shop/cart.png'],
      ],
    );
    // Every file has the SHA of the commit that holds it, and that commit holds exactly this PNG at this path.
    const branch = repo.branches.get(mockupBranch(42)) as FakeCommit[];
    for (const file of result.files) {
      const commit = branch.find((c) => c.oid === file.commit);
      assert.ok(commit !== undefined, file.path);
      assert.deepEqual(commit.files, { [file.path]: `png of ${file.html}` });
      assert.deepEqual(parseMockupTrailers(commit.message), { path: file.path, source: 'a'.repeat(64) });
      assert.match(commit.message, new RegExp(`^Mockup image ${file.path} \\(#42\\)`));
    }
    assert.deepEqual(branch.map((c) => c.oid).slice(0, -2), ['base0', 'base1'], 'the branch starts at the base branch');
    assert.deepEqual(repo.commits.map((c) => c.expectedHeadOid), ['base1', result.files[0]?.commit]);
    // One pull request into the base branch; nothing is pushed to the base branch itself.
    assert.equal(repo.prs.length, 1);
    assert.deepEqual([repo.prs[0]?.base, repo.prs[0]?.head, repo.prs[0]?.title], ['develop', 'symphony/concept-images-42', 'Mockup images for concept #42']);
    assert.doesNotMatch(repo.prs[0]?.body ?? '', /closes|fixes|resolves/i);
    assert.equal(repo.head('develop'), 'base1');
    assert.deepEqual(result.pull_request, { number: 100, url: 'https://github.com/acme/app/pull/100', state: 'open', note: result.pull_request?.note });
    assert.equal(result.warnings, undefined);
  });

  it('a second call with unchanged HTML commits nothing and returns the same SHA and path', async () => {
    const repo = new FakeRepo();
    const first = await publishMockupImages(deps(repo), REQUEST);
    const opsBefore = repo.ops.length;
    const second = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(
      second.files.map((f) => [f.path, f.status, f.commit]),
      first.files.map((f) => [f.path, 'unchanged', f.commit]),
    );
    assert.deepEqual(repo.ops.slice(opsBefore), ['SymphonyMockupRepository']);
    assert.equal(repo.commits.length, 2);
    assert.equal(second.pull_request?.number, first.pull_request?.number);
  });

  it('commits a changed mockup again on the open pull request', async () => {
    const repo = new FakeRepo();
    const first = await publishMockupImages(deps(repo), REQUEST);
    const second = await publishMockupImages(deps(repo, fakeRender({ 'docs/shop/cart.html': 'b'.repeat(64) }).render), REQUEST);
    assert.deepEqual(second.files.map((f) => f.status), ['unchanged', 'rendered']);
    assert.equal(second.files[0]?.commit, first.files[0]?.commit);
    assert.notEqual(second.files[1]?.commit, first.files[1]?.commit);
    assert.equal(repo.commits.at(-1)?.expectedHeadOid, first.files[1]?.commit);
    assert.equal(repo.prs.length, 1);
    assert.equal(second.pull_request?.number, 100);
  });

  it('after the merge (branch deleted) unchanged images keep their SHA, changed ones go to a new pull request from the base', async () => {
    const repo = new FakeRepo();
    const first = await publishMockupImages(deps(repo), REQUEST);
    repo.merge(repo.prs[0] as FakePr);
    const unchanged = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(unchanged.files.map((f) => [f.status, f.commit]), first.files.map((f) => ['unchanged', f.commit]));
    assert.equal(unchanged.pull_request?.state, 'merged');

    const changed = await publishMockupImages(deps(repo, fakeRender({ 'docs/shop/checkout.html': 'c'.repeat(64) }).render), REQUEST);
    assert.deepEqual(changed.files.map((f) => f.status), ['rendered', 'unchanged']);
    assert.equal(repo.prs.length, 2);
    assert.equal(changed.pull_request?.number, 101);
    assert.equal(repo.commits.at(-1)?.expectedHeadOid, 'merge-100', 'the new branch starts at the base branch');
  });

  it('moves a branch whose pull request was merged (branch kept) to the base branch before the next commit', async () => {
    const repo = new FakeRepo();
    await publishMockupImages(deps(repo), REQUEST);
    repo.merge(repo.prs[0] as FakePr, false);
    await publishMockupImages(deps(repo, fakeRender({ 'docs/shop/checkout.html': 'd'.repeat(64) }).render), REQUEST);
    assert.ok(repo.ops.includes('SymphonyUpdateRef'));
    assert.equal(repo.commits.at(-1)?.expectedHeadOid, 'merge-100');
    assert.equal(repo.prs.length, 2);
  });

  it('reports a file that fails without stopping the others', async () => {
    const repo = new FakeRepo();
    const render = fakeRender({ 'docs/shop/checkout.html': { failed: 'timeout: the mockup did not render within 20000 ms' } }).render;
    const result = await publishMockupImages(deps(repo, render), { ...REQUEST, paths: [...REQUEST.paths, 'docs/shop/admin.html'] });
    assert.deepEqual(result.files.map((f) => [f.path, f.status]), [
      ['docs/shop/checkout.png', 'failed'],
      ['docs/shop/cart.png', 'rendered'],
      ['docs/shop/admin.png', 'rendered'],
    ]);
    assert.equal(result.files[0]?.reason, 'timeout: the mockup did not render within 20000 ms');
    assert.equal(result.files[0]?.commit, null);

    // A commit GitHub refuses fails that file only.
    const other = new FakeRepo();
    other.failNext.set('SymphonyCreateCommitOnBranch', 'file too large');
    const partly = await publishMockupImages(deps(other), REQUEST);
    assert.deepEqual(partly.files.map((f) => f.status), ['failed', 'rendered']);
    assert.match(partly.files[0]?.reason ?? '', /^github: .*file too large/);
    assert.equal(partly.files[0]?.local_path, null);
    assert.equal(partly.pull_request?.number, 100);
  });

  it('keeps the commits and warns when the pull request cannot be opened; the next call opens it', async () => {
    const repo = new FakeRepo();
    repo.failNext.set('SymphonyCreatePullRequest', 'no permission');
    const result = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(result.files.map((f) => f.status), ['rendered', 'rendered']);
    assert.equal(result.pull_request, null);
    assert.match(result.warnings?.[0] ?? '', /could not be opened: .*no permission/);
    const again = await publishMockupImages(deps(repo, fakeRender({ 'docs/shop/cart.html': 'e'.repeat(64) }).render), REQUEST);
    assert.equal(again.pull_request?.number, 100);
    assert.equal(repo.commits.length, 3, 'the branch was kept');
  });

  it('opens the missing pull request on a retry with unchanged mockups', async () => {
    const repo = new FakeRepo();
    repo.failNext.set('SymphonyCreatePullRequest', 'no permission');
    const first = await publishMockupImages(deps(repo), REQUEST);
    assert.equal(first.pull_request, null);
    const again = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(again.files.map((f) => [f.status, f.commit]), first.files.map((f) => ['unchanged', f.commit]));
    assert.equal(repo.commits.length, 2, 'nothing committed again');
    assert.deepEqual([repo.prs.length, repo.prs[0]?.head, again.pull_request?.number], [1, 'symphony/concept-images-42', 100]);
    // A third call finds the pull request and does nothing.
    const opsBefore = repo.ops.length;
    const third = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(repo.ops.slice(opsBefore), ['SymphonyMockupRepository']);
    assert.equal(third.pull_request?.number, 100);
  });

  it('calls GitHub not at all without a rendered image, and never throws on a GitHub failure', async () => {
    const repo = new FakeRepo();
    const result = await publishMockupImages(deps(repo, fakeRender({ 'docs/shop/checkout.html': 'existing', 'docs/shop/cart.html': { failed: 'too_tall: x' } }).render), REQUEST);
    assert.deepEqual(result.files.map((f) => f.status), ['existing', 'failed']);
    assert.deepEqual(repo.ops, []);

    const broken = new FakeRepo();
    broken.failNext.set('SymphonyMockupRepository', 'Bad credentials');
    const failed = await publishMockupImages(deps(broken), REQUEST);
    assert.deepEqual(failed.files.map((f) => [f.status, f.reason]), [
      ['failed', 'github: GitHub GraphQL error: Bad credentials'],
      ['failed', 'github: GitHub GraphQL error: Bad credentials'],
    ]);

    // Without base_branch the repository's default branch is the base.
    const plain = new FakeRepo();
    const onDefault = await publishMockupImages(deps(plain, undefined, { baseBranch: null }), REQUEST);
    assert.equal(onDefault.base, 'main');
    assert.equal(plain.prs[0]?.base, 'main');
  });

  it('opens no new pull request for unchanged mockups once the pull request is merged and its branch kept', async () => {
    const repo = new FakeRepo();
    const first = await publishMockupImages(deps(repo), REQUEST);
    repo.merge(repo.prs[0] as FakePr, false);
    const opsBefore = repo.ops.length;
    const again = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(again.files.map((f) => [f.status, f.commit]), first.files.map((f) => ['unchanged', f.commit]));
    assert.deepEqual(repo.ops.slice(opsBefore), ['SymphonyMockupRepository'], 'no pull request, no ref, no commit');
    assert.deepEqual([again.pull_request?.number, again.pull_request?.state], [100, 'merged']);
    assert.equal(repo.prs.length, 1);
    assert.equal(again.warnings, undefined);
  });

  it('does not reopen a pull request a human closed while the mockups are unchanged', async () => {
    const repo = new FakeRepo();
    const first = await publishMockupImages(deps(repo), REQUEST);
    const pr = repo.prs[0] as FakePr;
    pr.state = 'CLOSED';
    const opsBefore = repo.ops.length;
    const again = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(again.files.map((f) => [f.status, f.commit]), first.files.map((f) => ['unchanged', f.commit]));
    assert.deepEqual(repo.ops.slice(opsBefore), ['SymphonyMockupRepository']);
    assert.deepEqual([again.pull_request?.number, again.pull_request?.state], [100, 'closed']);
    assert.match(again.pull_request?.note ?? '', /not in the base branch/);
  });

  it('commits an unchanged image of a closed pull request again when a changed one starts a new pull request', async () => {
    const repo = new FakeRepo();
    const first = await publishMockupImages(deps(repo), REQUEST);
    (repo.prs[0] as FakePr).state = 'CLOSED';
    const again = await publishMockupImages(deps(repo, fakeRender({ 'docs/shop/cart.html': 'f'.repeat(64) }).render), REQUEST);
    assert.deepEqual(again.files.map((f) => f.status), ['rendered', 'rendered']);
    assert.notEqual(again.files[0]?.commit, first.files[0]?.commit);
    assert.equal(repo.prs.length, 2);
    assert.equal(again.pull_request?.number, 101);
    // The new branch starts at the base and holds both images.
    const branch = repo.branches.get(mockupBranch(42)) as FakeCommit[];
    assert.deepEqual(branch.map((c) => c.oid).slice(0, 2), ['base0', 'base1']);
    assert.deepEqual(branch.slice(2).flatMap((c) => Object.keys(c.files)).sort(), ['docs/shop/cart.png', 'docs/shop/checkout.png']);
  });

  it('ignores a pull request from a fork with the same branch name, and its forged trailers', async () => {
    const repo = new FakeRepo();
    const forged = `Mockup image docs/shop/checkout.png (#42)\n\nSymphony-Mockup-Path: docs/shop/checkout.png\nSymphony-Mockup-Source: ${'a'.repeat(64)}`;
    repo.prs.push({
      number: 666,
      base: 'develop',
      head: mockupBranch(42),
      state: 'OPEN',
      createdAt: repo.clock,
      labels: [],
      title: 'x',
      body: '',
      checks: 'none',
      fork: true,
      headOid: 'evil1',
      frozen: [{ oid: 'evil1', message: forged, files: { 'docs/shop/checkout.png': 'evil' } }],
    });
    const result = await publishMockupImages(deps(repo), REQUEST);
    assert.deepEqual(result.files.map((f) => f.status), ['rendered', 'rendered']);
    assert.ok(result.files.every((f) => f.commit !== 'evil1'));
    assert.deepEqual([repo.prs.length, result.pull_request?.number], [2, 101], 'its own pull request is opened');
  });

  it('ignores a pull request of the branch into another base', async () => {
    const repo = new FakeRepo();
    repo.prs.push({ number: 55, base: 'main', head: mockupBranch(42), state: 'OPEN', createdAt: repo.clock, labels: [], title: 'x', body: '', checks: 'none' });
    const result = await publishMockupImages(deps(repo), REQUEST);
    assert.equal(result.pull_request?.number, 101);
    assert.equal(repo.prs[1]?.base, 'develop');
  });

  it('parses only its own trailers', () => {
    assert.equal(parseMockupTrailers('Fix things'), null);
    assert.equal(parseMockupTrailers('x\n\nSymphony-Mockup-Path: a.png\nSymphony-Mockup-Source: nothex'), null);
  });
});

describe('mergeMockupPullRequest', () => {
  const MERGE = { repository: 'acme/app', issueNumber: 42, issueLabels: [] as string[] };

  it('merges the open pull request once its checks pass', async () => {
    const repo = new FakeRepo();
    await publishMockupImages(deps(repo), REQUEST);
    (repo.prs[0] as FakePr).checks = 'PENDING';
    let reads = 0;
    const result = await mergeMockupPullRequest(
      deps(repo, undefined, {
        sleep: async (ms) => {
          repo.clock += ms;
          if (++reads === 2) (repo.prs[0] as FakePr).checks = 'SUCCESS';
        },
      }),
      MERGE,
    );
    assert.deepEqual([result.pull_request?.number, result.pull_request?.state], [100, 'merged'], JSON.stringify(result));
    // The merge message carries one path trailer per image, whatever the repository's squash message setting.
    assert.deepEqual(repo.merges, [
      {
        pr: 100,
        method: 'SQUASH',
        headline: 'Mockup images for concept #42 (#100)',
        body: 'Rendered by Symphony from the HTML mockups of concept #42.\n\nSymphony-Mockup-Path: docs/shop/cart.png\nSymphony-Mockup-Path: docs/shop/checkout.png',
      },
    ]);
    assert.ok('docs/shop/checkout.png' in ((repo.branches.get('develop') as FakeCommit[]).at(-1)?.files ?? {}));
  });

  it('leaves the pull request open with the reason', async () => {
    const cases: Array<[string, (repo: FakeRepo) => void, Partial<MockupDeps>, string[], RegExp]> = [
      ['auto_merge off', () => undefined, { autoMerge: null }, [], /auto_merge is off/],
      ['default branch', () => undefined, { baseBranch: 'main' }, [], /`main` is the default branch/],
      ['opt-out label on the issue', () => undefined, {}, ['Manual-Merge'], /label "manual-merge"/],
      ['opt-out label on the pull request', (repo) => ((repo.prs[0] as FakePr).labels = ['manual-merge']), {}, [], /label "manual-merge"/],
      ['checks still running', (repo) => ((repo.prs[0] as FakePr).checks = 'PENDING'), {}, [], /^open: the checks of pull request #100 are still running/],
      ['checks failed', (repo) => ((repo.prs[0] as FakePr).checks = 'FAILURE'), {}, [], /^open: the checks of pull request #100 failed/],
    ];
    for (const [name, arrange, extra, labels, note] of cases) {
      const repo = new FakeRepo();
      await publishMockupImages(deps(repo, undefined, extra), REQUEST);
      arrange(repo);
      const result = await mergeMockupPullRequest(deps(repo, undefined, extra), { ...MERGE, issueLabels: labels });
      assert.equal(result.pull_request?.state, 'open', name);
      assert.match(result.pull_request?.note ?? '', note, name);
      assert.deepEqual(repo.merges, [], name);
    }
  });

  it('waits out the grace period of a pull request without checks, then merges it', async () => {
    const repo = new FakeRepo();
    await publishMockupImages(deps(repo), REQUEST);
    (repo.prs[0] as FakePr).checks = 'none';
    const result = await mergeMockupPullRequest(deps(repo, undefined, { settings: { ...SETTINGS, waitMs: 240_000 } }), MERGE);
    assert.equal(result.pull_request?.state, 'merged', JSON.stringify(result));
    assert.ok(repo.clock - (repo.prs[0] as FakePr).createdAt >= 120_000);
  });

  it('never merges a pull request from a fork with the same branch name', async () => {
    const repo = new FakeRepo();
    await publishMockupImages(deps(repo), REQUEST);
    repo.merge(repo.prs[0] as FakePr);
    const evil = [{ oid: 'evil1', message: 'evil', files: { 'src/app.ts': 'pwned' } }];
    repo.prs.push({ number: 666, base: 'develop', head: mockupBranch(42), state: 'OPEN', createdAt: (repo.clock += 1000), labels: [], title: 'x', body: '', checks: 'none', fork: true, headOid: 'evil1', frozen: evil });
    const result = await mergeMockupPullRequest(deps(repo, undefined, { settings: { ...SETTINGS, waitMs: 240_000 } }), MERGE);
    assert.deepEqual(repo.merges, [], 'nothing is merged');
    assert.equal(result.pull_request?.number, 100);
    assert.equal(result.pull_request?.state, 'merged');
  });

  it('merges only when the pull request head is the head of the images branch', async () => {
    const repo = new FakeRepo();
    await publishMockupImages(deps(repo), REQUEST);
    (repo.prs[0] as FakePr).headOid = 'other';
    const result = await mergeMockupPullRequest(deps(repo), MERGE);
    assert.equal(result.pull_request?.state, 'open');
    assert.match(result.pull_request?.note ?? '', /not the head of `symphony\/concept-images-42`/);
    assert.deepEqual(repo.merges, []);
  });

  it('reports a branch without a pull request', async () => {
    const result = await mergeMockupPullRequest(deps(new FakeRepo()), MERGE);
    assert.equal(result.pull_request, null);
    assert.match(result.warnings?.[0] ?? '', /has no pull request/);
  });
});

describe('tracker.provider.mockups', () => {
  it('is off unless enabled, with defaults and limits', () => {
    const errors: string[] = [];
    assert.equal(parseMockups(undefined, {}, errors), null);
    assert.equal(parseMockups({ enabled: '${SYMPHONY_MOCKUPS_ENABLED:-false}' }, {}, errors), null);
    assert.deepEqual(parseMockups({ enabled: '${SYMPHONY_MOCKUPS_ENABLED:-false}' }, { SYMPHONY_MOCKUPS_ENABLED: 'true' }, errors), {
      maxFiles: 20,
      timeoutMs: 20_000,
      budgetMs: 150_000,
      waitMs: (parseMockups({ enabled: true }, {}, []) as MockupSettings).waitMs,
      pollMs: (parseMockups({ enabled: true }, {}, []) as MockupSettings).pollMs,
      ignore: [],
    });
    assert.deepEqual(errors, []);
    const bad: string[] = [];
    assert.equal(parseMockups({ enabled: true, max_files: 51, budget_ms: 300_000, nope: 1 }, {}, bad), null);
    assert.ok(bad.some((e) => /max_files must be an integer from 1 to 50/.test(e)), bad.join('\n'));
    assert.ok(bad.some((e) => /budget_ms must be an integer from 1000 to 240000/.test(e)), bad.join('\n'));
    assert.ok(bad.some((e) => /nope/.test(e)), bad.join('\n'));
  });
});

describe('publish_mockup_images tool', () => {
  function board(provider: Json, repo = new FakeRepo(), labels: string[] = []) {
    const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Json };
      return new Response(JSON.stringify(repo.graphql(query, variables)), { status: 200 });
    }) as typeof globalThis.fetch;
    const adapter = githubProjectFactory.create({
      provider: { owner: 'acme', project_number: 1, repositories: 'acme/app', token: 't', base_branch: 'develop', ...provider },
      activeStates: ['Ready', 'In progress'],
      terminalStates: ['Done'],
      env: {},
      logger: Logger.create({ sinks: [{ name: 'memory', write: () => undefined }], level: 'debug' } as never),
      fetch,
    });
    const rendered = fakeRender();
    (adapter as unknown as { mockupRenderer: unknown }).mockupRenderer = (request: RenderRequest, limits: Json) => {
      assert.deepEqual(limits, { maxFiles: 3, timeoutMs: 5000, budgetMs: 60000 });
      return rendered.render(request);
    };
    const issue = {
      id: 'IT', identifier: 'acme/app#42', title: 'Shop', description: '/concept docs/shop/README.md', state: 'In progress', labels,
      native_ref: { provider: 'github_project', project_id: 'PVT_1', item_id: 'IT', issue_id: 'I_42', repository: 'acme/app', number: 42 },
    } as unknown as Issue;
    const specs = adapter.agentToolSpecs();
    const call = async (args: Json, context: Json = { workspacePath: '/ws' }): Promise<ToolResult> => {
      const spec = specs.find((tool) => tool.name === 'publish_mockup_images');
      assert.ok(spec !== undefined);
      return spec.execute(args, { issue, ...context } as never);
    };
    return { specs, call, repo, renders: rendered.calls };
  }
  const ON = { mockups: { enabled: true, max_files: 3, timeout_ms: 5000, budget_ms: 60000 } };

  it('exists only with tracker.provider.mockups enabled, flagged for publishes_mockups', () => {
    assert.equal(board({}).specs.some((s) => s.name === 'publish_mockup_images'), false);
    const spec = board(ON).specs.find((s) => s.name === 'publish_mockup_images');
    assert.equal(spec?.publishesMockups, true);
    assert.equal(spec?.mutates, true);
  });

  it('renders through the adapter with the workspace of the session and returns path, commit and status per file', async () => {
    const { call, repo, renders } = board(ON);
    const result = await call({ concept_dir: 'docs/shop', paths: ['docs/shop/checkout.html'] });
    assert.ok(result.ok, JSON.stringify(result));
    assert.deepEqual(renders, [{ workspacePath: '/ws', conceptDir: 'docs/shop', paths: ['docs/shop/checkout.html'] }]);
    const data = result.data as { files: Json[]; pull_request: Json };
    assert.deepEqual(data.files.map((f) => [f.path, f.status, typeof f.commit]), [['docs/shop/checkout.png', 'rendered', 'string']]);
    assert.equal(repo.prs.length, 1);
    // Without auto_merge the pull request stays for a human.
    const merged = await call({ merge: true });
    assert.ok(merged.ok, JSON.stringify(merged));
    assert.deepEqual((merged.data as { pull_request: Json }).pull_request, { number: 100, url: 'https://github.com/acme/app/pull/100', state: 'open', note: 'open: auto_merge is off, a human merges it' });
  });

  it('refuses missing arguments and a session without workspace', async () => {
    const { call, renders } = board(ON);
    for (const args of [{}, { concept_dir: 'docs/shop' }, { paths: ['docs/shop/a.html'] }, { concept_dir: ' ', paths: ['docs/shop/a.html'] }]) {
      const result = await call(args);
      assert.equal(result.ok, false);
      assert.equal(!result.ok && result.error.category, 'invalid_argument', JSON.stringify(args));
    }
    const noWorkspace = await call({ concept_dir: 'docs/shop', paths: ['docs/shop/a.html'] }, {});
    assert.equal(!noWorkspace.ok && noWorkspace.error.category, 'invalid_context');
    assert.deepEqual(renders, []);
  });
});
