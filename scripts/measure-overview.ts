/**
 * Acceptance measurement and screenshots of the overview (E6-1) against a running demo (scripts/demo.ts), in headless
 * Chromium. Per viewport it measures the column count, the DOM order and set of the cards in #ov-masonry, the gap between
 * neighbouring cards of a column (getBoundingClientRect) and the height of #brain-access. At 1920x1080 it also measures
 * document.documentElement.scrollHeight and whether a poll cycle without a height change moves a card (rects before/after).
 * Exit 1 if a hard criterion fails. Playwright comes from the image (not a dependency), so it is imported dynamically.
 *
 *   node scripts/demo.ts &                                  (127.0.0.1:4000)
 *   node scripts/measure-overview.ts [--url http://127.0.0.1:4000] [--shots docs/screenshots]
 *   SYMPHONY_DEMO_STATE=idle node scripts/demo.ts 4001 &
 *   node scripts/measure-overview.ts --url http://127.0.0.1:4001 --idle [--shots docs/screenshots]
 */
import path from 'node:path';
import { parseArgs } from 'node:util';

interface PageLike {
  setViewportSize(s: { width: number; height: number }): Promise<void>;
  goto(url: string): Promise<unknown>;
  waitForSelector(sel: string, o?: { state?: string; timeout?: number }): Promise<unknown>;
  waitForResponse(pred: (r: { url(): string }) => boolean, o?: { timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate<T>(fn: string | (() => T)): Promise<T>;
  click(sel: string): Promise<void>;
  screenshot(o: { path: string; fullPage?: boolean }): Promise<unknown>;
  keyboard: { press(k: string): Promise<void> };
}
interface BrowserLike {
  newPage(): Promise<PageLike>;
  close(): Promise<void>;
}
const spec: string = 'playwright';
const { chromium } = (await import(spec)) as { chromium: { launch(): Promise<BrowserLike> } };

const { values } = parseArgs({ options: { url: { type: 'string', default: 'http://127.0.0.1:4000' }, shots: { type: 'string' }, idle: { type: 'boolean', default: false } } });
const base = values.url as string;
const shots = values.shots;

const VIEWPORTS = [{ width: 390, height: 844 }, { width: 1440, height: 900 }, { width: 1920, height: 1080 }, { width: 2560, height: 1440 }];
const EXPECTED_ORDER = ['teams-section', 'budget', 'system-panel', 'stats', 'tool-activity', 'brain-panel', 'brain-access', 'activity-section'];
const EXPECTED_COLUMNS: Record<number, number> = { 390: 1, 1440: 3, 1920: 4, 2560: 6 };
const GAP = 16;

interface Rect { id: string; top: number; left: number; width: number; height: number }
interface Measure { columns: number; order: string[]; scrollHeight: number; gaps: number[]; maxGapPx: number; minGapPx: number; topGapPx: number; brainAccessHeight: number; rects: Rect[] }

const MEASURE = `(() => {
  const c = document.getElementById('ov-masonry');
  const cr = c.getBoundingClientRect();
  const columns = getComputedStyle(c).gridTemplateColumns.split(' ').filter(Boolean).length;
  const kids = [...c.children].filter((el) => !el.hidden && getComputedStyle(el).display !== 'none');
  const rects = kids.map((el) => { const r = el.getBoundingClientRect(); return { id: el.id, top: r.top, left: r.left, width: r.width, height: r.height }; });
  const colW = (cr.width - (columns - 1) * ${GAP}) / columns;
  const cols = Array.from({ length: columns }, () => []);
  for (const r of rects) {
    const start = Math.round((r.left - cr.left) / (colW + ${GAP}));
    const span = Math.max(1, Math.round((r.width + ${GAP}) / (colW + ${GAP})));
    for (let k = start; k < Math.min(columns, start + span); k++) cols[k].push(r);
  }
  const gaps = [];
  let topGap = 0;
  for (const col of cols) { col.sort((a, b) => a.top - b.top); if (col.length) topGap = Math.max(topGap, Math.round((col[0].top - cr.top) * 10) / 10); for (let i = 1; i < col.length; i++) gaps.push(Math.round((col[i].top - (col[i - 1].top + col[i - 1].height)) * 10) / 10); }
  const ba = document.getElementById('brain-access');
  return { columns, order: rects.map((r) => r.id), scrollHeight: document.documentElement.scrollHeight, gaps, maxGapPx: gaps.length ? Math.max(...gaps) : 0, minGapPx: gaps.length ? Math.min(...gaps) : 0, topGapPx: topGap, brainAccessHeight: ba ? ba.getBoundingClientRect().height : -1, rects };
})()`;

let failed = false;
const check = (ok: boolean, label: string, detail = ''): void => {
  if (!ok) failed = true;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ' - ' + detail : ''}`);
};
const measure = (page: PageLike): Promise<Measure> => page.evaluate<Measure>(MEASURE);
const out = (name: string): string => path.join(shots as string, name);

async function ready(page: PageLike, v: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(v);
  await page.goto(base + '/');
  await page.waitForSelector('#ov-masonry.masonry-on', { timeout: 20000 });
  await page.waitForSelector('#brain-access:not([hidden])', { timeout: 20000 });
  await page.waitForSelector('#brain-panel:not([hidden])', { timeout: 20000 });
  await page.waitForTimeout(1000);
}

async function pollStable(page: PageLike): Promise<void> {
  for (let attempt = 1; attempt <= 15; attempt++) {
    const a = await measure(page);
    await page.waitForResponse((r) => r.url().includes('/api/v1/state'), { timeout: 20000 });
    await page.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    await page.waitForTimeout(300);
    const b = await measure(page);
    const heights = (m: Measure) => m.rects.map((r) => `${r.id}:${r.height}`).join();
    if (heights(a) !== heights(b) || a.order.join() !== b.order.join()) continue;
    const moved = a.rects.filter((r, i) => {
      const o = b.rects[i];
      return !o || (['top', 'left', 'width', 'height'] as const).some((k) => Math.abs(r[k] - o[k]) > 0.5);
    });
    check(moved.length === 0, 'poll without height change moves no card', `attempt ${attempt}, moved: ${moved.map((r) => r.id).join(',') || 'none'}`);
    return;
  }
  check(false, 'poll without height change moves no card', 'no cycle without height change in 15 attempts');
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  if (values.idle) {
    await ready(page, { width: 1920, height: 1080 });
    const empty = await page.evaluate<string>(`(document.querySelector('#teams .team-empty') || {}).textContent || ''`);
    check(empty.startsWith('Kein Team spielt gerade'), 'idle: Teams live shows the empty state', empty);
    if (shots) await page.screenshot({ path: out('overview-idle-1920.png'), fullPage: true });
  } else {
    await page.goto(base + '/');
    await page.waitForTimeout(20000); // the demo queue changes in the first seconds, then settles
    for (const v of VIEWPORTS) {
      await ready(page, v);
      const m = await measure(page);
      const { rects: _rects, ...summary } = m;
      console.log(JSON.stringify({ width: v.width, height: v.height, ...summary }));
      check(m.columns === EXPECTED_COLUMNS[v.width], `${v.width}px: ${m.columns} columns`, `expected ${EXPECTED_COLUMNS[v.width]}`);
      check(m.order.join() === EXPECTED_ORDER.join(), `${v.width}px: card order and set match mockup`, m.order.join(' > '));
      if (v.width === 1920) {
        check(m.maxGapPx <= 20, '1920px: max gap in a column <= 20 px', `${m.maxGapPx} px`);
        check(m.minGapPx >= -0.5, '1920px: no cards overlap in a column (min gap >= 0)', `${m.minGapPx} px`);
        check(m.topGapPx <= 20, '1920px: first card of each column starts at the container top (<= 20 px)', `${m.topGapPx} px`);
        check(m.scrollHeight <= 2160, '1920x1080: scrollHeight <= 2160', `${m.scrollHeight} px`);
        const h = m.brainAccessHeight;
        check(h <= 336, '1920px: #brain-access <= ~320 px', `${h} px${h > 320 ? ' (above 320, within approx.)' : ''}`);
        await pollStable(page);
      }
      if (shots) {
        await page.screenshot({ path: out(`overview-masonry-${v.width}.png`), fullPage: true });
        if (v.width === 1920 || v.width === 390) {
          await page.waitForSelector('#shell-bell-n:not([hidden])', { timeout: 20000 });
          await page.click('#shell-bell');
          await page.waitForSelector('#alerts-modal[open]', { timeout: 5000 });
          await page.waitForTimeout(300);
          await page.screenshot({ path: out(`overview-alerts-modal-${v.width}.png`) });
          await page.keyboard.press('Escape');
        }
      }
    }
  }
} finally {
  await browser.close();
}
process.exit(failed ? 1 : 0);
