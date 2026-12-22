import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { toolsForRole } from '../src/orchestrator/guard.ts';
import { Logger } from '../src/log.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import { parseSettings } from '../src/tracker/github-project/settings.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import type { AgentToolSpec, Issue, ToolResult } from '../src/tracker/types.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { makeIssue, tempDir } from './helpers.ts';

// Independent tests of the `publish_mockup_images` tool against a GitHub stub; the renderer is the real headless Chromium.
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
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sha1 = (text: string): string => createHash('sha1').update(text).digest('hex');
const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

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
}

/** The repository behind the GitHub stub: the base branch, the images branch with its commits and the pull requests. */
class Hub {
  defaultBranch = 'main';
  baseBranch = 'develop';
  baseOid = sha1('base');
  branches = new Map<string, HubCommit[]>();
  prs: HubPr[] = [];
  calls: Array<{ op: string; variables: Json }> = [];
  counter = 0;
  /** Makes createCommitOnBranch fail for a headline. */
  failHeadline: ((headline: string) => boolean) | null = null;

  all(op: string): Json[] {
    return this.calls.filter((call) => call.op === op).map((call) => call.variables);
  }

  headOf(branch: string): string {
    return this.branches.get(branch)?.at(-1)?.oid ?? this.baseOid;
  }

  commitsOf(pr: HubPr): HubCommit[] {
    return pr.frozen ?? this.branches.get(pr.head) ?? [];
  }

  /** Merges the pull request; by default GitHub deletes the head branch afterwards. */
  merge(pr: HubPr, deleteBranch = true): void {
    pr.frozen = [...(this.branches.get(pr.head) ?? [])];
    pr.state = 'MERGED';
    if (deleteBranch) this.branches.delete(pr.head);
  }

  #branchName(value: unknown): string {
    return String(value).replace(/^refs\/heads\//, '');
  }

  graphql(query: string, variables: Json): { data: Json | null; errors: Array<{ message: string }> } {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
    this.calls.push({ op, variables });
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
                headRefOid: pr.frozen !== null ? (pr.frozen.at(-1)?.oid ?? this.baseOid) : this.headOf(pr.head),
                isCrossRepository: false,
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
        if (this.failHeadline?.(headline) === true) return fail('Something went wrong while executing your query');
        const commit: HubCommit = {
          oid: sha1(`commit-${(this.counter += 1)}`),
          message: `${headline}\n\n${String(variables.body ?? '')}`,
          additions: (variables.additions as HubCommit['additions']) ?? [],
        };
        this.branches.get(branch)?.push(commit);
        return ok({ createCommitOnBranch: { commit: { oid: commit.oid } } });
      }
      case 'SymphonyCreatePullRequest': {
        const number = 100 + this.prs.length;
        const pr: HubPr = {
          id: `PR_${number}`,
          number,
          url: `https://github.com/${REPO}/pull/${number}`,
          state: 'OPEN',
          createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, this.prs.length)).toISOString(),
          base: String(variables.base),
          head: this.#branchName(variables.head),
          title: String(variables.title),
          body: String(variables.body ?? ''),
          frozen: null,
        };
        this.prs.push(pr);
        return ok({ createPullRequest: { pullRequest: { number, url: pr.url, title: pr.title, isDraft: false } } });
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

function board(hub: Hub, mockups: Json | null = { enabled: true }) {
  const fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Json };
    return new Response(JSON.stringify(hub.graphql(query, variables)), { status: 200 });
  }) as typeof globalThis.fetch;
  const adapter = githubProjectFactory.create({
    provider: { owner: 'acme', project_number: 1, repositories: REPO, token: 't', base_branch: 'develop', ...(mockups !== null ? { mockups } : {}) },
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
  return { adapter, spec, call, run, issue };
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
  const dir = tempDir('mockup-tool-');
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

function pngSize(data: Buffer): { width: number; height: number } {
  assert.ok(data.subarray(0, 8).equals(PNG_MAGIC), 'PNG signature');
  assert.equal(data.subarray(12, 16).toString('latin1'), 'IHDR');
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

const additionsOf = (variables: Json): Array<{ path: string; contents: string }> => (variables.additions as Array<{ path: string; contents: string }>) ?? [];

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === '.issue-assets') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[path.relative(root, full)] = sha256(fs.readFileSync(full));
    }
  };
  walk(root);
  return out;
}

