import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import zlib from 'node:zlib';

// Independent tests of the mockup render child (src/mockups/render-child.ts), driven only through its
// command line and JSON line on stdout.

// The image without a browser (WITH_BROWSER=false, the CI runner) has no Playwright: the child cannot render there.
const playwright = await import(["play", "wright"].join("")).catch(() => null);
const browserSkip = playwright === null ? "Playwright is not installed" : false;

const WORKSPACE = path.resolve(import.meta.dirname, '..');
const CHILD = path.join(WORKSPACE, 'src', 'mockups', 'render-child.ts');
const MARKER = 'symphony-marker-7f3a91c2';
const TOKEN = 'ghp_independent_token_5d41402a';

const created: string[] = [];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  created.push(dir);
  return dir;
}

interface Result {
  code: number | null;
  stdout: string;
  stderr: string;
  json: Record<string, unknown>;
}

function startChild(root: string, html: string, out: string, timeoutMs = 20_000, extraEnv: Record<string, string> = {}) {
  const proc = spawn(process.execPath, [CHILD, '--root', root, '--html', html, '--out', out, '--timeout', String(timeoutMs)], {
    cwd: WORKSPACE,
    env: { ...process.env, SYMPHONY_TEST_MARKER: MARKER, GITHUB_TOKEN: TOKEN, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const done = new Promise<Result>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8').on('data', (c) => (stdout += c));
    proc.stderr.setEncoding('utf8').on('data', (c) => (stderr += c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      const lines = stdout.split('\n').filter((l) => l.trim() !== '');
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(lines[lines.length - 1] ?? '') as Record<string, unknown>;
      } catch {
        /* asserted by the callers through lines.length */
      }
      resolve({ code, stdout, stderr, json });
    });
  });
  return { proc, done };
}

const render = (root: string, html: string, out: string, timeoutMs = 20_000) => startChild(root, html, out, timeoutMs).done;

