import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { startHttpServer } from '../src/http/server.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import { FakeRunner, FakeTracker, ManualTimers, StaticWorkflow, baseFront, makeIssue, makeWorkflow, tempDir, until } from './helpers.ts';

// Independent tests for #675: PUT / DELETE /api/v1/settings/repositories, written from the acceptance criteria only.

function request(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const route = '/api/v1/settings/repositories';
const json = { 'content-type': 'application/json' };

const hanging = () =>
  new FakeRunner((turn, params) => new Promise((resolve) => params.signal.addEventListener('abort', () => resolve({ ok: false, turnId: String(turn), code: 'turn_cancelled', message: 'cancelled' }))));

const makeOrchestrator = (repos = 'owner/a,owner/b', issues: ReturnType<typeof makeIssue>[] = [], agents = 5) =>
  new Orchestrator({
    workflow: new StaticWorkflow(
      makeWorkflow(
        baseFront(tempDir(), {
          tracker: { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 't', repositories: '$GITHUB_REPOSITORY' } },
          agent: { max_concurrent_agents: agents },
        }),
      ),
    ),
    runner: hanging(),
    logger: Logger.silent(),
    env: { GITHUB_REPOSITORY: repos },
    logDir: null,
    timers: new ManualTimers(),
    createAdapter: () => new FakeTracker(issues),
  });

const stateOf = async (port: number) => JSON.parse((await request(port, 'GET', '/api/v1/state')).body);
const rankedNames = (list: Array<{ name: string; rank: number }>) => list.map((entry) => [entry.name.toLowerCase(), entry.rank]);

