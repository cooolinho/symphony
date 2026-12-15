import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Logger } from '../src/log.ts';
import { githubProjectFactory } from '../src/tracker/github-project/index.ts';
import type { GithubGraphqlClient, GraphqlResponse } from '../src/tracker/github-project/client.ts';
import { preparedReport, publishRelease, type ReleaseDeps, type ReleaseRequest } from '../src/tracker/github-project/release.ts';
import { parseSettings, type StagingSettings } from '../src/tracker/github-project/settings.ts';
import { publishStaging, snapshotBranch, stagingReport, type StagingDeps, type StagingRequest } from '../src/tracker/github-project/staging.ts';
import type { Issue, ToolResult } from '../src/tracker/types.ts';

type Json = Record<string, unknown>;
type CheckState = 'SUCCESS' | 'SKIPPED' | 'FAILURE' | 'PENDING' | 'none';

interface FakePr {
  number: number;
  title: string;
  body: string;
  base: string;
  head: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  createdAt: number;
  labels: string[];
  draft: boolean;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  mergedSha?: string;
}

/** Branches as linear lists of commits, pull requests and checks per commit, behind the GraphQL client and REST. */
class FakeRepo {
  clock = 0;
  defaultBranch = 'main';
  branches = new Map<string, string[]>([
    ['main', ['c1']],
    ['staging', ['c1', 'c2']],
    ['develop', ['c1', 'c2', 'c3', 'c4']],
  ]);
  prs: FakePr[] = [];
  tags: string[] = ['v1.5.1'];
  issueLabels: string[] = [];
  /** Check states per commit, consumed one per read (the last one stays). */
  checks = new Map<string, CheckState[]>();
  /** Files of the REST comparison staging...release/vX.Y.Z. */
  compareFiles: Json[] = [{ filename: 'CHANGELOG.md' }];
  ops: string[] = [];
  merges: Json[] = [];
  conflict = false;

  head(branch: string): string {
    const commits = this.branches.get(branch);
    assert.ok(commits !== undefined && commits.length > 0, branch);
    return commits.at(-1) as string;
  }

  addPr(pr: Partial<FakePr> & Pick<FakePr, 'number' | 'base' | 'head'>): FakePr {
    const full: FakePr = { title: 'T', body: '', state: 'OPEN', createdAt: this.clock, labels: [], draft: false, mergeable: 'MERGEABLE', ...pr };
    this.prs.push(full);
    return full;
  }

  client(): GithubGraphqlClient {
    return { request: async <T>(query: string, variables: Json) => this.graphql(query, variables) as GraphqlResponse<T> } as unknown as GithubGraphqlClient;
  }

  rest: typeof fetch = async (input, init) => {
    this.ops.push(`${init?.method ?? 'GET'} ${decodeURIComponent(new URL(String(input)).pathname)}`);
    return new Response(JSON.stringify({ files: this.compareFiles }), { status: 200 });
  };

