import { SCALES, rgba } from './ui/palette.ts';

/**
 * Alerts of the overview: one list for everything that needs a look. alerts(state, budget, brain) is a
 * pure function over the /api/v1/state snapshot, the /api/v1/budget report and the brain data (open clashes, candidates); renderAlerts() fills
 * the bell badge and the cards of the alerts modal (both live in the shell, see layout.ts) from its result. alertBadge() derives count, tone and
 * aria-label of the bell. All run in the page script after BASE_JS (they use el(), pad2(), uiOwn() and UI_ROLE_NAMES).
 *
 * Kinds: clash (state.brain_clashes, optional, open ones only), attention, needs_human, model_hold, brain_clash, brain_backlog (the last two from /api/v1/brain/*, see loadBrainAlerts). Each card is
 * a link; red cards (clash, attention) and amber cards (the rest) differ in border and label colour.
 *
 * budgetForecast(budget, gate, now) gives the per-window hint of the budget card (amber forecast, red limit). Limit forecasts are no
 * alerts since E7-1: the budget argument of alerts() is unused.
 *
 * Time of an entry: attention problems use their own timestamp, else health.last_tick_at; needs-human uses the
 * issue's updated_at, else state.board_fetched_at; model holds use `since`. Entries without a time come last.
 */
export const ALERTS_CSS = `
  .alerts-empty[hidden] { display: none; }
  .alerts-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  .alert { display: grid; gap: 4px; padding: 12px 14px; color: inherit; text-decoration: none; border: 1px solid ${rgba(SCALES.amber[400], 0.35)}; }
  .alert:hover { background: rgba(255, 255, 255, .06); text-decoration: none; }
  .alert:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .alert-red { border-color: ${rgba(SCALES.red[400], 0.4)}; }
  .alert-red .alert-kind { color: ${SCALES.red[300]}; }
  .alert-amber { border-color: ${rgba(SCALES.amber[400], 0.35)}; }
  .alert-amber .alert-kind { color: ${SCALES.amber[300]}; }
  .alert-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .alert-time { font: 12px var(--mono); color: var(--fg-3, var(--muted)); white-space: nowrap; }
  .alert-title { font-weight: 500; color: var(--fg, var(--text)); overflow-wrap: anywhere; }
  .alert-text { font-size: 13px; color: var(--fg-2, var(--text-2)); overflow-wrap: anywhere; }
  .alerts-empty { display: flex; gap: 8px; align-items: center; padding: 12px 14px; font-size: 13px; color: var(--fg-2, var(--text-2)); }
`;

