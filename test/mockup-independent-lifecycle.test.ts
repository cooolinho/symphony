import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import type { AgentToolSpec, Issue, ToolResult } from '../src/tracker/types.ts';
import { tempDir } from './helpers.ts';

// Independent tests of the life cycle of the images pull request of `publish_mockup_images`
// (merged or closed pull request, forks, foreign base, merge, failed pull-request creation) against a GitHub stub.
if (process.env.PLAYWRIGHT_BROWSERS_PATH === undefined && fs.existsSync('/opt/ms-playwright')) process.env.PLAYWRIGHT_BROWSERS_PATH = '/opt/ms-playwright';

// The image without a browser (WITH_BROWSER=false, the CI runner) has no Playwright: the suites that render skip there.
const playwright = await import(["play", "wright"].join("")).catch(() => null);
const browserSkip = playwright === null ? "Playwright is not installed" : false;

type Json = Record<string, unknown>;

interface FileResult {
  html: string;
  path: string;
  status: 'rendered' | 'unchanged' | 'existing' | 'failed';
  commit: string | null;
  local_path: string | null;
  reason?: string;
}
interface Out {
  files: FileResult[];
  pull_request: { number: number; url: string; state: string; note: string } | null;
  branch: string;
  base: string;
  warnings?: string[];
}

const REPO = 'acme/app';
const ISSUE_NUMBER = 7;
const BRANCH = `symphony/concept-images-${ISSUE_NUMBER}`;
const DIR = 'docs/concepts/shop';

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');

