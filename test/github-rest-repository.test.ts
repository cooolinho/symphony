import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GithubRestClient, GithubRestError } from '../src/repo-init/github-rest.ts';

function client(reply: () => Response | Promise<Response>, urls: string[] = []): GithubRestClient {
  return new GithubRestClient({
    token: 't',
    baseUrl: 'https://api.test',
    fetch: (async (url: string) => {
      urls.push(String(url));
      return reply();
    }) as unknown as typeof fetch,
  });
}

async function failure(call: Promise<unknown>): Promise<GithubRestError> {
  try {
    await call;
  } catch (error) {
    assert.ok(error instanceof GithubRestError);
    return error;
  }
  throw new Error('did not throw');
}

describe('GithubRestError.rateLimited', () => {
  it('is true for 429 and for 403 without requests left', async () => {
    assert.equal((await failure(client(() => new Response('{}', { status: 429 })).getRepository('a/b'))).rateLimited, true);
    const limited = new Response('{}', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    assert.equal((await failure(client(() => limited).listLabels('a/b'))).rateLimited, true);
  });

  it('is false for 403 without the header, 404, 500 and network errors', async () => {
    for (const status of [403, 404, 500]) {
      const error = await failure(client(() => new Response('{}', { status })).getRepository('a/b'));
      assert.equal(error.rateLimited, false, String(status));
    }
    const network = await failure(client(() => Promise.reject(new Error('down'))).getRepository('a/b'));
    assert.equal(network.rateLimited, false);
    assert.equal(network.status, null);
  });
});

describe('GithubRestClient.getRepository', () => {
  it('maps name, flags and rights', async () => {
    const urls: string[] = [];
    const body = { full_name: 'Acme/App', archived: true, has_issues: false, permissions: { pull: true, push: true, admin: false } };
    const repository = await client(() => new Response(JSON.stringify(body)), urls).getRepository('acme/app');
    assert.deepEqual(urls, ['https://api.test/repos/acme/app']);
    assert.deepEqual(repository, {
      fullName: 'Acme/App',
      archived: true,
      hasIssues: false,
      permissions: { pull: true, triage: false, push: true, maintain: false, admin: false },
    });
  });

  it('gives null permissions when GitHub sends none, and defaults the flags', async () => {
    const repository = await client(() => new Response(JSON.stringify({ full_name: 'a/b' }))).getRepository('a/b');
    assert.deepEqual(repository, { fullName: 'a/b', archived: false, hasIssues: true, permissions: null });
  });

  it('fails without a name', async () => {
    await failure(client(() => new Response('{}')).getRepository('a/b'));
  });
});
