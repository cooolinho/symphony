import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GithubRestError, type GithubLabel, type GithubRepository } from '../src/repo-init/github-rest.ts';
import { STANDARD_LABELS } from '../src/repo-init/labels.ts';
import { checkRepositorySetup, createMissingLabels, type RepositorySetupDeps } from '../src/tracker/github-project/repository-setup.ts';

const WRITE = { pull: true, triage: true, push: true, maintain: false, admin: false };
const NOW = new Date('2026-12-22T10:00:00Z');

function label(name: string, extra: Partial<GithubLabel> = {}): GithubLabel {
  return { name, color: 'ffffff', description: null, archived_at: null, ...extra };
}

interface Setup {
  repository?: Partial<GithubRepository> | Error;
  labels?: GithubLabel[] | Error;
  board?: Error | { title: string; url: string | null };
  onBoard?: boolean | null | Error;
}

function deps(setup: Setup = {}) {
  const calls = { listLabels: 0, board: 0, onBoard: [] as string[] };
  const value: RepositorySetupDeps = {
    now: () => NOW,
    github: {
      async getRepository() {
        if (setup.repository instanceof Error) throw setup.repository;
        return { fullName: 'acme/app', archived: false, hasIssues: true, permissions: WRITE, ...setup.repository };
      },
      async listLabels() {
        calls.listLabels++;
        if (setup.labels instanceof Error) throw setup.labels;
        return setup.labels ?? STANDARD_LABELS.map((l) => label(l.name));
      },
    },
    async board() {
      calls.board++;
      if (setup.board instanceof Error) throw setup.board;
      return setup.board ?? { title: 'Board', url: 'https://github.com/orgs/acme/projects/1' };
    },
    async repositoryOnBoard(name) {
      calls.onBoard.push(name);
      if (setup.onBoard instanceof Error) throw setup.onBoard;
      return setup.onBoard === undefined ? true : setup.onBoard;
    },
  };
  return { value, calls };
}

describe('checkRepositorySetup', () => {
  it('reports access, board and labels of a ready repository', async () => {
    const { value, calls } = deps();
    const check = await checkRepositorySetup(value, 'ACME/App');
    assert.deepEqual(check, {
      repository: 'acme/app',
      checked_at: NOW.toISOString(),
      access: { ok: true, permission: 'write', reason: null, message: 'the token account has write access to acme/app' },
      board: { reachable: true, title: 'Board', url: 'https://github.com/orgs/acme/projects/1', has_issues: true },
      labels: { missing: [] },
      hints: [],
    });
    assert.deepEqual(calls.onBoard, ['acme/app']);
  });

  it('maps the highest right to the permission', async () => {
    for (const [permissions, expected] of [
      [{ ...WRITE, admin: true, maintain: true }, 'admin'],
      [{ ...WRITE, maintain: true }, 'maintain'],
    ] as const) {
      const check = await checkRepositorySetup(deps({ repository: { permissions } }).value, 'acme/app');
      assert.equal(check.access.permission, expected);
      assert.equal(check.access.ok, true);
    }
  });

  const denials: Array<[string, Setup, string, string]> = [
    ['not found', { repository: new GithubRestError('nf', 404) }, 'not_found', 'none'],
    ['forbidden (403)', { repository: new GithubRestError('no', 403) }, 'forbidden', 'none'],
    ['unauthorized (401)', { repository: new GithubRestError('no', 401) }, 'forbidden', 'none'],
    ['read only', { repository: { permissions: { pull: true, triage: false, push: false, maintain: false, admin: false } } }, 'read_only', 'read'],
    ['triage only', { repository: { permissions: { pull: true, triage: true, push: false, maintain: false, admin: false } } }, 'read_only', 'triage'],
    ['no permissions field', { repository: { permissions: null } }, 'read_only', 'none'],
    ['archived', { repository: { archived: true } }, 'archived', 'write'],
    ['issues off', { repository: { hasIssues: false } }, 'issues_disabled', 'write'],
  ];
  for (const [name, setup, reason, permission] of denials) {
    it(`reports missing access: ${name}`, async () => {
      const { value, calls } = deps(setup);
      const check = await checkRepositorySetup(value, 'acme/app');
      assert.equal(check.access.ok, false);
      assert.equal(check.access.reason, reason);
      assert.equal(check.access.permission, permission);
      assert.match(check.access.message, /acme\/app/);
      assert.equal(check.labels, null);
      assert.equal(calls.listLabels, 0);
    });
  }

  it('names read access in the message', async () => {
    const { value } = deps({ repository: { permissions: { pull: true, triage: false, push: false, maintain: false, admin: false } } });
    const check = await checkRepositorySetup(value, 'acme/app');
    assert.equal(check.access.message, 'the token account has only read access to acme/app; write access is needed for comments, labels and pushes');
  });

  it('throws network, server and rate-limit errors instead of reporting missing access', async () => {
    const errors = [
      new GithubRestError('down', null),
      new GithubRestError('bad gateway', 502),
      new GithubRestError('limit', 403, { rateLimited: true }),
      new GithubRestError('limit', 429, { rateLimited: true }),
    ];
    for (const error of errors) {
      const { value, calls } = deps({ repository: error });
      await assert.rejects(checkRepositorySetup(value, 'acme/app'), (thrown) => thrown === error);
      assert.equal(calls.board, 0);
    }
  });

  it('throws when the labels cannot be listed', async () => {
    const error = new GithubRestError('boom', 500);
    await assert.rejects(checkRepositorySetup(deps({ labels: error }).value, 'acme/app'), (thrown) => thrown === error);
  });

  it('hints at missing labels, none of them an access problem', async () => {
    const existing = STANDARD_LABELS.slice(2).map((l) => label(l.name, { color: '000000', description: 'other' }));
    const check = await checkRepositorySetup(deps({ labels: existing }).value, 'acme/app');
    assert.deepEqual(check.labels, { missing: STANDARD_LABELS.slice(0, 2).map((l) => l.name) });
    assert.deepEqual(check.hints, ['labels_missing']);
    assert.equal(check.access.ok, true);
  });

  it('lists every standard label when none exists', async () => {
    const check = await checkRepositorySetup(deps({ labels: [] }).value, 'acme/app');
    assert.deepEqual(check.labels?.missing, STANDARD_LABELS.map((l) => l.name));
  });

  it('does not count differing colors or descriptions as findings', async () => {
    const labels = STANDARD_LABELS.map((l) => label(l.name.toUpperCase(), { color: '123456', description: 'x' }));
    const check = await checkRepositorySetup(deps({ labels }).value, 'acme/app');
    assert.deepEqual(check.hints, []);
  });

  it('hints at an empty board', async () => {
    const check = await checkRepositorySetup(deps({ onBoard: false }).value, 'acme/app');
    assert.equal(check.board.has_issues, false);
    assert.deepEqual(check.hints, ['board_empty']);
  });

  it('gives no hint when the board probe is inconclusive', async () => {
    const check = await checkRepositorySetup(deps({ onBoard: null }).value, 'acme/app');
    assert.equal(check.board.has_issues, null);
    assert.deepEqual(check.hints, []);
  });

  it('hints at an unreachable board without calling the probe', async () => {
    const { value, calls } = deps({ board: new Error('boom') });
    const check = await checkRepositorySetup(value, 'acme/app');
    assert.deepEqual(check.board, { reachable: false, title: null, url: null, has_issues: null });
    assert.deepEqual(check.hints, ['board_unreachable']);
    assert.deepEqual(calls.onBoard, []);
    assert.equal(check.access.ok, true);
  });

  it('hints at an unreachable board when the probe fails', async () => {
    const check = await checkRepositorySetup(deps({ onBoard: new Error('boom') }).value, 'acme/app');
    assert.equal(check.board.reachable, false);
    assert.equal(check.board.has_issues, null);
    assert.deepEqual(check.hints, ['board_unreachable']);
  });

  it('still checks the board without access', async () => {
    const { value, calls } = deps({ repository: { archived: true } });
    const check = await checkRepositorySetup(value, 'acme/app');
    assert.equal(check.board.reachable, true);
    assert.equal(calls.board, 1);
  });
});