const page = (title: string, extra = ''): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="margin:0;font-family:sans-serif"><h1>${title}</h1><div style="height:240px;background:#cde"></div>${extra}</body></html>`;

interface HubCommit {
  oid: string;
  message: string;
  additions: Array<{ path: string; contents: string }>;
}
interface HubPr {
  id: string;
  number: number;
  url: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  createdAt: string;
  base: string;
  head: string;
  title: string;
  body: string;
  frozen: HubCommit[] | null;
  cross: boolean;
  /** Overrides the head commit the pull request reports. */
  headOid: string | null;
}

/** The repository behind the GitHub stub: the base branch, the images branch with its commits and the pull requests. */
class Hub {
  defaultBranch = 'main';
  baseBranch = 'develop';
  baseOid = sha1('base');
  branches = new Map<string, HubCommit[]>();
  prs: HubPr[] = [];
  calls: Array<{ op: string; query: string; variables: Json }> = [];
  /** Requests that are not GraphQL (a REST merge, for example). */
  http: Array<{ url: string; method: string }> = [];
  counter = 0;
  failPullRequest = false;

  all(op: string): Json[] {
    return this.calls.filter((call) => call.op === op).map((call) => call.variables);
  }

  /** Every GraphQL mutation received from `from` on. */
  mutations(from = 0): string[] {
    return this.calls.slice(from).filter((call) => /^\s*mutation\b/.test(call.query)).map((call) => call.op);
  }

  /**
   * Every step towards merging a pull request from `from` on: the merge gate (the tool asks GitHub about the pull request, which
   * the stub answers with an error), a merge mutation or a REST merge. Reading the images branch is not one.
   */
  mergeAttempts(from = 0): string[] {
    const graphql = this.calls.slice(from).filter((call) => call.op !== "SymphonyMockupRepository").map((call) => call.op);
    return [...graphql, ...this.http.map((req) => `${req.method} ${req.url}`)];
  }

  headOf(branch: string): string {
    return this.branches.get(branch)?.at(-1)?.oid ?? this.baseOid;
  }

  commitsOf(pr: HubPr): HubCommit[] {
    return pr.frozen ?? this.branches.get(pr.head) ?? [];
  }

  /** Merges the pull request; by default GitHub keeps the head branch unless the repository deletes it. */
  merge(pr: HubPr, deleteBranch = false): void {
    pr.frozen = [...(this.branches.get(pr.head) ?? [])];
    pr.state = 'MERGED';
    if (deleteBranch) this.branches.delete(pr.head);
  }

  /** A human closes the pull request without merging; the branch stays. */
  close(pr: HubPr): void {
    pr.state = 'CLOSED';
  }

  addPr(partial: Partial<HubPr> & { number: number }): HubPr {
    const pr: HubPr = {
      id: `PR_${partial.number}`,
      url: `https://github.com/${REPO}/pull/${partial.number}`,
      state: 'OPEN',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.prs.length)).toISOString(),
      base: this.baseBranch,
      head: BRANCH,
      title: `Mockup images for concept #${ISSUE_NUMBER}`,
      body: '',
      frozen: null,
      cross: false,
      headOid: null,
      ...partial,
    };
    this.prs.push(pr);
    return pr;
  }

  #branchName(value: unknown): string {
    return String(value).replace(/^refs\/heads\//, '');
  }

  graphql(query: string, variables: Json): { data: Json | null; errors: Array<{ message: string }> } {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
    this.calls.push({ op, query, variables });
    const ok = (data: Json) => ({ data, errors: [] });
    const fail = (message: string) => ({ data: null, errors: [{ message }] });
    switch (op) {
      case 'SymphonyMockupRepository': {
        const qualifiedBase = this.#branchName(variables.qualifiedBase);
        const branch = this.#branchName(variables.qualifiedBranch);
        const commits = this.branches.get(branch);
        return ok({
          repository: {
            id: 'R_1',
            defaultBranchRef: { name: this.defaultBranch },
            base: qualifiedBase === this.baseBranch || qualifiedBase === this.defaultBranch ? { target: { oid: this.baseOid } } : null,
            images:
              commits === undefined
                ? null
                : {
                    id: `REF_${branch}`,
                    target: { oid: this.headOf(branch), history: { nodes: [...commits].reverse().map((c) => ({ oid: c.oid, message: c.message })) } },
                  },
            pullRequests: {
              nodes: [...this.prs].reverse().map((pr) => ({
                id: pr.id,
                number: pr.number,
                url: pr.url,
                state: pr.state,
                createdAt: pr.createdAt,
                baseRefName: pr.base,
                headRefOid: pr.headOid ?? (pr.frozen !== null ? (pr.frozen.at(-1)?.oid ?? this.baseOid) : this.headOf(pr.head)),
                isCrossRepository: pr.cross,
                labels: { nodes: [] },
                commits: { nodes: this.commitsOf(pr).map((c) => ({ commit: { oid: c.oid, message: c.message } })) },
              })),
            },
          },
        });
      }
      case 'SymphonyCreateRef': {
        const name = this.#branchName(variables.name);
        if (this.branches.has(name)) return fail(`Reference already exists: ${name}`);
        if (variables.oid !== this.baseOid) return fail(`unexpected oid for ${name}`);
        this.branches.set(name, []);
        return ok({ createRef: { ref: { name } } });
      }
      case 'SymphonyUpdateRef': {
        const name = this.#branchName(variables.refId).replace(/^REF_/, '');
        if (this.branches.has(name) && variables.oid === this.baseOid) this.branches.set(name, []);
        return ok({ updateRef: { ref: { name } } });
      }
      case 'SymphonyCreateCommitOnBranch': {
        const branch = this.#branchName(variables.branch);
        if (!this.branches.has(branch)) return fail(`Could not resolve branch ${branch}`);
        if (variables.expectedHeadOid !== this.headOf(branch)) return fail('Expected branch to point to a different commit');
        const headline = String(variables.headline);
        const commit: HubCommit = {
          oid: sha1(`commit-${(this.counter += 1)}`),
          message: `${headline}\n\n${String(variables.body ?? '')}`,
          additions: (variables.additions as HubCommit['additions']) ?? [],
        };
        this.branches.get(branch)?.push(commit);
        return ok({ createCommitOnBranch: { commit: { oid: commit.oid } } });
      }
      case 'SymphonyCreatePullRequest': {
        if (this.failPullRequest) return fail('Something went wrong while executing your query');
        const pr = this.addPr({
          number: 100 + this.prs.length,
          base: String(variables.base),
          head: this.#branchName(variables.head),
          title: String(variables.title),
          body: String(variables.body ?? ''),
        });
        return ok({ createPullRequest: { pullRequest: { number: pr.number, url: pr.url, title: pr.title, isDraft: false } } });
      }
      case 'SymphonyUpdatePullRequest': {
        const pr = this.prs.find((p) => p.id === variables.pullRequestId);
        if (pr === undefined) return fail('not found');
        Object.assign(pr, { title: String(variables.title), body: String(variables.body) });
        return ok({ updatePullRequest: { pullRequest: { number: pr.number } } });
      }
      default:
        return fail(`unexpected GraphQL operation ${op}`);
    }
  }
}