describe('publish_mockup_images: an HTML mockup with an image next to it', () => {
  it('reports status existing with the present PNG, renders nothing and commits nothing', async () => {
    const existing = Buffer.concat([PNG_MAGIC, Buffer.from('not rendered by symphony')]);
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout'), [`${DIR}/checkout.png`]: existing });
    const hub = new Hub();
    const out = await board(hub).run({ concept_dir: DIR, paths: [`${DIR}/checkout.html`] }, ws);
    assert.equal(out.files.length, 1);
    const [file] = out.files;
    assert.equal(file?.html, `${DIR}/checkout.html`);
    assert.equal(file?.path, `${DIR}/checkout.png`);
    assert.equal(file?.status, 'existing');
    assert.equal(file?.commit, null);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 0);
    assert.equal(hub.all('SymphonyCreatePullRequest').length, 0);
    assert.ok(fs.readFileSync(path.join(ws, DIR, 'checkout.png')).equals(existing), 'the existing image is left alone');
  });
});

describe('publish_mockup_images: an HTML mockup without an image', { skip: browserSkip }, () => {
  it('renders a PNG and commits it through the API next to the HTML file', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const out = await board(hub).run({ concept_dir: DIR, paths: [`${DIR}/checkout.html`] }, ws);
    const [file] = out.files;
    assert.equal(out.files.length, 1);
    assert.equal(file?.html, `${DIR}/checkout.html`);
    assert.equal(file?.path, `${DIR}/checkout.png`);
    assert.equal(file?.status, 'rendered', file?.reason ?? '');
    const commits = hub.all('SymphonyCreateCommitOnBranch');
    assert.equal(commits.length, 1);
    const stored = hub.branches.get(BRANCH)?.[0];
    assert.equal(file?.commit, stored?.oid, 'the commit is the one the API returned');
    const [variables] = commits;
    assert.equal(variables?.repository, REPO);
    assert.equal(variables?.branch, BRANCH);
    assert.equal(variables?.expectedHeadOid, hub.baseOid, 'the first commit sits on the head of the base branch');
    assert.equal(variables?.headline, `Mockup image ${DIR}/checkout.png (#${ISSUE_NUMBER})`);
    assert.match(String(variables?.body), new RegExp(`^Symphony-Mockup-Path: ${DIR}/checkout\\.png$`, 'm'));
    const source = /^Symphony-Mockup-Source: ([0-9a-f]{64})$/m.exec(String(variables?.body));
    assert.ok(source !== null, 'the commit body carries the source hash');
    const additions = additionsOf(variables ?? {});
    assert.equal(additions.length, 1);
    assert.equal(additions[0]?.path, `${DIR}/checkout.png`);
    const png = Buffer.from(additions[0]?.contents ?? '', 'base64');
    const size = pngSize(png);
    assert.equal(size.width, 1440);
    assert.ok(size.height >= 240, `full page height, got ${size.height}`);
  });

  it('writes a local preview below .issue-assets/mockups of the workspace', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const out = await board(new Hub()).run({ concept_dir: DIR, paths: [`${DIR}/checkout.html`] }, ws);
    const local = out.files[0]?.local_path;
    assert.equal(typeof local, 'string');
    const resolved = path.resolve(ws, local as string);
    assert.ok(resolved.startsWith(path.join(ws, '.issue-assets', 'mockups') + path.sep), resolved);
    assert.equal(pngSize(fs.readFileSync(resolved)).width, 1440);
  });
});