describe('repository order routes (#675, independent)', () => {
  it('criterion 9: GET /api/v1/state has repository_order directly after limits, source env, ranks from 1', async () => {
    const orchestrator = makeOrchestrator('owner/a,owner/b,owner/c');
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      const state = await stateOf(server.port);
      const keys = Object.keys(state);
      assert.equal(keys[keys.indexOf('limits') + 1], 'repository_order');
      assert.equal(state.repository_order.source, 'env');
      assert.deepEqual(rankedNames(state.repository_order.repositories), [['owner/a', 1], ['owner/b', 2], ['owner/c', 3]]);
    } finally {
      await server.close();
    }
  });

  it('criterion 1 and 9: PUT answers 200 with changed, source, repositories and requested_at; GET state shows the dashboard order', async () => {
    const orchestrator = makeOrchestrator();
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      const put = await request(server.port, 'PUT', route, json, JSON.stringify({ order: ['owner/b', 'owner/a'] }));
      assert.equal(put.status, 200);
      assert.match(put.headers['content-type'] ?? '', /application\/json/);
      const body = JSON.parse(put.body);
      assert.deepEqual(Object.keys(body).sort(), ['changed', 'customized', 'repositories', 'requested_at', 'source']);
      assert.equal(body.changed, true);
      assert.equal(body.source, 'dashboard');
      assert.deepEqual(rankedNames(body.repositories), [['owner/b', 1], ['owner/a', 2]]);
      assert.ok(!Number.isNaN(Date.parse(body.requested_at)), 'requested_at is a timestamp');

      const state = await stateOf(server.port);
      assert.equal(state.repository_order.source, 'dashboard');
      assert.deepEqual(rankedNames(state.repository_order.repositories), [['owner/b', 1], ['owner/a', 2]]);

      // Content-Type with a charset is accepted like on the agent route.
      const again = await request(server.port, 'PUT', route, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ order: ['owner/a', 'owner/b'] }));
      assert.equal(again.status, 200);
      assert.equal(JSON.parse(again.body).changed, true);
    } finally {
      await server.close();
    }
  });

  it('criterion 1: PUT does not stop a running agent and reorders the queue', async () => {
    const issues = [
      makeIssue({ id: 'a1', identifier: 'owner/a#1' }),
      makeIssue({ id: 'a2', identifier: 'owner/a#2' }),
      makeIssue({ id: 'b1', identifier: 'owner/b#1' }),
    ];
    const orchestrator = makeOrchestrator('owner/a,owner/b', issues, 1);
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      await orchestrator.tickNow();
      await until(() => orchestrator.snapshot().running.length === 1, 3_000, 'running');
      assert.equal((await request(server.port, 'PUT', route, json, JSON.stringify({ order: ['owner/b', 'owner/a'] }))).status, 200);
      await orchestrator.tickNow();
      const state = await stateOf(server.port);
      assert.deepEqual(state.running.map((row: { issue_identifier: string }) => row.issue_identifier), ['owner/a#1']);
      assert.deepEqual(
        state.queue.map((row: { issue_identifier: string }) => row.issue_identifier).filter((id: string) => id !== 'owner/a#1'),
        ['owner/b#1', 'owner/a#2'],
      );
    } finally {
      await orchestrator.shutdown(1_000);
      await server.close();
    }
  });

  it('criterion 2: an unknown, duplicate or missing repository and a wrong shape answer 400 invalid_settings and change nothing', async () => {
    const orchestrator = makeOrchestrator('owner/a,owner/b,owner/c');
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      const bodies = [
        { order: ['owner/a', 'owner/b', 'owner/x'] },
        { order: ['owner/a', 'owner/b', 'owner/b'] },
        { order: ['owner/b', 'owner/a'] },
        { order: [] },
        { order: 'owner/a,owner/b,owner/c' },
        { order: [1, 2, 3] },
        {},
        ['owner/c', 'owner/b', 'owner/a'],
      ];
      for (const body of bodies) {
        const res = await request(server.port, 'PUT', route, json, JSON.stringify(body));
        assert.equal(res.status, 400, JSON.stringify(body));
        const error = JSON.parse(res.body).error;
        assert.equal(error.code, 'invalid_settings', JSON.stringify(body));
        assert.ok(typeof error.message === 'string' && error.message.length > 0);
      }
      const state = await stateOf(server.port);
      assert.equal(state.repository_order.source, 'env');
      assert.deepEqual(rankedNames(state.repository_order.repositories), [['owner/a', 1], ['owner/b', 2], ['owner/c', 3]]);
    } finally {
      await server.close();
    }
  });

  it('criterion 9: broken JSON answers 400, other media types 415 for PUT and DELETE; nothing changes', async () => {
    const orchestrator = makeOrchestrator();
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      const broken = await request(server.port, 'PUT', route, json, '{nope');
      assert.equal(broken.status, 400);
      assert.equal(JSON.parse(broken.body).error.code, 'bad_request');
      const body = JSON.stringify({ order: ['owner/b', 'owner/a'] });
      const wrongTypes: Array<Record<string, string>> = [{ 'content-type': 'text/plain' }, { 'content-type': 'application/x-www-form-urlencoded' }, {}];
      for (const headers of wrongTypes) {
        const res = await request(server.port, 'PUT', route, headers, body);
        assert.equal(res.status, 415, JSON.stringify(headers));
        assert.equal(JSON.parse(res.body).error.code, 'unsupported_media_type');
      }
      const del = await request(server.port, 'DELETE', route);
      assert.equal(del.status, 415, 'DELETE needs Content-Type: application/json as well');
      assert.equal(JSON.parse(del.body).error.code, 'unsupported_media_type');
      assert.equal((await stateOf(server.port)).repository_order.source, 'env');
    } finally {
      await server.close();
    }
  });

  it('criterion 9: other methods are not allowed', async () => {
    const orchestrator = makeOrchestrator();
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      assert.equal((await request(server.port, 'GET', route)).status, 405);
      // POST adds a repository since #692; other methods stay refused.
      assert.equal((await request(server.port, 'PATCH', route, json, '{}')).status, 405);
    } finally {
      await server.close();
    }
  });

  it('criterion 3: DELETE restores the .env order with source env; a second DELETE reports changed false', async () => {
    const orchestrator = makeOrchestrator();
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      const noop = await request(server.port, 'DELETE', route, json);
      assert.equal(noop.status, 200);
      assert.equal(JSON.parse(noop.body).changed, false);
      assert.equal(JSON.parse(noop.body).source, 'env');

      assert.equal((await request(server.port, 'PUT', route, json, JSON.stringify({ order: ['owner/b', 'owner/a'] }))).status, 200);
      const reset = await request(server.port, 'DELETE', route, json);
      assert.equal(reset.status, 200);
      const body = JSON.parse(reset.body);
      assert.deepEqual(Object.keys(body).sort(), ['changed', 'customized', 'repositories', 'requested_at', 'source']);
      assert.equal(body.changed, true);
      assert.equal(body.source, 'env');
      assert.deepEqual(rankedNames(body.repositories), [['owner/a', 1], ['owner/b', 2]]);
      const state = await stateOf(server.port);
      assert.equal(state.repository_order.source, 'env');
      assert.deepEqual(rankedNames(state.repository_order.repositories), [['owner/a', 1], ['owner/b', 2]]);
      assert.equal(JSON.parse((await request(server.port, 'DELETE', route, json)).body).changed, false);
    } finally {
      await server.close();
    }
  });

  it('criterion 7: an unchanged order answers changed false', async () => {
    const orchestrator = makeOrchestrator();
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      const sameAsEnv = await request(server.port, 'PUT', route, json, JSON.stringify({ order: ['owner/a', 'owner/b'] }));
      assert.equal(sameAsEnv.status, 200);
      assert.equal(JSON.parse(sameAsEnv.body).changed, false);
      assert.equal(JSON.parse(sameAsEnv.body).source, 'env');
      assert.equal((await request(server.port, 'PUT', route, json, JSON.stringify({ order: ['owner/b', 'owner/a'] }))).status, 200);
      const same = await request(server.port, 'PUT', route, json, JSON.stringify({ order: ['owner/b', 'owner/a'] }));
      assert.equal(same.status, 200);
      assert.equal(JSON.parse(same.body).changed, false);
      assert.equal(JSON.parse(same.body).source, 'dashboard');
    } finally {
      await server.close();
    }
  });

  it('criterion 7: PUT and DELETE answer 409 stopping while the orchestrator shuts down', async () => {
    const orchestrator = makeOrchestrator();
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    try {
      await orchestrator.shutdown(1_000);
      const put = await request(server.port, 'PUT', route, json, JSON.stringify({ order: ['owner/b', 'owner/a'] }));
      assert.equal(put.status, 409);
      assert.equal(JSON.parse(put.body).error.code, 'stopping');
      const del = await request(server.port, 'DELETE', route, json);
      assert.equal(del.status, 409);
      assert.equal(JSON.parse(del.body).error.code, 'stopping');
      assert.deepEqual(rankedNames((await stateOf(server.port)).repository_order.repositories), [['owner/a', 1], ['owner/b', 2]]);
    } finally {
      await server.close();
    }
  });

  it('criterion 2: the control guard answers 403 like the other control routes and changes nothing', async () => {
    const orchestrator = makeOrchestrator();
    const local = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator, logger: Logger.silent() });
    const remote = await startHttpServer({ host: '0.0.0.0', port: 0, orchestrator, logger: Logger.silent() });
    const proxied = await startHttpServer({ host: '0.0.0.0', port: 0, orchestrator, logger: Logger.silent(), allowRemoteControl: true });
    const put = JSON.stringify({ order: ['owner/b', 'owner/a'] });
    try {
      for (const method of ['PUT', 'DELETE']) {
        // Node's client sends a DELETE body without a length, which breaks the kept-alive connection.
        const body = method === 'PUT' ? put : undefined;
        const foreign = await request(local.port, method, route, { ...json, origin: 'https://evil.example' }, body);
        assert.equal(foreign.status, 403, method);
        assert.equal(JSON.parse(foreign.body).error.code, 'forbidden_origin');
        const disabled = await request(remote.port, method, route, { ...json, origin: `http://127.0.0.1:${remote.port}` }, body);
        assert.equal(disabled.status, 403, method);
        assert.equal(JSON.parse(disabled.body).error.code, 'control_disabled');
        const missing = await request(proxied.port, method, route, json, body);
        assert.equal(missing.status, 403, method);
        assert.equal(JSON.parse(missing.body).error.code, 'forbidden_origin');
      }
      assert.equal(orchestrator.snapshot().repository_order.source, 'env', 'refused requests change nothing');

      const allowed = await request(proxied.port, 'PUT', route, { ...json, host: 'symphony.example', origin: 'https://symphony.example' }, put);
      assert.equal(allowed.status, 200);
      assert.equal(orchestrator.snapshot().repository_order.source, 'dashboard');
      const resetBack = await request(proxied.port, 'DELETE', route, { ...json, host: 'symphony.example', origin: 'https://symphony.example' });
      assert.equal(resetBack.status, 200);
      assert.equal(orchestrator.snapshot().repository_order.source, 'env');
    } finally {
      await Promise.all([local.close(), remote.close(), proxied.close()]);
    }
  });
});
