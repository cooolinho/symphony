/**
 * Page shell shared by every dashboard page: the aurora background (blurred colour circles plus a dot grid), the
 * floating glass header (logo, LIVE badge, main navigation with icons, 5 h chip, alerts bell, version, clock, optional "Jetzt pollen"
 * button, poll progress strip) and optional breadcrumbs. page() builds the complete HTML document around a page's own
 * markup, CSS and script. pageHeader(), breadcrumbs(), twoColumns(), panel() and sectionLink() are pure markup builders.
 *
 * The aurora circles are plain filter-blurred elements (no backdrop-filter); the header is the only glass element the
 * shell adds (.g) and the shell never nests a .g in a .g, so a page stays within four stacked blur layers. The clock is
 * set on the client (one-second timer), LIVE by setLive(); the 5 h chip shows the budget of GET /api/v1/budget (loaded on
 * every page, refreshed every 30 s; onBudget() hands the report to the page script; setBudgetGate() hands the dispatch
 * pause of a polled state to the chip). The alerts bell and its native <dialog id="alerts-modal"> are part of every page; the
 * shell script opens and closes the modal (focus returns to the bell), renderAlerts() fills badge and list: the overview feeds it from its own 2 s poll (data-alerts="page"), on every other page the shell cycle (budget, state, brain every 30 s, paused in a hidden tab) does (data-alerts="shell"). A bell with class unseen rings (CSS, not with prefers-reduced-motion); opening the modal clears it and calls shellHooks.alertsOpened.
 */

import { BASE_JS } from '../styles.ts';
import { SYMPHONY_VERSION } from '../../version.ts';
import type { BoardLink } from '../../tracker/types.ts';
import { isHttpsUrl } from '../../util/text.ts';
import { iconSvg } from '../icons.ts';
import { ALERTS_CSS, ALERTS_JS } from '../alerts.ts';
import { TOKENS_CSS } from './tokens.ts';

export type NavKey = 'overview' | 'changes' | 'tasks' | 'brain' | 'stats';

const LOGO_ICON = iconSvg('logo', 20).replace('stroke="currentColor"', 'stroke="#fff"');
const REFRESH_ICON = iconSvg('refresh', 16);
const BELL_ICON = iconSvg('bell', 18);
const NAV_ICON_NAMES: Record<NavKey, string> = { overview: 'home', changes: 'changes', tasks: 'tasks', brain: 'brain', stats: 'stats' };
const navIcon = (key: NavKey): string => iconSvg(NAV_ICON_NAMES[key], 16);

/** Main navigation; Changes, Tasks and Brain link to routes that are served later (E1-4). */
export const NAV_ITEMS: ReadonlyArray<{ key: NavKey; label: string; href: string; icon: string }> = [
  { key: 'overview', label: 'Übersicht', href: '/', icon: navIcon('overview') },
  { key: 'changes', label: 'Changes', href: '/changes', icon: navIcon('changes') },
  { key: 'tasks', label: 'Tasks', href: '/tasks', icon: navIcon('tasks') },
  { key: 'brain', label: 'Brain', href: '/brain', icon: navIcon('brain') },
  { key: 'stats', label: 'Statistik', href: '/stats', icon: navIcon('stats') },
];

export interface AuroraCircle {
  /** #rrggbb */
  color: string;
  /** Diameter in px, 480–660. */
  size: number;
  /** Horizontal anchor: 'left' or 'right' plus a length in px or %, e.g. 'left -160px', 'right 6%'. */
  x: string;
  /** Distance from the top in px. */
  y: number;
  /** 0.16–0.32 */
  opacity: number;
  /** Blur radius in px, 90–110 (default 110). */
  blur?: number;
}

export type AuroraPage = 'overview' | 'team' | 'changes' | 'tasks' | 'brain' | 'stats';

const c = (color: string, size: number, x: string, y: number, opacity: number, blur = 110): AuroraCircle => ({ color, size, x, y, opacity, blur });

