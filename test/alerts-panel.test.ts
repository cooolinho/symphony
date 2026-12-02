import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ALERTS_JS } from '../src/http/alerts.ts';
import { DASHBOARD_HTML } from '../src/http/dashboard.ts';
import { BASE_JS } from '../src/http/styles.ts';
import { FakeElement, domContext, run } from './helpers/fake-dom.ts';

// E2-4a (#354): alerts panel on the overview.
const ctx = domContext(BASE_JS, ALERTS_JS);
const T = (hm: string) => `2026-10-31T${hm}:00Z`;

const state = {
  health: { dispatch_errors: [], last_tick_at: T('10:30'), last_tracker_error: { at: T('10:00'), message: 'boom' } },
  model_holds: [{ model: 'fable', source: 'limit', since: T('09:00'), until: T('12:00'), text: 'Session limit', issue_identifier: 'acme/app#3' }],
};
const budget = {
  generated_at: T('11:00'),
  five_hour: { alert: true, resets_at: T('13:00'), forecast: { eta: T('12:00'), limit_tokens: 1 } },
  seven_day: { alert: false, resets_at: null, forecast: null },
};
const list = (s: unknown, b: unknown, brain?: unknown): any[] => {
  ctx.__s = s;
  ctx.__b = b;
  ctx.__r = brain;
  return JSON.parse(JSON.stringify(run(ctx, 'alerts(__s, __b, __r)')));
};
const bellUi = () => {
  const ui = { bell: new FakeElement('button'), badge: new FakeElement('span'), title: new FakeElement('h3'), list: new FakeElement('ul'), active: new FakeElement('section'), empty: new FakeElement('p'), wait: new FakeElement('p') };
  ui.empty.hidden = true;
  return ui;
};
const render = (l: unknown) => {
  const ui = bellUi();
  ctx.__l = l;
  ctx.__u = ui;
  run(ctx, 'renderAlerts(__l, __u)');
  return { host: ui.list, count: ui.badge, ui };
};

describe('alerts(state, budget)', () => {
  it('builds attention and hold entries, newest first, and no budget entry', () => {
    const l = list(state, budget);
    assert.deepEqual(l.map((a) => a.kind), ['attention', 'model_hold']);
    assert.deepEqual(l.map((a) => a.href), ['/stats', '/issue?id=acme%2Fapp%233']);
    for (const a of l) assert.ok(a.at && a.title && a.text);
  });

  it('reports needs-human once per issue, linked to the issue page', () => {
    const row = { issue_identifier: 'acme/app#12', title: 'Hilfe', labels: ['Needs-Human '], updated_at: T('08:00') };
    const l = list({ health: {}, blocked: [row], issues: [row] }, null);
    assert.equal(l.length, 1);
    assert.equal(l[0].kind, 'needs_human');
    assert.equal(l[0].href, '/issue?id=acme%2Fapp%2312');
  });

  it('copes with missing fields', () => {
    assert.deepEqual(list({ health: {} }, null), []);
    assert.deepEqual(list({ health: { dispatch_errors: [] } }, undefined), []);
  });
});

