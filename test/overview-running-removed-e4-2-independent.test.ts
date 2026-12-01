import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { AGENT_HTML as ISSUE_HTML } from '../src/http/issue-page.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueRow } from './helpers/page-fixtures.ts';

// Independent acceptance tests for E4-2 "Abschnitt Running entfernen", derived from the issue text.

const script = (): string => /<script>([\s\S]*)<\/script>/.exec(DASHBOARD_HTML)![1]!;
const style = (): string => /<style>([\s\S]*?)<\/style>/.exec(DASHBOARD_HTML)![1]!;
const counts = (over: Record<string, unknown>) => ({ ...dashboardState().counts, ...over });
const running = (n: number) => issueRow({ issue_id: String(n), issue_identifier: `acme/app#${n}`, title: `Issue ${n}` });
const queued = (n: number) => issueRow({ issue_id: String(n), issue_identifier: `acme/app#${n}`, title: `Issue ${n}`, section: 'next', status: 'queued', running: null, position: 1 });

describe('E4-2 criterion: removed ids', () => {
  it('none of the six ids appears anywhere in DASHBOARD_HTML (markup, CSS or script)', () => {
    for (const id of ['running-section', 'running', 'running-count', 'tasks-line', 'tasks-line-text', 'issues-empty']) {
      assert.ok(!new RegExp(`id\\s*=\\s*["']${id}["']`).test(DASHBOARD_HTML), `id=${id}`);
      assert.ok(!DASHBOARD_HTML.includes(`#${id}`), `#${id}`);
      // 'running' is also a status value in the script; only the specific ids are checked as lookup keys.
      if (id !== 'running') {
        assert.ok(!DASHBOARD_HTML.includes(`'${id}'`), `'${id}'`);
        assert.ok(!DASHBOARD_HTML.includes(`"${id}"`), `"${id}"`);
      }
      assert.ok(!script().includes(`$('${id}')`), `$('${id}')`);
    }
    assert.ok(!DASHBOARD_HTML.includes('tasks-line'));
    assert.ok(!DASHBOARD_HTML.includes('issues-empty'));
  });

  it('the rendered overview has no element with those ids and no "No agents running" text', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ issues: [], counts: counts({ running: 0, queued: 3 }) }));
    for (const id of ['running-section', 'running', 'running-count', 'tasks-line', 'tasks-line-text', 'issues-empty']) {
      assert.equal(page.query(`#${id}`).length, 0, id);
    }
    assert.ok(!/No agents running/.test(DASHBOARD_HTML));
  });
});

describe('E4-2 criterion: card builder, update, restart machinery and CSS are gone', () => {
  it('the script no longer defines the Running-card code or the restart machinery', () => {
    for (const w of ['renderIssues', 'createCard', 'updateCard', 'restartButton', 'paintRestart', 'restartStates', 'RESTART_LABELS', 'RESTART_DISABLED', 'retryAllowed', 'renderPipeline', 'flagChips', 'integrationChip']) {
      assert.ok(!script().includes(w), w);
    }
    assert.ok(!/button\.restart|class="restart|\brestart\(/.test(script()));
  });

  it('the CSS has no rules of the Running card', () => {
    for (const re of [/\.agents\s*[{,.:\s>]/, /(^|[\s,}])\.agent\s*[{,.:\[\s>]/m, /\.agent-link/, /\.agent-foot/, /\.agents-empty/, /\.tasks-line/, /\.card-actions/, /\.agent \.pipe/]) {
      assert.ok(!re.test(style()), String(re));
    }
    // .agents-section carries #teams-section and must stay.
    assert.ok(DASHBOARD_HTML.includes('agents-section'));
  });
});

describe('E4-2 criterion: Pause stays reachable elsewhere', () => {
  it('the Tasks page still offers Pausieren', () => {
    assert.ok(TASKS_HTML.includes("pause: ['Pausieren'"));
  });
  it('the issue page head still offers Pausieren', () => {
    assert.ok(ISSUE_HTML.includes('head-actions'));
    assert.ok(ISSUE_HTML.includes("Pause: 'Pausieren'"));
  });
});

describe('E4-2 criterion: every running issue appears exactly once, in Teams live', () => {
  it('3 running + 2 queued issues give 3 team rows with distinct links and no other card for an issue number', () => {
    const state = dashboardState({ issues: [running(1), running(2), running(3), queued(4), queued(5)], counts: counts({ running: 3, queued: 2 }) });
    const page = renderPage(DASHBOARD_HTML, state);
    const rows = page.query('.team-row');
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map((r) => r.getAttribute('href'))).size, 3);
    assert.equal(page.query('.agent').length, 0);
    assert.equal(page.query('button.restart').length, 0);
    for (const n of [1, 2, 3]) {
      assert.equal(rows.filter((r) => (r.getAttribute('href') ?? '').includes(encodeURIComponent(`acme/app#${n}`))).length, 1, `#${n}`);
    }
    assert.ok(!page.query('#teams-section').some((s) => /acme\/app#4|acme\/app#5/.test(s.textContent)), 'queued issues are not in Teams live');
  });

  it('a state without running issues shows the empty state with slots and queue instead of the old line', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ issues: [queued(2)], counts: counts({ running: 0, queued: 1 }) }));
    assert.equal(page.query('.team-row').length, 0);
    assert.match(page.$('teams').textContent, /0 Slots belegt · 1 in der Queue/);
  });

  it('the next state replaces the rows without leaving a stale card', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({ issues: [running(1), running(2)], counts: counts({ running: 2 }) }));
    assert.equal(page.query('.team-row').length, 2);
    page.render(dashboardState({ issues: [running(1)], counts: counts({ running: 1 }) }));
    assert.equal(page.query('.team-row').length, 1);
    assert.equal(page.query('.agent').length, 0);
  });
});

describe('E4-2 criterion: script compiles and renderTeams gets the full state', () => {
  it('compiles', () => {
    assert.doesNotThrow(() => new vm.Script(script()));
  });
  it('renderTeams is called with the state object, not a filtered list', () => {
    assert.match(script(), /renderTeams\(\$\('teams'\),\s*state\b/);
  });
});

describe('E4-2 criterion: screenshot', () => {
  it('is a PNG of at least 1920 px width in docs/screenshots', () => {
    const file = new URL('../docs/screenshots/masonry-e4-2-overview-ohne-running-1920.png', import.meta.url);
    const png = readFileSync(file);
    assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.equal(png.readUInt32BE(16), 1920);
    assert.ok(statSync(file).size > 10_000);
  });
});