function board(hub: Hub, autoMerge = false) {
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!/graphql/i.test(url)) {
      hub.http.push({ url, method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Json };
    return new Response(JSON.stringify(hub.graphql(query, variables)), { status: 200 });
  }) as typeof globalThis.fetch;
  const adapter = githubProjectFactory.create({
    provider: { owner: 'acme', project_number: 1, repositories: REPO, token: 't', base_branch: 'develop', mockups: { enabled: true }, ...(autoMerge ? { auto_merge: { enabled: true, on_enter: 'In review' } } : {}) },
    activeStates: ['Ready', 'In progress'],
    terminalStates: ['Done'],
    env: {},
    logger: Logger.silent(),
    fetch,
  });
  const issue = {
    id: 'IT',
    identifier: `${REPO}#${ISSUE_NUMBER}`,
    title: 'Concept',
    description: '/concept',
    state: 'In progress',
    labels: [],
    native_ref: { provider: 'github_project', project_id: 'PVT_1', item_id: 'IT', issue_id: 'I_7', repository: REPO, number: ISSUE_NUMBER },
  } as unknown as Issue;
  const spec = (): AgentToolSpec | undefined => adapter.agentToolSpecs().find((tool) => tool.name === 'publish_mockup_images');
  const call = async (args: Json, workspacePath?: string): Promise<ToolResult> => {
    const tool = spec();
    assert.ok(tool !== undefined, 'publish_mockup_images is offered');
    return tool.execute(args, { issue, ...(workspacePath !== undefined ? { workspacePath } : {}) } as never);
  };
  const run = async (args: Json, workspacePath: string): Promise<Out> => {
    const result = await call(args, workspacePath);
    assert.ok(result.ok, JSON.stringify(result));
    return result.data as Out;
  };
  return { call, run };
}

const GIT = (() => {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const candidate = path.join(dir, 'git');
    if (fs.existsSync(candidate)) return candidate;
  }
  return '/usr/bin/git';
})();
const git = (cwd: string, ...args: string[]): string => execFileSync(GIT, args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });

/** A test workspace: a git repository with a concept folder. */
function workspace(files: Record<string, string | Buffer>): string {
  const dir = tempDir('mockup-life-');
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 't@example.com');
  git(dir, 'config', 'user.name', 'T');
  fs.appendFileSync(path.join(dir, '.git', 'info', 'exclude'), '.issue-assets/\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const argsFor = (...names: string[]) => ({ concept_dir: DIR, paths: names.map((n) => `${DIR}/${n}.html`) });

describe('publish_mockup_images: a merged pull request whose branch was kept', { skip: browserSkip }, () => {
  it('opens no pull request and commits nothing for unchanged HTML, names the merged pull request', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = argsFor('checkout');
    const first = await tool.run(args, ws);
    assert.equal(first.files[0]?.status, 'rendered', first.files[0]?.reason ?? '');
    const pr = hub.prs[0] as HubPr;
    hub.merge(pr, false);
    assert.ok(hub.branches.has(BRANCH), 'the branch is kept');
    assert.equal(hub.headOf(BRANCH), pr.frozen?.at(-1)?.oid, 'the branch head is the head of the merged pull request');
    const mark = hub.calls.length;
    const again = await tool.run(args, ws);
    assert.equal(again.files[0]?.status, 'unchanged');
    assert.equal(again.files[0]?.commit, first.files[0]?.commit);
    assert.equal(again.files[0]?.path, first.files[0]?.path);
    assert.equal(hub.prs.length, 1, 'no new pull request');
    assert.deepEqual(hub.mutations(mark), [], 'no mutation reaches GitHub');
    assert.equal(again.pull_request?.number, pr.number);
    assert.equal(again.pull_request?.state, 'merged');
  });
});

