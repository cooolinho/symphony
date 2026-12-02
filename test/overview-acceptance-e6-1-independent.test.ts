import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

// Independent acceptance tests of #637 (E6-1, acceptance of the overview against mockup.html), derived from the issue:
// the static, deterministic part (screenshots present with the right size, outdated images gone and unreferenced, the mockup
// card order the measurement compares against, the measurement script). The browser measurement itself runs against the demo
// with Chromium and is not part of the unit suite.

const ROOT = path.resolve(import.meta.dirname, '..');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');

function pngSize(file: string): { width: number; height: number } {
  const buf = fs.readFileSync(file);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${file} is a PNG`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe('#637 new screenshots of the overview', () => {
  for (const w of [2560, 1440, 1920, 390]) {
    it(`overview-masonry-${w}.png exists and is ${w}px wide (full page)`, () => {
      const { width, height } = pngSize(path.join(SHOTS, `overview-masonry-${w}.png`));
      assert.equal(width, w);
      assert.ok(height > 300, `height ${height}`);
    });
  }

  it('overview-masonry-1920.png is at most two screen heights tall (<= 2160 px)', () => {
    const { height } = pngSize(path.join(SHOTS, 'overview-masonry-1920.png'));
    assert.ok(height <= 2160, `page height ${height} px`);
  });

  for (const w of [1920, 390]) {
    it(`overview-alerts-modal-${w}.png exists at viewport width ${w}`, () => {
      const { width, height } = pngSize(path.join(SHOTS, `overview-alerts-modal-${w}.png`));
      assert.equal(width, w);
      assert.ok(height > 300, `height ${height}`);
    });
  }

  it('overview-idle-1920.png exists and is 1920px wide', () => {
    assert.equal(pngSize(path.join(SHOTS, 'overview-idle-1920.png')).width, 1920);
  });

  it('the new files are real images, not empty placeholders', () => {
    for (const f of ['overview-masonry-2560', 'overview-masonry-1440', 'overview-masonry-1920', 'overview-masonry-390', 'overview-alerts-modal-1920', 'overview-alerts-modal-390', 'overview-idle-1920']) {
      assert.ok(fs.statSync(path.join(SHOTS, `${f}.png`)).size > 10_000, f);
    }
  });
});

describe('#637 outdated images are deleted and nothing reads or links them', () => {
  const OUTDATED = /^(e1-3-.*|e1-8-.*|e2-7-system-teams|e2-8-.*|overview-brain-panels|overview-brain-widgets|e4-5-budget-treffer-alert|e4-6-budget-panel.*)\.png$/;

  it('no outdated image is left in docs/screenshots', () => {
    const left = fs.readdirSync(SHOTS).filter((f) => OUTDATED.test(f));
    assert.deepEqual(left, []);
  });

  it('no markdown file in docs/ or README*.md links a deleted image', () => {
    const files = [...walk(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')), ...fs.readdirSync(ROOT).filter((f) => /^README.*\.md$/.test(f)).map((f) => path.join(ROOT, f))];
    const link = /\]\([^)]*?(e1-3-|e1-8-|e2-7-system-teams|e2-8-|overview-brain-(panels|widgets)|e4-5-budget-treffer-alert|e4-6-budget-panel)[^)]*\)/;
    const bad = files.filter((f) => link.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(bad.map((f) => path.relative(ROOT, f)), []);
  });

  it('no markdown image or src reference in docs/ or README*.md points to a missing file in docs/screenshots', () => {
    const files = [...walk(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')), ...fs.readdirSync(ROOT).filter((f) => /^README.*\.md$/.test(f)).map((f) => path.join(ROOT, f))];
    const missing: string[] = [];
    for (const f of files) {
      for (const m of fs.readFileSync(f, 'utf8').matchAll(/screenshots\/([A-Za-z0-9_.-]+\.png)/g)) {
        if (!fs.existsSync(path.join(SHOTS, m[1] ?? ""))) missing.push(`${path.relative(ROOT, f)} -> ${m[1]}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('no test under test/ (other than this one) names a deleted image', () => {
    const self = path.basename(import.meta.filename);
    const names = /(e1-3-|e1-8-|e2-7-system-teams|e2-8-|overview-brain-(panels|widgets)|e4-5-budget-treffer-alert|e4-6-budget-panel)/;
    const bad = walk(path.join(ROOT, 'test')).filter((f) => path.basename(f) !== self && names.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(bad.map((f) => path.relative(ROOT, f)), []);
  });

  it('src/ and scripts/ do not read a deleted image either', () => {
    const names = /(e1-3-|e1-8-|e2-7-system-teams|e2-8-|overview-brain-(panels|widgets)|e4-5-budget-treffer-alert|e4-6-budget-panel)[\w-]*\.png/;
    const bad = [...walk(path.join(ROOT, 'src')), ...walk(path.join(ROOT, 'scripts'))].filter((f) => names.test(fs.readFileSync(f, 'utf8')));
    assert.deepEqual(bad.map((f) => path.relative(ROOT, f)), []);
  });
});