export const ALERTS_JS = `
  const ALERT_KIND = { clash: 'Write-Clash', brain_clash: 'Write-Clash', brain_backlog: 'Kandidaten-Rückstau', needs_human: 'needs-human', model_hold: 'Model-Hold', attention: 'Fehler' };
  const ALERT_TONE = { clash: 'red', brain_clash: 'red', brain_backlog: 'amber', attention: 'red', needs_human: 'amber', model_hold: 'amber' };
  const BRAIN_BACKLOG_THRESHOLD = 25;
  const BUDGET_TITLE = { five_hour: '5-h-Limit in Sicht', seven_day: '7-Tage-Limit in Sicht' };
  const BUDGET_WINDOW_NAME = { five_hour: '5-h-Fenster', seven_day: '7-Tage-Fenster' };

  // HH:MM in local time.
  function alertClock(iso) {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '--:--' : pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  const BUDGET_REACHED_TITLE = { five_hour: '5-h-Limit erreicht', seven_day: '7-Tage-Limit erreicht' };

  // Active dispatch pause (until, ISO) of a window from health.dispatch_gate, else null.
  function alertBudgetPause(gate, key, now) {
    if (!gate || typeof gate !== 'object' || gate.window !== key) return null;
    const until = Date.parse(gate.until || '');
    return Number.isFinite(until) && until > now ? gate.until : null;
  }
  // Used share of a window in percent, null when unknown.
  function alertBudgetPercent(w) {
    if (!w || w.percent_source === 'none') return null;
    if (typeof w.percent === 'number' && Number.isFinite(w.percent)) return w.percent;
    const limit = w.forecast && w.forecast.limit_tokens;
    return typeof limit === 'number' && limit > 0 && typeof w.used_tokens === 'number' ? (w.used_tokens / limit) * 100 : null;
  }

  // Amber forecast of a window ({ title, text }): the source of the hint on the budget card; null without alert and eta.
  function budgetForecastAmber(w, key) {
    if (!w || w.alert !== true || !w.forecast || !w.forecast.eta) return null;
    return {
      title: BUDGET_TITLE[key],
      text: w.percent_source === 'sdk' && typeof w.percent === 'number'
        ? BUDGET_WINDOW_NAME[key] + ' bei ' + Math.round(w.percent) + ' % · Limit ca. ' + alertClock(w.forecast.eta) + (w.resets_at ? ' · Reset ' + alertClock(w.resets_at) : '')
        : 'Beim aktuellen Verbrauch ist das Limit gegen ' + alertClock(w.forecast.eta) + ' erreicht' + (w.resets_at ? ', Reset um ' + alertClock(w.resets_at) + '.' : '.'),
    };
  }
  // Red hint of a window ({ title, text }): limit reached (100 %) or dispatch paused for it; null otherwise.
  function budgetForecastRed(w, key, gate, now) {
    const until = alertBudgetPause(gate, key, now);
    const pct = alertBudgetPercent(w);
    if (!until && !(pct !== null && pct >= 100)) return null;
    return {
      title: BUDGET_REACHED_TITLE[key],
      text: until ? 'Dispatch pausiert bis ' + alertClock(until) : w && w.resets_at ? 'Reset ' + alertClock(w.resets_at) : 'Reset unbekannt',
    };
  }
  // Hint per window: { five_hour, seven_day }, each null or { level: 'amber'|'red', title, text }. Red beats amber.
  function budgetForecast(budget, gate, now) {
    const t = now === undefined ? Date.now() : now;
    const out = {};
    for (const key of ['five_hour', 'seven_day']) {
      const w = budget ? budget[key] : null;
      const red = budgetForecastRed(w, key, gate, t);
      const amber = red ? null : budgetForecastAmber(w, key);
      out[key] = red ? { level: 'red', ...red } : amber ? { level: 'amber', ...amber } : null;
    }
    return out;
  }

  // Relative German time: "gerade eben", "vor 5 min", "vor 2 h", "vor 3 d"; "—" without a valid time.
  function agoDe(iso, now) {
    const t = Date.parse(iso);
    if (!iso || Number.isNaN(t)) return '—';
    const s = ((now === undefined ? Date.now() : now) - t) / 1000;
    if (s < 60) return 'gerade eben';
    if (s < 3600) return 'vor ' + Math.floor(s / 60) + ' min';
    if (s < 86400) return 'vor ' + Math.floor(s / 3600) + ' h';
    return 'vor ' + Math.floor(s / 86400) + ' d';
  }

  // Open write clashes of the Brain (state.brain_clashes, optional: absent means none).
  function alertClashes(state) {
    const list = state && Array.isArray(state.brain_clashes) ? state.brain_clashes : [];
    return list.filter((c) => c && c.status === 'open');
  }
  function alertWho(clash, i) {
    const role = clash.roles && clash.roles[i];
    const issue = clash.issues && clash.issues[i];
    const name = role ? uiOwn(UI_ROLE_NAMES, role) || String(role) : 'Agent';
    return issue ? name + ' (#' + String(issue).split('#').pop() + ')' : name;
  }
  function alertClashText(clash) {
    const at = (clash.at || []).map((t) => Date.parse(t));
    const min = at.length === 2 && at.every((t) => !Number.isNaN(t)) ? Math.max(0, Math.round((at[1] - at[0]) / 60000)) : 0;
    return alertWho(clash, 1) + ' wollte ' + min + ' min nach ' + alertWho(clash, 0) + ' schreiben – abgewiesen, Hash passt nicht. Beide Fassungen prüfen.';
  }

  function alerts(state, budget, brain) {
    state = state || {};
    const h = state.health || {};
    const out = [];
    const tick = h.last_tick_at || null;
    for (const c of alertClashes(state)) out.push({ kind: 'clash', at: (c.at && c.at[1]) || null, title: c.path, text: alertClashText(c), href: '/brain' });
    const attention = (title, text, at) => out.push({ kind: 'attention', at: at || tick, title, text: String(text), href: '/stats' });
    if (h.workflow_error) attention('WORKFLOW.md', h.workflow_error.message);
    for (const e of h.dispatch_errors || []) if (!h.workflow_error || !e.startsWith('WORKFLOW.md')) attention('Dispatch', e);
    if (h.last_tracker_error) attention('Tracker', h.last_tracker_error.message, h.last_tracker_error.at);
    if (h.pricing_error) attention('model-costs.yml', h.pricing_error);
    const limits = state.limits || {};
    if (limits.reservation_problem) attention('Agent-Slots', limits.reservation_problem);
    for (const p of limits.slot_problems || []) attention('Agent-Slots', p);

    const seen = new Set();
    for (const row of [...(state.issues || []), ...(state.blocked || [])]) {
      const labels = (row.labels || []).map((l) => String(l).trim().toLowerCase());
      if (!labels.includes('needs-human') || seen.has(row.issue_identifier)) continue;
      seen.add(row.issue_identifier);
      out.push({
        kind: 'needs_human',
        at: row.updated_at || state.board_fetched_at || null,
        title: row.issue_identifier + (row.title ? ' · ' + row.title : ''),
        text: row.review_rounds > 0 ? 'Nach ' + row.review_rounds + (row.review_rounds === 1 ? ' Review-Runde' : ' Review-Runden') + ' an dich übergeben.' : 'An dich übergeben.',
        href: '/issue?id=' + encodeURIComponent(row.issue_identifier),
      });
    }

    for (const hold of state.model_holds || []) {
      const operator = hold.source === 'operator';
      out.push({
        kind: 'model_hold',
        at: hold.since || null,
        title: 'Modell ' + hold.model,
        text: hold.model + ' pausiert · ' + (operator ? 'vom Operator angehalten' : 'Limit bis ' + alertClock(hold.until)),
        href: hold.issue_identifier ? '/issue?id=' + encodeURIComponent(hold.issue_identifier) : '/stats',
      });
    }

    // Brain: brain = { clashes: open clashes of /api/v1/brain/clashes, candidates: count of /api/v1/brain/vitals }; null without a brain.
    if (brain) {
      const run = (r) => (r === null || r === undefined ? '—' : r);
      for (const c of brain.clashes || []) {
        const runs = c.runs || [];
        out.push({
          kind: 'brain_clash',
          at: (c.at || [])[1] || null,
          title: c.path,
          text: 'Runs ' + run(runs[0]) + ' / ' + run(runs[1]) + ' · ' + (c.reason || ''),
          href: '/brain#clashes',
        });
      }
      if (Number.isFinite(brain.candidates) && brain.candidates >= BRAIN_BACKLOG_THRESHOLD) {
        out.push({ kind: 'brain_backlog', at: null, title: brain.candidates + ' Kandidaten warten auf Review', text: 'Rückstau ab ' + BRAIN_BACKLOG_THRESHOLD + ' Kandidaten.', href: '/brain#candidates' });
      }
    }

    // Newest first; entries without a valid time last; Array.sort is stable.
    const time = (a) => { const t = Date.parse(a.at); return Number.isNaN(t) ? -Infinity : t; };
    return out.sort((a, b) => (time(a) === time(b) ? 0 : time(a) < time(b) ? 1 : -1));
  }

  function alertItem(a) {
    const li = el('li');
    const card = el('a', null, 'gi alert alert-' + ALERT_TONE[a.kind] + ' kind-' + a.kind);
    card.href = a.href;
    const head = el('div', null, 'alert-head');
    head.append(el('span', ALERT_KIND[a.kind], 'lbl alert-kind'), el('span', agoDe(a.at), 'alert-time mono'));
    card.append(head, el('div', a.title, 'alert-title'), el('div', a.text, 'alert-text'));
    li.append(card);
    return li;
  }

  // Bell badge: { count, red, tone, label }; red counts the entries with a red tone, tone is null at 0.
  function alertBadge(list) {
    const count = list.length;
    const red = list.filter((a) => ALERT_TONE[a.kind] === 'red').length;
    const tone = count === 0 ? null : red > 0 ? 'red' : 'amber';
    const label = count === 0 ? 'Alerts: keine aktiven' : 'Alerts: ' + count + ' aktiv' + (red > 0 ? ', davon ' + red + ' Fehler' : '');
    return { count, red, tone, label };
  }

  // The shell elements the alerts are rendered into (bell, badge, modal parts).
  function alertsUi() {
    const get = (id) => document.getElementById(id);
    return { bell: get('shell-bell'), badge: get('shell-bell-n'), title: get('am-active-t'), list: get('am-list'), active: get('am-active'), empty: get('am-empty'), wait: get('am-wait') };
  }

  // Fills the bell badge and the modal; never opens the modal.
  function renderAlerts(list, ui) {
    const b = alertBadge(list);
    ui.wait.hidden = true;
    if (ui.badge.textContent !== String(b.count)) ui.badge.textContent = String(b.count);
    ui.badge.hidden = b.count === 0;
    ui.badge.className = 'n' + (b.tone ? ' ' + b.tone : '');
    ui.bell.setAttribute('aria-label', b.label);
    ui.title.textContent = 'Aktiv · ' + b.count;
    ui.active.hidden = b.count === 0;
    ui.empty.hidden = b.count > 0;
    patchChildren(ui.list, list.map(alertItem));
  }
`;
