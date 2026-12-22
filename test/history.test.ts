import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { contextWindowSuffix } from '../src/agent/model-name.ts';
import { contextWindowFor, costOf, estimateCost, parsePricing, priceFor, PricingStore } from '../src/costs/pricing.ts';
import { computeHistoryStats, HistoryLog, parseCounts, parseHistoryLine, parseSubagents, readHistory } from '../src/history/history.ts';
import { Logger } from '../src/log.ts';
import { tempDir } from './helpers.ts';

const PRICES = `
default:
  input: 5
  output: 25
opus:
  input: 4
  output: 20
  cache_read: 0.2
claude-opus-4-8:
  input: 5
  output: 25
haiku: { input: 1, output: 5 }
`;

describe('model costs', () => {
  const table = parsePricing(PRICES, 'model-costs.yml');

  it('matches exact ids first, then the longest contained name, then default', () => {
    assert.equal(priceFor(table, 'claude-opus-4-8').key, 'claude-opus-4-8');
    assert.equal(priceFor(table, 'claude-opus-5-5').key, 'opus');
    assert.equal(priceFor(table, 'Claude-Haiku-4-5').key, 'haiku');
    assert.equal(priceFor(table, 'claude-sonnet-5-5').key, 'default');
  });

  it('prices input, output and cache tokens per million, with cache defaults from the input price', () => {
    const haiku = priceFor(table, 'claude-haiku-4-5').price;
    assert.deepEqual(haiku, { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });
    const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 2_000_000, cacheWriteTokens: 400_000 };
    assert.equal(costOf(usage, priceFor(table, 'claude-opus-5-5').price), 4 + 2 + 0.4 + 2);
    assert.equal(estimateCost(table, { 'claude-opus-5-5': usage, 'claude-haiku-4-5': { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }), 9.4);
  });

  it('rejects entries without prices and keeps the last good table on a bad edit', () => {
    assert.throws(() => parsePricing('opus: 5', null), { code: 'invalid_model_costs' });
    assert.throws(() => parsePricing('opus:\n  input: 1', null), /opus.output is required/);
    const dir = tempDir();
    const file = path.join(dir, 'model-costs.yml');
    fs.writeFileSync(file, PRICES);
    const store = new PricingStore(file, Logger.silent());
    assert.equal(priceFor(store.current(), 'claude-opus-5-5').price.input, 4);
    fs.writeFileSync(file, 'opus: [broken\n# changed size');
    assert.equal(priceFor(store.current(), 'claude-opus-5-5').price.input, 4);
    assert.notEqual(store.lastError, null);
  });

  it('reads context_window and resolves it like a price, with the [1m] suffix first', () => {
    const windows = parsePricing('default: { input: 5, output: 25, context_window: 200000 }\nopus: { input: 4, output: 20, context_window: 500000 }\nhaiku: { input: 1, output: 5 }', null);
    assert.equal(contextWindowFor(windows, 'claude-opus-5-5'), 500_000);
    assert.equal(contextWindowFor(windows, 'claude-haiku-4-5'), 200_000);
    assert.equal(contextWindowFor(windows, 'claude-opus-5-5[1m]'), 1_000_000);
    assert.equal(contextWindowFor(table, 'claude-opus-5-5'), null);
    assert.equal(contextWindowSuffix('claude-opus-5-5[1m]'), 1_000_000);
    assert.equal(contextWindowSuffix('opus'), null);
    assert.throws(() => parsePricing('opus: { input: 1, output: 1, context_window: 0 }', null), { code: 'invalid_model_costs' });
    assert.throws(() => parsePricing('opus: { input: 1, output: 1, context_window: abc }', null), /context_window/);
  });

  it('falls back to the built-in default without a file', () => {
    const store = new PricingStore(path.join(tempDir(), 'missing.yml'), Logger.silent());
    assert.equal(priceFor(store.current(), 'claude-opus-5-5').key, 'default');
  });
});