describe('#637 mockup is the reference of the card set and order', () => {
  const mockup = fs.readFileSync(path.join(ROOT, 'docs', 'concepts', 'dashboard-masonry', 'mockup.html'), 'utf8');

  it('mockup.html lists the cards in the order Teams live, Context-Budget, System, Kennzahlen, Agent-Aktivität, Brain-Vitals, Brain-Zugriffe, Agent activity', () => {
    const cards = [...mockup.matchAll(/<section class="g card[^"]*"[^>]*>\s*<div class="card-head"><h2[^>]*>([^<]+)/g)].map((m) => (m[1] ?? "").trim());
    assert.deepEqual(cards, ['Teams live', 'Context-Budget · heute', 'System', 'Kennzahlen · seit Start', 'Agent-Aktivität · letzte 30 min', 'Brain-Vitals', 'Brain-Zugriffe', 'Agent activity']);
  });

  it('the mockup has no Alerts card and no Running section among the cards', () => {
    const cards = [...mockup.matchAll(/<section class="g card[^"]*"/g)];
    assert.equal(cards.length, 8);
    assert.doesNotMatch(mockup, /<h2[^>]*>\s*Running\b/);
  });

  it('the dashboard declares the static cards in mockup order inside #ov-masonry; the Brain cards come from overview-brain.ts', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src', 'http', 'dashboard.ts'), 'utf8');
    const start = src.indexOf('id="ov-masonry"');
    assert.ok(start > 0, 'ov-masonry container found');
    const ids = ['teams-section', 'budget', 'system-panel', 'stats', 'tool-activity', 'activity-section'];
    const positions = ids.map((id) => src.indexOf(`id="${id}"`, start));
    assert.ok(positions.every((p) => p > 0), `all ids found: ${positions.join(',')}`);
    assert.deepEqual([...positions].sort((x, y) => x - y), positions, 'card ids appear in the mockup order');
    assert.doesNotMatch(src.slice(start, positions[positions.length - 1]! + 200), /id="(alerts-card|alerts-section|running-section)"/);
    const brain = fs.readFileSync(path.join(ROOT, 'src', 'http', 'overview-brain.ts'), 'utf8');
    assert.match(brain, /brain-panel/);
    assert.match(brain, /brain-access/);
  });
});

describe('#637 measurement script and demo idle switch', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'measure-overview.ts'), 'utf8');

  it('measure-overview.ts documents the criteria it measures (viewports, scrollHeight 2160, gap 20 px, rects, brain-access)', () => {
    for (const viewport of ['390', '1440', '1920', '2560']) assert.match(script, new RegExp(viewport));
    assert.match(script, /scrollHeight/);
    assert.match(script, /2160/);
    assert.match(script, /getBoundingClientRect/);
    assert.match(script, /<= 20/);
    assert.match(script, /brain-access/);
    assert.match(script, /overview-masonry-\$\{v\.width\}\.png/);
    assert.match(script, /overview-alerts-modal-\$\{v\.width\}\.png/);
    assert.match(script, /overview-idle-1920\.png/);
  });

  it('measure-overview.ts also checks that cards do not overlap and that no hole sits above the first card of a column', () => {
    assert.match(script, /minGapPx/);
    assert.match(script, /topGapPx/);
    assert.match(script, /no cards overlap in a column/);
    assert.match(script, /first card of each column starts at the container top/);
  });

  it('measure-overview.ts expects 1/3/4/6 columns', () => {
    assert.match(script, /390: 1, 1440: 3, 1920: 4, 2560: 6/);
  });

  it('playwright is imported dynamically, so tsc without playwright stays green', () => {
    assert.doesNotMatch(script, /^import .* from ['"]playwright['"]/m);
    assert.match(script, /await import\(/);
  });

  it('demo.ts has the SYMPHONY_DEMO_STATE=idle switch and keeps the acme/* repositories', () => {
    const demo = fs.readFileSync(path.join(ROOT, 'scripts', 'demo.ts'), 'utf8');
    assert.match(demo, /SYMPHONY_DEMO_STATE/);
    assert.match(demo, /acme\//);
  });
});
