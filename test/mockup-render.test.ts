import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { normalizeRepoPath, renderMockups, rendererEnvironment, RENDERED_DIR } from '../src/mockups/render.ts';
import { MOCKUP_WIDTH } from '../src/mockups/serve.ts';

const LIMITS = { maxFiles: 20, timeoutMs: 20_000, budgetMs: 150_000 };

/** A repository checkout with a concept folder; `files` relative to the repository root. */
function workspace(files: Record<string, string>): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mockup-render-')));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  }
  return dir;
}

/** A stand-in for render-child.ts: `body` runs with `args` (the parsed flags) in scope. */
function fixtureChild(body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mockup-child-'));
  const file = path.join(dir, 'child.mjs');
  fs.writeFileSync(
    file,
    `import fs from 'node:fs';\nconst argv = process.argv.slice(2); const args = {};\nfor (let i = 0; i < argv.length; i += 2) args[argv[i].slice(2)] = argv[i + 1];\n${body}\n`,
  );
  return file;
}

const OK_CHILD = `fs.writeFileSync(args.out, 'png of ' + args.html); console.log(JSON.stringify({ ok: true, width: 1440, height: 900, bytes: 3, source: 'a'.repeat(64) }));`;

describe('renderMockups (with a stand-in renderer)', () => {
  it('embeds an existing image of the same name and renders nothing for it', async () => {
    const dir = workspace({ 'docs/c/a.html': '<p>a</p>', 'docs/c/a.png': 'png', 'docs/c/b.htm': '<p>b</p>', 'docs/c/b.webp': 'webp' });
    const child = fixtureChild(`fs.writeFileSync('/dev/null', ''); console.log(JSON.stringify({ ok: false, reason: 'error', message: 'must not run' }));`);
    const result = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/a.html', './docs/c/b.htm'] }, { ...LIMITS, childScript: child });
    assert.deepEqual(
      result.map((r) => [r.html, r.path, r.status, r.localPath]),
      [
        ['docs/c/a.html', 'docs/c/a.png', 'existing', null],
        ['docs/c/b.htm', 'docs/c/b.webp', 'existing', null],
      ],
    );
  });

  it('renders again over an image Symphony committed earlier, but not over one a human committed', async () => {
    const dir = workspace({ 'docs/c/mine.html': 'm', 'docs/c/mine.png': 'human png', 'docs/c/old.html': 'o', 'docs/c/old.png': 'rendered png' });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
    git('init', '-q');
    git('add', 'docs/c/mine.html', 'docs/c/mine.png', 'docs/c/old.html');
    git('commit', '-qm', 'Concept with a PNG export\n\nSymphony-Mockup-Path: docs/c/other.png');
    git('add', 'docs/c/old.png');
    git('commit', '-qm', 'Mockup images for concept #42 (#100)\n\n* Mockup image docs/c/old.png (#42)\n\nSymphony-Mockup-Path: docs/c/old.png\nSymphony-Mockup-Source: ' + 'a'.repeat(64));
    const result = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/mine.html', 'docs/c/old.html'] }, { ...LIMITS, childScript: fixtureChild(OK_CHILD) });
    assert.deepEqual(result.map((r) => [r.path, r.status]), [
      ['docs/c/mine.png', 'existing'],
      ['docs/c/old.png', 'rendered'],
    ]);
  });

  it('renders an HTML mockup without an image to <name>.png and keeps it out of git', async () => {
    const dir = workspace({ 'docs/c/screens/checkout.html': '<p>x</p>' });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const child = fixtureChild(OK_CHILD);
    const [file] = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/screens/checkout.html'] }, { ...LIMITS, childScript: child });
    assert.equal(file?.status, 'rendered');
    assert.equal(file?.path, 'docs/c/screens/checkout.png');
    assert.equal(file?.localPath, `${RENDERED_DIR}/docs/c/screens/checkout.png`);
    assert.equal(file?.source, 'a'.repeat(64));
    // The child got the path below the concept folder.
    assert.equal(fs.readFileSync(path.join(dir, file?.localPath as string), 'utf8'), 'png of screens/checkout.html');
    assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' }), '?? docs/c/screens/checkout.html\n');
  });

  it('starts the renderer without the environment of Symphony', async () => {
    const dir = workspace({ 'docs/c/a.html': '<p>a</p>' });
    const child = fixtureChild(`console.log(JSON.stringify({ ok: false, reason: 'env', message: JSON.stringify(process.env) }));`);
    const env = { PATH: process.env.PATH, GITHUB_TOKEN: 'ghp_marker', SYMPHONY_MARKER: 'marker-685', ANTHROPIC_API_KEY: 'sk-marker', PLAYWRIGHT_BROWSERS_PATH: '/opt/ms-playwright' };
    const [file] = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/a.html'] }, { ...LIMITS, childScript: child, env });
    assert.equal(file?.status, 'failed');
    const seen = JSON.parse((file?.reason ?? '').replace(/^env: /, '')) as Record<string, string>;
    assert.doesNotMatch(file?.reason ?? '', /marker/);
    assert.equal(seen.PLAYWRIGHT_BROWSERS_PATH, '/opt/ms-playwright');
    assert.equal(seen.TZ, 'UTC');
    assert.notEqual(seen.HOME, os.homedir());
    assert.deepEqual(Object.keys(rendererEnvironment(env, '/tmp/h')).sort(), ['HOME', 'PATH', 'PLAYWRIGHT_BROWSERS_PATH', 'TZ']);

    // The default is Symphony's own environment: a marker set there never reaches the renderer.
    process.env.SYMPHONY_MOCKUP_TEST_MARKER = 'marker-685-process';
    try {
      const [own] = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/a.html'] }, { ...LIMITS, childScript: child });
      assert.match(own?.reason ?? '', /^env: /);
      assert.doesNotMatch(own?.reason ?? '', /marker-685-process|SYMPHONY_MOCKUP_TEST_MARKER/);
    } finally {
      delete process.env.SYMPHONY_MOCKUP_TEST_MARKER;
    }
  });

  it('kills a renderer that exceeds the time limit and goes on with the next file', async () => {
    const dir = workspace({ 'docs/c/slow.html': '<p>a</p>', 'docs/c/fast.html': '<p>b</p>' });
    const child = fixtureChild(`if (args.html === 'slow.html') { setInterval(() => {}, 1000); } else { ${OK_CHILD} }`);
    const started = Date.now();
    const result = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/slow.html', 'docs/c/fast.html'] }, { ...LIMITS, timeoutMs: 1000, childScript: child });
    assert.ok(Date.now() - started < 15_000);
    assert.equal(result[0]?.status, 'failed');
    assert.match(result[0]?.reason ?? '', /^timeout: the mockup did not render within 1000 ms/);
    assert.equal(result[1]?.status, 'rendered');
  });

  it('caps the files per call and the render time of the call, with the reason per file', async () => {
    const dir = workspace({ 'docs/c/a.html': 'a', 'docs/c/b.html': 'b', 'docs/c/c.html': 'c' });
    const child = fixtureChild(OK_CHILD);
    const limited = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/a.html', 'docs/c/b.html'] }, { ...LIMITS, maxFiles: 1, childScript: child });
    assert.deepEqual(limited.map((r) => r.status), ['rendered', 'failed']);
    assert.match(limited[1]?.reason ?? '', /^limit: at most 1 mockups/);

    let clock = 0;
    const now = () => clock;
    const budgeted = await renderMockups(
      { workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/a.html', 'docs/c/b.html', 'docs/c/c.html'] },
      { ...LIMITS, timeoutMs: 1000, budgetMs: 2500, childScript: child, now: () => ((clock += 900), now()) },
    );
    assert.deepEqual(budgeted.map((r) => r.status), ['rendered', 'failed', 'failed']);
    assert.match(budgeted[1]?.reason ?? '', /^budget: /);
  });

  it('refuses mockups outside the concept folder, symbolic links and other files', async () => {
    const dir = workspace({ 'docs/c/a.html': 'a', 'docs/other.html': 'o', 'docs/c/notes.md': 'n', 'secret/x.html': 's', 'docs/c/.hidden/h.html': 'h' });
    fs.symlinkSync(path.join(dir, 'secret', 'x.html'), path.join(dir, 'docs', 'c', 'link.html'));
    fs.symlinkSync(path.join(dir, 'secret'), path.join(dir, 'docs', 'c', 'dir'));
    const child = fixtureChild(OK_CHILD);
    const result = await renderMockups(
      { workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/other.html', 'docs/c/../other.html', '/etc/x.html', 'docs/c/notes.md', 'docs/c/link.html', 'docs/c/dir/x.html', 'docs/c/.hidden/h.html', 'docs/c/missing.html'] },
      { ...LIMITS, childScript: child },
    );
    assert.equal(result.length, 8);
    for (const file of result) {
      assert.equal(file.status, 'failed', file.html);
      assert.match(file.reason ?? '', /^invalid_path: /, file.html);
    }
    const outside = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c/dir', paths: ['docs/c/dir/x.html'] }, { ...LIMITS, childScript: child });
    assert.match(outside[0]?.reason ?? '', /^invalid_path: the concept directory/);
  });

  it('normalizes repository paths', () => {
    assert.equal(normalizeRepoPath('./docs//c/a.html'), 'docs/c/a.html');
    assert.equal(normalizeRepoPath('docs\\c\\a.html'), 'docs/c/a.html');
    assert.equal(normalizeRepoPath('../a.html'), null);
    assert.equal(normalizeRepoPath('/a.html'), null);
    assert.equal(normalizeRepoPath(''), null);
  });
});

const playwright = await import(['play', 'wright'].join('')).catch(() => null);
const browserSkip = playwright === null ? 'Playwright is not installed' : false;

describe('renderMockups (headless Chromium)', { skip: browserSkip }, () => {
  let server: http.Server;
  let port = 0;
  const hits: string[] = [];

  before(async () => {
    server = http.createServer((request, response) => {
      hits.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'text/css' }).end('body{height:7000px !important}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('renders 1440 px wide with the local files, without network and without files outside the folder', async () => {
    const dir = workspace({
      'outside.css': 'body{height:5000px !important}',
      'docs/c/style.css': 'html,body,h1{margin:0} body{height:1200px;background:#1e88e5}',
      'docs/c/mockup.html': [
        '<!doctype html><html><head>',
        '<link rel="stylesheet" href="style.css">',
        `<link rel="stylesheet" href="http://127.0.0.1:${port}/net.css">`,
        `<link rel="stylesheet" href="http://localhost:${port}/host.css">`,
        '<link rel="stylesheet" href="../../outside.css">',
        '<link rel="stylesheet" href="link.css">',
        `<link rel="stylesheet" href="file://${'__DIR__'}/outside.css">`,
        '</head><body><h1>Checkout</h1>',
        `<img src="http://127.0.0.1:${port}/pixel.png">`,
        `<script>fetch('http://127.0.0.1:${port}/fetch').catch(() => {}); try { new WebSocket('ws://127.0.0.1:${port}/ws'); } catch {}</script>`,
        '</body></html>',
      ].join('\n'),
    });
    const html = path.join(dir, 'docs/c/mockup.html');
    fs.writeFileSync(html, fs.readFileSync(html, 'utf8').replace('__DIR__', dir));
    fs.symlinkSync(path.join(dir, 'outside.css'), path.join(dir, 'docs/c/link.css'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'concept'], { cwd: dir });

    const [file] = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/mockup.html'] }, LIMITS);
    assert.equal(file?.status, 'rendered', file?.reason ?? '');
    assert.equal(file?.path, 'docs/c/mockup.png');
    const png = fs.readFileSync(path.join(dir, file?.localPath as string));
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    assert.equal(png.readUInt32BE(16), MOCKUP_WIDTH);
    // style.css applied (1200 px); outside.css (5000 px) and the network CSS (7000 px) were not loaded.
    assert.equal(png.readUInt32BE(20), 1200);
    assert.deepEqual(hits, []);
    assert.match(file?.source ?? '', /^[0-9a-f]{64}$/);
    // The workspace stays clean: the image lies in an excluded folder, the PNG is not written next to the HTML.
    assert.equal(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: dir, encoding: 'utf8' }), '');
    assert.equal(fs.existsSync(path.join(dir, 'docs/c/mockup.png')), false);

    // Same sources, same hash; a changed stylesheet changes it.
    const [again] = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/mockup.html'] }, LIMITS);
    assert.equal(again?.source, file?.source);
    fs.appendFileSync(path.join(dir, 'docs/c/style.css'), 'h1{color:red}');
    const [changed] = await renderMockups({ workspacePath: dir, conceptDir: 'docs/c', paths: ['docs/c/mockup.html'] }, LIMITS);
    assert.notEqual(changed?.source, file?.source);
  });

  it('reports a page that is too tall instead of rendering it', async () => {
    const dir = workspace({ 'c/long.html': '<body style="margin:0"><div style="height:30000px"></div></body>' });
    const [file] = await renderMockups({ workspacePath: dir, conceptDir: 'c', paths: ['c/long.html'] }, LIMITS);
    assert.equal(file?.status, 'failed');
    assert.match(file?.reason ?? '', /^too_tall: /);
  });

  it('stops a mockup that never finishes loading at the time limit', async () => {
    const dir = workspace({ 'c/busy.html': '<script>for(;;){}</script>' });
    const [file] = await renderMockups({ workspacePath: dir, conceptDir: 'c', paths: ['c/busy.html'] }, { ...LIMITS, timeoutMs: 2000 });
    assert.equal(file?.status, 'failed');
    assert.match(file?.reason ?? '', /^timeout: /);
  });
});