// --- tiny PNG helpers -----------------------------------------------------------------------------------

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** A solid RGB PNG of the given size. */
function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function ihdr(png: Buffer): { width: number; height: number } {
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG magic bytes');
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function write(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Starts a server on 127.0.0.1 that counts every request it gets. */
async function countingServer(): Promise<{ port: number; hits: string[]; close: () => Promise<void> }> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader('access-control-allow-origin', '*');
    if (req.url?.endsWith('.png')) {
      res.setHeader('content-type', 'image/png');
      res.end(solidPng(50, 1234, [255, 0, 0]));
      return;
    }
    if (req.url?.endsWith('.css')) {
      res.setHeader('content-type', 'text/css');
      res.end('.probe{height:900px}');
      return;
    }
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { port, hits, close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

/** The page is 1000 px tall without its blocked resources (a broken-image placeholder may add a few px); any loaded resource adds at least 700. */
function assertWithoutResource(height: number, message: string): void {
  assert.ok(height >= 1000 && height < 1100, `${message} (height ${height})`);
}

const PAGE = (body: string, head = '') => `<!doctype html><html><head><meta charset="utf-8">${head}<style>html,body{margin:0;padding:0}</style></head><body>${body}</body></html>`;

function snapshot(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      const stat = fs.lstatSync(full);
      if (entry.isDirectory()) {
        result[`${rel}/`] = `dir:${stat.mtimeMs}`;
        walk(full);
      } else if (entry.isSymbolicLink()) {
        result[rel] = `link:${fs.readlinkSync(full)}`;
      } else {
        result[rel] = `${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}:${stat.mtimeMs}`;
      }
    }
  };
  walk(dir);
  return result;
}

// --- tests ----------------------------------------------------------------------------------------------

describe('mockup render child: result', { skip: browserSkip }, () => {
  it('renders a fixed example at 1440 px width with the content height and a PNG matching the JSON', async () => {
    const root = tmp('mockup-fixed-');
    write(path.join(root, 'mockup.html'), PAGE('<div style="height:600px;background:#123456"></div><div style="height:400px;background:#abcdef"></div>'));
    const out = path.join(tmp('mockup-out-'), 'mockup.png');
    const r = await render(root, 'mockup.html', out);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.split('\n').filter((l) => l.trim() !== '').length, 1, 'exactly one JSON line on stdout');
    assert.equal(r.json.ok, true);
    const png = fs.readFileSync(out);
    const size = ihdr(png);
    assert.equal(size.width, 1440);
    assert.equal(size.height, 1000);
    assert.equal(r.json.width, size.width);
    assert.equal(r.json.height, size.height);
    assert.equal(r.json.bytes, png.length);
    assert.match(String(r.json.source), /^[0-9a-f]{64}$/);
  });

  it('is deterministic: two runs give the same bytes and the same source hash', async () => {
    const root = tmp('mockup-det-');
    write(path.join(root, 'm.html'), PAGE('<h1 style="font:700 40px sans-serif">Titel</h1><p style="font:16px sans-serif">Text mit Inhalt</p>', '<link rel="stylesheet" href="s.css">'));
    write(path.join(root, 's.css'), 'body{background:#eef}');
    const outDir = tmp('mockup-det-out-');
    const a = await render(root, 'm.html', path.join(outDir, 'a.png'));
    const b = await render(root, 'm.html', path.join(outDir, 'b.png'));
    assert.equal(a.code, 0, a.stdout + a.stderr);
    assert.equal(b.code, 0, b.stdout + b.stderr);
    assert.ok(fs.readFileSync(path.join(outDir, 'a.png')).equals(fs.readFileSync(path.join(outDir, 'b.png'))));
    assert.equal(a.json.source, b.json.source);
  });

  it('source changes when a loaded local file changes', async () => {
    const root = tmp('mockup-source-');
    write(path.join(root, 'm.html'), PAGE('<div class="box"></div>', '<link rel="stylesheet" href="s.css">'));
    write(path.join(root, 's.css'), '.box{height:1000px}');
    const outDir = tmp('mockup-source-out-');
    const a = await render(root, 'm.html', path.join(outDir, 'a.png'));
    write(path.join(root, 's.css'), '.box{height:1001px}');
    const b = await render(root, 'm.html', path.join(outDir, 'b.png'));
    assert.equal(a.code, 0, a.stdout + a.stderr);
    assert.equal(b.code, 0, b.stdout + b.stderr);
    assert.notEqual(a.json.source, b.json.source);
    assert.equal(ihdr(fs.readFileSync(path.join(outDir, 'b.png'))).height, 1001);
  });

  it('loads local CSS and images from the concept folder', async () => {
    const root = tmp('mockup-local-');
    write(path.join(root, 'sub', 'm.html'), PAGE('<div class="box"></div><img src="../img/logo.png" style="display:block">', '<link rel="stylesheet" href="../style/s.css">'));
    write(path.join(root, 'style', 's.css'), '.box{height:1000px}');
    write(path.join(root, 'img', 'logo.png'), solidPng(120, 80, [0, 128, 0]));
    const out = path.join(tmp('mockup-local-out-'), 'm.png');
    const r = await render(root, 'sub/m.html', out);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(ihdr(fs.readFileSync(out)).height, 1080);
  });
});