describe('publish_mockup_images: where the image lives', { skip: browserSkip }, () => {
  it('commits to symphony/concept-images-<n> and opens a pull request into the base branch without Closes', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout'), [`${DIR}/cart.html`]: page('Cart') });
    const hub = new Hub();
    const out = await board(hub).run({ concept_dir: DIR, paths: [`${DIR}/checkout.html`, `${DIR}/cart.html`] }, ws);
    assert.equal(out.branch, BRANCH);
    assert.equal(out.base, 'develop');
    assert.deepEqual(
      out.files.map((f) => [f.html, f.path, f.status]),
      [
        [`${DIR}/checkout.html`, `${DIR}/checkout.png`, 'rendered'],
        [`${DIR}/cart.html`, `${DIR}/cart.png`, 'rendered'],
      ],
    );
    assert.ok(out.files.every((f) => /^[0-9a-f]{40}$/.test(f.commit ?? '')), 'every file names its commit');
    assert.equal(hub.branches.get(BRANCH)?.length, 2, 'one commit per PNG');
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').every((v) => v.branch === BRANCH), true);
    const refs = hub.all('SymphonyCreateRef');
    assert.equal(refs.length, 1);
    assert.match(String(refs[0]?.name), new RegExp(`${BRANCH}$`));
    assert.equal(refs[0]?.oid, hub.baseOid);
    assert.equal(hub.prs.length, 1);
    const pr = hub.prs[0] as HubPr;
    assert.equal(pr.base, 'develop');
    assert.equal(pr.head, BRANCH);
    assert.equal(pr.title, `Mockup images for concept #${ISSUE_NUMBER}`);
    assert.doesNotMatch(pr.body, /\bclos(e|es|ed)\b|\bfix(es|ed)?\b|\bresolv(e|es|ed)\b/i);
    assert.equal(out.pull_request?.number, pr.number);
    assert.equal(out.pull_request?.url, pr.url);
    assert.equal(out.pull_request?.state, 'open');
    assert.equal(hub.branches.get('develop'), undefined, 'nothing is pushed to the base branch');
  });

  it('keeps naming the same commit and path once the pull request is merged and the branch deleted', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = { concept_dir: DIR, paths: [`${DIR}/checkout.html`] };
    const first = await tool.run(args, ws);
    const commit = first.files[0]?.commit;
    assert.ok(commit);
    hub.merge(hub.prs[0] as HubPr, true);
    const commitsBefore = hub.all('SymphonyCreateCommitOnBranch').length;
    const prsBefore = hub.all('SymphonyCreatePullRequest').length;
    const again = await tool.run(args, ws);
    assert.equal(again.files[0]?.commit, commit);
    assert.equal(again.files[0]?.path, `${DIR}/checkout.png`);
    assert.equal(again.files[0]?.status, 'unchanged');
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, commitsBefore, 'no new commit after the merge');
    assert.equal(hub.all('SymphonyCreatePullRequest').length, prsBefore, 'no new pull request after the merge');
  });

  it('still names the commit when the merged branch is kept', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = { concept_dir: DIR, paths: [`${DIR}/checkout.html`] };
    const first = await tool.run(args, ws);
    hub.merge(hub.prs[0] as HubPr, false);
    const again = await tool.run(args, ws);
    assert.equal(again.files[0]?.commit, first.files[0]?.commit);
    assert.equal(again.files[0]?.status, 'unchanged');
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 1);
  });

  it('commits changed HTML again after the merge', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = { concept_dir: DIR, paths: [`${DIR}/checkout.html`] };
    const first = await tool.run(args, ws);
    hub.merge(hub.prs[0] as HubPr, true);
    fs.writeFileSync(path.join(ws, DIR, 'checkout.html'), page('Checkout v2'));
    const next = await tool.run(args, ws);
    assert.equal(next.files[0]?.status, 'rendered', next.files[0]?.reason ?? '');
    assert.notEqual(next.files[0]?.commit, first.files[0]?.commit);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 2);
    assert.equal(hub.prs.at(-1)?.state, 'OPEN', 'the new image gets a pull request again');
  });
});