describe('repository history', () => {
  function history() {
    const dir = tempDir();
    const file = path.join(dir, 'model-costs.yml');
    fs.writeFileSync(file, PRICES);
    const pricing = new PricingStore(file, Logger.silent());
    return { log: new HistoryLog(path.join(dir, 'repositories'), pricing, Logger.silent()), pricing };
  }
  const usage = { inputTokens: 1000, outputTokens: 2000, cacheReadTokens: 100_000, cacheWriteTokens: 10_000 };
  const finish = (issue: string, run: string, at: string, overrides = {}) => ({
    repo: 'acme/app',
    issue,
    title: `Title of ${issue}`,
    run,
    session: 'thread-1',
    attempt: null,
    outcome: 'handed_off' as const,
    state: 'In review',
    reason: 'issue left the active states ("In review")',
    turns: 2,
    startedAt: new Date(new Date(at).getTime() - 60_000),
    finishedAt: new Date(at),
    agentSeconds: 60,
    usage: { 'claude-opus-5-5': usage },
    claudeEstimateUsd: 0.5,
    ...overrides,
  });

  it('logs head_sha, branch and mcp_tool_calls only when present', () => {
    const { log } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', { headSha: 'abc123', branch: 'symphony/issue-1', mcpToolCalls: { 'laravel-boost': 2, tracker: 1 } }));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z', { headSha: null, branch: null, mcpToolCalls: {} }));
    const [first, second] = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    assert.equal(first?.fields.head_sha, 'abc123');
    assert.equal(first?.fields.branch, 'symphony/issue-1');
    assert.equal(first?.fields.mcp_tool_calls, 'laravel-boost:2,tracker:1');
    for (const key of ['head_sha', 'branch', 'mcp_tool_calls']) assert.equal(key in (second?.fields ?? {}), false);
  });

  it('logs context_peak_percent and context_compacts of the run', () => {
    const { log } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', { contextPeakPercent: 42.5, contextCompacts: 2 }));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z'));
    const [first, second] = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    assert.equal(first?.fields.context_peak_percent, '42.5');
    assert.equal(first?.fields.context_compacts, '2');
    assert.equal('context_compacts' in (second?.fields ?? {}), false);
  });

  it('logs auto_compact_window: the number, auto for null, nothing when absent', () => {
    const { log } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', { autoCompactWindow: 200000 }));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z', { autoCompactWindow: null }));
    log.runFinished(finish('acme/app#3', 'r3', '2026-10-04T10:01:00Z'));
    const [a, b, c] = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    assert.equal(a?.fields.auto_compact_window, '200000');
    assert.equal(b?.fields.auto_compact_window, 'auto');
    assert.equal('auto_compact_window' in (c?.fields ?? {}), false);
  });

  it('logs tool, skill, subagent and integration calls only when present and parses them back', () => {
    const { log } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', {
      toolCalls: { Bash: 3, 'mcp__laravel-boost__search-docs': 2 },
      subagentToolCalls: { Bash: 11, SubagentHandback: 1 },
      skillCalls: { 'pest-testing': 1, 'symphony:handoff': 1 },
      agentCalls: { 'symphony:laravel-architect': 1 },
      integrations: [{ id: 'laravel-boost', status: 'ready', tools: { 'search-docs': 2 }, skills: { 'pest-testing': 1 } }],
    }));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z', { toolCalls: {}, subagentToolCalls: {}, skillCalls: {}, agentCalls: {}, integrations: [] }));
    const [first, second] = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    assert.equal(first?.fields.tool_calls, 'Bash:3,mcp__laravel-boost__search-docs:2');
    assert.equal(first?.fields.subagent_tool_calls, 'Bash:11,SubagentHandback:1');
    assert.deepEqual(parseCounts(first?.fields.subagent_tool_calls), { Bash: 11, SubagentHandback: 1 });
    assert.equal(first?.fields.skill_calls, 'pest-testing:1,symphony:handoff:1');
    assert.equal(first?.fields.integrations, 'laravel-boost:ready');
    assert.equal(first?.fields.integration_tools, 'laravel-boost/search-docs:2');
    assert.equal(first?.fields.integration_skills, 'laravel-boost/pest-testing:1');
    assert.deepEqual(parseCounts(first?.fields.skill_calls), { 'pest-testing': 1, 'symphony:handoff': 1 });
    assert.deepEqual(parseCounts(first?.fields.agent_calls), { 'symphony:laravel-architect': 1 });
    for (const key of ['tool_calls', 'subagent_tool_calls', 'skill_calls', 'agent_calls', 'integrations', 'integration_tools', 'integration_skills']) assert.equal(key in (second?.fields ?? {}), false);
    assert.deepEqual(parseCounts(undefined), {});
    assert.deepEqual(parseCounts('broken,:3,x:y,ok:2'), { ok: 2 });
  });

  it('still parses old log lines whose subagent type is general-purpose', () => {
    const line = JSON.stringify([{ type: 'general-purpose', description: 'old', status: 'ok', started_at: '2026-01-01T00:00:00.000Z', ended_at: null, duration_ms: 5, context_tokens: null, tokens: 3, tool_uses: 1, models: [] }]);
    const [parsed] = parseSubagents(line);
    assert.equal(parsed?.type, 'general-purpose');
    assert.equal(parsed?.description, 'old');
  });

  it('logs the subagents of a run as one JSON field and parses them back', () => {
    const { log } = history();
    const base = {
      toolUseId: 't',
      subagentType: 'symphony:reviewer',
      description: 'Review: "the diff", then stop',
      startedAt: new Date('2026-10-04T08:00:00Z'),
      endedAt: new Date('2026-10-04T08:00:30Z') as Date | null,
      status: 'ok' as const,
      tokens: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4 },
      contextTokens: 900 as number | null,
      toolUses: 7 as number | null,
      durationMs: 30000 as number | null,
      models: ['claude-opus-5-5'],
    };
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', {
      subagents: [base, { ...base, toolUseId: 'u', status: 'error', reason: 'API error: 529, overloaded', endedAt: null, contextTokens: null, toolUses: null, durationMs: null, models: [] }],
      subagentStats: { spawned: 2, refused: 1 },
    }));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z', { subagents: [] }));
    const [first, second] = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    const parsed = parseSubagents(first?.fields.subagents);
    assert.deepEqual(parsed[0], {
      type: 'symphony:reviewer',
      description: 'Review: "the diff", then stop',
      status: 'ok',
      reason: null,
      started_at: '2026-10-04T08:00:00.000Z',
      ended_at: '2026-10-04T08:00:30.000Z',
      duration_ms: 30000,
      context_tokens: 900,
      tokens: 14,
      tool_uses: 7,
      models: ['claude-opus-5-5'],
    });
    assert.equal(parsed[1]?.status, 'error');
    assert.equal(parsed[1]?.reason, 'API error: 529, overloaded');
    assert.equal(parsed[1]?.duration_ms, null);
    assert.equal(first?.fields.subagent_stats, 'spawned:2,refused:1');
    assert.deepEqual(parseCounts(first?.fields.subagent_stats), { spawned: 2, refused: 1 });
    // Older lines and runs without subagents have neither key.
    for (const key of ['subagents', 'subagent_stats']) assert.equal(key in (second?.fields ?? {}), false);
    assert.deepEqual(parseSubagents(second?.fields.subagents), []);
  });

  it('parses subagents tolerantly', () => {
    assert.deepEqual(parseSubagents(undefined), []);
    assert.deepEqual(parseSubagents(''), []);
    assert.deepEqual(parseSubagents('not json'), []);
    assert.deepEqual(parseSubagents('{"a":1}'), []);
    const parsed = parseSubagents(JSON.stringify([1, null, { type: 'x' }, { type: 'Explore', status: 'ok', duration_ms: 'soon', models: ['m', 3] }]));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.duration_ms, null);
    assert.deepEqual(parsed[0]?.models, ['m']);
    // A damaged value does not break the rest of the line.
    const { log } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', { toolCalls: { Bash: 1 } }));
    const written = fs.readFileSync(log.fileFor('acme/app'), 'utf8').trim();
    const line = parseHistoryLine(`${written} subagents="[broken"`);
    assert.equal(line?.fields.tool_calls, 'Bash:1');
    assert.deepEqual(parseSubagents(line?.fields.subagents), []);
  });

  it('round-trips awkward descriptions and reasons of subagents through the log line', () => {
    const { log } = history();
    const run = (id: string, description: string, reason?: string) => ({
      toolUseId: id,
      subagentType: 'Explore',
      description,
      startedAt: new Date('2026-10-04T08:00:00Z'),
      endedAt: new Date('2026-10-04T08:00:10Z'),
      status: reason === undefined ? ('ok' as const) : ('error' as const),
      ...(reason !== undefined ? { reason } : {}),
      tokens: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
      contextTokens: null,
      toolUses: null,
      durationMs: 10000,
      models: [],
    });
    const awkward = ['two\nlines and a\ttab', 'back\\slash and key=value another=thing', 'ünïcödé ✓ — 日本語', 'event=run_finished fake="x"'];
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', { subagents: awkward.map((d, i) => run(`t${i}`, d, i === 1 ? 'a, b: "c"\nd' : undefined)) }));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z', { toolCalls: { Bash: 1 } }));
    const text = fs.readFileSync(log.fileFor('acme/app'), 'utf8').trimEnd().split('\n');
    assert.equal(text.length, 4, 'one line per event (run_finished and model_usage), whatever the descriptions contain');
    assert.ok(text.every((l) => l.startsWith('ts=')));
    const entries = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    assert.equal(entries.length, 2);
    const parsed = parseSubagents(entries[0]?.fields.subagents);
    assert.deepEqual(parsed.map((p) => p.description), awkward);
    assert.equal(parsed[1]?.reason, 'a, b: "c"\nd');
    assert.deepEqual(parsed.map((p) => p.status), ['ok', 'error', 'ok', 'ok']);
    assert.equal(entries[0]?.fields.outcome, 'handed_off');
    assert.equal(entries[1]?.fields.tool_calls, 'Bash:1');
  });

  it('parses a run_finished line from before the subagents field unchanged', () => {
    const line =
      'ts=2026-10-04T08:01:00.000Z level=info event=run_finished repo=acme/app issue=acme/app#1 run=r1 outcome=completed tool_calls=Bash:2,Edit:1 agent_calls=Explore:1';
    const entry = parseHistoryLine(line);
    assert.equal(entry?.event, 'run_finished');
    assert.equal(entry?.fields.tool_calls, 'Bash:2,Edit:1');
    assert.deepEqual(parseCounts(entry?.fields.agent_calls), { Explore: 1 });
    assert.equal('subagents' in (entry?.fields ?? {}), false);
    assert.deepEqual(parseSubagents(entry?.fields.subagents), []);
    assert.deepEqual(parseCounts(entry?.fields.subagent_stats), {});
  });

  it('writes no subagent_stats key for empty stats', () => {
    const { log } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', { subagentStats: {}, subagents: [] }));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z', { subagentStats: null }));
    const entries = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    for (const entry of entries) {
      assert.equal('subagent_stats' in entry.fields, false);
      assert.equal('subagents' in entry.fields, false);
    }
  });

  it('records finished entry checks and denied transitions', () => {
    const { log } = history();
    const at = new Date('2026-10-04T08:00:00Z');
    const check = { repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'developer', target: 'Agent review', at };
    log.checkFinished({ ...check, sha: 'abc123', exitCode: 1, timedOut: false, durationMs: 4200, ok: false, result: 'check_failed' });
    log.checkFinished({ ...check, sha: null, exitCode: null, timedOut: true, durationMs: 600_000, ok: false, result: 'check_timeout' });
    log.transitionDenied({ repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'developer', target: 'Done', reason: '"Done" is a terminal column', at });
    const [failed, timedOut, denied] = readHistory(log.dir, 'acme/app').entries;
    assert.equal(failed?.event, 'checks_finished');
    assert.deepEqual(failed?.fields, {
      repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'developer', target: 'Agent review', sha: 'abc123', ok: 'false', result: 'check_failed', exit_code: '1', duration_ms: '4200',
    });
    assert.deepEqual([timedOut?.fields.exit_code, timedOut?.fields.timed_out, 'sha' in (timedOut?.fields ?? {})], ['null', 'true', false]);
    assert.equal('steps' in (failed?.fields ?? {}) || 'load' in (failed?.fields ?? {}), false);
    assert.equal(denied?.event, 'transition_denied');
    assert.deepEqual([denied?.fields.target, denied?.fields.role, denied?.fields.reason], ['Done', 'developer', '"Done" is a terminal column']);
  });

  it('records the steps and host load of an entry check as structured fields', () => {
    const { log } = history();
    const steps = [{ name: 'tests', duration_s: 65, result: 'ok' }];
    const load = { '1m': 0.5, '5m': 1, '15m': 2, cpus: 4 };
    log.checkFinished({ repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'developer', target: 'In review', at: new Date('2026-10-04T08:00:00Z'), sha: 'abc', exitCode: 0, timedOut: false, durationMs: 1000, ok: true, result: 'passed', steps, load });
    const [entry] = readHistory(log.dir, 'acme/app').entries;
    assert.deepEqual(JSON.parse(entry?.fields.steps ?? 'null'), steps);
    assert.deepEqual(JSON.parse(entry?.fields.load ?? 'null'), load);
  });

  it('records a stage_result line with the optional fields left out when unknown', () => {
    const { log } = history();
    const line = { repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'reviewer', kind: 'review', verdict: 'changes_needed', round: 2, target: 'In progress', profile: 'bugfix', complexity: 'M', findings: 3 };
    log.stageResult({ ...line, at: new Date('2026-10-04T08:00:00Z') });
    log.stageResult({ ...line, run: null, role: 'developer', kind: 'implementation', verdict: 'done', round: null, target: null, profile: null, complexity: null, findings: 0, at: new Date('2026-10-04T08:01:00Z') });
    const [review, implementation] = readHistory(log.dir, 'acme/app').entries;
    assert.equal(review?.event, 'stage_result');
    assert.deepEqual(review?.fields, {
      repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'reviewer', kind: 'review', verdict: 'changes_needed', round: '2', target: 'In progress', profile: 'bugfix', complexity: 'M', findings: '3',
    });
    assert.deepEqual(implementation?.fields, { repo: 'acme/app', issue: 'acme/app#1', role: 'developer', kind: 'implementation', verdict: 'done' });
  });

  it('writes the issue type into stage_result after complexity and leaves it out when unknown (#682)', () => {
    const { log } = history();
    const line = { repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'developer', kind: 'implementation', verdict: 'done', round: null, target: 'Testing', profile: null, complexity: 'M', findings: 0 };
    const before = log.revision;
    log.stageResult({ ...line, type: 'feature', at: new Date('2026-10-04T08:00:00Z') });
    log.stageResult({ ...line, type: null, at: new Date('2026-10-04T08:01:00Z') });
    log.stageResult({ ...line, at: new Date('2026-10-04T08:02:00Z') });
    assert.equal(log.revision, before + 3);
    const [typed, untyped, absent] = readHistory(log.dir, 'acme/app').entries;
    assert.equal(typed?.fields.type, 'feature');
    const keys = Object.keys(typed?.fields ?? {});
    assert.equal(keys.indexOf('type'), keys.indexOf('complexity') + 1);
    assert.equal('type' in (untyped?.fields ?? {}), false);
    assert.equal('type' in (absent?.fields ?? {}), false);
  });

  it('writes findings_confirmed and findings_refuted, also 0, and leaves them out when null', () => {
    const { log } = history();
    const line = { repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'reviewer', kind: 'review', verdict: 'approved', round: 1, target: null, profile: null, complexity: 'L', findings: 0 };
    log.stageResult({ ...line, findingsConfirmed: 0, findingsRefuted: 2, at: new Date('2026-10-04T08:00:00Z') });
    log.stageResult({ ...line, findingsConfirmed: null, findingsRefuted: null, at: new Date('2026-10-04T08:01:00Z') });
    const [counted, plain] = readHistory(log.dir, 'acme/app').entries;
    assert.deepEqual([counted?.fields.findings_confirmed, counted?.fields.findings_refuted], ['0', '2']);
    assert.equal('findings_confirmed' in (plain?.fields ?? {}) || 'findings_refuted' in (plain?.fields ?? {}), false);
  });

  it('writes the panel votes of a security result and leaves them out without votes (#554)', () => {
    const { log } = history();
    const line = { repo: 'acme/app', issue: 'acme/app#1', run: 'r1', role: 'security-auditor', kind: 'security', verdict: 'issues_found', round: null, target: null, profile: null, complexity: 'L', findings: 1 };
    const zero = { reachability: 0, impact: 0, defenses: 0 };
    log.stageResult({ ...line, panelVotes: { candidates: 3, confirmed: { reachability: 3, impact: 1, defenses: 2 }, refuted: { reachability: 0, impact: 2, defenses: 1 }, singleRefuted: 1 }, at: new Date('2026-10-04T08:00:00Z') });
    log.stageResult({ ...line, panelVotes: { candidates: 1, confirmed: { reachability: 1, impact: 1, defenses: 1 }, refuted: zero, singleRefuted: 0 }, at: new Date('2026-10-04T08:01:00Z') });
    log.stageResult({ ...line, panelVotes: null, at: new Date('2026-10-04T08:02:00Z') });
    log.stageResult({ ...line, at: new Date('2026-10-04T08:03:00Z') });
    const [mixed, allConfirmed, none, absent] = readHistory(log.dir, 'acme/app').entries;
    assert.deepEqual([mixed?.fields.panel_candidates, mixed?.fields.panel_confirmed, mixed?.fields.panel_refuted, mixed?.fields.panel_single_refuted], ['3', 'reachability:3,impact:1,defenses:2', 'reachability:0,impact:2,defenses:1', '1']);
    assert.deepEqual([allConfirmed?.fields.panel_refuted, allConfirmed?.fields.panel_single_refuted], ['reachability:0,impact:0,defenses:0', '0']);
    for (const entry of [none, absent]) assert.equal(Object.keys(entry?.fields ?? {}).some((key) => key.startsWith('panel_')), false);
    assert.deepEqual(none?.fields, absent?.fields);
  });

  it('records the role of a run in run_started', () => {
    const { log } = history();
    log.runStarted({ repo: 'acme/app', issue: 'acme/app#1', title: 'Review', state: 'Agent review', attempt: null, model: 'opus', role: 'reviewer', run: 'r1', at: new Date('2026-10-04T08:00:00Z') });
    const started = parseHistoryLine(fs.readFileSync(log.fileFor('acme/app'), 'utf8').trim());
    assert.equal(started?.fields.role, 'reviewer');
  });

  it('writes the role on every run_finished line, next_role only on a hand-off', () => {
    const { log } = history();
    log.runFinished({ ...finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z'), outcome: 'handed_off', role: 'developer', nextRole: 'reviewer' });
    log.runFinished({ ...finish('acme/app#1', 'r2', '2026-10-04T08:02:00Z'), outcome: 'continuing', role: 'reviewer' });
    log.runFinished(finish('acme/app#1', 'r3', '2026-10-04T08:03:00Z'));
    const [handed, continuing, implicit] = fs.readFileSync(log.fileFor('acme/app'), 'utf8').trim().split('\n').map((line) => parseHistoryLine(line)).filter((entry) => entry?.event === 'run_finished');
    assert.deepEqual([handed?.fields.role, handed?.fields.next_role], ['developer', 'reviewer']);
    assert.deepEqual([continuing?.fields.role, continuing?.fields.next_role], ['reviewer', undefined]);
    assert.deepEqual([implicit?.fields.role, implicit?.fields.next_role], ['default', undefined]);
  });

  it('adds integration fields to run_started', () => {
    const { log } = history();
    log.runStarted({ repo: 'acme/app', issue: 'acme/app#1', title: 'T', state: 'Ready', attempt: null, model: null, run: 'r1', at: new Date('2026-10-04T08:00:00Z'), extra: { laravel: 'laravel/:v13.1.0', boost: 'ready' } });
    const started = parseHistoryLine(fs.readFileSync(log.fileFor('acme/app'), 'utf8').trim());
    assert.equal(started?.fields.laravel, 'laravel/:v13.1.0');
    assert.equal(started?.fields.boost, 'ready');
  });

  it('appends key=value lines per repository with running totals', () => {
    const { log } = history();
    log.runStarted({ repo: 'acme/app', issue: 'acme/app#1', title: 'Fix "quotes" and = signs', state: 'Ready', attempt: null, model: 'opus', run: 'r1', at: new Date('2026-10-04T08:00:00Z') });
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z'));
    log.runFinished(finish('acme/app#2', 'r2', '2026-10-04T09:01:00Z'));
    log.note('other/repo', 'workspace_removed', { issue: 'other/repo#7', state: 'Done' });

    assert.deepEqual(fs.readdirSync(log.dir).sort(), ['acme_app.log', 'other_repo.log']);
    const lines = fs.readFileSync(log.fileFor('acme/app'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 5);
    const started = parseHistoryLine(lines[0] as string);
    assert.equal(started?.event, 'run_started');
    assert.equal(started?.fields.title, 'Fix "quotes" and = signs');
    assert.equal(started?.fields.role, 'default');
    const second = parseHistoryLine(lines[3] as string);
    assert.equal(second?.event, 'run_finished');
    assert.equal(second?.fields.repo_runs, '2');
    assert.equal(second?.fields.repo_tokens, String(2 * 113_000));
    assert.equal(second?.fields.model, 'claude-opus-5-5');
    assert.equal(second?.fields.mcp_unavailable, undefined);
    const modelLine = parseHistoryLine(lines[4] as string);
    assert.equal(modelLine?.event, 'model_usage');
    assert.equal(modelLine?.fields.price, 'opus');
  });

  it('lists unavailable MCP servers in run_finished', () => {
    const { log } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z', { mcpUnavailable: ['laravel-boost', 'docs'] }));
    log.runFinished(finish('acme/app#1', 'r2', '2026-10-04T08:05:00Z', { mcpUnavailable: [] }));
    const [first, second] = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished');
    assert.equal(first?.fields.mcp_unavailable, 'laravel-boost,docs');
    assert.equal(second?.fields.mcp_unavailable, undefined);
  });

  it('continues the running totals from an existing file', () => {
    const { log, pricing } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-04T08:01:00Z'));
    const again = new HistoryLog(log.dir, pricing, Logger.silent());
    again.runFinished(finish('acme/app#1', 'r2', '2026-10-04T08:05:00Z'));
    const last = readHistory(log.dir, 'acme/app').entries.filter((e) => e.event === 'run_finished').at(-1);
    assert.equal(last?.fields.repo_runs, '2');
  });

  it('computes statistics per model, repository, issue and day with the current prices', () => {
    const { log, pricing } = history();
    log.runFinished(finish('acme/app#1', 'r1', '2026-10-03T10:00:00Z'));
    log.runFinished(finish('acme/app#1', 'r2', '2026-10-04T10:00:00Z', { outcome: 'failed', state: 'In progress', usage: { 'claude-opus-5-5': usage, 'claude-haiku-4-5': usage } }));
    log.runFinished({ ...finish('other/repo#3', 'r3', '2026-10-04T11:00:00Z'), repo: 'other/repo' });
    const { entries } = readHistory(log.dir, null);
    const stats = computeHistoryStats(entries, pricing.current());

    assert.equal(stats.totals.runs, 3);
    assert.equal(stats.totals.issues, 2);
    assert.equal(stats.totals.repositories, 2);
    assert.equal(stats.totals.total_tokens, 4 * 113_000);
    assert.equal(stats.totals.agent_seconds, 180);
    const opusCost = costOf(usage, priceFor(pricing.current(), 'claude-opus-5-5').price);
    const haikuCost = costOf(usage, priceFor(pricing.current(), 'claude-haiku-4-5').price);
    assert.equal(stats.totals.cost_usd, Math.round((3 * opusCost + haikuCost) * 10_000) / 10_000);
    assert.deepEqual(stats.models.map((m) => [m.model, m.runs, m.price]), [['claude-opus-5-5', 3, 'opus'], ['claude-haiku-4-5', 1, 'haiku']]);
    assert.deepEqual(stats.repositories.map((r) => [r.repo, r.runs, r.issues]), [['acme/app', 2, 1], ['other/repo', 1, 1]]);
    const issue = stats.issues.find((i) => i.issue === 'acme/app#1');
    assert.equal(issue?.runs, 2);
    assert.equal(issue?.last_outcome, 'failed');
    assert.equal(stats.days.length, 2);
    assert.equal(stats.recent[0]?.event, 'run_finished');
    assert.equal(stats.recent.some((r) => r.event === 'model_usage'), false);

    const filtered = computeHistoryStats(readHistory(log.dir, 'other/repo').entries, pricing.current());
    assert.equal(filtered.totals.runs, 1);
  });
});
