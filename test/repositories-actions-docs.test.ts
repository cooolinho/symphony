import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

// #692: the docs describe the repository routes, their error codes, the log events and the drain.

const usage = fs.readFileSync('docs/usage.md', 'utf8');
const configuration = fs.readFileSync('docs/configuration.md', 'utf8');
const conformance = fs.readFileSync('docs/conformance.md', 'utf8');

describe('repository actions in the docs (#692)', () => {
  it('usage.md lists every route and error code', () => {
    for (const route of [
      '`POST /api/v1/settings/repositories`',
      '`DELETE /api/v1/settings/repositories/<owner>/<name>`',
      '`POST /api/v1/settings/repositories/<owner>/<name>/pause` and `/resume`',
      '`POST /api/v1/settings/repositories/<owner>/<name>/check`',
      '`POST /api/v1/settings/repositories/<owner>/<name>/labels`',
    ]) assert.ok(usage.includes(`| ${route} |`), route);
    for (const code of ['422 repository_no_access', '404 repository_not_found', '502 tracker_error', '400 invalid_settings', '400 bad_request']) assert.ok(usage.includes(code), code);
    assert.match(usage, /name, rank, paused, source, open_issues, check/);
  });

  it('the log events are in both event tables', () => {
    for (const doc of [usage, configuration]) assert.ok(doc.includes('| `repository_added`, `repository_removed`, `repository_paused`, `repository_resumed` |'));
  });

  it('configuration.md describes the drain, the pause and the reset; conformance names the routes', () => {
    assert.match(configuration, /#### Managing repositories at runtime/);
    assert.match(configuration, /run to their end: the repository drains/);
    assert.match(configuration, /repository <name> was removed from this instance/);
    assert.match(configuration, /A change on the board does not lift the pause/);
    assert.match(configuration, /Back to `GITHUB_REPOSITORY`: list, pauses and order/);
    assert.doesNotMatch(configuration, /A reset removes only the order/);
    assert.doesNotMatch(usage, /added, removed and paused repositories stay/);
    assert.match(conformance, /`POST \/api\/v1\/settings\/repositories` adds a repository/);
  });
});