describe('publish_mockup_images: a pull request closed by a human', { skip: browserSkip }, () => {
  it('opens no pull request and commits nothing for unchanged HTML, names the closed pull request', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = argsFor('checkout');
    const first = await tool.run(args, ws);
    const pr = hub.prs[0] as HubPr;
    hub.close(pr);
    const mark = hub.calls.length;
    const again = await tool.run(args, ws);
    assert.equal(again.files[0]?.status, 'unchanged');
    assert.equal(again.files[0]?.commit, first.files[0]?.commit);
    assert.equal(hub.prs.length, 1, 'no new pull request');
    assert.deepEqual(hub.mutations(mark), [], 'nothing is written');
    assert.equal(again.pull_request?.number, pr.number);
    assert.equal(again.pull_request?.state, 'closed');
  });

  it('starts a new pull request and commits both images again when one of two changed', async () => {
    const ws = workspace({ [`${DIR}/a.html`]: page('A'), [`${DIR}/b.html`]: page('B') });
    const hub = new Hub();
    const tool = board(hub);
    const args = argsFor('a', 'b');
    const first = await tool.run(args, ws);
    assert.deepEqual(first.files.map((f) => f.status), ['rendered', 'rendered']);
    hub.close(hub.prs[0] as HubPr);
    fs.writeFileSync(path.join(ws, DIR, 'a.html'), page('A', '<p>changed</p>'));
    const commitsBefore = hub.all('SymphonyCreateCommitOnBranch').length;
    const second = await tool.run(args, ws);
    assert.deepEqual(second.files.map((f) => f.status), ['rendered', 'rendered'], second.files.map((f) => f.reason ?? '').join(' | '));
    assert.notEqual(second.files[0]?.commit, first.files[0]?.commit);
    assert.notEqual(second.files[1]?.commit, first.files[1]?.commit, 'b is committed again');
    assert.equal(second.files[1]?.path, first.files[1]?.path);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, commitsBefore + 2);
    assert.equal(hub.prs.length, 2, 'a new pull request');
    assert.equal(hub.prs[1]?.state, 'OPEN');
    assert.equal(second.pull_request?.number, hub.prs[1]?.number);
    assert.equal(second.pull_request?.state, 'open');
    const committedPaths = hub.branches.get(BRANCH)?.slice(-2).flatMap((c) => c.additions.map((x) => x.path)).sort();
    assert.deepEqual(committedPaths, [`${DIR}/a.png`, `${DIR}/b.png`]);
  });

  it('contrast: after a merged pull request the unchanged one of two is not committed again', async () => {
    const ws = workspace({ [`${DIR}/a.html`]: page('A'), [`${DIR}/b.html`]: page('B') });
    const hub = new Hub();
    const tool = board(hub);
    const args = argsFor('a', 'b');
    const first = await tool.run(args, ws);
    hub.merge(hub.prs[0] as HubPr, false);
    fs.writeFileSync(path.join(ws, DIR, 'a.html'), page('A', '<p>changed</p>'));
    const commitsBefore = hub.all('SymphonyCreateCommitOnBranch').length;
    const second = await tool.run(args, ws);
    assert.deepEqual(second.files.map((f) => f.status), ['rendered', 'unchanged'], second.files.map((f) => f.reason ?? '').join(' | '));
    assert.equal(second.files[1]?.commit, first.files[1]?.commit);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, commitsBefore + 1);
    assert.equal(hub.prs.length, 2, 'the changed image gets a new pull request');
  });
});

describe('publish_mockup_images: pull requests that are not the tool own', { skip: browserSkip }, () => {
  /** The commit message a genuine run writes for checkout.html: the trailers a forger copies. */
  async function genuineMessage(ws: string): Promise<string> {
    const scratch = new Hub();
    await board(scratch).run(argsFor('checkout'), ws);
    const message = scratch.branches.get(BRANCH)?.[0]?.message;
    assert.ok(message !== undefined && /Symphony-Mockup-Source: [0-9a-f]{64}/.test(message));
    return message;
  }

  const forged = (message: string): HubCommit[] => [{ oid: sha1('forged-commit'), message, additions: [] }];

  for (const state of ['OPEN', 'MERGED', 'CLOSED'] as const) {
    it(`ignores a ${state} fork pull request with forged trailers: renders, commits, opens its own pull request`, async () => {
      const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
      const message = await genuineMessage(ws);
      const hub = new Hub();
      const fork = hub.addPr({ number: 50, state, cross: true, frozen: forged(message) });
      const out = await board(hub).run(argsFor('checkout'), ws);
      assert.equal(out.files[0]?.status, 'rendered', out.files[0]?.reason ?? '');
      assert.notEqual(out.files[0]?.commit, sha1('forged-commit'));
      assert.match(out.files[0]?.commit ?? '', /^[0-9a-f]{40}$/);
      assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 1);
      assert.equal(hub.all('SymphonyCreatePullRequest').length, 1, 'an own pull request is opened');
      assert.ok(out.pull_request !== null);
      assert.notEqual(out.pull_request?.number, fork.number);
      assert.equal(out.pull_request?.number, hub.prs.at(-1)?.number);
      assert.equal(out.pull_request?.state, 'open');
      assert.equal(hub.prs.find((p) => p.number === 50)?.state, state, 'the fork pull request is left alone');
    });
  }

  it('ignores a pull request whose base is not the base branch of the repository', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const message = await genuineMessage(ws);
    for (const state of ['OPEN', 'MERGED'] as const) {
      const hub = new Hub();
      hub.addPr({ number: 51, state, base: 'release/1.0', frozen: forged(message) });
      const out = await board(hub).run(argsFor('checkout'), ws);
      assert.equal(out.files[0]?.status, 'rendered', `${state}: ${out.files[0]?.reason ?? ''}`);
      assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 1, state);
      assert.equal(hub.all('SymphonyCreatePullRequest').length, 1, state);
      assert.notEqual(out.pull_request?.number, 51, state);
      assert.equal(hub.prs.at(-1)?.base, 'develop', state);
    }
  });
});

