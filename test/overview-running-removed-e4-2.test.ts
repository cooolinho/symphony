import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueRow } from './helpers/page-fixtures.ts';

const script = (): string => /<script>([\s\S]*)<\/script>/.exec(DASHBOARD_HTML)![1]!;

describe('E4-2 Running section is gone', () => {
  it('no running-section ids remain in DASHBOARD_HTML', () => {
    for (const id of ['running-section', 'running-title', 'running', 'running-count', 'tasks-line', 'tasks-line-text', 'issues-empty', 'issues-empty-sub']) {
      assert.ok(!DASHBOARD_HTML.includes(`id="${id}"`), id);
    }
  });

  it('the card builder, the restart machinery and their CSS are removed', () => {
    for (const w of ['renderIssues', 'createCard', 'updateCard', 'restartButton', 'paintRestart', 'restartStates', 'RESTART_DISABLED', 'retryAllowed', 'button.restart']) {
      assert.ok(!script().includes(w), w);
    }
    for (const css of ['.agents {', '.agent {', '.tasks-line', '.agents-empty', '.card-actions']) assert.ok(!DASHBOARD_HTML.includes(css), css);
  });

  it('the script compiles and calls renderTeams with the full state', () => {
    assert.doesNotThrow(() => new vm.Script(script()));
    assert.ok(DASHBOARD_HTML.includes("renderTeams($('teams'), state, Date.now())"));
  });

  it('two running issues give two Teams live rows and no Running card', () => {
    const page = renderPage(DASHBOARD_HTML, dashboardState({
      issues: [issueRow(), issueRow({ issue_id: '2', issue_identifier: 'acme/app#2', title: 'Second' })],
      counts: { ...dashboardState().counts, running: 2 },
    }));
    assert.equal(page.query('.team-row').length, 2);
    assert.equal(page.query('.agent, #running, #running-section').length, 0);
    assert.equal(page.query('button.restart').length, 0);
    assert.equal(new Set(page.query('.team-row').map((a) => a.getAttribute('href'))).size, 2);
  });

  it('Pause stays reachable on the Tasks page', () => {
    assert.ok(TASKS_HTML.includes("pause: ['Pausieren'"));
  });

  it('the overview screenshot exists', () => {
    const png = readFileSync(new URL('../docs/screenshots/masonry-e4-2-overview-ohne-running-1920.png', import.meta.url));
    assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    assert.ok(existsSync(new URL('../docs/screenshots', import.meta.url)));
  });
});