  #compare(from: string, to: string): Json {
    const [a, b] = [this.branches.get(from) ?? [], this.branches.get(to) ?? []];
    return { aheadBy: b.filter((c) => !a.includes(c)).length, behindBy: a.filter((c) => !b.includes(c)).length };
  }

  #prNode(pr: FakePr): Json {
    const sha = pr.mergedSha ?? this.head(pr.head);
    const states = this.checks.get(sha) ?? ['SUCCESS'];
    const state = states.length > 1 ? states.shift() : states[0];
    const run = state === 'PENDING' ? { status: 'IN_PROGRESS', conclusion: null } : { status: 'COMPLETED', conclusion: state };
    return {
      id: `PR_${pr.number}`,
      number: pr.number,
      url: `https://github.com/acme/app/pull/${pr.number}`,
      title: pr.title,
      state: pr.state,
      merged: pr.state === 'MERGED',
      isDraft: pr.draft,
      createdAt: new Date(pr.createdAt).toISOString(),
      baseRefName: pr.base,
      headRefName: pr.head,
      headRefOid: sha,
      mergeable: this.conflict ? 'CONFLICTING' : pr.mergeable,
      mergeCommit: null,
      labels: { nodes: pr.labels.map((name) => ({ name })) },
      files: { totalCount: 0, nodes: [] },
      commits: {
        nodes: [
          {
            commit: {
              oid: sha,
              statusCheckRollup:
                state === 'none' ? null : { state, contexts: { totalCount: 1, nodes: [{ __typename: 'CheckRun', name: 'ci', ...run, detailsUrl: null, annotations: { nodes: [] } }] } },
            },
          },
        ],
      },
    };
  }

  graphql(query: string, variables: Json): { data: Json | null; errors: Array<{ message: string; type?: string }> } {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
    this.ops.push(op);
    const ok = (data: Json) => ({ data, errors: [] });
    const ref = (name: unknown) => (this.branches.has(String(name)) ? { target: { oid: this.head(String(name)) } } : null);
    switch (op) {
      case 'SymphonyStagingRepository': {
        const [base, staging, snapshot] = [String(variables.base), String(variables.staging), String(variables.snapshot)];
        const mine = this.prs.filter((pr) => pr.head === snapshot && pr.base === staging);
        return ok({
          repository: {
            id: 'R_1',
            defaultBranchRef: { name: this.defaultBranch },
            issue: { labels: { nodes: this.issueLabels.map((name) => ({ name })) } },
            base: ref(base),
            staging: this.branches.has(staging) ? { ...ref(staging), compare: this.#compare(staging, base) } : null,
            snapshot: this.branches.has(snapshot) ? { id: `REF_${snapshot}`, ...ref(snapshot), compare: this.#compare(snapshot, base) } : null,
            open: { nodes: mine.filter((pr) => pr.state === 'OPEN').map((pr) => ({ id: `PR_${pr.number}`, number: pr.number, url: `https://github.com/acme/app/pull/${pr.number}` })) },
            merged: { nodes: mine.filter((pr) => pr.state === 'MERGED').map((pr) => ({ number: pr.number, url: null, headRefOid: pr.mergedSha })) },
          },
        });
      }
      case 'SymphonyReleaseRepository':
        return ok({
          repository: {
            id: 'R_1',
            defaultBranchRef: { name: this.defaultBranch },
            issue: { labels: { nodes: this.issueLabels.map((name) => ({ name })) } },
            release: null,
            ref: null,
            refs: { nodes: this.tags.map((name) => ({ name })) },
          },
        });
      case 'SymphonyBranch':
        return ok({ repository: { ref: ref(String(variables.qualifiedName).replace('refs/heads/', '')) } });
      case 'SymphonyCreateRef': {
        const source = [...this.branches.values()].find((commits) => commits.at(-1) === variables.oid);
        assert.ok(source !== undefined);
        this.branches.set(String(variables.name).replace('refs/heads/', ''), [...source]);
        return ok({ createRef: { ref: { name: variables.name } } });
      }
      case 'SymphonyUpdateRef': {
        const source = this.branches.get('develop') as string[];
        assert.equal(source.at(-1), variables.oid);
        this.branches.set(String(variables.refId).replace('REF_', ''), [...source]);
        return ok({ updateRef: { ref: { name: 'x' } } });
      }
      case 'SymphonyCreatePullRequest': {
        const pr = this.addPr({ number: 100 + this.prs.length, title: String(variables.title), body: String(variables.body), base: String(variables.base), head: String(variables.head) });
        return ok({ createPullRequest: { pullRequest: { number: pr.number, url: `https://github.com/acme/app/pull/${pr.number}`, title: pr.title, isDraft: false } } });
      }
      case 'SymphonyUpdatePullRequest': {
        const pr = this.prs.find((p) => `PR_${p.number}` === variables.pullRequestId) as FakePr;
        Object.assign(pr, { title: variables.title, body: variables.body });
        return ok({ updatePullRequest: { pullRequest: { number: pr.number } } });
      }
      case 'SymphonyReleasePullRequest': {
        const pr = this.prs.find((p) => p.number === variables.number);
        return pr === undefined ? { data: { repository: { pullRequest: null } }, errors: [{ message: 'nope', type: 'NOT_FOUND' }] } : ok({ repository: { pullRequest: this.#prNode(pr) } });
      }
      case 'SymphonyMergePullRequest': {
        const pr = this.prs.find((p) => `PR_${p.number}` === variables.pullRequestId) as FakePr;
        assert.equal(variables.expectedHeadOid, this.head(pr.head));
        this.merges.push({ pr: pr.number, base: pr.base, method: variables.method, commit: variables.expectedHeadOid, headline: variables.headline });
        const target = this.branches.get(pr.base) as string[];
        target.push(...(this.branches.get(pr.head) as string[]).filter((c) => !target.includes(c)), `merge-${pr.number}`);
        Object.assign(pr, { state: 'MERGED', mergedSha: variables.expectedHeadOid });
        this.branches.delete(pr.head); // "Automatically delete head branches"
        return ok({ mergePullRequest: { pullRequest: { number: pr.number, merged: true } } });
      }
      default:
        throw new Error(`unexpected GraphQL operation ${op}`);
    }
  }
}

const SETTINGS: StagingSettings = { branch: 'staging', waitMs: 60_000, pollMs: 20_000, ignore: [], optOutLabel: 'manual-merge', doneState: 'Done' };
const REQUEST: StagingRequest = { repository: 'acme/app', issueNumber: 7, title: 'Staging: 2 changes', notes: '### To test\n- Login' };

function timing(repo: FakeRepo) {
  return {
    now: () => repo.clock,
    sleep: async (ms: number) => {
      repo.clock += ms;
    },
  };
}

function deps(repo: FakeRepo, settings: Partial<StagingSettings> = {}): StagingDeps {
  return { client: repo.client(), settings: { ...SETTINGS, ...settings }, baseBranch: 'develop', ...timing(repo) };
}

describe('publishStaging', () => {
  it('merges a snapshot of the base branch with a merge commit and leaves the base branch alone', async () => {
    const repo = new FakeRepo();
    const result = await publishStaging(deps(repo), REQUEST);
    assert.equal(result.status, 'published', result.reason);
    assert.deepEqual([result.pull_request, result.commit], [100, 'c4']);
    assert.deepEqual(repo.merges, [{ pr: 100, base: 'staging', method: 'MERGE', commit: 'c4', headline: 'Staging: 2 changes (#100)' }]);
    assert.equal(repo.prs[0]?.head, 'symphony/staging-7');
    assert.match(repo.prs[0]?.body ?? '', /### To test[\s\S]*Staging issue: #7/);
    assert.doesNotMatch(repo.prs[0]?.body ?? '', /closes/i);
    assert.ok(repo.branches.has('develop'));
    assert.deepEqual(repo.branches.get('main'), ['c1']);
  });

  it('delivers the checked snapshot, not what reached the base branch while the checks ran', async () => {
    const repo = new FakeRepo();
    repo.checks.set('c4', ['PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING', 'PENDING', 'SUCCESS']);
    const first = await publishStaging(deps(repo), REQUEST);
    assert.equal(first.status, 'pending', first.reason);
    assert.match(first.next, /call publish_staging again/i);
    repo.branches.get('develop')?.push('c5');
    const second = await publishStaging(deps(repo), REQUEST);
    assert.equal(second.status, 'published', second.reason);
    assert.equal(repo.merges[0]?.commit, 'c4');
    assert.ok(!repo.branches.get('staging')?.includes('c5'));
    assert.equal(repo.prs.length, 1);
  });

  it('never merges red checks, and renews the package once the base branch moved on', async () => {
    const repo = new FakeRepo();
    repo.checks.set('c4', ['FAILURE']);
    const red = await publishStaging(deps(repo), REQUEST);
    assert.equal(red.status, 'failed');
    assert.match(red.reason, /checks of pull request #100 failed/);
    const again = await publishStaging(deps(repo), REQUEST);
    assert.equal(again.status, 'failed');
    assert.deepEqual(repo.merges, []);
    repo.branches.get('develop')?.push('c5');
    const fixed = await publishStaging(deps(repo), { ...REQUEST, title: 'Staging: 3 changes' });
    assert.equal(fixed.status, 'published', fixed.reason);
    assert.deepEqual([fixed.pull_request, fixed.commit, repo.prs.length], [100, 'c5', 1]);
    assert.equal(repo.prs[0]?.title, 'Staging: 3 changes');
  });

  it('does not take a pull request without any check as green', async () => {
    const repo = new FakeRepo();
    repo.checks.set('c4', ['none']);
    const first = await publishStaging(deps(repo), REQUEST);
    assert.equal(first.status, 'pending');
    assert.match(first.reason, /no check has run yet/);
    repo.clock += 120_000;
    const second = await publishStaging(deps(repo), REQUEST);
    assert.equal(second.status, 'failed');
    assert.match(second.reason, /no check ran for pull request #100/);
    assert.deepEqual(repo.merges, []);
  });

  it('does not take skipped checks as green, but waits for one that runs', async () => {
    const skipped = new FakeRepo();
    skipped.checks.set('c4', ['SKIPPED']);
    assert.equal((await publishStaging(deps(skipped), REQUEST)).status, 'pending');
    skipped.clock += 120_000;
    assert.match((await publishStaging(deps(skipped), REQUEST)).reason, /no check ran for pull request #100 \(none there, or all skipped\)/);
    assert.deepEqual(skipped.merges, []);
    // The skipped job of the push to the base branch is there first; the pull request's run registers later.
    const late = new FakeRepo();
    late.checks.set('c4', ['SKIPPED', 'SKIPPED', 'PENDING', 'SUCCESS']);
    const result = await publishStaging(deps(late), REQUEST);
    assert.equal(result.status, 'published', result.reason);
  });

  it('reports published when the package is in already, and failed when there never was one', async () => {
    const repo = new FakeRepo();
    await publishStaging(deps(repo), REQUEST);
    const again = await publishStaging(deps(repo), REQUEST);
    assert.deepEqual([again.status, again.pull_request, repo.merges.length], ['published', 100, 1]);
    const other = await publishStaging(deps(repo), { ...REQUEST, issueNumber: 8 });
    assert.equal(other.status, 'failed');
    assert.match(other.reason, /nothing to deliver/);
  });

  it('a second package carries only the new commits and does not conflict with the first', async () => {
    const repo = new FakeRepo();
    await publishStaging(deps(repo), REQUEST);
    repo.branches.get('develop')?.push('c5');
    const next = await publishStaging(deps(repo), { ...REQUEST, issueNumber: 8 });
    assert.equal(next.status, 'published', next.reason);
    assert.deepEqual(repo.branches.get('staging'), ['c1', 'c2', 'c3', 'c4', 'merge-100', 'c5', 'merge-101']);
  });

  it('refuses a snapshot branch with commits that are not in the base branch', async () => {
    const repo = new FakeRepo();
    repo.checks.set('c4', ['PENDING']);
    await publishStaging(deps(repo), REQUEST);
    repo.branches.get(snapshotBranch(7))?.push('smuggled');
    const result = await publishStaging(deps(repo), REQUEST);
    assert.equal(result.status, 'failed');
    assert.match(result.reason, /1 commit\(s\) that are not in `develop`/);
    assert.deepEqual(repo.merges, []);
  });

  it('stops without a staging branch, on the opt-out label, on a conflict and on empty input', async () => {
    const missing = new FakeRepo();
    missing.branches.delete('staging');
    assert.match((await publishStaging(deps(missing), REQUEST)).reason, /no branch `staging`; a human creates it once/);
    const labelled = new FakeRepo();
    labelled.issueLabels = ['Manual-Merge'];
    assert.match((await publishStaging(deps(labelled), REQUEST)).reason, /label "manual-merge"/);
    const conflicting = new FakeRepo();
    conflicting.conflict = true;
    assert.match((await publishStaging(deps(conflicting), REQUEST)).reason, /conflicts with `staging`; `staging` has commits of its own/);
    const main = new FakeRepo();
    main.defaultBranch = 'staging';
    assert.match((await publishStaging(deps(main), REQUEST)).reason, /is the default branch/);
    assert.match((await publishStaging(deps(new FakeRepo()), { ...REQUEST, notes: ' ' })).reason, /notes are empty/);
    for (const repo of [missing, labelled, conflicting, main]) assert.deepEqual(repo.merges, []);
  });

  it('writes the report with the marker heading, the pull request and the overview', () => {
    const text = stagingReport({ status: 'published', reason: '', pull_request: 100, pull_request_url: null, commit: 'abcdef123456', next: '' }, REQUEST, 'staging');
    assert.match(text, /^## Staging Report\n/);
    assert.match(text, /#100 \(abcdef1\)/);
    assert.match(text, /- Login$/);
  });
});

describe('publishRelease with a staging branch', () => {
  const RELEASE: ReleaseRequest = { repository: 'acme/app', issueNumber: 9, version: '1.6.0', pullRequest: 10, notes: 'Brings the login.', files: [] };
  const releaseDeps = (repo: FakeRepo, overrides: Partial<ReleaseDeps> = {}): ReleaseDeps => ({
    client: repo.client(),
    settings: { method: 'MERGE', waitMs: 60_000, pollMs: 20_000, ignore: [], optOutLabel: 'manual-merge', doneState: 'Done', reviewState: 'In review' },
    baseBranch: 'develop',
    stagingBranch: 'staging',
    rest: { fetch: repo.rest, endpoint: 'https://api.github.com/graphql', token: 't', timeoutMs: 1000 },
    ...timing(repo),
    ...overrides,
  });
  const prepared = (pr: Partial<FakePr> = {}): FakeRepo => {
    const repo = new FakeRepo();
    repo.branches.set('release/v1.6.0', ['c1', 'c2', 'bump']);
    repo.addPr({ number: 10, base: 'main', head: 'release/v1.6.0', ...pr });
    return repo;
  };

  it('prepares the pull request into the default branch and neither merges nor tags', async () => {
    const repo = prepared();
    const result = await publishRelease(releaseDeps(repo), RELEASE);
    assert.equal(result.status, 'prepared', result.reason);
    assert.deepEqual(result.prepared, { pull_request: 10, url: 'https://github.com/acme/app/pull/10', merged: false, default_branch: 'main', staging_branch: 'staging', base_branch: 'develop' });
    assert.deepEqual([result.release_url, result.merged], [null, { bump: null, release: null }]);
    assert.deepEqual(repo.merges, []);
    assert.deepEqual(repo.ops.filter((op) => /^[A-Z]+ /.test(op)), ['GET /repos/acme/app/compare/staging...release/v1.6.0']);
    assert.deepEqual([repo.prs[0]?.title, repo.prs[0]?.body], ['Release v1.6.0', 'Brings the login.\n\nCloses #9']);
    const report = preparedReport(result, RELEASE);
    assert.match(report, /^## Release Prepared\n/);
    assert.match(report, /1\. Merge #10 into `main` with a \*\*merge commit\*\*/);
    assert.match(report, /git tag -a v1\.6\.0 -m "v1\.6\.0" origin\/main && git push origin v1\.6\.0/);
    assert.match(report, /3\. Merge `main` back into `develop`/);
  });

  it('refuses a release that carries something that was not on staging', async () => {
    const repo = prepared();
    repo.compareFiles = [{ filename: 'CHANGELOG.md' }, { filename: 'app/New.php' }];
    const result = await publishRelease(releaseDeps(repo), RELEASE);
    assert.equal(result.status, 'failed');
    assert.equal(result.step, 'prepare');
    assert.match(result.reason, /app\/New\.php.*a release only carries what was on staging/);
    repo.compareFiles = [{ filename: 'CHANGELOG.md', previous_filename: 'app/Guard.php' }];
    assert.match((await publishRelease(releaseDeps(repo), RELEASE)).reason, /app\/Guard\.php/);
    repo.compareFiles = Array.from({ length: 300 }, () => ({ filename: 'CHANGELOG.md' }));
    assert.match((await publishRelease(releaseDeps(repo), RELEASE)).reason, /changes 300 or more files/);
  });

  it('refuses another target or source branch, so the staging or base branch is never the head', async () => {
    assert.match((await publishRelease(releaseDeps(prepared({ base: 'develop' })), RELEASE)).reason, /targets `develop`; .* straight into `main`/);
    assert.match((await publishRelease(releaseDeps(prepared({ head: 'staging' })), RELEASE)).reason, /comes from `staging`, not from `release\/v1\.6\.0`/);
  });

  it('waits for the checks, and fails on red ones and on a conflict', async () => {
    const pending = prepared();
    pending.checks.set('bump', ['PENDING']);
    assert.equal((await publishRelease(releaseDeps(pending), RELEASE)).status, 'pending');
    const red = prepared();
    red.checks.set('bump', ['FAILURE']);
    assert.match((await publishRelease(releaseDeps(red), RELEASE)).reason, /checks of pull request #10 failed/);
    const conflict = prepared();
    conflict.conflict = true;
    assert.match((await publishRelease(releaseDeps(conflict), RELEASE)).reason, /conflicts with `main`; merge `main` back into `develop`/);
  });

  it('a merged release pull request only misses the tag', async () => {
    const repo = prepared({ state: 'MERGED', mergedSha: 'bump' });
    const result = await publishRelease(releaseDeps(repo), RELEASE);
    assert.deepEqual([result.status, result.prepared?.merged], ['prepared', true]);
    assert.doesNotMatch(preparedReport(result, RELEASE), /Merge #10 into/);
  });

  it('a repository without the branch keeps the normal flow (the bump goes into the base branch)', async () => {
    const repo = prepared();
    repo.branches.delete('staging');
    const result = await publishRelease(releaseDeps(repo), RELEASE);
    assert.equal(result.step, 'merge_bump');
    assert.match(result.reason, /targets `main`, not the base branch `develop`/);
  });
});

describe('tracker.provider.staging', () => {
  const base = { project_number: 1, repositories: 'acme/app', token: 't', base_branch: 'develop' };

  it('is off unless enabled, and reads defaults and overrides', () => {
    assert.equal(parseSettings(base, {}).settings?.staging, null);
    assert.equal(parseSettings({ ...base, staging: { enabled: '$SYMPHONY_STAGING_ENABLED' } }, {}).settings?.staging, null);
    assert.deepEqual(parseSettings({ ...base, staging: { enabled: 'true' } }, {}).settings?.staging, { ...SETTINGS, waitMs: 240_000 });
    const custom = parseSettings({ ...base, staging: { enabled: true, branch: 'test', done_state: 'Delivered', opt_out_label: 'hold', checks: { wait_ms: 0, poll_ms: 5000, ignore: 'lint' } } }, {}).settings?.staging;
    assert.deepEqual(custom, { branch: 'test', waitMs: 0, pollMs: 5000, ignore: ['lint'], optOutLabel: 'hold', doneState: 'Delivered' });
  });

  it('needs a base branch of its own and rejects unknown keys', () => {
    const errors = (provider: Json) => parseSettings(provider, {}).errors.join('\n');
    assert.match(errors({ ...base, base_branch: undefined, staging: { enabled: true } }), /staging needs tracker\.provider\.base_branch/);
    assert.match(errors({ ...base, staging: { enabled: true, branch: 'develop' } }), /staging\.branch must differ/);
    assert.match(errors({ ...base, staging: { enabled: true, method: 'squash' } }), /staging\.method is not a known key/);
  });
});

describe('publish_staging and publish_release on the adapter', () => {
  const COLUMNS = ['Ready', 'In progress', 'In review', 'Done'].map((name, i) => ({ id: `o${i}`, name }));

  function board(repo: FakeRepo, provider: Json) {
    const calls: Array<{ op: string; variables: Json }> = [];
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'POST') return repo.rest(input, init);
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Json };
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
      calls.push({ op, variables });
      let data: Json | null = null;
      if (op === 'SymphonyProjectMeta') {
        const project = { id: 'PVT_1', title: 'B', url: 'https://x', closed: false, statusField: { __typename: 'ProjectV2SingleSelectField', id: 'F', name: 'Status', options: COLUMNS }, priorityField: null };
        data = { repositoryOwner: { __typename: 'User', projectV2: project } };
      } else if (op === 'SymphonyAddComment') data = { addComment: { commentEdge: { node: { id: 'C', url: 'https://x/c' } } } };
      else if (op === 'SymphonyCloseIssue') data = { closeIssue: { issue: { number: 7, state: 'CLOSED' } } };
      else if (op === 'SymphonySetStatus') data = { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'IT' } } };
      return new Response(JSON.stringify(data !== null ? { data } : repo.graphql(query, variables)), { status: 200 });
    }) as typeof globalThis.fetch;
    const adapter = githubProjectFactory.create({
      provider: { owner: 'acme', project_number: 1, repositories: 'acme/app', token: 't', base_branch: 'develop', ...provider },
      activeStates: ['Ready', 'In progress'],
      terminalStates: ['Done'],
      env: {},
      logger: Logger.create({ sinks: [{ name: 'memory', write: () => undefined }], level: 'debug' } as never),
      fetch,
    });
    const issue = {
      id: 'IT', identifier: 'acme/app#7', title: 'S', description: '/staging', state: 'In progress', labels: [],
      native_ref: { provider: 'github_project', project_id: 'PVT_1', item_id: 'IT', issue_id: 'I_7', repository: 'acme/app', number: 7 },
    } as unknown as Issue;
    const call = async (name: string, args: Json): Promise<ToolResult> => {
      const spec = adapter.agentToolSpecs().find((tool) => tool.name === name);
      assert.ok(spec !== undefined);
      return spec.execute(args, { issue } as never);
    };
    return { call, calls };
  }

  it('publish_staging posts the report, closes the issue and moves it to Done', async () => {
    const { call, calls } = board(new FakeRepo(), { staging: { enabled: true, checks: { poll_ms: 1000 } } });
    const result = await call('publish_staging', { title: REQUEST.title, notes: REQUEST.notes });
    assert.ok(result.ok, JSON.stringify(result));
    const data = result.data as Json;
    assert.deepEqual([data.status, data.issue_status, data.warnings], ['published', 'Done', undefined], JSON.stringify(data));
    const after = calls.slice(calls.findIndex((c) => c.op === 'SymphonyMergePullRequest')).map((c) => c.op);
    assert.ok(after.includes('SymphonyCloseIssue'));
    assert.match(JSON.stringify(calls.find((c) => c.op === 'SymphonyAddComment')?.variables), /## Staging Report/);
  });

  it('a prepared release hands the open issue to a human in the review column', async () => {
    const repo = new FakeRepo();
    repo.branches.set('release/v1.6.0', ['c1', 'c2', 'bump']);
    repo.addPr({ number: 10, base: 'main', head: 'release/v1.6.0' });
    const { call, calls } = board(repo, { staging: { enabled: true }, release: { enabled: true } });
    const result = await call('publish_release', { version: '1.6.0', pull_request: 10, notes: 'N', files: [] });
    assert.ok(result.ok, JSON.stringify(result));
    const data = result.data as Json;
    assert.deepEqual([data.status, data.issue_status, data.warnings], ['prepared', 'In review', undefined], JSON.stringify(data));
    assert.ok(!calls.some((c) => c.op === 'SymphonyCloseIssue'), 'merging the pull request closes the issue');
    assert.deepEqual(repo.merges, []);
  });

  it('publish_staging refuses while staging is off', async () => {
    const repo = new FakeRepo();
    const result = await board(repo, {}).call('publish_staging', { title: 'x', notes: 'y' });
    assert.ok(!result.ok);
    assert.equal(result.error.category, 'not_allowed');
    assert.deepEqual(repo.ops, []);
  });
});