describe('publish_mockup_images: merge: true', { skip: browserSkip }, () => {
  it('control: merges nothing without a pull request', async () => {
    const hub = new Hub();
    await board(hub, true).call({ merge: true });
    assert.deepEqual(hub.mergeAttempts(), []);
  });

  it('control: tries to merge the open own pull request whose head is the head of the images branch', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub, true);
    await tool.run(argsFor('checkout'), ws);
    assert.equal(hub.prs[0]?.state, 'OPEN');
    await tool.call({ merge: true });
    assert.ok(hub.mergeAttempts().length > 0, 'a merge request reaches GitHub');
  });

  it('merges nothing when only a fork pull request is open', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const scratch = new Hub();
    await board(scratch).run(argsFor('checkout'), ws);
    const hub = new Hub();
    hub.addPr({ number: 60, state: 'OPEN', cross: true, frozen: [{ oid: sha1('fork'), message: scratch.branches.get(BRANCH)?.[0]?.message ?? '', additions: [] }] });
    const result = await board(hub, true).call({ merge: true });
    assert.deepEqual(hub.mergeAttempts(), [], 'no merge request reaches GitHub');
    assert.deepEqual(hub.mutations(), []);
    if (result.ok) {
      const pr = (result.data as Out).pull_request;
      assert.ok(pr === null || pr.state === 'open', JSON.stringify(pr));
      assert.notEqual(pr?.state, 'merged');
    }
    assert.equal(hub.prs[0]?.state, 'OPEN');
  });

  it('merges nothing when the open own pull request is not at the head of the images branch', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub, true);
    await tool.run(argsFor('checkout'), ws);
    (hub.prs[0] as HubPr).headOid = sha1('somebody pushed something else');
    const mark = hub.calls.length;
    const result = await tool.call({ merge: true });
    assert.deepEqual(hub.mergeAttempts(mark), [], 'no merge request reaches GitHub');
    if (result.ok) {
      const pr = (result.data as Out).pull_request;
      assert.ok(pr === null || pr.state === 'open', JSON.stringify(pr));
    }
    assert.equal(hub.prs[0]?.state, 'OPEN');
  });
});

describe('publish_mockup_images: a failed pull-request creation', { skip: browserSkip }, () => {
  it('leaves the commit on the branch; a repeat call opens the pull request without a second commit', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = argsFor('checkout');
    hub.failPullRequest = true;
    await tool.call(args, ws);
    assert.equal(hub.prs.length, 0, 'no pull request yet');
    assert.equal(hub.branches.get(BRANCH)?.length, 1, 'the commit stays on the branch');
    const commit = hub.branches.get(BRANCH)?.[0]?.oid;
    hub.failPullRequest = false;
    const again = await tool.run(args, ws);
    assert.equal(again.files[0]?.commit, commit);
    assert.equal(again.files[0]?.path, `${DIR}/checkout.png`);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 1, 'no second commit');
    assert.equal(hub.prs.length, 1, 'the pull request is opened now');
    assert.equal(hub.prs[0]?.state, 'OPEN');
    assert.equal(again.pull_request?.number, hub.prs[0]?.number);
    assert.equal(again.pull_request?.state, 'open');
  });
});
