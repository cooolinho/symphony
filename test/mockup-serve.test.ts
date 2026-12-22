import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { MOCKUP_ORIGIN, resolveMockupRequest } from '../src/mockups/serve.ts';

describe('resolveMockupRequest', () => {
  let base: string;
  let root: string;

  before(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mockup-serve-')));
    root = path.join(base, 'concept');
    fs.mkdirSync(path.join(root, 'img'), { recursive: true });
    fs.writeFileSync(path.join(root, 'index.html'), '<p>hi</p>');
    fs.writeFileSync(path.join(root, 'style.css'), 'body{}');
    fs.writeFileSync(path.join(root, 'img', 'logo one.svg'), '<svg/>');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'x');
    fs.writeFileSync(path.join(root, '.secret.css'), 'x');
    fs.writeFileSync(path.join(base, 'outside.css'), 'body{height:5000px}');
    fs.symlinkSync(path.join(base, 'outside.css'), path.join(root, 'link.css'));
    fs.symlinkSync(path.join(base), path.join(root, 'up'));
  });
  after(() => fs.rmSync(base, { recursive: true, force: true }));

  const resolve = (url: string, method = 'GET') => resolveMockupRequest(root, method, url);

  it('serves files of the concept directory with their content type', () => {
    assert.deepEqual(resolve(`${MOCKUP_ORIGIN}/style.css`), { ok: true, file: path.join(root, 'style.css'), relative: 'style.css', contentType: 'text/css; charset=utf-8' });
    const svg = resolve(`${MOCKUP_ORIGIN}/img/logo%20one.svg?v=1#x`);
    assert.equal(svg.ok, true);
    assert.equal(svg.ok && svg.relative, 'img/logo one.svg');
  });

  it('aborts every other origin and scheme', () => {
    for (const url of ['https://example.com/a.css', 'http://127.0.0.1:8080/a.css', 'file:///etc/passwd', 'data:text/css,body{}', 'ws://mockup.invalid/x', 'not a url']) {
      const answer = resolve(url);
      assert.equal(answer.ok, false, url);
      assert.equal(!answer.ok && answer.kind, 'foreign', url);
    }
  });

  it('refuses paths outside the directory, symbolic links out of it, hidden files, other methods and types', () => {
    for (const [url, method] of [
      [`${MOCKUP_ORIGIN}/link.css`, 'GET'],
      [`${MOCKUP_ORIGIN}/up/outside.css`, 'GET'],
      [`${MOCKUP_ORIGIN}/%2E%2E/outside.css`, 'GET'],
      [`${MOCKUP_ORIGIN}/..%2Foutside.css`, 'GET'],
      [`${MOCKUP_ORIGIN}/.secret.css`, 'GET'],
      [`${MOCKUP_ORIGIN}/notes.txt`, 'GET'],
      [`${MOCKUP_ORIGIN}/missing.css`, 'GET'],
      [`${MOCKUP_ORIGIN}/img`, 'GET'],
      [`${MOCKUP_ORIGIN}/a%5Cb.css`, 'GET'],
      [`${MOCKUP_ORIGIN}/style.css`, 'POST'],
    ] as const) {
      const answer = resolve(url, method);
      assert.equal(answer.ok, false, url);
      assert.equal(!answer.ok && answer.kind, 'refused', url);
    }
  });
});