describe('publish_mockup_images: availability, arguments and settings', () => {
  const base = { project_number: 1, repositories: REPO, token: 't', base_branch: 'develop' };

  it('is not offered while tracker.provider.mockups is off', () => {
    assert.equal(board(new Hub(), null).spec(), undefined);
    assert.equal(board(new Hub(), { enabled: false }).spec(), undefined);
    assert.equal(board(new Hub(), { enabled: '$SYMPHONY_TEST_NO_SUCH_SWITCH' }).spec(), undefined);
  });

  it('is offered with the setting, as a mutating tool for roles with publishes_mockups', () => {
    const spec = board(new Hub()).spec();
    assert.ok(spec !== undefined);
    assert.equal(spec.mutates, true);
    assert.equal(spec.publishesMockups, true);
  });

  it('reaches only a role with publishes_mockups (and never the other tools of the same kind)', () => {
    const spec = board(new Hub()).spec() as AgentToolSpec;
    const config = resolveConfig(
      {
        tracker: { kind: 'github', active_states: ['Ready', 'In progress'] },
        roles: {
          developer: { states: ['Ready', 'In progress'], may_move_to: ['In progress'] },
          concept: { commands: ['concept'], states: ['Ready', 'In progress'], read_only: true, publishes_mockups: true },
          stager: { commands: ['staging'], states: ['Ready', 'In progress'], read_only: true, publishes_staging: true },
        },
      },
      { workflowPath: '/srv/flows/WORKFLOW.md', env: {}, trackerDefaults },
    );
    const role = (name: string) => config.roles?.find((r) => r.name === name) ?? null;
    const names = (name: string | null) => toolsForRole([spec], name === null ? null : role(name), makeIssue({ id: '1' })).map((t) => t.name);
    assert.deepEqual(names('concept'), ['publish_mockup_images']);
    assert.deepEqual(names('developer'), []);
    assert.deepEqual(names('stager'), []);
    assert.deepEqual(names(null), []);
    assert.equal(role('concept')?.publishesMockups, true);
    assert.equal(role('developer')?.publishesMockups, false);
  });

  it('refuses publishes_mockups without commands, and accepts it on a read-only role', () => {
    const front = (extra: Json) => ({
      tracker: { kind: 'github', active_states: ['Ready', 'In progress'] },
      roles: { developer: { states: ['Ready', 'In progress'], may_move_to: ['In progress'] }, concept: { states: ['Ready', 'In progress'], ...extra } },
    });
    const resolve = (f: Json) => resolveConfig(f, { workflowPath: '/srv/flows/WORKFLOW.md', env: {}, trackerDefaults });
    assert.throws(() => resolve(front({ publishes_mockups: true })), /publishes_mockups needs roles\.concept\.commands/);
    assert.throws(() => resolve(front({ commands: ['concept'], publishes_mockups: 'yes' })), /publishes_mockups must be true or false/);
    const found = (f: Json) => resolve(f).roles?.find((r) => r.name === 'concept')?.publishesMockups;
    assert.equal(found(front({ commands: ['concept'], read_only: true, publishes_mockups: true })), true);
    assert.equal(found(front({ commands: ['concept'] })), false);
  });

  it('reads the defaults and the limits of tracker.provider.mockups', () => {
    assert.equal(parseSettings(base, {}).settings?.mockups, null);
    assert.equal(parseSettings({ ...base, mockups: { enabled: '$SYMPHONY_MOCKUPS_ENABLED' } }, {}).settings?.mockups, null);
    const enabled = parseSettings({ ...base, mockups: { enabled: '$SYMPHONY_MOCKUPS_ENABLED' } }, { SYMPHONY_MOCKUPS_ENABLED: 'true' }).settings?.mockups;
    assert.ok(enabled);
    assert.deepEqual([enabled.maxFiles, enabled.timeoutMs, enabled.budgetMs], [20, 20_000, 150_000]);
    const custom = parseSettings({ ...base, mockups: { enabled: true, max_files: 50, timeout_ms: 5000, budget_ms: 240_000 } }, {}).settings?.mockups;
    assert.deepEqual([custom?.maxFiles, custom?.timeoutMs, custom?.budgetMs], [50, 5000, 240_000]);
    const errors = (mockups: Json) => parseSettings({ ...base, mockups: { enabled: true, ...mockups } }, {}).errors.join('\n');
    assert.match(errors({ max_files: 0 }), /mockups\.max_files/);
    assert.match(errors({ max_files: 51 }), /mockups\.max_files/);
    assert.match(errors({ budget_ms: 240_001 }), /mockups\.budget_ms/);
    assert.equal(errors({ max_files: 1 }), '');
    assert.equal(errors({}), '');
  });

  it('is switched by SYMPHONY_MOCKUPS_ENABLED in the default workflow, off unless set', () => {
    const workflow = fs.readFileSync(path.join(import.meta.dirname, '..', 'WORKFLOW.md'), 'utf8');
    assert.match(workflow, /enabled: \$\{SYMPHONY_MOCKUPS_ENABLED:-false\}/);
  });

  it('answers invalid_argument without concept_dir or without a path, before any GitHub call', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    for (const args of [{}, { concept_dir: DIR }, { concept_dir: DIR, paths: [] }, { paths: [`${DIR}/checkout.html`] }, { concept_dir: '  ', paths: [`${DIR}/checkout.html`] }]) {
      const result = await tool.call(args, ws);
      assert.ok(!result.ok, JSON.stringify(args));
      assert.equal(result.error.category, 'invalid_argument', JSON.stringify(args));
    }
    assert.deepEqual(hub.calls, []);
  });

  it('answers invalid_context without a workspace path', async () => {
    const hub = new Hub();
    const tool = board(hub);
    const result = await tool.call({ concept_dir: DIR, paths: [`${DIR}/checkout.html`] });
    assert.ok(!result.ok);
    assert.equal(result.error.category, 'invalid_context');
    assert.deepEqual(hub.calls.filter((c) => c.op.startsWith('SymphonyCreate')), []);
  });

  it('with merge: true needs neither concept_dir, paths nor a workspace, and commits nothing', async () => {
    const hub = new Hub();
    const result = await board(hub).call({ merge: true });
    if (!result.ok) assert.ok(!['invalid_argument', 'invalid_context', 'not_allowed'].includes(result.error.category), JSON.stringify(result));
    else assert.deepEqual((result.data as Out).files, []);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 0);
    assert.equal(hub.all('SymphonyCreateRef').length, 0);
  });

  it('with merge: true renders nothing in the workspace', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    await tool.run({ concept_dir: DIR, paths: [`${DIR}/checkout.html`] }, ws);
    fs.rmSync(path.join(ws, '.issue-assets'), { recursive: true, force: true });
    const commits = hub.all('SymphonyCreateCommitOnBranch').length;
    const result = await tool.call({ merge: true }, ws);
    if (result.ok) assert.deepEqual((result.data as Out).files, []);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, commits);
    assert.equal(fs.existsSync(path.join(ws, '.issue-assets')), false);
  });
});