describe('mockup render child: no network, no files outside the concept folder', { skip: browserSkip }, () => {
  it('does not fetch anything over the network and still renders the page', async () => {
    const server = await countingServer();
    try {
      const root = tmp('mockup-net-');
      const base = `http://127.0.0.1:${server.port}`;
      write(
        path.join(root, 'm.html'),
        PAGE(
          `<div style="height:1000px"></div><img src="${base}/x.png"><div class="probe"></div>
           <script src="${base}/s.js"></script>
           <script>fetch('${base}/fetch?m=1',{mode:'no-cors'}).catch(()=>{});
                   try{var x=new XMLHttpRequest();x.open('GET','${base}/xhr');x.send();}catch(e){}
                   try{new WebSocket('ws://127.0.0.1:${server.port}/ws');}catch(e){}
                   try{navigator.sendBeacon('${base}/beacon','x');}catch(e){}</script>`,
          `<link rel="stylesheet" href="${base}/remote.css"><style>@import url("${base}/import.css");</style>`,
        ),
      );
      const out = path.join(tmp('mockup-net-out-'), 'm.png');
      const r = await render(root, 'm.html', out);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.equal(r.json.ok, true);
      assert.deepEqual(server.hits, [], 'the test server must never be hit');
      const size = ihdr(fs.readFileSync(out));
      assertWithoutResource(size.height, 'remote image and remote CSS must not change the layout');
    } finally {
      await server.close();
    }
  });

  it('does not load file:// URLs or paths outside the folder', async () => {
    const parent = tmp('mockup-outside-');
    const root = path.join(parent, 'concept');
    fs.mkdirSync(root);
    write(path.join(parent, 'outside.png'), solidPng(10, 1500, [255, 0, 0]));
    write(path.join(parent, 'outside.css'), '.probe{height:700px}');
    write(
      path.join(root, 'm.html'),
      PAGE(
        `<div style="height:1000px"></div><img src="../outside.png" style="display:block">
         <img src="file://${path.join(parent, 'outside.png')}" style="display:block"><div class="probe"></div>`,
        `<link rel="stylesheet" href="../outside.css"><link rel="stylesheet" href="file://${path.join(parent, 'outside.css')}"><link rel="stylesheet" href="file:///etc/hostname">`,
      ),
    );
    const out = path.join(tmp('mockup-outside-out-'), 'm.png');
    const r = await render(root, 'm.html', out);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assertWithoutResource(ihdr(fs.readFileSync(out)).height, 'outside resources must not be loaded');
  });

  it('does not follow a symlink that points out of the folder, and still renders the page', async () => {
    const parent = tmp('mockup-symlink-');
    const root = path.join(parent, 'concept');
    fs.mkdirSync(root);
    write(path.join(parent, 'secret.png'), solidPng(40, 1500, [255, 0, 0]));
    fs.symlinkSync(path.join(parent, 'secret.png'), path.join(root, 'secret.png'));
    fs.symlinkSync(path.join(parent, 'secret.png'), path.join(root, 'linked.html.png'));
    write(path.join(root, 'm.html'), PAGE('<div style="height:1000px"></div><img src="secret.png" style="display:block">'));
    const outDir = tmp('mockup-symlink-out-');
    const r = await render(root, 'm.html', path.join(outDir, 'm.png'));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.ok, true);
    assertWithoutResource(ihdr(fs.readFileSync(path.join(outDir, 'm.png'))).height, 'the linked image must not be part of the page');

    // Control: the same image as a real file in the folder is loaded, so the check above is meaningful.
    const control = tmp('mockup-symlink-control-');
    write(path.join(control, 'secret.png'), solidPng(40, 1500, [255, 0, 0]));
    write(path.join(control, 'm.html'), PAGE('<div style="height:1000px"></div><img src="secret.png" style="display:block">'));
    const c = await render(control, 'm.html', path.join(outDir, 'control.png'));
    assert.equal(c.code, 0, c.stdout + c.stderr);
    assert.equal(ihdr(fs.readFileSync(path.join(outDir, 'control.png'))).height, 2500);
  });

  it('does not follow a symlinked folder that points out of the concept folder', async () => {
    const parent = tmp('mockup-symdir-');
    const root = path.join(parent, 'concept');
    fs.mkdirSync(root);
    write(path.join(parent, 'other', 'big.png'), solidPng(40, 1500, [0, 0, 255]));
    fs.symlinkSync(path.join(parent, 'other'), path.join(root, 'assets'));
    write(path.join(root, 'm.html'), PAGE('<div style="height:1000px"></div><img src="assets/big.png" style="display:block">'));
    const out = path.join(tmp('mockup-symdir-out-'), 'm.png');
    const r = await render(root, 'm.html', out);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assertWithoutResource(ihdr(fs.readFileSync(out)).height, 'the image behind the linked folder must not be loaded');
  });
});