describe('alerts(state, budget, brain)', () => {
  const clash = { id: 'c1', path: 'Wiki/a.md', runs: ['acme/app#1', 'acme/app#2'], at: [T('08:00'), T('09:30')], reason: 'stale base', status: 'open' };

  it('one brain_clash per open clash with path, both runs, reason, time of the rejected write and link', () => {
    const l = list({ health: {} }, null, { clashes: [clash, { ...clash, id: 'c2', runs: [null, 'acme/app#3'], at: [null, T('09:40')] }], candidates: 0 });
    assert.deepEqual(l.map((a) => a.kind), ['brain_clash', 'brain_clash']);
    assert.equal(l[0].at, T('09:40'));
    assert.match(l[1].title, /Wiki\/a\.md/);
    assert.match(l[1].text, /acme\/app#1.*acme\/app#2.*stale base/);
    assert.match(l[0].text, /—.*acme\/app#3/);
    assert.deepEqual(l.map((a) => a.href), ['/brain#clashes', '/brain#clashes']);
  });

  it('brain_backlog from 25 candidates, none at 24', () => {
    const l = list({ health: {} }, null, { clashes: [], candidates: 25 });
    assert.equal(l.length, 1);
    assert.equal(l[0].kind, 'brain_backlog');
    assert.equal(l[0].title, '25 Kandidaten warten auf Review');
    assert.equal(l[0].href, '/brain#candidates');
    assert.deepEqual(list({ health: {} }, null, { clashes: [], candidates: 24 }), []);
    assert.equal(run(ctx, 'BRAIN_BACKLOG_THRESHOLD'), 25);
  });

  it('null brain adds nothing', () => {
    assert.deepEqual(list({ health: {} }, null, null), []);
  });
});

describe('renderAlerts', () => {
  it('shows count, kind label, relative time, title, text and link', () => {
    const { host, count } = render(list(state, budget));
    assert.equal(count.textContent, '2');
    assert.equal(host.children.length, 2);
    const hold = host.children[1]!;
    assert.equal(hold.querySelector('.alert-kind')!.textContent, 'Model-Hold');
    assert.equal(hold.querySelector('a')!.href, '/issue?id=acme%2Fapp%233');
    assert.match(hold.textContent, /fable pausiert · Limit bis \d\d:\d\d/);
    assert.match(hold.querySelector('.alert-time')!.textContent, /^vor \d+ (min|h|d)$|^gerade eben$/);
  });

  it('shows the empty state of the modal when empty: no badge, no list', () => {
    const { host, count, ui } = render(list({ health: { dispatch_errors: [] }, issues: [], blocked: [], model_holds: [] }, null));
    assert.equal(count.textContent, '0');
    assert.ok(count.hidden);
    assert.equal(host.children.length, 0);
    assert.ok(ui.active.hidden);
    assert.ok(!ui.empty.hidden);
    assert.ok(ui.wait.hidden);
  });

  it('agoDe formats German relative times', () => {
    const f = (a: string | null, b: string) => run(ctx, `agoDe(${JSON.stringify(a)}, ${Date.parse(b)})`);
    assert.equal(f(T('10:00'), T('10:05')), 'vor 5 min');
    assert.equal(f(T('10:00'), T('10:00')), 'gerade eben');
    assert.equal(f(T('10:00'), T('12:00')), 'vor 2 h');
    assert.equal(f('2026-10-28T10:00:00Z', T('10:00')), 'vor 3 d');
    assert.equal(f(null, T('10:00')), '—');
  });
});

describe('overview page', () => {
  it('has no alerts card any more; old sections are gone', () => {
    assert.doesNotMatch(DASHBOARD_HTML, /id="alerts"|id="alerts-count"|id="alerts-list"|class="alerts-badge"/);
    assert.doesNotMatch(DASHBOARD_HTML, /id="problems"|id="model-holds"|Needs attention|model-hold-list/);
    assert.doesNotMatch(DASHBOARD_HTML, /id="model-controls"|renderModelControls/);
    for (const t of ['An dich übergeben', 'pausiert', 'vor ']) assert.ok(ALERTS_JS.includes(t), t);
    assert.ok(!ALERTS_JS.includes('innerHTML'));
  });
});

describe('alerts(state, budget): forecast hint text per source (budgetForecastAmber)', () => {
  const clock = (iso: string) => {
    const d = new Date(iso);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  };
  const card = (extra: Record<string, unknown>, key = 'five_hour') => {
    ctx.__b = { generated_at: T('11:00'), [key]: { alert: true, resets_at: T('13:00'), forecast: { eta: T('12:00'), limit_tokens: null }, ...extra } };
    ctx.__k = key;
    return JSON.parse(JSON.stringify(run(ctx, 'budgetForecastAmber(__b[__k], __k)')));
  };

  it('SDK source names window, percent, limit time and reset', () => {
    assert.equal(card({ percent_source: 'sdk', percent: 87.4 }).text, '5-h-Fenster bei 87 % · Limit ca. ' + clock(T('12:00')) + ' · Reset ' + clock(T('13:00')));
    assert.match(card({ percent_source: 'sdk', percent: 87.4 }, 'seven_day').text, /^7-Tage-Fenster bei 87 % /);
  });

  it('calibrated source keeps the old text', () => {
    assert.match(card({ percent_source: 'calibrated', percent: 60 }).text, /^Beim aktuellen Verbrauch ist das Limit gegen /);
  });
});
