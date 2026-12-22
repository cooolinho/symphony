import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AGENT_HTML } from '../src/http/issue-page.ts';
import { TASKS_HTML } from '../src/http/tasks-page.ts';
import { renderPage } from './helpers.ts';
import { dashboardState, issueDetail, issueRow } from './helpers/page-fixtures.ts';

// #684: names of the `Labels:` line the repository does not have show as a hint on the task card and the issue page.

type Obj = Record<string, any>;
const HINT = 'Labels fehlen im Repository: ';
const queued = (missing: string[]): Obj =>
  issueRow({ issue_id: '7', issue_identifier: 'acme/app#7', title: 'Seven', state: 'Ready', status: 'queued', section: 'next', position: 1, running: null, missing_labels: missing });

describe('missing labels hint (#684)', () => {
  it('shows the missing labels on the task card', () => {
    const page = renderPage(TASKS_HTML, dashboardState({ issues: [queued(['Model: fable', 'manual-merge'])] }));
    const hint = page.query('.task-card .task-missing');
    assert.equal(hint.length, 1);
    assert.equal(hint[0]!.textContent, `${HINT}Model: fable, manual-merge`);
  });

  it('shows no hint on a card without missing labels (also without the field)', () => {
    const page = renderPage(TASKS_HTML, dashboardState({ issues: [queued([])] }));
    assert.equal(page.query('.task-card .task-missing').length, 0);
    const old = queued([]);
    delete old.missing_labels;
    const before = renderPage(TASKS_HTML, dashboardState({ issues: [old] }));
    assert.equal(before.query('.task-card .task-missing').length, 0);
  });

  it('shows the missing labels on the issue page', () => {
    const detail = issueDetail();
    detail.issue.missing_labels = ['Model: fable', 'Effort: high'];
    const page = renderPage(AGENT_HTML, { detail }, { url: 'http://127.0.0.1/issue?id=acme%2Fapp%231' });
    const hint = page.query('.issue-missing-labels');
    assert.equal(hint.length, 1);
    assert.equal(hint[0]!.textContent, `${HINT}Model: fable, Effort: high`);
  });

  it('shows no hint on the issue page without missing labels', () => {
    const detail = issueDetail();
    detail.issue.missing_labels = [];
    const page = renderPage(AGENT_HTML, { detail }, { url: 'http://127.0.0.1/issue?id=acme%2Fapp%231' });
    assert.equal(page.query('.issue-missing-labels').length, 0);
  });
});
