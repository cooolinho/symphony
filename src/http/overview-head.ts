/**
 * Title block of the overview: subtitle with teams, free-slot queue and last poll, and the status chips (tracker,
 * workflow, watchdog, write clashes, dispatch pause, repositories); the subtitle ends with the total duration forecast. Like overview-teams.ts it is inlined into the page (HEAD_CSS/HEAD_JS after BASE_JS and
 * ALERTS_JS) and unit-testable in a vm; all top-level names start with `head`/`HEAD_`.
 */
export const HEAD_CSS = `
  .ov-head { align-items: flex-end; }
  .ov-title { display: grid; gap: 6px; min-width: 0; }
  .ov-title h1 { margin: 0; }
  .ov-title .page-sub { margin: 0; font-size: 13px; color: var(--fg-2, var(--text-2)); }
  #ov-subtitle.is-stale { color: var(--amber); }
  .ov-side { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .ov-chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .ov-repo { display: inline-flex; max-width: 100%; min-width: 0; text-decoration: none; color: inherit; border-radius: 999px; }
  .ov-repo .ui-chip { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
  .ov-repo:hover .ui-chip, .ov-repo:focus-visible .ui-chip { border-color: var(--cyan-line); color: var(--cyan); }
`;

export const HEAD_JS = `
  // Teams playing (running issues) and issues waiting for a free slot (queue status "next").
  function headCounts(state) {
    state = state || {};
    return {
      playing: (state.issues || []).filter((r) => r.running).length,
      waiting: (state.queue || []).filter((q) => q.status === 'next').length,
    };
  }

  // The total duration forecast (docs/usage.md#duration-forecast-dauer-prognose): "Alles Offene fertig ca. 16:45 (ohne 2 pausierte Issues)";
  // '' without the field or without open issues.
  function headForecast(state, now) {
    const f = state && state.duration_forecast;
    if (!f) return '';
    const without = f.without || {};
    const paused = (without.paused || 0) + (without.model_hold || 0) + (without.dispatch_paused || 0);
    let other = 0;
    for (const [reason, count] of Object.entries(without)) if (!['paused', 'model_hold', 'dispatch_paused'].includes(reason)) other += count || 0;
    const overdue = f.overdue || 0;
    if (!f.issues && !paused && !other && !overdue) return '';
    const eta = f.eta ? Date.parse(f.eta) : NaN;
    const head = !Number.isNaN(eta) && eta > now ? 'Alles Offene fertig ca. ' + fmtEtaClock(f.eta, now) : 'Alles Offene: keine Prognose';
    const notes = [];
    if (paused) notes.push(paused === 1 ? 'ohne 1 pausiertes Issue' : 'ohne ' + paused + ' pausierte Issues');
    if (other) notes.push(other + ' ohne Prognose');
    if (overdue) notes.push(overdue + ' länger als üblich');
    return head + (notes.length ? ' (' + notes.join(', ') + ')' : '');
  }

  function headSubtitle(state, now) {
    const n = headCounts(state);
    const tick = state && state.health && state.health.last_tick_at ? Date.parse(state.health.last_tick_at) : NaN;
    return [
      n.playing === 1 ? '1 Team spielt' : n.playing + ' Teams spielen',
      n.waiting === 1 ? '1 wartet auf einen Slot' : n.waiting + ' warten auf einen Slot',
      Number.isNaN(tick) ? 'noch kein Poll' : 'letzter Poll vor ' + Math.max(0, Math.round((now - tick) / 1000)) + ' s',
      headForecast(state, now),
    ].filter(Boolean).join(' · ');
  }

  function headStamp(iso) {
    return iso ? new Date(iso).toLocaleDateString([], { month: '2-digit', day: '2-digit' }) + ' ' + fmtClock(iso) : '—';
  }

  // One link chip per repository (up to four), else one summary chip; neutral "alle Repositories" without a list.
  function headRepoChips(list) {
    if (Array.isArray(list) && list.length > 4) {
      const c = chip(list.length + ' Repositories');
      c.title = list.join(', ');
      return [c];
    }
    if (Array.isArray(list) && list.length) {
      return list.map((name) => {
        const a = el('a', null, 'ov-repo');
        a.href = 'https://github.com/' + name;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.title = String(name);
        a.append(chip(String(name)));
        return a;
      });
    }
    return [chip('alle Repositories')];
  }

  // The dispatch pause (account-wide session limit): an amber chip, the reason in the title; role=status for screen readers.
  function headGateChip(gate) {
    const c = chip('Dispatch pausiert', { tone: 'amber', dot: true });
    c.setAttribute('role', 'status');
    c.title = 'bis ' + headStamp(gate.until) + ' · Session-Limit (' + gate.window + ') · ausgelöst von ' + gate.issue_identifier;
    return c;
  }

  function headChips(state) {
    const h = (state && state.health) || {};
    const out = [];
    const tracker = h.last_tracker_error ? chip('Tracker Fehler', { tone: 'red', dot: true }) : chip('Tracker ok', { tone: 'green', dot: true });
    tracker.title = h.last_tracker_error ? String(h.last_tracker_error.message || '') : '';
    const workflow = h.workflow_error ? chip('Workflow ungültig', { tone: 'red', dot: true }) : chip('Workflow gültig', { tone: 'green', dot: true });
    workflow.title = h.workflow_error ? String(h.workflow_error.message || '') : h.workflow_version === undefined ? '' : 'v' + h.workflow_version;
    out.push(tracker, workflow);
    // The Blocked watchdog (docs/watchdog.md): only when it is set up and ever wrote a heartbeat.
    const wd = h.watchdog;
    if (wd) {
      const watchdog = wd.running ? chip('Watchdog läuft', { tone: 'green', dot: true }) : chip('Watchdog gestoppt', { tone: 'red', dot: true });
      watchdog.title = wd.running
        ? 'Modus ' + (wd.mode || '?') + (wd.last_tick_at ? ' · letzter Durchlauf ' + wd.last_tick_at : '')
        : wd.stopped_at ? 'beendet ' + wd.stopped_at : 'letztes Lebenszeichen ' + (wd.updated_at || 'unbekannt');
      out.push(watchdog);
    }
    const clashes = alertClashes(state).length;
    if (clashes > 0) out.push(chip(clashes + (clashes === 1 ? ' Write-Clash' : ' Write-Clashes'), { tone: 'amber', dot: true }));
    if (h.dispatch_gate) out.push(headGateChip(h.dispatch_gate));
    out.push(...headRepoChips(h.repositories));
    return out;
  }

  // Fills #ov-subtitle and #ov-chips; offline shows a notice and no chips. A poll older than three intervals is stale.
  function renderHead(state, now, online) {
    const sub = document.getElementById('ov-subtitle');
    const chips = document.getElementById('ov-chips');
    const text = (t) => { if (sub.textContent !== t) sub.textContent = t; };
    if (!online || !state) {
      text('Orchestrator nicht erreichbar');
      sub.classList.remove('is-stale');
      chips.replaceChildren();
      return;
    }
    text(headSubtitle(state, now));
    const h = state.health || {};
    const tick = h.last_tick_at ? Date.parse(h.last_tick_at) : NaN;
    sub.classList.toggle('is-stale', !Number.isNaN(tick) && now - tick > Math.max(3 * (h.poll_interval_ms || 0), 30000));
    patchChildren(chips, headChips(state));
  }
`;