describe('mockup render child: limits and failures', { skip: browserSkip }, () => {
  it('reports reason timeout and writes no output file when the page never finishes', async () => {
    const root = tmp('mockup-timeout-');
    write(path.join(root, 'm.html'), PAGE('<script>while(true){}</script>'));
    const out = path.join(tmp('mockup-timeout-out-'), 'm.png');
    const started = Date.now();
    const r = await render(root, 'm.html', out, 3_000);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.reason, 'timeout');
    assert.equal(typeof r.json.message, 'string');
    assert.ok(Date.now() - started < 30_000, 'the time limit must end the run');
    assert.equal(fs.existsSync(out), false, 'no output file in the failure case');
    assert.deepEqual(fs.readdirSync(path.dirname(out)), [], 'no partial files next to the output');
  });

  it('reports reason too_tall and writes no output file for an extremely tall page', async () => {
    const root = tmp('mockup-tall-');
    write(path.join(root, 'm.html'), PAGE('<div style="height:400000px;background:#ccc"></div>'));
    const out = path.join(tmp('mockup-tall-out-'), 'm.png');
    const r = await render(root, 'm.html', out);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.reason, 'too_tall');
    assert.equal(typeof r.json.message, 'string');
    assert.equal(fs.existsSync(out), false);
  });

  it('prints a single JSON failure line and writes nothing when the HTML file does not exist', async () => {
    const root = tmp('mockup-missing-');
    const out = path.join(tmp('mockup-missing-out-'), 'm.png');
    const r = await render(root, 'nope.html', out);
    assert.equal(r.code, 1, r.stdout + r.stderr);
    assert.equal(r.stdout.split('\n').filter((l) => l.trim() !== '').length, 1);
    assert.equal(r.json.ok, false);
    assert.equal(typeof r.json.reason, 'string');
    assert.equal(fs.existsSync(out), false);
  });
});

describe('mockup render child: environment and read-only', { skip: browserSkip }, () => {
  it('page JavaScript runs without Node access and cannot send anything out', async () => {
    const server = await countingServer();
    try {
      const root = tmp('mockup-js-');
      const base = `http://127.0.0.1:${server.port}`;
      write(
        path.join(root, 'm.html'),
        PAGE(`<div id="d" style="height:1000px"></div><script>
          var seen = [typeof process, typeof require, typeof Buffer].join('|');
          document.getElementById('d').setAttribute('data-seen', seen);
          fetch('${base}/leak?d=' + encodeURIComponent(seen), {mode:'no-cors'}).catch(function(){});
          new Image().src = '${base}/leak.png?d=' + encodeURIComponent(seen);
        </script>`),
      );
      const out = path.join(tmp('mockup-js-out-'), 'm.png');
      const r = await render(root, 'm.html', out);
      assert.equal(r.code, 0, r.stdout + r.stderr);
      assert.deepEqual(server.hits, []);
      assert.ok(!r.stdout.includes(MARKER) && !r.stdout.includes(TOKEN), 'the result line must not carry the environment');
      assert.ok(!fs.readFileSync(out).includes(MARKER), 'the PNG must not carry the marker');
    } finally {
      await server.close();
    }
  });

  it('only creates the requested output file and leaves the concept folder untouched', async () => {
    const root = tmp('mockup-ro-');
    write(path.join(root, 'concept.md'), '# Konzept\n');
    write(path.join(root, 'm.html'), PAGE('<div class="box"></div><img src="a.png" style="display:block">', '<link rel="stylesheet" href="s.css">'));
    write(path.join(root, 's.css'), '.box{height:50px}');
    write(path.join(root, 'a.png'), solidPng(20, 20, [1, 2, 3]));
    write(path.join(root, 'sub', 'n.txt'), 'x');
    const before = snapshot(root);
    await new Promise((r) => setTimeout(r, 20));
    const out = path.join(tmp('mockup-ro-out-'), 'm.png');
    const ok = await render(root, 'm.html', out);
    assert.equal(ok.code, 0, ok.stdout + ok.stderr);
    assert.deepEqual(snapshot(root), before, 'folder unchanged after a successful run');
    assert.ok(fs.existsSync(out));

    const failOut = path.join(tmp('mockup-ro-fail-'), 'f.png');
    const bad = await render(root, 'missing.html', failOut);
    assert.equal(bad.code, 1);
    assert.deepEqual(snapshot(root), before, 'folder unchanged after a failed run');
  });
});