describe('publish_mockup_images: a second call', { skip: browserSkip }, () => {
  it('commits nothing for unchanged HTML and returns the same commit and path', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = { concept_dir: DIR, paths: [`${DIR}/checkout.html`] };
    const first = await tool.run(args, ws);
    const second = await tool.run(args, ws);
    assert.equal(first.files[0]?.status, 'rendered');
    assert.equal(second.files[0]?.status, 'unchanged');
    assert.equal(second.files[0]?.commit, first.files[0]?.commit);
    assert.equal(second.files[0]?.path, first.files[0]?.path);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 1);
    assert.equal(hub.all('SymphonyCreatePullRequest').length, 1);
    assert.equal(hub.prs.length, 1);
  });

  it('commits only the new file when one of two is unchanged', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout'), [`${DIR}/cart.html`]: page('Cart') });
    const hub = new Hub();
    const tool = board(hub);
    const first = await tool.run({ concept_dir: DIR, paths: [`${DIR}/checkout.html`] }, ws);
    const both = await tool.run({ concept_dir: DIR, paths: [`${DIR}/checkout.html`, `${DIR}/cart.html`] }, ws);
    assert.deepEqual(both.files.map((f) => f.status), ['unchanged', 'rendered']);
    assert.equal(both.files[0]?.commit, first.files[0]?.commit);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 2);
    assert.equal(hub.prs.length, 1);
  });

  it('commits again for changed HTML, on top of the previous commit, in the same pull request', async () => {
    const ws = workspace({ [`${DIR}/checkout.html`]: page('Checkout') });
    const hub = new Hub();
    const tool = board(hub);
    const args = { concept_dir: DIR, paths: [`${DIR}/checkout.html`] };
    const first = await tool.run(args, ws);
    const firstSource = /Symphony-Mockup-Source: ([0-9a-f]{64})/.exec(hub.branches.get(BRANCH)?.[0]?.message ?? '')?.[1];
    fs.writeFileSync(path.join(ws, DIR, 'checkout.html'), page('Checkout', '<p>changed</p>'));
    const second = await tool.run(args, ws);
    assert.equal(second.files[0]?.status, 'rendered', second.files[0]?.reason ?? '');
    assert.ok(second.files[0]?.commit);
    assert.notEqual(second.files[0]?.commit, first.files[0]?.commit);
    assert.equal(second.files[0]?.path, first.files[0]?.path);
    const commits = hub.all('SymphonyCreateCommitOnBranch');
    assert.equal(commits.length, 2);
    assert.equal(commits[1]?.expectedHeadOid, first.files[0]?.commit);
    const secondSource = /Symphony-Mockup-Source: ([0-9a-f]{64})/.exec(hub.branches.get(BRANCH)?.[1]?.message ?? '')?.[1];
    assert.ok(firstSource !== undefined && secondSource !== undefined);
    assert.notEqual(secondSource, firstSource);
    assert.equal(hub.prs.length, 1);
    const third = await tool.run(args, ws);
    assert.equal(third.files[0]?.status, 'unchanged');
    assert.equal(third.files[0]?.commit, second.files[0]?.commit);
  });
});

