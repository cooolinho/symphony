import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { startHttpServer, type HttpServerHandle } from '../src/http/server.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { RepositorySetupCheck } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualTimers, StaticWorkflow, baseFront, makeWorkflow, tempDir } from './helpers.ts';

// #692: the repository routes under /api/v1/settings/repositories.

const route = '/api/v1/settings/repositories';
const json = { 'content-type': 'application/json' };

function request(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function check(repository: string, patch: Partial<RepositorySetupCheck> = {}): RepositorySetupCheck {
  return {
    repository,
    checked_at: '2026-12-22T10:00:00.000Z',
    access: { ok: true, permission: 'write', reason: null, message: 'access ok' },
    board: { reachable: true, title: 'Board', url: null, has_issues: true },
    labels: { missing: [] },
    hints: [],
    ...patch,
  };
}

function setup(options: { repos?: string; fake?: FakeTracker } = {}) {
  const fake = options.fake ?? new FakeTracker();
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(
      makeWorkflow(baseFront(tempDir(), { tracker: { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 't', repositories: '$GITHUB_REPOSITORY' } } })),
    ),
    runner: new FakeRunner(),
    logger: Logger.silent(),
    env: { GITHUB_REPOSITORY: options.repos ?? 'owner/a,owner/b' },
    logDir: null,
    timers: new ManualTimers(),
    createAdapter: () => fake,
  });
  return { orchestrator, fake };
}

async function withServer(rig: ReturnType<typeof setup>, run: (server: HttpServerHandle) => Promise<void>): Promise<void> {
  const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent() });
  try {
    await run(server);
  } finally {
    await rig.orchestrator.shutdown(1_000);
    await server.close();
  }
}

const errorOf = (res: { body: string }) => JSON.parse(res.body).error as { code: string; message: string };
const namesOf = (res: { body: string }) => (JSON.parse(res.body).repositories as Array<{ name: string }>).map((entry) => entry.name);