/** Aurora circles per page (mockup values). */
export const AURORA: Record<AuroraPage, ReadonlyArray<AuroraCircle>> = {
  overview: [c('#0d9488', 620, 'left -160px', -200, 0.32, 90), c('#6d28d9', 560, 'right -120px', -120, 0.3, 100),
    c('#1d4ed8', 520, 'left 30%', 640, 0.22), c('#be185d', 480, 'right 6%', 1180, 0.18)],
  team: [c('#059669', 640, 'left 18%', -260, 0.3), c('#6d28d9', 560, 'right -140px', 120, 0.28),
    c('#0e7490', 520, 'left -160px', 900, 0.26), c('#be185d', 480, 'right 10%', 1400, 0.16)],
  changes: [c('#0d9488', 600, 'right -120px', -200, 0.28, 100), c('#7c3aed', 560, 'left -180px', 260, 0.26),
    c('#1d4ed8', 500, 'right 20%', 1000, 0.2)],
  tasks: [c('#0d9488', 620, 'left -160px', -220, 0.3, 100), c('#6d28d9', 520, 'right -100px', 300, 0.28),
    c('#b45309', 480, 'left 40%', 760, 0.16)],
  brain: [c('#7c3aed', 660, 'right -180px', -240, 0.32), c('#0d9488', 540, 'left -160px', 200, 0.26),
    c('#be185d', 480, 'left 45%', 900, 0.18)],
  stats: [c('#1d4ed8', 620, 'left 25%', -280, 0.28), c('#0d9488', 520, 'right -120px', 420, 0.24),
    c('#7c3aed', 480, 'left -140px', 640, 0.22)],
};

