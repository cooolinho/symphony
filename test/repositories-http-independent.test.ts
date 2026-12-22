import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startHttpServer, type HttpServerHandle } from '../src/http/server.ts';
import { Logger } from '../src/log.ts';
import { Orchestrator } from '../src/orchestrator/orchestrator.ts';
import type { RepositorySetupCheck } from '../src/tracker/types.ts';
import { FakeRunner, FakeTracker, ManualTimers, StaticWorkflow, baseFront, makeWorkflow, tempDir } from './helpers.ts';

// Independent tests for #692 (group 1, HTTP routes), written from the acceptance criteria and the public interface only.

const base = '/api/v1/settings/repositories';
const json = { 'content-type': 'application/json' };

type Res = { status: number; body: string; headers: http.IncomingHttpHeaders };

function request(port: number, method: string, reqPath: string, headers: Record<string, string> = {}, body?: string): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function makeCheck(repository: string, patch: Partial<RepositorySetupCheck> = {}): RepositorySetupCheck {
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

interface Rig {
  orchestrator: Orchestrator;
  fake: FakeTracker;
  logDir: string;
  checkCalls: string[];
  labelCalls: string[];
}

function makeRig(options: { repos?: string; withCheck?: boolean; withLabels?: boolean } = {}): Rig {
  const fake = new FakeTracker();
  const checkCalls: string[] = [];
  const labelCalls: string[] = [];
  if (options.withCheck !== false) {
    fake.checkRepository = async (name) => {
      checkCalls.push(name);
      return makeCheck(name);
    };
  }
  if (options.withLabels !== false) {
    fake.createStandardLabels = async (name) => {
      labelCalls.push(name);
      return { created: ['symphony'], failures: [] };
    };
  }
  const logDir = tempDir();
  const orchestrator = new Orchestrator({
    workflow: new StaticWorkflow(
      makeWorkflow(baseFront(tempDir(), { tracker: { kind: 'github_project', provider: { owner: 'owner', project_number: 1, token: 't', repositories: '$GITHUB_REPOSITORY' } } })),
    ),
    runner: new FakeRunner(),
    logger: Logger.silent(),
    env: { GITHUB_REPOSITORY: options.repos ?? 'owner/a,owner/b' },
    logDir,
    timers: new ManualTimers(),
    createAdapter: () => fake,
  });
  return { orchestrator, fake, logDir, checkCalls, labelCalls };
}

async function withServer(rig: Rig, run: (server: HttpServerHandle) => Promise<void>): Promise<void> {
  const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent() });
  try {
    await run(server);
  } finally {
    await rig.orchestrator.shutdown(1_000);
    await server.close();
  }
}

const bodyOf = (res: Res) => JSON.parse(res.body);
const errorOf = (res: Res) => JSON.parse(res.body).error as { code: string; message: string };
const namesOf = (res: Res) => (bodyOf(res).repositories as Array<{ name: string }>).map((row) => row.name);
const stateOf = async (port: number) => bodyOf(await request(port, 'GET', '/api/v1/state'));
const stateNames = async (port: number) => ((await stateOf(port)).repository_order.repositories as Array<{ name: string }>).map((row) => row.name);
const post = (port: number, reqPath: string, body: unknown = {}) => request(port, 'POST', reqPath, json, JSON.stringify(body));
const del = (port: number, reqPath: string) => request(port, 'DELETE', reqPath, json);
const rowKeys = ['name', 'rank', 'paused', 'source', 'check'];

/** Every route of the family, as [method, path, body]. Repository `owner/a` is in the list of the rigs. */
const routes: Array<[string, string, string | undefined]> = [
  ['POST', base, JSON.stringify({ name: 'owner/new' })],
  ['PUT', base, JSON.stringify({ order: ['owner/b', 'owner/a'] })],
  ['DELETE', base, undefined],
  ['DELETE', `${base}/owner/a`, undefined],
  ['POST', `${base}/owner/a/pause`, '{}'],
  ['POST', `${base}/owner/a/resume`, '{}'],
  ['POST', `${base}/owner/a/check`, '{}'],
  ['POST', `${base}/owner/a/labels`, '{}'],
];