describe('repository routes (#692)', () => {
  it('POST adds with the check, 400 for duplicates, bad names and unknown fields, 422 without access, 502 on a tracker error', async () => {
    const rig = setup();
    let mode: 'ok' | 'denied' | 'throw' = 'ok';
    rig.fake.checkRepository = async (name) => {
      if (mode === 'throw') throw new Error('secondary rate limit');
      if (mode === 'denied') return check(name, { access: { ok: false, permission: 'none', reason: 'not_found', message: `${name} was not found or the account has no access` }, labels: null });
      return check(name, { labels: { missing: ['symphony'] }, hints: ['labels_missing'] });
    };
    await withServer(rig, async (server) => {
      const added = await request(server.port, 'POST', route, json, JSON.stringify({ name: 'owner/new' }));
      assert.equal(added.status, 200);
      const body = JSON.parse(added.body);
      assert.deepEqual(Object.keys(body), ['changed', 'source', 'customized', 'repositories', 'check', 'requested_at']);
      assert.equal(body.changed, true);
      assert.deepEqual(body.check.hints, ['labels_missing']);
      assert.deepEqual(Object.keys(body.repositories[2]).sort(), ['check', 'name', 'paused', 'rank', 'source']);
      assert.deepEqual(namesOf(added), ['owner/a', 'owner/b', 'owner/new']);

      for (const payload of [{ name: 'OWNER/NEW' }, { name: 'not-a-repo' }, { name: 'owner/new', note: 'x' }, { order: [] }, {}]) {
        const res = await request(server.port, 'POST', route, json, JSON.stringify(payload));
        assert.equal(res.status, 400, JSON.stringify(payload));
        assert.equal(errorOf(res).code, 'invalid_settings');
      }
      assert.match(errorOf(await request(server.port, 'POST', route, json, JSON.stringify({ name: 'owner/a', extra: 1 }))).message, /unknown field extra/);

      mode = 'denied';
      const denied = await request(server.port, 'POST', route, json, JSON.stringify({ name: 'owner/secret' }));
      assert.equal(denied.status, 422);
      assert.deepEqual(errorOf(denied), { code: 'repository_no_access', message: 'owner/secret was not found or the account has no access' });
      assert.equal(JSON.parse(denied.body).check.access.reason, 'not_found');

      mode = 'throw';
      const failed = await request(server.port, 'POST', route, json, JSON.stringify({ name: 'owner/other' }));
      assert.equal(failed.status, 502);
      assert.deepEqual(errorOf(failed), { code: 'tracker_error', message: 'repository check failed: secondary rate limit' });
      const checkFailed = await request(server.port, 'POST', `${route}/owner/a/check`, json);
      assert.equal(checkFailed.status, 502);
      assert.equal(errorOf(checkFailed).code, 'tracker_error');

      assert.deepEqual(rig.orchestrator.repositoryNames(), ['owner/a', 'owner/b', 'owner/new'], 'refused requests changed nothing');
      assert.equal((await request(server.port, 'POST', route, { 'content-type': 'text/plain' }, '{"name":"owner/z"}')).status, 415);
    });
  });

  it('remove, pause, resume, reset: 200 with the list, 404 for unknown repositories, 400 for the last one', async () => {
    const rig = setup();
    await withServer(rig, async (server) => {
      const paused = await request(server.port, 'POST', `${route}/owner/a/pause`, json);
      assert.equal(paused.status, 200);
      assert.equal(JSON.parse(paused.body).repositories[0].paused, true);
      assert.deepEqual(Object.keys(JSON.parse(paused.body)), ['changed', 'source', 'customized', 'repositories', 'requested_at']);
      assert.equal(JSON.parse((await request(server.port, 'POST', `${route}/owner/a/pause`, json)).body).changed, false);
      const state = JSON.parse((await request(server.port, 'GET', '/api/v1/state')).body).repository_order;
      assert.deepEqual(state.repositories[0], { name: 'owner/a', rank: 1, paused: true, source: 'env', open_issues: 0, check: null });
      assert.equal((await request(server.port, 'POST', `${route}/owner/a/resume`, json)).status, 200);

      const removed = await request(server.port, 'DELETE', `${route}/owner%2Fb`, json);
      assert.equal(removed.status, 200, 'owner%2Fname names the repository too');
      assert.deepEqual(namesOf(removed), ['owner/a']);
      const last = await request(server.port, 'DELETE', `${route}/owner/a`, json);
      assert.equal(last.status, 400);
      assert.equal(errorOf(last).code, 'invalid_settings');
      const unknown = await request(server.port, 'DELETE', `${route}/owner/x`, json);
      assert.equal(unknown.status, 404);
      assert.equal(errorOf(unknown).code, 'repository_not_found');
      assert.equal((await request(server.port, 'POST', `${route}/owner/x/pause`, json)).status, 404);
      assert.equal((await request(server.port, 'POST', `${route}/owner/x/labels`, json)).status, 404);

      const reset = await request(server.port, 'DELETE', route, json);
      assert.equal(reset.status, 200);
      assert.deepEqual(namesOf(reset), ['owner/a', 'owner/b'], 'the removed .env repository is back');
    });
  });

  it('check and labels answer with check and labels; labels only for listed repositories', async () => {
    const rig = setup();
    rig.fake.checkRepository = async (name) => check(name);
    rig.fake.createStandardLabels = async () => ({ created: ['symphony'], failures: [] });
    await withServer(rig, async (server) => {
      const checked = await request(server.port, 'POST', `${route}/owner%2Fother/check`, json);
      assert.equal(checked.status, 200);
      assert.equal(JSON.parse(checked.body).check.repository, 'owner/other');
      assert.equal(JSON.parse(checked.body).changed, false);
      assert.deepEqual(rig.orchestrator.repositoryNames(), ['owner/a', 'owner/b'], 'a check adds nothing');
      const labels = await request(server.port, 'POST', `${route}/owner/b/labels`, json);
      assert.equal(labels.status, 200);
      const body = JSON.parse(labels.body);
      assert.deepEqual(Object.keys(body), ['changed', 'source', 'customized', 'repositories', 'check', 'labels', 'requested_at']);
      assert.deepEqual(body.labels, { created: ['symphony'], failures: [] });
      const outside = await request(server.port, 'POST', `${route}/owner/other/labels`, json);
      assert.equal(outside.status, 404);
      assert.equal(errorOf(outside).code, 'repository_not_found');
      const invalid = await request(server.port, 'POST', `${route}/owner/bad%20name/check`, json);
      assert.equal(invalid.status, 400);
      assert.equal(errorOf(invalid).code, 'invalid_settings');
    });
  });

  it('paths: undecodable 400 bad_request, unknown 404, wrong method 405', async () => {
    const rig = setup();
    await withServer(rig, async (server) => {
      const bad = await request(server.port, 'DELETE', `${route}/owner/%E0%A4%A`, json);
      assert.equal(bad.status, 400);
      assert.equal(errorOf(bad).code, 'bad_request');
      for (const path of [`${route}/owner`, `${route}/owner/a/stop`, `${route}/owner/a/pause/now`, `${route}//a`, `${route}/owner/`, `${route}/owner/a/`]) {
        const res = await request(server.port, 'POST', path, json);
        assert.equal(res.status, 404, path);
      }
      for (const method of ['DELETE', 'POST']) {
        const res = await request(server.port, method, `${route}/owner/a/remove`, json);
        assert.equal(res.status, 404, `${method} …/owner/a/remove is no route`);
        assert.equal(errorOf(res).code, 'not_found');
      }
      const state = rig.orchestrator.snapshot() as { repository_order: { repositories: Array<{ name: string }> } };
      assert.deepEqual(state.repository_order.repositories.map((entry) => entry.name), ['owner/a', 'owner/b'], 'the list is unchanged');
      assert.equal((await request(server.port, 'GET', `${route}/owner/a/pause`)).status, 405);
      assert.equal((await request(server.port, 'POST', `${route}/owner/a`, json)).status, 405);
      assert.equal((await request(server.port, 'DELETE', `${route}/owner/a/check`, json)).status, 405);
      assert.equal((await request(server.port, 'PATCH', route, json, '{}')).status, 405);
      assert.equal((await request(server.port, 'DELETE', `${route}/owner/a`)).status, 415, 'the body rules of the control routes');
    });
  });

  it('every route goes through controlAllowed (403) and answers 409 while stopping', async () => {
    const rig = setup();
    rig.fake.checkRepository = async (name) => check(name);
    rig.fake.createStandardLabels = async () => ({ created: [], failures: [] });
    const local = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent() });
    const remote = await startHttpServer({ host: '0.0.0.0', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent() });
    const routes: Array<[string, string, string | undefined]> = [
      ['POST', route, JSON.stringify({ name: 'owner/new' })],
      ['DELETE', route, undefined],
      ['DELETE', `${route}/owner/b`, undefined],
      ['POST', `${route}/owner/b/pause`, undefined],
      ['POST', `${route}/owner/b/resume`, undefined],
      ['POST', `${route}/owner/b/check`, undefined],
      ['POST', `${route}/owner/b/labels`, undefined],
    ];
    try {
      for (const [method, path, body] of routes) {
        const foreign = await request(local.port, method, path, { ...json, origin: 'https://evil.example' }, body);
        assert.equal(foreign.status, 403, `${method} ${path}`);
        assert.equal(errorOf(foreign).code, 'forbidden_origin');
        const disabled = await request(remote.port, method, path, { ...json, origin: `http://127.0.0.1:${remote.port}` }, body);
        assert.equal(disabled.status, 403, `${method} ${path}`);
        assert.equal(errorOf(disabled).code, 'control_disabled');
      }
      assert.deepEqual(rig.orchestrator.repositoryNames(), ['owner/a', 'owner/b'], 'refused requests changed nothing');
      await rig.orchestrator.shutdown(1_000);
      for (const [method, path, body] of routes) {
        const stopping = await request(local.port, method, path, json, body);
        assert.equal(stopping.status, 409, `${method} ${path}`);
        assert.equal(errorOf(stopping).code, 'stopping');
      }
    } finally {
      await Promise.all([local.close(), remote.close()]);
    }
  });
});