describe('publish_mockup_images: one file after the other', { skip: browserSkip }, () => {
  it('returns path, commit and status for every file; a bad path and a failing commit do not stop the others', async () => {
    const ws = workspace({
      [`${DIR}/ok.html`]: page('Ok'),
      [`${DIR}/bad.html`]: page('Bad'),
      [`${DIR}/last.html`]: page('Last'),
      'docs/secret.html': page('Secret'),
    });
    const hub = new Hub();
    hub.failHeadline = (headline) => headline.includes('bad.png');
    const paths = [`${DIR}/ok.html`, `${DIR}/../../secret.html`, `${DIR}/bad.html`, `${DIR}/missing.html`, `${DIR}/last.html`];
    const result = await board(hub).call({ concept_dir: DIR, paths }, ws);
    assert.ok(result.ok, JSON.stringify(result));
    const out = result.data as Out;
    assert.equal(out.files.length, paths.length);
    const byHtml = (html: string) => out.files.find((f) => f.html === html) as FileResult;
    for (const file of out.files) {
      assert.ok(['rendered', 'unchanged', 'existing', 'failed'].includes(file.status));
      assert.equal(typeof file.path, 'string');
      assert.ok(file.commit === null || /^[0-9a-f]{40}$/.test(file.commit));
    }
    assert.equal(byHtml(`${DIR}/ok.html`).status, 'rendered');
    assert.match(byHtml(`${DIR}/ok.html`).commit ?? '', /^[0-9a-f]{40}$/);
    assert.equal(byHtml(`${DIR}/last.html`).status, 'rendered', 'a file after the failures still goes through');
    const outside = byHtml(`${DIR}/../../secret.html`);
    assert.equal(outside.status, 'failed');
    assert.equal(outside.commit, null);
    assert.match(outside.reason ?? '', /invalid_path/);
    const bad = byHtml(`${DIR}/bad.html`);
    assert.equal(bad.status, 'failed');
    assert.equal(bad.commit, null);
    assert.match(bad.reason ?? '', /^github/);
    const missing = byHtml(`${DIR}/missing.html`);
    assert.equal(missing.status, 'failed');
    assert.ok((missing.reason ?? '') !== '');
    assert.equal(hub.branches.get(BRANCH)?.length, 2, 'only the two good images are on the branch');
    assert.equal(hub.prs.length, 1, 'the pull request is opened for what worked');
    assert.equal(out.pull_request?.number, hub.prs[0]?.number);
    const leaked = hub.branches.get(BRANCH)?.flatMap((c) => c.additions.map((a) => a.path)) ?? [];
    assert.deepEqual(leaked.sort(), [`${DIR}/last.png`, `${DIR}/ok.png`]);
  });

  it('marks the files beyond max_files as failed with reason limit', async () => {
    const ws = workspace({ [`${DIR}/a.html`]: page('A'), [`${DIR}/b.html`]: page('B'), [`${DIR}/c.html`]: page('C'), [`${DIR}/d.html`]: page('D') });
    const hub = new Hub();
    const out = await board(hub, { enabled: true, max_files: 2 }).run({ concept_dir: DIR, paths: ['a', 'b', 'c', 'd'].map((n) => `${DIR}/${n}.html`) }, ws);
    assert.deepEqual(out.files.map((f) => f.status), ['rendered', 'rendered', 'failed', 'failed']);
    assert.match(out.files[2]?.reason ?? '', /^limit\b/);
    assert.match(out.files[3]?.reason ?? '', /^limit\b/);
    assert.deepEqual(out.files.slice(2).map((f) => f.commit), [null, null]);
    assert.equal(hub.all('SymphonyCreateCommitOnBranch').length, 2);
  });

  it('opens no pull request when every file failed', async () => {
    const ws = workspace({ [`${DIR}/a.html`]: page('A') });
    const hub = new Hub();
    hub.failHeadline = () => true;
    const result = await board(hub).call({ concept_dir: DIR, paths: [`${DIR}/a.html`, `${DIR}/../x.html`] }, ws);
    assert.ok(result.ok, JSON.stringify(result));
    const out = result.data as Out;
    assert.deepEqual(out.files.map((f) => f.status), ['failed', 'failed']);
    assert.equal(hub.all('SymphonyCreatePullRequest').length, 0, 'no empty pull request');
  });
});

