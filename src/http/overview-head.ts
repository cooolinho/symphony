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
  .ov-repos-btn { background: none; border: 0; padding: 0; font: inherit; color: inherit; cursor: pointer; }
  .ov-repos-btn:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .ov-rr-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .ov-rr { display: grid; grid-template-columns: 2.2em minmax(0, 1fr) auto; gap: 8px; align-items: center; min-height: 44px; }
  .ov-rr-rank, .ov-rr-n { font-family: var(--mono); font-size: 12px; color: var(--fg-3, var(--muted)); }
  .ov-rr-name { overflow-wrap: anywhere; color: inherit; }
  .ov-rr-name:hover, .ov-rr-name:focus-visible { color: var(--cyan); }
  .ov-repo:hover .ui-chip, .ov-repo:focus-visible .ui-chip { border-color: var(--cyan-line); color: var(--cyan); }
`;

/** Dialog "Repositories · N" of the overview (#681); reuses the classes of the alerts dialog. Rows are filled by renderRepoDialog. */
export const HEAD_DIALOG_HTML = `
<dialog class="alerts-modal ov-repos-modal" id="ov-repos-modal" aria-labelledby="ov-repos-title">
  <div class="am-head"><h2 id="ov-repos-title">Repositories</h2><button type="button" class="am-close" id="ov-repos-close" aria-label="Repositories schließen">Esc ✕</button></div>
  <div class="am-body">
    <ol class="ov-rr-list" id="ov-repos-list"></ol>
    <p class="am-foot"><span id="ov-repos-source"></span> · <a id="ov-repos-order" href="/tasks#task-repos">Reihenfolge ändern</a></p>
  </div>
</dialog>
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

  // One link chip per repository (up to four), else one button chip that opens the repository dialog; neutral "alle Repositories" without a list.
  function headRepoChips(list) {
    if (Array.isArray(list) && list.length > 4) {
      const b = el('button', null, 'ov-repo ov-repos-btn');
      b.type = 'button';
      b.id = 'ov-repos-btn';
      b.setAttribute('aria-haspopup', 'dialog');
      b.setAttribute('aria-controls', 'ov-repos-modal');
      b.setAttribute('aria-label', list.length + ' Repositories anzeigen');
      b.append(chip(list.length + ' Repositories'));
      b.addEventListener('click', headOpenRepos);
      return [b];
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

  let headLastState = null;

  // Rows of the dialog: repository_order by rank; without it the health list with open = null.
  function headRepoRows(state) {
    const order = state && state.repository_order;
    if (order && Array.isArray(order.repositories) && order.repositories.length) {
      return order.repositories
        .map((r) => ({ rank: r.rank, name: String(r.name), open: typeof r.open_issues === 'number' ? r.open_issues : null }))
        .sort((a, b) => a.rank - b.rank);
    }
    const list = state && state.health && Array.isArray(state.health.repositories) ? state.health.repositories : [];
    return list.map((name, i) => ({ rank: i + 1, name: String(name), open: null }));
  }

  // Updates the dialog in place (text and attributes of existing rows) so a focus inside it survives the poll.
  function renderRepoDialog(state) {
    const list = document.getElementById('ov-repos-list');
    if (!list || !state) return;
    const rows = headRepoRows(state);
    const set = (node, t) => { if (node.textContent !== t) node.textContent = t; };
    set(document.getElementById('ov-repos-title'), 'Repositories · ' + rows.length);
    const order = state.repository_order;
    set(document.getElementById('ov-repos-source'), order && order.source === 'dashboard' ? 'Reihenfolge im Dashboard festgelegt' : 'Reihenfolge aus .env');
    const items = Array.from(list.children);
    rows.forEach((r, i) => {
      let li = items[i];
      if (!li) {
        li = el('li', null, 'ov-rr');
        const a = el('a', null, 'ov-rr-name');
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        li.append(el('span', null, 'ov-rr-rank'), a, el('span', null, 'ov-rr-n'));
        list.append(li);
      }
      const kids = Array.from(li.children);
      set(kids[0], String(r.rank));
      const href = 'https://github.com/' + r.name;
      if (kids[1].href !== href) kids[1].href = href;
      set(kids[1], r.name);
      set(kids[2], r.open === null ? '–' : r.open + ' offen');
    });
    for (let i = items.length - 1; i >= rows.length; i--) items[i].remove();
  }

  function headOpenRepos() {
    const modal = document.getElementById('ov-repos-modal');
    if (!modal) return;
    renderRepoDialog(headLastState);
    if (!modal.open) modal.showModal();
  }

  // Close button, backdrop click and the native close event (Esc); the focus returns to the chip.
  let headDialogReady = false;
  function headInitRepoDialog() {
    if (headDialogReady) return;
    headDialogReady = true;
    const modal = document.getElementById('ov-repos-modal');
    const close = document.getElementById('ov-repos-close');
    if (!modal || !close) return;
    close.addEventListener('click', () => modal.close());
    modal.addEventListener('click', (e) => { if (e.target === modal) modal.close(); });
    modal.addEventListener('close', () => { const b = document.getElementById('ov-repos-btn'); if (b) b.focus(); });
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
    headInitRepoDialog();
    headLastState = state;
    renderRepoDialog(state);
    const h = state.health || {};
    const tick = h.last_tick_at ? Date.parse(h.last_tick_at) : NaN;
    sub.classList.toggle('is-stale', !Number.isNaN(tick) && now - tick > Math.max(3 * (h.poll_interval_ms || 0), 30000));
    patchChildren(chips, headChips(state));
  }
`;