describe('repository routes (#692, independent)', () => {
  it('guard: every route answers 403 for a foreign origin, a disabled remote control and a missing origin, and does nothing', async () => {
    const rig = makeRig();
    const local = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent() });
    const remote = await startHttpServer({ host: '0.0.0.0', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent() });
    const proxied = await startHttpServer({ host: '0.0.0.0', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent(), allowRemoteControl: true });
    try {
      for (const [method, reqPath, body] of routes) {
        const label = `${method} ${reqPath}`;
        const foreign = await request(local.port, method, reqPath, { ...json, origin: 'https://evil.example' }, body);
        assert.equal(foreign.status, 403, label);
        assert.equal(errorOf(foreign).code, 'forbidden_origin', label);
        const disabled = await request(remote.port, method, reqPath, { ...json, origin: `http://127.0.0.1:${remote.port}` }, body);
        assert.equal(disabled.status, 403, label);
        assert.equal(errorOf(disabled).code, 'control_disabled', label);
        const missing = await request(proxied.port, method, reqPath, json, body);
        assert.equal(missing.status, 403, label);
        assert.equal(errorOf(missing).code, 'forbidden_origin', label);
      }
      assert.deepEqual(rig.checkCalls, [], 'a refused request does not reach the tracker');
      assert.deepEqual(rig.labelCalls, []);
      const snapshot = rig.orchestrator.snapshot().repository_order;
      assert.equal(snapshot.source, 'env');
      assert.deepEqual(snapshot.repositories.map((row) => [row.name, row.paused]), [['owner/a', false], ['owner/b', false]]);

      // The same routes work with a matching origin behind a proxy.
      const allowed = await request(proxied.port, 'POST', base, { ...json, host: 'symphony.example', origin: 'https://symphony.example' }, JSON.stringify({ name: 'owner/new' }));
      assert.equal(allowed.status, 200);
      const pause = await request(proxied.port, 'POST', `${base}/owner/a/pause`, { ...json, host: 'symphony.example', origin: 'https://symphony.example' }, '{}');
      assert.equal(pause.status, 200);
    } finally {
      await rig.orchestrator.shutdown(1_000);
      await Promise.all([local.close(), remote.close(), proxied.close()]);
    }
  });

  it('body handling: every route needs Content-Type: application/json (415); an oversized body answers 413 and nothing happens', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      for (const [method, reqPath, body] of routes) {
        for (const headers of [{}, { 'content-type': 'text/plain' }] as Array<Record<string, string>>) {
          const res = await request(server.port, method, reqPath, headers, body);
          assert.equal(res.status, 415, `${method} ${reqPath} ${JSON.stringify(headers)}`);
          assert.equal(errorOf(res).code, 'unsupported_media_type');
        }
      }
      const big = await request(server.port, 'POST', base, json, JSON.stringify({ name: 'owner/new', pad: 'x'.repeat(200_000) }));
      assert.equal(big.status, 413);
      assert.equal(errorOf(big as Res).code, 'payload_too_large');
      // Content-Type with a charset is accepted.
      const charset = await request(server.port, 'POST', base, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({ name: 'owner/new' }));
      assert.equal(charset.status, 200);
      // The content of the body of an action route is ignored.
      const ignored = await request(server.port, 'POST', `${base}/owner/a/pause`, json, JSON.stringify({ anything: [1, 2, 3] }));
      assert.equal(ignored.status, 200);
      assert.deepEqual(rig.checkCalls, ['owner/new']);
    });
  });

  it('POST adds a repository: 200 with check, row shape, GitHub spelling, last in order, served by the adapter', async () => {
    const rig = makeRig();
    rig.fake.checkRepository = async (name) => {
      rig.checkCalls.push(name);
      return makeCheck('Owner/New', { labels: { missing: ['symphony'] }, hints: ['labels_missing'] });
    };
    await withServer(rig, async (server) => {
      const res = await post(server.port, base, { name: 'owner/new' });
      assert.equal(res.status, 200);
      assert.match(res.headers['content-type'] ?? '', /application\/json/);
      const body = bodyOf(res);
      assert.deepEqual(Object.keys(body).sort(), ['changed', 'check', 'customized', 'repositories', 'requested_at', 'source']);
      assert.equal(body.changed, true);
      assert.equal(body.source, 'env', 'source is the source of the order; no order was set');
      assert.equal(body.customized, true);
      assert.ok(!Number.isNaN(Date.parse(body.requested_at)));
      assert.equal(body.check.repository, 'Owner/New');
      assert.deepEqual(body.check.labels, { missing: ['symphony'] }, 'missing labels are a hint, not a refusal');
      assert.deepEqual(body.check.hints, ['labels_missing']);
      assert.deepEqual(namesOf(res), ['owner/a', 'owner/b', 'Owner/New'], 'GitHub spelling, last in the order');
      for (const row of body.repositories) assert.deepEqual(Object.keys(row), rowKeys);
      assert.deepEqual(body.repositories.map((row: { rank: number; paused: boolean; source: string }) => [row.rank, row.paused, row.source]), [[1, false, 'env'], [2, false, 'env'], [3, false, 'dashboard']]);
      assert.equal(body.repositories[2].check.repository, 'Owner/New', 'the check is cached on the row');
      assert.equal(body.repositories[0].check, null, 'a repository that was never checked has check null');

      // GET /api/v1/state shows the same rows with the same check.
      const state = await stateOf(server.port);
      assert.equal(state.repository_order.source, 'env');
      assert.deepEqual(state.repository_order.repositories.map((row: Record<string, unknown>) => Object.keys(row).filter((key) => rowKeys.includes(key))), [rowKeys, rowKeys, rowKeys]);
      assert.equal(state.repository_order.repositories[0].check, null);
      assert.equal(state.repository_order.repositories[2].check.repository, 'Owner/New');
      assert.ok(rig.fake.scope?.includes('owner/new'), 'the adapter serves the new repository from the next fetch on');
    });
  });

  it('POST without a tracker check adds the repository and leaves check out', async () => {
    const rig = makeRig({ withCheck: false });
    await withServer(rig, async (server) => {
      const res = await post(server.port, base, { name: 'owner/new' });
      assert.equal(res.status, 200);
      assert.equal('check' in bodyOf(res), false);
      assert.deepEqual(namesOf(res), ['owner/a', 'owner/b', 'owner/new']);
      assert.equal(bodyOf(res).repositories[2].check, null);
    });
  });

  it('POST validation: bad names, duplicates in any case, unknown fields and wrong shapes answer 400 invalid_settings and save nothing', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      const bodies: unknown[] = [
        { name: 'justaname' },
        { name: 'a/b/c' },
        { name: '/b' },
        { name: 'a/' },
        { name: 'owner/new name' },
        { name: '' },
        { name: 42 },
        { name: null },
        { name: 'owner/..' },
        { name: '../x' },
        { name: 'owner/.' },
        { name: './x' },
        { name: 'owner/a' },
        { name: 'OWNER/A' },
        { name: 'Owner/B' },
        { name: 'owner/new', extra: true },
        { name: 'owner/new', source: 'env' },
        {},
        [],
        ['owner/new'],
        'owner/new',
        null,
      ];
      for (const body of bodies) {
        const res = await post(server.port, base, body);
        assert.equal(res.status, 400, JSON.stringify(body));
        const error = errorOf(res);
        assert.equal(error.code, 'invalid_settings', JSON.stringify(body));
        assert.ok(error.message.length > 0, JSON.stringify(body));
      }
      assert.deepEqual(rig.checkCalls, [], 'invalid names never reach the tracker');
      assert.deepEqual(await stateNames(server.port), ['owner/a', 'owner/b']);
      assert.equal((await stateOf(server.port)).repository_order.source, 'env');

      const broken = await request(server.port, 'POST', base, json, '{nope');
      assert.equal(broken.status, 400);
      assert.equal(errorOf(broken).code, 'bad_request');
    });
  });

  it('POST on an instance without a .env repository list answers 400 invalid_settings', async () => {
    const rig = makeRig({ repos: '' });
    await withServer(rig, async (server) => {
      const res = await post(server.port, base, { name: 'owner/new' });
      assert.equal(res.status, 400);
      assert.equal(errorOf(res).code, 'invalid_settings');
      assert.deepEqual(rig.checkCalls, []);
    });
  });

  it('POST without access answers 422 repository_no_access with the message and the check, and saves nothing', async () => {
    const rig = makeRig();
    const message = 'owner/secret was not found or the account has no access';
    rig.fake.checkRepository = async (name) =>
      makeCheck(name, { access: { ok: false, permission: 'none', reason: 'not_found', message }, labels: null, hints: ['no_access'] as never });
    await withServer(rig, async (server) => {
      const res = await post(server.port, base, { name: 'owner/secret' });
      assert.equal(res.status, 422);
      const body = bodyOf(res);
      assert.equal(body.error.code, 'repository_no_access');
      assert.equal(body.error.message, message);
      assert.equal(body.check.access.ok, false);
      assert.equal(body.check.repository, 'owner/secret');
      assert.deepEqual(await stateNames(server.port), ['owner/a', 'owner/b']);
      const state = await stateOf(server.port);
      assert.equal(state.repository_order.source, 'env');
      assert.ok(!rig.fake.scope?.includes('owner/secret'));
      assert.equal(rig.orchestrator.snapshot().repository_order.repositories.length, 2);
    });
  });

  it('a failing checkRepository answers 502 tracker_error on add and on the check route, and saves nothing', async () => {
    const rig = makeRig();
    rig.fake.checkRepository = async () => {
      throw new Error('secondary rate limit');
    };
    await withServer(rig, async (server) => {
      const add = await post(server.port, base, { name: 'owner/new' });
      assert.equal(add.status, 502);
      assert.equal(errorOf(add).code, 'tracker_error');
      assert.match(errorOf(add).message, /secondary rate limit/);
      const check = await post(server.port, `${base}/owner/a/check`);
      assert.equal(check.status, 502);
      assert.equal(errorOf(check).code, 'tracker_error');
      assert.deepEqual(await stateNames(server.port), ['owner/a', 'owner/b']);
      assert.equal((await stateOf(server.port)).repository_order.repositories[0].check, null);
    });
  });

  it('DELETE removes a repository of the .env list; unknown repositories answer 404; the last one cannot be removed', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      const res = await del(server.port, `${base}/owner/a`);
      assert.equal(res.status, 200);
      const body = bodyOf(res);
      assert.deepEqual(Object.keys(body), ['changed', 'source', 'customized', 'repositories', 'requested_at']);
      assert.equal(body.changed, true);
      assert.equal(body.customized, true);
      assert.deepEqual(namesOf(res), ['owner/b']);
      assert.equal(body.repositories[0].rank, 1);
      assert.ok(!rig.fake.scope?.includes('owner/a'));

      const again = await del(server.port, `${base}/owner/a`);
      assert.equal(again.status, 404);
      assert.equal(errorOf(again).code, 'repository_not_found');
      assert.ok(errorOf(again).message.length > 0);
      const unknown = await del(server.port, `${base}/owner/zzz`);
      assert.equal(unknown.status, 404);
      assert.equal(errorOf(unknown).code, 'repository_not_found');

      const last = await del(server.port, `${base}/owner/b`);
      assert.equal(last.status, 400);
      assert.equal(errorOf(last).code, 'invalid_settings');
      assert.deepEqual(await stateNames(server.port), ['owner/b']);

      // A removed .env repository can be added again.
      const back = await post(server.port, base, { name: 'owner/a' });
      assert.equal(back.status, 200);
      assert.deepEqual((await stateNames(server.port)).sort(), ['owner/a', 'owner/b']);
    });
  });

  it('pause and resume: changed flips once, the second call answers changed false, unknown repositories answer 404', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      const paused = await post(server.port, `${base}/owner/a/pause`);
      assert.equal(paused.status, 200);
      assert.deepEqual(Object.keys(bodyOf(paused)), ['changed', 'source', 'customized', 'repositories', 'requested_at']);
      assert.equal(bodyOf(paused).changed, true);
      assert.deepEqual(bodyOf(paused).repositories.map((row: { name: string; paused: boolean }) => [row.name, row.paused]), [['owner/a', true], ['owner/b', false]]);
      const state = await stateOf(server.port);
      assert.deepEqual(state.repository_order.repositories.map((row: { paused: boolean }) => row.paused), [true, false]);

      const pausedAgain = await post(server.port, `${base}/owner/a/pause`);
      assert.equal(pausedAgain.status, 200);
      assert.equal(bodyOf(pausedAgain).changed, false);

      const resumed = await post(server.port, `${base}/owner/a/resume`);
      assert.equal(resumed.status, 200);
      assert.equal(bodyOf(resumed).changed, true);
      assert.deepEqual(bodyOf(resumed).repositories.map((row: { paused: boolean }) => row.paused), [false, false]);
      const resumedAgain = await post(server.port, `${base}/owner/a/resume`);
      assert.equal(bodyOf(resumedAgain).changed, false);

      for (const action of ['pause', 'resume', 'labels']) {
        const unknown = await post(server.port, `${base}/owner/zzz/${action}`);
        assert.equal(unknown.status, 404, action);
        assert.equal(errorOf(unknown).code, 'repository_not_found', action);
      }
      assert.deepEqual(rig.labelCalls, [], 'labels are only created for repositories of the list');
    });
  });

  it('check: answers 200 with the check, changes nothing but the cache, also for a foreign repository and without access', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      const before = (await stateOf(server.port)).repository_order;
      const res = await post(server.port, `${base}/owner/a/check`);
      assert.equal(res.status, 200);
      const body = bodyOf(res);
      assert.equal(body.changed, false);
      assert.equal(body.check.repository, 'owner/a');
      assert.equal(body.source, 'env');
      assert.equal(body.customized, false);
      assert.deepEqual(namesOf(res), ['owner/a', 'owner/b']);
      assert.equal(body.repositories[0].check.repository, 'owner/a');
      assert.equal(body.repositories[1].check, null);
      const after = (await stateOf(server.port)).repository_order;
      assert.equal(after.source, before.source);
      assert.deepEqual(after.repositories.map((row: { name: string; rank: number; paused: boolean }) => [row.name, row.rank, row.paused]), before.repositories.map((row: { name: string; rank: number; paused: boolean }) => [row.name, row.rank, row.paused]));
      assert.equal(after.repositories[0].check.repository, 'owner/a', 'the check shows up in /api/v1/state');

      const foreign = await post(server.port, `${base}/other/repo/check`);
      assert.equal(foreign.status, 200);
      assert.equal(bodyOf(foreign).changed, false);
      assert.equal(bodyOf(foreign).check.repository, 'other/repo');
      assert.deepEqual(namesOf(foreign), ['owner/a', 'owner/b']);

      rig.fake.checkRepository = async (name) => makeCheck(name, { access: { ok: false, permission: 'none', reason: 'not_found', message: 'no access' }, labels: null });
      const denied = await post(server.port, `${base}/owner/a/check`);
      assert.equal(denied.status, 200, 'a check without access is a result, not an error');
      assert.equal(bodyOf(denied).check.access.ok, false);
      assert.equal(bodyOf(denied).changed, false);

      const invalid = await post(server.port, `${base}/owner/na%20me/check`);
      assert.equal(invalid.status, 400);
      assert.equal(errorOf(invalid).code, 'invalid_settings');
    });
  });

  it('labels: creates the missing labels of a repository of the list and answers with labels and a fresh check', async () => {
    const rig = makeRig();
    let created = false;
    rig.fake.checkRepository = async (name) => makeCheck(name, { labels: { missing: created ? [] : ['symphony'] } });
    rig.fake.createStandardLabels = async (name) => {
      rig.labelCalls.push(name);
      created = true;
      return { created: ['symphony'], failures: ['bug: validation failed'] };
    };
    await withServer(rig, async (server) => {
      const res = await post(server.port, `${base}/owner/a/labels`);
      assert.equal(res.status, 200);
      const body = bodyOf(res);
      assert.deepEqual(Object.keys(body).sort(), ['changed', 'check', 'customized', 'labels', 'repositories', 'requested_at', 'source']);
      assert.equal(body.changed, false);
      assert.deepEqual(body.labels, { created: ['symphony'], failures: ['bug: validation failed'] });
      assert.deepEqual(body.check.labels, { missing: [] }, 'the check runs again after the labels were created');
      assert.deepEqual(rig.labelCalls, ['owner/a']);

      const outside = await post(server.port, `${base}/other/repo/labels`);
      assert.equal(outside.status, 404);
      assert.equal(errorOf(outside).code, 'repository_not_found');
      assert.deepEqual(rig.labelCalls, ['owner/a'], 'no labels outside the list');
    });
  });

  it('labels: an adapter without label creation answers 400 invalid_settings, a failing one 502 tracker_error', async () => {
    const rig = makeRig({ withLabels: false });
    await withServer(rig, async (server) => {
      const res = await post(server.port, `${base}/owner/a/labels`);
      assert.equal(res.status, 400);
      assert.equal(errorOf(res).code, 'invalid_settings');
    });
    const failing = makeRig();
    failing.fake.createStandardLabels = async () => {
      throw new Error('rate limited');
    };
    await withServer(failing, async (server) => {
      const res = await post(server.port, `${base}/owner/a/labels`);
      assert.equal(res.status, 502);
      assert.equal(errorOf(res).code, 'tracker_error');
    });
  });

  it('paths: owner%2Fname and owner/name are the same for every route', async () => {
    const rig = makeRig({ repos: 'owner/a,owner/b,owner/c' });
    await withServer(rig, async (server) => {
      assert.equal(bodyOf(await post(server.port, `${base}/owner%2Fa/pause`)).changed, true);
      assert.equal(bodyOf(await post(server.port, `${base}/owner/a/pause`)).changed, false, 'the slash form hits the same repository');
      assert.equal(bodyOf(await post(server.port, `${base}/owner%2Fa/resume`)).changed, true);
      assert.equal(bodyOf(await post(server.port, `${base}/owner/a/resume`)).changed, false);
      assert.equal((await post(server.port, `${base}/owner%2Fa/check`)).status, 200);
      assert.equal(bodyOf(await post(server.port, `${base}/owner%2Fa/labels`)).labels.created.length, 1);
      assert.deepEqual(rig.checkCalls, ['owner/a', 'owner/a'], 'check route and labels route re-check the same repository');
      assert.deepEqual(rig.labelCalls, ['owner/a']);
      assert.equal(namesOf(await del(server.port, `${base}/owner%2Fb`)).join(), 'owner/a,owner/c');
      assert.equal((await del(server.port, `${base}/owner/b`)).status, 404, 'already removed');
      assert.equal(namesOf(await del(server.port, `${base}/owner/c`)).join(), 'owner/a');
    });
  });

  it('paths: an undecodable path answers 400 bad_request, unknown shapes 404 not_found, a wrong method 405', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      for (const [method, tail] of [['DELETE', '/owner/%E0%A4%A'], ['POST', '/owner/a%/pause'], ['POST', '/%E0%A4%A/b/check']] as const) {
        const res = await request(server.port, method, `${base}${tail}`, json, method === 'POST' ? '{}' : undefined);
        assert.equal(res.status, 400, `${method} ${tail}`);
        assert.equal(errorOf(res).code, 'bad_request');
      }
      const unknown: Array<[string, string]> = [
        ['DELETE', '/owner'],
        ['POST', '/owner'],
        ['POST', '/owner/a/frobnicate'],
        ['POST', '/owner/a/pause/extra'],
        ['DELETE', '/a/b/c/d'],
        ['POST', '/owner/a/PAUSE'],
      ];
      for (const [method, tail] of unknown) {
        const res = await request(server.port, method, `${base}${tail}`, json, method === 'POST' ? '{}' : undefined);
        assert.equal(res.status, 404, `${method} ${tail}`);
        assert.equal(errorOf(res).code, 'not_found', `${method} ${tail}`);
      }
      const wrongMethod: Array<[string, string]> = [
        ['GET', ''],
        ['PATCH', ''],
        ['GET', '/owner/a'],
        ['POST', '/owner/a'],
        ['PUT', '/owner/a'],
        ['GET', '/owner/a/pause'],
        ['DELETE', '/owner/a/pause'],
        ['PUT', '/owner/a/labels'],
      ];
      for (const [method, tail] of wrongMethod) {
        const res = await request(server.port, method, `${base}${tail}`, json, method === 'GET' || method === 'DELETE' ? undefined : '{}');
        assert.equal(res.status, 405, `${method} ${tail}`);
      }
      assert.deepEqual(await stateNames(server.port), ['owner/a', 'owner/b'], 'nothing changed');
      assert.deepEqual(rig.checkCalls, []);
    });
  });

  it('paths: "remove" is not an action word; …/<owner>/<name>/remove answers 404 for DELETE and POST and removes nothing', async () => {
    const rig = makeRig({ repos: 'owner/a,owner/b,owner/c' });
    await withServer(rig, async (server) => {
      const tails = ['/owner/a/remove', '/owner%2Fa/remove', '/owner/a/REMOVE', '/owner/a/delete'];
      for (const tail of tails) {
        for (const method of ['DELETE', 'POST'] as const) {
          const res = await request(server.port, method, `${base}${tail}`, json, method === 'POST' ? '{}' : undefined);
          assert.equal(res.status, 404, `${method} ${tail}`);
          assert.equal(errorOf(res).code, 'not_found', `${method} ${tail}`);
        }
      }
      assert.deepEqual(await stateNames(server.port), ['owner/a', 'owner/b', 'owner/c'], 'nothing was removed');
      assert.equal((await stateOf(server.port)).repository_order.customized, false, 'no override was stored');
      // The two-part form still removes.
      assert.equal(namesOf(await del(server.port, `${base}/owner/a`)).join(), 'owner/b,owner/c');
    });
  });

  it('every route answers 409 stopping while the orchestrator shuts down and changes nothing', async () => {
    const rig = makeRig();
    const server = await startHttpServer({ host: '127.0.0.1', port: 0, orchestrator: rig.orchestrator, logger: Logger.silent() });
    try {
      await rig.orchestrator.shutdown(1_000);
      for (const [method, reqPath, body] of routes) {
        const res = await request(server.port, method, reqPath, json, body);
        assert.equal(res.status, 409, `${method} ${reqPath}`);
        assert.equal(errorOf(res).code, 'stopping', `${method} ${reqPath}`);
      }
      assert.deepEqual(rig.labelCalls, []);
      assert.deepEqual(await stateNames(server.port), ['owner/a', 'owner/b']);
    } finally {
      await server.close();
    }
  });

  it('PUT and DELETE keep working: PUT answers the known keys in order; DELETE restores list, pauses and order of the .env', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      assert.equal((await post(server.port, base, { name: 'owner/new' })).status, 200);
      assert.equal((await post(server.port, `${base}/owner/a/pause`)).status, 200);
      assert.equal((await del(server.port, `${base}/owner/b`)).status, 200);
      const put = await request(server.port, 'PUT', base, json, JSON.stringify({ order: ['owner/new', 'owner/a'] }));
      assert.equal(put.status, 200);
      assert.deepEqual(Object.keys(bodyOf(put)), ['changed', 'source', 'customized', 'repositories', 'requested_at']);
      assert.deepEqual(namesOf(put), ['owner/new', 'owner/a']);
      for (const row of bodyOf(put).repositories) assert.deepEqual(Object.keys(row), rowKeys);
      assert.equal((await request(server.port, 'PUT', base, json, JSON.stringify({ order: ['owner/a'] }))).status, 400);

      const reset = await del(server.port, base);
      assert.equal(reset.status, 200);
      const body = bodyOf(reset);
      assert.deepEqual(Object.keys(body), ['changed', 'source', 'customized', 'repositories', 'requested_at']);
      assert.equal(body.changed, true);
      assert.equal(body.source, 'env');
      assert.equal(body.customized, false);
      assert.deepEqual(body.repositories.map((row: { name: string; rank: number; paused: boolean; source: string }) => [row.name, row.rank, row.paused, row.source]), [['owner/a', 1, false, 'env'], ['owner/b', 2, false, 'env']]);
      for (const row of body.repositories) assert.deepEqual(Object.keys(row), rowKeys);
      const state = await stateOf(server.port);
      assert.equal(state.repository_order.source, 'env');
      assert.deepEqual(state.repository_order.repositories.map((row: { name: string; paused: boolean }) => [row.name, row.paused]), [['owner/a', false], ['owner/b', false]]);
      assert.ok(rig.fake.scope?.includes('owner/b') && !rig.fake.scope.includes('owner/new'));
      assert.equal(bodyOf(await del(server.port, base)).changed, false, 'a second reset changes nothing');
    });
  });

  it('DELETE resets a single pause as well', async () => {
    const rig = makeRig();
    await withServer(rig, async (server) => {
      assert.equal((await post(server.port, `${base}/owner/b/pause`)).status, 200);
      const reset = await del(server.port, base);
      assert.equal(bodyOf(reset).changed, true);
      assert.deepEqual(bodyOf(reset).repositories.map((row: { paused: boolean }) => row.paused), [false, false]);
    });
  });

  it('no route writes the .env: its content stays the same and the state file is the only new file', async () => {
    const rig = makeRig();
    const workflowDirEnv = path.join(rig.logDir, '.env');
    fs.writeFileSync(workflowDirEnv, 'GITHUB_REPOSITORY=owner/a,owner/b\n');
    const cwdEnv = path.join(process.cwd(), '.env');
    const hash = (file: string) => (fs.existsSync(file) ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null);
    const beforeCwd = hash(cwdEnv);
    const beforeFiles = fs.readdirSync(rig.logDir).sort();
    await withServer(rig, async (server) => {
      assert.equal((await post(server.port, base, { name: 'owner/new' })).status, 200);
      assert.equal((await post(server.port, `${base}/owner/a/pause`)).status, 200);
      assert.equal((await post(server.port, `${base}/owner/a/resume`)).status, 200);
      assert.equal((await post(server.port, `${base}/owner/a/check`)).status, 200);
      assert.equal((await post(server.port, `${base}/owner/a/labels`)).status, 200);
      assert.equal((await del(server.port, `${base}/owner/b`)).status, 200);
      assert.equal((await del(server.port, base)).status, 200);
    });
    assert.equal(fs.readFileSync(workflowDirEnv, 'utf8'), 'GITHUB_REPOSITORY=owner/a,owner/b\n');
    assert.equal(hash(cwdEnv), beforeCwd);
    const added = fs.readdirSync(rig.logDir).filter((file) => !beforeFiles.includes(file));
    assert.ok(added.every((file) => /state|runtime/i.test(file) || fs.statSync(path.join(rig.logDir, file)).isDirectory()), `unexpected files: ${added.join(', ')}`);
    assert.deepEqual(rig.orchestrator.snapshot().repository_order.repositories.map((row) => row.name), ['owner/a', 'owner/b']);
  });
});