/** Validates the circles and renders them as blurred <i> elements. Throws a RangeError for values outside the mockup ranges. */
export function auroraHtml(circles: ReadonlyArray<AuroraCircle>): string {
  if (!Array.isArray(circles) || circles.length < 3 || circles.length > 4) throw new RangeError('aurora needs 3 to 4 circles');
  return circles.map((circle) => {
    const blur = circle.blur ?? 110;
    if (!/^#[0-9a-fA-F]{6}$/.test(circle.color)) throw new RangeError(`aurora color: ${circle.color}`);
    if (!(circle.size >= 480 && circle.size <= 660)) throw new RangeError(`aurora size: ${circle.size}`);
    if (!(circle.opacity >= 0.16 && circle.opacity <= 0.32)) throw new RangeError(`aurora opacity: ${circle.opacity}`);
    if (!(blur >= 90 && blur <= 110)) throw new RangeError(`aurora blur: ${blur}`);
    if (!Number.isFinite(circle.y)) throw new RangeError(`aurora y: ${circle.y}`);
    const m = /^(left|right) (-?\d+(?:\.\d+)?(?:px|%))$/.exec(circle.x);
    if (!m) throw new RangeError(`aurora x: ${circle.x}`);
    return `<i style="width:${circle.size}px;height:${circle.size}px;${m[1]}:${m[2]};top:${circle.y}px;background:${circle.color};opacity:${circle.opacity};filter:blur(${blur}px)"></i>`;
  }).join('');
}

export interface Crumb {
  label: string;
  /** Link target; the last crumb (the current page) has none. */
  href?: string;
}

export interface PageOptions {
  /** Document title (escaped). */
  title: string;
  /** Active main navigation entry, null on pages outside the navigation (e.g. the issue detail view). */
  nav: NavKey | null;
  /** Entry highlighted as a pill without aria-current; only used when nav is null (the team view highlights Übersicht). */
  navHighlight?: NavKey;
  /** Aurora circles (3 to 4), see AURORA for the per-page presets. */
  aurora: ReadonlyArray<AuroraCircle>;
  /** Shows the "Jetzt pollen" button in the header. */
  pollNow?: boolean;
  /** Breadcrumbs, rendered only when set. */
  crumbs?: ReadonlyArray<Crumb>;
  /** Content of <main id="main">. */
  body: string;
  /** Markup after </main> (overlays such as drawers). */
  after?: string;
  /** The page script; runs after BASE_JS and LAYOUT_JS inside the same function scope (they stay out of the global scope). */
  scripts: string;
  /** Who feeds the bell: 'shell' (default; the shell cycle polls state and brain every 30 s) or 'page' (the overview, from its own 2-s poll). */
  alertsSource?: 'shell' | 'page';
  /** Page CSS, appended to the tokens and the shell CSS. */
  styles?: string;
}

export const LAYOUT_CSS = `
  .shell-root { position: relative; min-height: 100vh; overflow: hidden; background: var(--bg); color: var(--fg); font-size: 14px; line-height: 1.5; }

  /* clip (unlike hidden) does not make the root a scroll container, so position: sticky inside keeps working. */
  @supports (overflow: clip) { .shell-root { overflow: clip; } }

  /* Aurora: blurred colour circles behind the page, a dot grid on top. Only .g blurs. */
  .aurora { position: absolute; inset: 0; z-index: 0; pointer-events: none; }
  .aurora > i { position: absolute; display: block; border-radius: 50%; }
  .aurora::after { content: ""; position: absolute; inset: 0; background-image: radial-gradient(rgba(255, 255, 255, .08) 1px, transparent 1.5px);
    background-size: 22px 22px; }

  .shell-wrap { position: relative; z-index: 1; padding: 16px var(--edge) 48px;
    display: flex; flex-direction: column; gap: 18px; }
  .shell-main { max-width: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 18px; min-width: 0; }

  /* Floating glass header */
  .shell-head { position: relative; display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px; padding: 8px 10px 8px 14px; border-radius: 22px; }
  .brand { display: inline-flex; align-items: center; gap: 10px; min-height: 44px; flex: none; color: var(--fg-strong); }
  .brand:hover { text-decoration: none; color: var(--fg-strong); }
  .brand-mark { width: 36px; height: 36px; border-radius: 12px; display: grid; place-items: center; flex: none; color: #fff;
    background: linear-gradient(140deg, #14b8a6, #7c3aed); }
  .brand-name { font: 600 17px var(--sans); letter-spacing: -.01em; }
  .sh-chip { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 12px; white-space: nowrap;
    border: 1px solid rgba(255, 255, 255, .12); background: rgba(255, 255, 255, .05); color: var(--fg-chip); }
  .shell-live.tone-green { color: #6ee7b7; border-color: rgba(52, 211, 153, .4); background: rgba(52, 211, 153, .1); }
  .shell-live.tone-green .dot { background: var(--green); }
  .shell-live.tone-gray { color: var(--gray); }
  .shell-live.tone-gray .dot { background: var(--gray); }
  .shell-nav { flex: 1 1 520px; display: flex; justify-content: center; min-width: 0; }
  .shell-well { display: flex; gap: 4px; padding: 4px; border-radius: 999px; background: rgba(0, 0, 0, .28); border: 1px solid rgba(255, 255, 255, .08);
    overflow-x: auto; max-width: 100%; overscroll-behavior-x: contain; scrollbar-width: none; }
  .nv { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; padding: 0 16px; border-radius: 999px; flex: none;
    color: var(--fg-2); font: 500 14px var(--sans); white-space: nowrap; transition: opacity .2s var(--ease); }
  .nv svg { flex: none; }
  .nv:hover { color: var(--fg-strong); background: rgba(255, 255, 255, .06); text-decoration: none; }
  .nv[aria-current="page"], .nv.on { background: rgba(255, 255, 255, .92); color: #0b1220; font-weight: 600; }
  .nv[aria-current="page"]:hover, .nv.on:hover { color: #0b1220; background: #fff; }
  .shell-meta { display: flex; align-items: center; gap: 8px; flex: none; margin-left: auto; }
  .shell-budget { color: var(--fg-chip); }
  .shell-board { color: var(--fg-chip); }
  a.shell-budget:hover, a.shell-board:hover { text-decoration: none; border-color: rgba(255, 255, 255, .24); }
  .budget-pct.tone-amber { color: var(--amber); }
  .budget-pct.tone-red { color: var(--red); }
  .shell-clock { font: 15px var(--mono); font-variant-numeric: tabular-nums; color: var(--fg); padding: 0 6px; min-width: 8ch; text-align: right; }
  .shell-poll { width: 44px; height: 44px; padding: 0; justify-content: center; border-radius: 999px; }
  .shell-poll.is-busy svg { animation: spin .8s linear infinite; }
  .progress { position: absolute; left: 20px; right: 20px; bottom: -1px; height: 1px; overflow: hidden; pointer-events: none; }
  .progress::after { content: ""; position: absolute; top: 0; bottom: 0; left: 0; width: 30%; transform: translateX(-100%); opacity: 0;
    background: linear-gradient(90deg, transparent, var(--green), transparent); }
  .progress.tick::after { animation: sweep .9s var(--ease); }
  @keyframes sweep { 0% { transform: translateX(-100%); opacity: 0; } 20% { opacity: .9; } 100% { transform: translateX(333%); opacity: 0; } }

  /* Page title block */
  .page-title { display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 12px; padding: 6px 4px 0; }
  .page-title h1 { margin: 0; font-size: 34px; font-weight: 600; letter-spacing: -.02em; line-height: 1.15; }
  .page-sub { margin: 4px 0 0; font-size: 15px; color: var(--fg-2); }
  .page-title-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }

  /* Breadcrumbs */
  .crumbs { padding: 0 4px; font-size: 13.5px; color: var(--fg-3); }
  .crumbs ol { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; margin: 0; padding: 0; list-style: none; }
  .crumbs li { display: inline-flex; align-items: center; gap: 8px; min-width: 0; overflow-wrap: anywhere; }
  .crumbs li + li::before { content: "›"; }
  .crumbs a { display: inline-flex; align-items: center; min-height: 44px; color: inherit; }
  .crumb-current { color: var(--fg-chip); }

  /* Two-column grid and panels */
  .cols { display: flex; flex-wrap: wrap; gap: 18px; align-items: flex-start; }
  .col-main { flex: 999 1 640px; min-width: 0; display: flex; flex-direction: column; gap: 18px; }
  .col-side { flex: 1 1 420px; min-width: 0; display: flex; flex-direction: column; gap: 18px; }
  .shell-panel { padding: 18px; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .panel-head h2 { margin: 0; }
  .panel-link { font-size: 13px; }

  .sr-only, .sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); border: 0; }

  /* Alerts bell with badge (red with a red alert, else amber) and the native alerts modal */
  .bell { position: relative; width: 44px; height: 44px; padding: 0; display: grid; place-items: center; border-radius: 999px; cursor: pointer; flex: none;
    color: var(--fg-chip, var(--fg)); background: rgba(255, 255, 255, .05); border: 1px solid rgba(255, 255, 255, .12); }
  .bell:hover { border-color: rgba(255, 255, 255, .24); color: var(--fg-strong); }
  .bell:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .bell svg { width: 18px; height: 18px; }
  .bell .n { position: absolute; top: -3px; right: -3px; min-width: 19px; height: 19px; padding: 0 5px; border-radius: 999px; display: grid; place-items: center;
    font: 600 10.5px var(--mono); color: #fff; background: #dc2626; border: 2px solid var(--bg); }
  .bell .n.red { background: #dc2626; }
  .bell .n.amber { background: #d97706; }
  .bell .n[hidden] { display: none; }
  .bell.unseen svg { animation: bell-ring 2.4s ease-in-out infinite; transform-origin: 50% 10%; }
  @keyframes bell-ring { 0%, 55%, 100% { transform: rotate(0); } 60% { transform: rotate(14deg); } 66% { transform: rotate(-12deg); } 72% { transform: rotate(9deg); } 78% { transform: rotate(-6deg); } 84% { transform: rotate(3deg); } }
  @media (prefers-reduced-motion: reduce) { .bell.unseen svg { animation: none; } }
  dialog.alerts-modal { width: min(560px, calc(100vw - 24px)); max-width: calc(100vw - 24px); max-height: min(80vh, 720px); padding: 0; color: var(--fg); background: #0f1729;
    border: 1px solid rgba(255, 255, 255, .14); border-radius: 20px; box-shadow: 0 30px 80px -20px rgba(0, 0, 0, .9); }
  dialog.alerts-modal[open] { display: flex; flex-direction: column; }
  dialog.alerts-modal::backdrop { background: rgba(3, 6, 14, .72); }
  .am-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 18px 8px; flex: none; }
  .am-head h2 { margin: 0; font-size: 17px; font-weight: 600; }
  .am-close { min-height: 44px; font: 12px var(--mono); color: var(--fg); background: rgba(255, 255, 255, .06); border: 1px solid rgba(255, 255, 255, .14);
    border-radius: 999px; padding: 5px 14px; cursor: pointer; }
  .am-close:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .am-body { padding: 0 18px 18px; overflow-y: auto; min-height: 0; display: grid; gap: 14px; align-content: start; }
  .am-sec { display: grid; gap: 8px; }
  .am-sec[hidden] { display: none; }
  .am-note, .am-foot { margin: 0; font-size: 12px; color: var(--fg-3, var(--muted)); }

  @media (max-width: 640px) {
    .shell-head { gap: 6px 10px; }
    .shell-nav { order: 3; flex-basis: 100%; }
    .shell-version { display: none; }
  }
  @media (prefers-reduced-transparency: reduce) {
    .aurora { display: none; }
    dialog.alerts-modal { background: var(--solid); }
    dialog.alerts-modal::backdrop { background: rgba(3, 6, 14, .94); }
  }
`;

/** Shell client code: LIVE badge, 5 h chip, clock and the poll button. Runs in the page's script scope after BASE_JS. */
export const LAYOUT_JS = `
  // Pages set shellHooks.afterPoll to reload their data after "Jetzt pollen".
  const shellHooks = { afterPoll: null, alertsOpened: null };
  // LIVE badge: green with a pulsing dot after a fresh poll, gray OFFLINE after a failed one.
  function setLive(fresh) {
    const live = document.getElementById('shell-live');
    if (!live) return;
    live.className = 'sh-chip shell-live ' + (fresh ? 'tone-green' : 'tone-gray');
    const dot = document.getElementById('shell-live-dot');
    if (dot) dot.className = fresh ? 'dot live' : 'dot';
    const text = document.getElementById('shell-live-text');
    if (text) text.textContent = fresh ? 'LIVE' : 'OFFLINE';
  }
  (function clock() {
    const node = document.getElementById('shell-clock');
    if (!node) return;
    const tick = () => {
      const now = new Date().toISOString();
      node.textContent = fmtClock(now);
      node.setAttribute('datetime', now);
    };
    tick();
    setInterval(tick, 1000);
  })();
  (function pollButton() {
    const button = document.getElementById('shell-poll');
    if (!button) return;
    button.addEventListener('click', async () => {
      if (button.classList.contains('is-busy')) return;
      button.classList.add('is-busy');
      button.setAttribute('aria-busy', 'true');
      let message = 'Poll fehlgeschlagen';
      let ok = false;
      try {
        const res = await fetch('/api/v1/refresh', { method: 'POST' });
        const body = await res.json();
        ok = res.ok;
        if (ok) message = body && body.coalesced ? 'Poll bereits eingereiht' : 'Poll eingereiht';
      } catch {}
      button.classList.remove('is-busy');
      button.removeAttribute('aria-busy');
      button.classList.add(ok ? 'is-done' : 'is-failed');
      setTimeout(() => button.classList.remove('is-done', 'is-failed'), 1800);
      const announce = document.getElementById('announce');
      if (announce) announce.textContent = message;
      setTimeout(() => { if (shellHooks.afterPoll) shellHooks.afterPoll(); }, 500);
    });
  })();


  // Alerts bell: opens the native modal, Esc / backdrop click / close button close it, focus returns to the bell.
  (function alertsModal() {
    const bell = document.getElementById('shell-bell');
    const modal = document.getElementById('alerts-modal');
    const close = document.getElementById('am-close');
    if (!bell || !modal || !close) return;
    bell.addEventListener('click', () => {
      if (!modal.open) modal.showModal();
      bell.classList.remove('unseen');
      if (shellHooks.alertsOpened) shellHooks.alertsOpened();
    });
    close.addEventListener('click', () => modal.close());
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.close(); });
    modal.addEventListener('close', () => bell.focus());
  })();

  // 5 h chip and shell cycle: one GET /api/v1/budget on load and every 30 s, shared by the chip and the page script; pages other than the overview then also load state and brain data for the bell.
  /** Utilisation in percent: the window's percent (SDK value or calibrated, may exceed 100), else used / limit, null without either. */
  function budgetPercent(w) {
    if (w && typeof w.percent === 'number' && Number.isFinite(w.percent)) return w.percent;
    const limit = w && w.forecast && w.forecast.limit_tokens;
    return typeof limit === 'number' && limit > 0 && typeof w.used_tokens === 'number' ? (w.used_tokens / limit) * 100 : null;
  }
  /** HH:MM (24 h) of an ISO time, an em dash when it cannot be read. */
  function budgetHm(iso) {
    const t = Date.parse(iso || '');
    return Number.isFinite(t) ? new Date(t).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '—';
  }
  /** Short weekday and HH:MM ("Mo 09:00"). */
  function budgetDayHm(iso) {
    const t = Date.parse(iso || '');
    if (!Number.isFinite(t)) return '—';
    return new Date(t).toLocaleDateString('de-DE', { weekday: 'short' }).replace('.', '') + ' ' + budgetHm(iso);
  }
  /** Reset time of a window: weekday and HH:MM for the week, HH:MM for the 5 h window, "unbekannt" without a reset. */
  function budgetResetHm(w, key) {
    if (!w || !w.resets_at) return 'unbekannt';
    return key === 'seven_day' ? budgetDayHm(w.resets_at) : budgetHm(w.resets_at);
  }
  const budgetSdkSeen = { five_hour: false, seven_day: false };
  /** Text for a window without SDK value: a reset is known (or an SDK event was seen on this page) = "since the reset", else never. */
  function budgetNoEventText(w, key) {
    return w && (w.resets_at || budgetSdkSeen[key]) ? 'Noch kein Event seit dem Reset' : 'Noch kein Rate-Limit-Event';
  }
  /** Where the percentage comes from; null for an answer without percent_source (older server). */
  function budgetSourceText(w, key) {
    const source = w && w.percent_source;
    if (source === 'sdk') return 'laut SDK · Stand ' + budgetHm(w.sdk && w.sdk.event_at);
    if (source === 'calibrated') return 'geschätzt aus Tokens';
    if (source === 'none') return budgetNoEventText(w, key);
    return null;
  }
  /** until (ISO) of the active dispatch pause of this window, null when the gate is not set, ended or for another window. */
  function budgetPause(gate, key) {
    if (!gate || typeof gate !== 'object' || gate.window !== key) return null;
    const until = Date.parse(gate.until || '');
    return Number.isFinite(until) && until > Date.now() ? gate.until : null;
  }
  /** Compact token count: "1.2M", "640k", "950". */
  function budgetTokens(n) {
    if (!(typeof n === 'number' && Number.isFinite(n))) return '—';
    if (n >= 1e6 || Math.round(n / 1e3) >= 1000) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return Math.round(n / 1e3) + 'k';
    return String(Math.round(n));
  }
  let budgetReport = null;
  let budgetRaw = null;
  let budgetGate = null;
  /** 5 h chip: pct (null without a value), tone (red from 85 %, amber from 50 %, else null) and paused (until of a five_hour dispatch pause, only then set). */
  function budgetChip(report) {
    const w = report && report.five_hour;
    const paused = budgetPause(budgetGate, 'five_hour');
    if (paused) return { pct: Math.round(Math.max(100, budgetPercent(w) ?? 0)), tone: 'red', paused };
    const pct = w && w.percent_source === 'none' ? null : budgetPercent(w);
    if (pct === null) return { pct: null, tone: null };
    const rounded = Math.round(pct);
    return { pct: rounded, tone: rounded >= 85 ? 'red' : rounded >= 50 ? 'amber' : null };
  }
  /** Sets the dispatch gate (health.dispatch_gate of the state, null when there is none) and redraws the chip. */
  function setBudgetGate(gate) {
    budgetGate = gate || null;
    paintBudgetChip(budgetReport);
  }
  const budgetListeners = [];
  /** Registers fn(report | null, raw), called after every load (raw: the parsed answer without the shape check, null on failure); right away when a report is already there. */
  function onBudget(fn) {
    budgetListeners.push(fn);
    if (budgetReport || budgetRaw) fn(budgetReport, budgetRaw);
  }
  function paintBudgetChip(report) {
    const node = document.getElementById('shell-budget');
    if (!node) return;
    const chip = budgetChip(report);
    const w = report && report.five_hour;
    const reset = budgetResetHm(w, 'five_hour');
    const source = w && w.percent_source;
    let title = '5-h-Fenster' + (w ? ' · Reset ' + reset : '');
    if (chip.paused) title = '5-h-Fenster · Limit erreicht · pausiert bis ' + budgetHm(chip.paused);
    else if (source === 'sdk' && chip.pct !== null) title = '5-h-Fenster · ' + chip.pct + ' % laut SDK (Stand ' + budgetHm(w.sdk && w.sdk.event_at) + ') · Reset ' + reset;
    else if (source === 'calibrated' && chip.pct !== null) title = '5-h-Fenster · ' + chip.pct + ' % geschätzt aus Tokens · Reset ' + reset;
    else if (source === 'none') title = '5-h-Fenster · Auslastung unbekannt';
    node.setAttribute('title', title);
    if (chip.pct === null) { node.textContent = '5h —'; return; }
    const pct = document.createElement('span');
    pct.className = 'budget-pct' + (chip.tone ? ' tone-' + chip.tone : '');
    pct.textContent = chip.pct + ' %';
    node.replaceChildren('5h ', pct);
  }
  const isBudgetWindow = (w) => !!w && typeof w === 'object' && typeof w.used_tokens === 'number';
  let budgetSeq = 0;
  async function loadBudget() {
    const seq = ++budgetSeq;
    let report = null;
    let raw = null;
    try {
      const res = await fetch('/api/v1/budget', { cache: 'no-store' });
      const body = res.ok ? await res.json() : null;
      raw = body;
      if (body && isBudgetWindow(body.five_hour) && isBudgetWindow(body.seven_day)) report = body;
    } catch {}
    if (seq !== budgetSeq) return;
    budgetReport = report;
    budgetRaw = raw;
    if (report) for (const k of ['five_hour', 'seven_day']) if (report[k].sdk && typeof report[k].sdk === 'object') budgetSdkSeen[k] = true;
    paintBudgetChip(report);
    for (const fn of budgetListeners) {
      try { fn(report, raw); } catch {}
    }
  }

  // Bell of the pages other than the overview (data-alerts="shell"): the shell cycle fills it every 30 s from state and brain.
  const shellBellNode = document.getElementById('shell-bell');
  const shellAlertsOn = !!shellBellNode && shellBellNode.getAttribute('data-alerts') === 'shell' && typeof renderAlerts === 'function';
  let shellBusy = false;
  let shellMissed = false;
  /** State, then (brain enabled) the brain data, one request after the other; any failure keeps the last badge. */
  async function shellAlertsLoad() {
    try {
      const res = await fetch('/api/v1/state', { cache: 'no-store' });
      if (!res.ok) return;
      const state = await res.json();
      const brain = state.health && state.health.brain_enabled === true ? await alertsBrainLoad() : null;
      setBudgetGate(state.health ? state.health.dispatch_gate : null);
      renderAlerts(alerts(state, budgetRaw, brain), alertsUi(), { track: true });
    } catch {}
  }
  /** One shell cycle: budget, then the alerts data. Paused in a hidden tab (shellAlertsOn), then run on return. */
  async function shellCycle() {
    if (shellAlertsOn && document.hidden) { shellMissed = true; return; }
    shellMissed = false;
    await loadBudget();
    // A hanging budget request must not block later cycles: only the alerts part never overlaps itself.
    if (!shellAlertsOn || shellBusy) return;
    shellBusy = true;
    try {
      await shellAlertsLoad();
    } finally {
      shellBusy = false;
    }
  }
  if (shellAlertsOn) {
    document.addEventListener('visibilitychange', () => { if (!document.hidden && shellMissed) shellCycle(); });
    shellHooks.alertsOpened = () => alertsMarkSeen(alertsUi());
  }
  shellCycle();
  setInterval(shellCycle, 30000);
`;

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(text: string): string {
  return String(text).replace(/[&<>"']/g, (ch) => ESCAPES[ch] as string);
}

/** Placeholder in the shell header; the server swaps it for the board chip (or nothing) on every page request. */
export const BOARD_SLOT = '<!--shell-board-->';

/** The "Board" chip that opens the polled board in a new tab; empty without a known https URL. */
export function boardChip(board: BoardLink | null): string {
  if (board === null || !isHttpsUrl(board.url)) return '';
  const title = board.title.trim();
  const open = title === '' ? 'Board auf GitHub öffnen' : `${title} auf GitHub öffnen`;
  const label = title === '' ? `${open} (neuer Tab)` : `Board: ${open} (neuer Tab)`;
  return `<a class="sh-chip shell-board" id="shell-board" href="${escapeHtml(board.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(open)}" aria-label="${escapeHtml(label)}">Board<span aria-hidden="true"> ↗</span></a>`;
}

/** Fills the board slot of a page; the replacer is a function so `function navHtml(` in a title stays literal. */
export function fillBoardSlot(html: string, board: BoardLink | null): string {
  return html.replace(BOARD_SLOT, () => boardChip(board));
}

function navHtml(active: NavKey | null, highlight?: NavKey): string {
  const links = NAV_ITEMS.map((item) => {
    const current = item.key === active ? ' aria-current="page"' : '';
    const on = active === null && item.key === highlight;
    return `<a class="nv${on ? ' on' : ''}" href="${item.href}"${current}>${item.icon}${escapeHtml(item.label)}</a>`;
  });
  return `<nav class="shell-nav" aria-label="Hauptnavigation"><div class="shell-well">${links.join('')}</div></nav>`;
}

/** Breadcrumb trail; the last crumb is the current page: plain text, no link, no aria-current. */
export function breadcrumbs(crumbs: ReadonlyArray<Crumb>): string {
  const items = crumbs.map((crumb, i) => {
    const label = escapeHtml(crumb.label);
    if (i === crumbs.length - 1) return `<li><span class="crumb-current" id="crumb-current">${label}</span></li>`;
    return crumb.href ? `<li><a href="${escapeHtml(crumb.href)}">${label}</a></li>` : `<li><span>${label}</span></li>`;
  });
  return `<nav class="crumbs" aria-label="Brotkrumen"><ol>${items.join('')}</ol></nav>`;
}

/** Title block: h1, subtitle and a slot on the right for chips or controls (trusted HTML). */
export function pageHeader(o: { title: string; subtitle?: string; right?: string }): string {
  const sub = o.subtitle ? `<p class="page-sub">${escapeHtml(o.subtitle)}</p>` : '';
  const right = o.right ? `<div class="page-title-right">${o.right}</div>` : '';
  return `<div class="page-title"><div><h1>${escapeHtml(o.title)}</h1>${sub}</div>${right}</div>`;
}

/** Two-column grid: a wide main column and a side column of sideWidth px (default 420) that wraps below on narrow screens. */
export function twoColumns(main: string, side: string, opts: { sideWidth?: number } = {}): string {
  const width = opts.sideWidth ?? 420;
  if (!Number.isInteger(width) || width <= 0) throw new RangeError(`sideWidth: ${width}`);
  const style = width === 420 ? '' : ` style="flex: 1 1 ${width}px"`;
  return `<div class="cols"><div class="col-main">${main}</div><div class="col-side"${style}>${side}</div></div>`;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Glass panel with a labelled head; right is a link or counter (trusted HTML), children the content (trusted HTML). */
export function panel(o: { title: string; id?: string; right?: string; children: string; ariaLabel?: string }): string {
  const id = o.id ?? `panel-${slug(o.title)}`;
  const label = o.ariaLabel ? `aria-label="${escapeHtml(o.ariaLabel)}"` : `aria-labelledby="${escapeHtml(id)}"`;
  return `<section class="g shell-panel" ${label}><div class="panel-head"><h2 class="lbl" id="${escapeHtml(id)}">${escapeHtml(o.title)}</h2>${o.right ?? ''}</div>${o.children}</section>`;
}

/** Section link in the panel head: "Text →". */
export function sectionLink(label: string, href: string): string {
  return `<a class="panel-link" href="${escapeHtml(href)}">${escapeHtml(label)} →</a>`;
}

/** Builds the complete HTML document of a page inside the shared shell. */
export function page(opts: PageOptions): string {
  const aurora = auroraHtml(opts.aurora);
  const poll = opts.pollNow
    ? `\n    <button class="btn shell-poll" id="shell-poll" type="button" aria-label="Jetzt pollen" title="Jetzt pollen">${REFRESH_ICON}</button>`
    : '';
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark">
<title>${escapeHtml(opts.title)}</title>
<style>${TOKENS_CSS}${LAYOUT_CSS}${ALERTS_CSS}${opts.styles ?? ''}</style>
</head>
<body>
<div class="shell-root">
<div class="aurora" aria-hidden="true">${aurora}</div>
<div class="shell-wrap">
<header class="shell-head g">
  <a class="brand" href="/" aria-label="Symphony – Übersicht">
    <span class="brand-mark" aria-hidden="true">${LOGO_ICON}</span>
    <span class="brand-name">Symphony</span>
  </a>
  <span class="sh-chip shell-live tone-gray" id="shell-live"><span class="dot" id="shell-live-dot"></span><span id="shell-live-text">OFFLINE</span></span>
  ${navHtml(opts.nav, opts.navHighlight)}
  <div class="shell-meta">
    <a class="sh-chip mono shell-budget" href="/#budget" id="shell-budget" title="5-h-Fenster">5h —</a>
    ${BOARD_SLOT}
    <button type="button" class="bell" id="shell-bell" aria-haspopup="dialog" aria-controls="alerts-modal" data-alerts="${opts.alertsSource === 'page' ? 'page' : 'shell'}" aria-label="Alerts">${BELL_ICON}<span class="n" id="shell-bell-n" aria-hidden="true" hidden>0</span></button>
    <span class="sh-chip mono shell-version" id="shell-version" title="Symphony-Version">v${escapeHtml(SYMPHONY_VERSION)}</span>
    <time class="shell-clock mono" id="shell-clock" aria-label="Uhr" title="Uhr">--:--:--</time>${poll}
  </div>
  <div class="progress" id="progress" aria-hidden="true"></div>
</header>
${opts.crumbs ? breadcrumbs(opts.crumbs) + '\n' : ''}<p class="sr-only" id="announce" aria-live="polite"></p>
<main id="main" class="shell-main">${opts.body}</main>
</div>
${opts.after ?? ''}
<dialog class="alerts-modal" id="alerts-modal" aria-labelledby="am-title">
  <div class="am-head"><h2 id="am-title">Alerts</h2><button type="button" class="am-close" id="am-close" aria-label="Alerts schließen">Esc ✕</button></div>
  <div class="am-body">
    <p class="alerts-empty am-wait" id="am-wait">Noch keine Daten.</p>
    <section class="am-sec" id="am-active" aria-labelledby="am-active-t" hidden>
      <h3 class="lbl" id="am-active-t">Aktiv · 0</h3>
      <ul class="alerts-list" id="am-list"></ul>
    </section>
    <p class="alerts-empty" id="am-empty" hidden><span class="dot tone-green"></span>Alles ruhig. Kein aktiver Alert.</p>
    <section class="am-sec" id="am-done" aria-labelledby="am-done-t">
      <h3 class="lbl" id="am-done-t">Zuletzt erledigt</h3>
      <ul class="alerts-list" id="am-done-list" hidden></ul>
      <p class="am-note" id="am-done-empty">Noch nichts erledigt.</p>
    </section>
    <p class="am-foot">Limit-Prognosen stehen im Context-Budget, nicht hier.</p>
  </div>
</dialog>
</div>
<script>
(() => {
${BASE_JS}
${ALERTS_JS}
${LAYOUT_JS}
${opts.scripts}
})();
</script>
</body>
</html>
`;
}