/** Every process below `root`, from /proc. */
function descendants(root: number): number[] {
  const children = new Map<number, number[]>();
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'latin1');
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      children.set(parent, [...(children.get(parent) ?? []), Number(name)]);
    } catch {
      // the process ended
    }
  }
  const found: number[] = [];
  const queue = [root];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift() as number) ?? []) {
      found.push(child);
      queue.push(child);
    }
  }
  return found;
}

const cmdlineOf = (pid: number): string => fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').replaceAll('\0', ' ').trim();

describe('publish_mockup_images: the renderer process', { skip: browserSkip }, () => {
  it('gets no Symphony variable and no token in its environment', { timeout: 90_000 }, async () => {
    const secrets = { SYMPHONY_TEST_MARKER: 'marker-5d1c9a', GITHUB_TOKEN: 'ghp_fake_token_5d1c9a', GH_TOKEN: 'gho_fake_5d1c9a', ANTHROPIC_API_KEY: 'sk-ant-fake-5d1c9a', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-fake-5d1c9a' };
    const saved = Object.fromEntries(Object.keys(secrets).map((key) => [key, process.env[key]]));
    Object.assign(process.env, secrets);
    const ws = workspace({ [`${DIR}/busy.html`]: page('Busy', '<script>while(true){}</script>') });
    const own = cmdlineOf(process.pid);
    const seen = new Map<number, { cmd: string; env: string }>();
    try {
      const running = board(new Hub(), { enabled: true, timeout_ms: 6000 }).call({ concept_dir: DIR, paths: [`${DIR}/busy.html`] }, ws);
      let done = false;
      const finished = running.finally(() => {
        done = true;
      });
      while (!done) {
        for (const pid of descendants(process.pid)) {
          try {
            const cmd = cmdlineOf(pid);
            // A fork that has not called exec yet still shows this process; skip it.
            if (cmd === '' || cmd === own) continue;
            const env = fs.readFileSync(`/proc/${pid}/environ`, 'latin1');
            const before = seen.get(pid);
            seen.set(pid, { cmd, env: `${before?.env ?? ''}\0${env}` });
          } catch {
            // the process ended
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      const result = await finished;
      assert.ok(result.ok, JSON.stringify(result));
      const file = (result.data as Out).files[0];
      assert.equal(file?.status, 'failed');
      assert.match(file?.reason ?? '', /^timeout\b/);
      const chromium = [...seen.values()].filter((p) => /chrom|headless_shell/i.test(p.cmd));
      assert.ok(chromium.length > 0, `a Chromium process was seen; saw: ${[...seen.values()].map((p) => p.cmd.slice(0, 60)).join(' | ')}`);
      for (const [pid, proc] of seen) {
        const names = proc.env.split('\0').map((entry) => entry.split('=')[0] as string);
        assert.deepEqual(names.filter((name) => name.startsWith('SYMPHONY_')), [], `SYMPHONY_ variables in ${pid} (${proc.cmd.slice(0, 60)})`);
        for (const [key, value] of Object.entries(secrets)) {
          assert.ok(!names.includes(key), `${key} in the environment of ${pid} (${proc.cmd.slice(0, 60)})`);
          assert.ok(!proc.env.includes(value), `the value of ${key} in the environment of ${pid}`);
        }
      }
      // The timeout ends the renderer itself; nothing stays behind.
      const deadline = Date.now() + 8000;
      let left: string[] = [];
      while (Date.now() < deadline) {
        left = descendants(process.pid).flatMap((pid) => {
          try {
            return /chrom|headless_shell/i.test(cmdlineOf(pid)) ? [cmdlineOf(pid).slice(0, 80)] : [];
          } catch {
            return [];
          }
        });
        if (left.length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.deepEqual(left, [], 'no Chromium process outlives the call');
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('publish_mockup_images: the analyst stays read-only', { skip: browserSkip }, () => {
  const files = () => ({ [`${DIR}/checkout.html`]: page('Checkout'), [`${DIR}/done.html`]: page('Done'), [`${DIR}/done.png`]: Buffer.concat([PNG_MAGIC, Buffer.from('x')]), 'README.md': '# Shop\n' });
  const args = { concept_dir: DIR, paths: [`${DIR}/checkout.html`, `${DIR}/done.html`] };

  it('changes no file outside .issue-assets and leaves the repository state alone', async () => {
    const ws = workspace(files());
    const before = { tree: snapshot(ws), head: git(ws, 'rev-parse', 'HEAD'), status: git(ws, 'status', '--porcelain'), index: sha256(fs.readFileSync(path.join(ws, '.git', 'index'))) };
    assert.equal(before.status, '');
    const out = await board(new Hub()).run(args, ws);
    assert.deepEqual(out.files.map((f) => f.status), ['rendered', 'existing']);
    assert.deepEqual(snapshot(ws), before.tree, 'no file outside .issue-assets changed, none was added');
    assert.equal(git(ws, 'rev-parse', 'HEAD'), before.head);
    assert.equal(git(ws, 'status', '--porcelain'), before.status);
    assert.equal(git(ws, 'branch', '--list').includes('symphony/'), false, 'no branch in the workspace');
    assert.equal(sha256(fs.readFileSync(path.join(ws, '.git', 'index'))), before.index);
    const preview = path.resolve(ws, out.files[0]?.local_path as string);
    assert.ok(preview.startsWith(path.join(ws, '.issue-assets', 'mockups') + path.sep));
  });

  it('starts no git command that changes the repository (reading calls are allowed; commit, branch and PR go through the API)', async () => {
    const ws = workspace(files());
    const bin = tempDir('fake-git-');
    const log = path.join(bin, 'calls.log');
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$@" >> '${log}'\nexec '${GIT}' "$@"\n`, { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ''}`;
    try {
      await board(new Hub()).run(args, ws);
    } finally {
      process.env.PATH = savedPath;
    }
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter((l) => l.trim() !== '') : [];
    const mutating = /^(-C \S+ )?(add|commit|push|pull|fetch|checkout|switch|reset|restore|merge|rebase|apply|am|clean|rm|mv|stash|tag|branch|cherry-pick|revert|config|update-ref|write-tree|commit-tree|init|clone|gc|worktree)\b/;
    assert.deepEqual(calls.filter((c) => mutating.test(c)), [], `git changed the repository: ${calls.join(' | ')}`);
  });
});