describe('createMissingLabels', () => {
  function stub(existing: GithubLabel[], createLabel?: (name: string) => Promise<void>, existsAfter = false) {
    const created: unknown[] = [];
    const github = {
      async listLabels() {
        return existing;
      },
      async createLabel(_repository: string, newLabel: { name: string }) {
        await createLabel?.(newLabel.name);
        created.push(newLabel);
      },
      async getLabel(_repository: string, name: string) {
        return existsAfter ? label(name) : null;
      },
      async updateLabel() {
        throw new Error('must not update');
      },
    };
    return { github, created };
  }

  it('creates exactly the missing labels with their definition', async () => {
    const existing = STANDARD_LABELS.slice(1).map((l) => label(l.name, { color: '000000', description: 'other' }));
    const { github, created } = stub(existing);
    const result = await createMissingLabels(github, 'acme/app');
    assert.deepEqual(result, { created: [STANDARD_LABELS[0]?.name], failures: [] });
    assert.deepEqual(created, [STANDARD_LABELS[0]]);
  });

  it('creates all of them in an empty repository', async () => {
    const { github, created } = stub([]);
    const result = await createMissingLabels(github, 'acme/app');
    assert.deepEqual(result.created, STANDARD_LABELS.map((l) => l.name));
    assert.equal(created.length, STANDARD_LABELS.length);
  });

  it('does nothing when none is missing', async () => {
    const { github, created } = stub(STANDARD_LABELS.map((l) => label(l.name)));
    assert.deepEqual(await createMissingLabels(github, 'acme/app'), { created: [], failures: [] });
    assert.deepEqual(created, []);
  });

  it('counts a label that appeared meanwhile (422) neither as created nor as failed', async () => {
    const { github } = stub([], async () => {
      throw new GithubRestError('exists', 422);
    }, true);
    assert.deepEqual(await createMissingLabels(github, 'acme/app'), { created: [], failures: [] });
  });

  it('reports a failing label and goes on', async () => {
    const first = STANDARD_LABELS[0]?.name;
    const { github } = stub([], async (name) => {
      if (name === first) throw new GithubRestError('boom', 500);
    });
    const result = await createMissingLabels(github, 'acme/app');
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0] ?? '', new RegExp(`^${first} \\(`));
    assert.equal(result.created.length, STANDARD_LABELS.length - 1);
  });
});
