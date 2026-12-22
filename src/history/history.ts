import fs from 'node:fs';
import path from 'node:path';
import {
  addUsage,
  costOf,
  emptyUsage,
  estimateCost,
  priceFor,
  totalTokens,
  type ModelTokenUsage,
  type PricingStore,
  type PricingTable,
} from '../costs/pricing.ts';
import { formatValue, type Logger } from '../log.ts';
import type { SubagentRun } from '../agent/types.ts';
import { errorMessage } from '../util/errors.ts';
import { DEFAULT_ROLE } from '../workflow/roles.ts';
import type { PanelVoteCounts } from '../workflow/results.ts';

/**
 * How a run ended: handed off (left the active states, or moved to a column served by another role; then the
 * finish line also carries `next_role`), continuing (still active for the same role), or stopped early.
 */
export type RunOutcome = 'handed_off' | 'continuing' | 'failed' | 'session_limit' | 'stopped' | 'stalled' | 'shutdown';

export interface RunStart {
  repo: string;
  issue: string;
  title: string;
  state: string;
  attempt: number | null;
  /** Model requested for the run: a "Model: <model>" issue label, else the role's model, else claude.model; null = Claude Code default. */
  model: string | null;
  /** Effort requested for the run: an "Effort: <level>" issue label, else the role's effort, else claude.effort; null = Claude Code default. */
  effort?: string | null;
  /** Role serving the issue's column; absent means the implicit `default` role. */
  role?: string;
  run: string;
  at: Date;
  /** Extra fields from workspace integrations (e.g. `laravel`, `boost`), appended to the line. */
  extra?: Record<string, string>;
}

export interface RunFinish {
  repo: string;
  issue: string;
  title: string;
  run: string;
  session: string | null;
  attempt: number | null;
  outcome: RunOutcome;
  /** Role that served the run; absent means the implicit `default` role. Every finish line carries it. */
  role?: string;
  /** Role of the next session; set only when the run handed off to another role. */
  nextRole?: string;
  state: string;
  reason: string;
  turns: number;
  startedAt: Date;
  finishedAt: Date;
  agentSeconds: number;
  /** Highest context fill of the session in percent; null when no window was known. Absent = not logged. */
  contextPeakPercent?: number | null;
  /** Automatic context compactions in the session. Absent = not logged. */
  contextCompacts?: number;
  /** Auto-compact window in tokens in effect for the run; null = auto. Absent = not logged. */
  autoCompactWindow?: number | null;
  /** Model requested for the run (label, role or claude.model); null = Claude Code default. Absent = not logged. */
  modelRequested?: string | null;
  /** Effort requested for the run (label, role or claude.effort); null = Claude Code default. Absent = not logged. */
  effort?: string | null;
  /** Per-model token totals of the run's session. */
  usage: Record<string, ModelTokenUsage>;
  /** Claude Code's own cost estimate, kept for comparison with model-costs.yml. */
  claudeEstimateUsd: number | null;
  /** MCP servers Symphony added that did not connect in the session. */
  mcpUnavailable?: string[];
  /** Final commit and branch of a git workspace; null when unknown. */
  headSha?: string | null;
  branch?: string | null;
  /** `tool_use` events per MCP server. */
  mcpToolCalls?: Record<string, number>;
  /** `tool_use` events per tool (built-in and MCP). */
  toolCalls?: Record<string, number>;
  /** The `toolCalls` made inside subagents (`parent_tool_use_id` set); `toolCalls` stays the total. */
  subagentToolCalls?: Record<string, number>;
  /** Skill tool calls per skill. */
  skillCalls?: Record<string, number>;
  /** Agent tool calls by subagent (`subagent_type`). */
  agentCalls?: Record<string, number>;
  /** The run's subagents (the last finished ones, oldest first); still running ones are already closed as `error`. */
  subagents?: SubagentRun[];
  /** Numeric entries of `subagent_stats` of the run's last result (undocumented in Claude Code); null/absent = none. */
  subagentStats?: Record<string, number> | null;
  /** Workspace integrations of the run (e.g. Laravel Boost) with the calls attributed to them. */
  integrations?: RunIntegration[];
}

/** An integration in a finished run: its status and its MCP tool and skill calls. */
export interface RunIntegration {
  id: string;
  status: string;
  /** Calls by bare MCP tool name. */
  tools: Record<string, number>;
  /** Calls by skill name. */
  skills: Record<string, number>;
}

/** An entry check the transition guard ran (history line `checks_finished`). */
export interface CheckFinish {
  repo: string;
  issue: string;
  run: string;
  role: string;
  target: string;
  /** The check's name for a named `checks.on_enter` entry; absent or null for a plain script. */
  name?: string | null;
  sha: string | null;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  ok: boolean;
  /** `passed`, `skipped`, `check_failed`, `check_timeout` or `check_error`. */
  result: string;
  /** Steps and host load the check script printed; omitted without them. */
  steps?: unknown[];
  load?: object;
  at: Date;
}

/** A status change the guard refused (history line `transition_denied`). */
export interface TransitionDenial {
  repo: string;
  issue: string;
  run: string;
  role: string;
  target: string;
  reason: string;
  at: Date;
}

/** A stage result the session recorded with `report_result` (history line `stage_result`). */
export interface StageResultLine {
  repo: string;
  issue: string;
  run: string | null;
  role: string;
  /** Result kind (`implementation`, `review`, …). */
  kind: string;
  verdict: string;
  /** Round of a review or test loop; null when the result is not counted. */
  round: number | null;
  /** Column the result handed the issue to. */
  target: string | null;
  /** Workflow profile that routed the result; null without one. */
  profile: string | null;
  /** Issue complexity (`S` … `XL`); null when unknown. */
  complexity: string | null;
  /** Issue type (`feature`, `bugfix`, `refactor`) from its "Type:" label; null or absent when unknown. */
  type?: string | null;
  /** Findings of the result (review and security results); 0 for other kinds. */
  findings: number;
  /** Confirmed/refuted findings of a verified review or security result; null or absent when it carries none. */
  findingsConfirmed?: number | null;
  findingsRefuted?: number | null;
  /** Mutation score (percent) of a test result that carries one; null or absent otherwise. */
  mutationScore?: number | null;
  /** Panel votes of a security result (L/XL); null or absent when it carries none. */
  panelVotes?: PanelVoteCounts | null;
  /** Blocker and major findings per category (#575); null, absent or empty when the result carries none. */
  categories?: Record<string, number> | null;
  at: Date;
}

interface RepoTotals {
  runs: number;
  tokens: number;
  costUsd: number;
  agentSeconds: number;
  /** Cost of the finished runs per issue identifier. */
  issueCosts: Map<string, number>;
}

/** One parsed line of a repository log. */
export interface HistoryEntry {
  ts: string;
  event: string;
  fields: Record<string, string>;
}

const PAIR = /([A-Za-z_][A-Za-z0-9_.-]*)=("(?:[^"\\]|\\.)*"|\S*)/g;

/** Log file name for a repository: `owner/name` → `owner_name.log`. */
export function repositoryFileName(repo: string): string {
  return `${repo.replace(/\//g, '_').replace(/[^A-Za-z0-9._-]/g, '_')}.log`;
}

export function parseHistoryLine(line: string): HistoryEntry | null {
  const fields: Record<string, string> = {};
  for (const match of line.matchAll(PAIR)) {
    const raw = match[2] ?? '';
    try {
      fields[match[1] as string] = raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
    } catch {
      fields[match[1] as string] = raw;
    }
  }
  const { ts, event } = fields;
  if (ts === undefined || event === undefined) return null;
  delete fields.ts;
  delete fields.event;
  return { ts, event, fields };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** The model that consumed the most tokens in a run. */
function primaryModel(usage: Record<string, ModelTokenUsage>): string | null {
  let best: string | null = null;
  let bestTokens = -1;
  for (const [model, tokens] of Object.entries(usage)) {
    const count = totalTokens(tokens);
    if (count > bestTokens) {
      best = model;
      bestTokens = count;
    }
  }
  return best;
}

/**
 * Continuous per-repository history: `<dir>/<owner>_<name>.log`, one `key=value` line per event.
 * A finished run writes a summary line (with running repository totals) and one line per model.
 */
export class HistoryLog {
  readonly dir: string;
  #pricing: PricingStore;
  #logger: Logger;
  #totals = new Map<string, RepoTotals>();
  #failing = false;
  #revision = 0;

  constructor(dir: string, pricing: PricingStore, logger: Logger) {
    this.dir = dir;
    this.#pricing = pricing;
    this.#logger = logger;
  }

  /** Number of lines this instance appended (or tried to append); changes whenever the logs change. */
  get revision(): number {
    return this.#revision;
  }

  fileFor(repo: string): string {
    return path.join(this.dir, repositoryFileName(repo));
  }

  runStarted(start: RunStart): void {
    this.#append(start.repo, start.at, 'run_started', {
      issue: start.issue,
      run: start.run,
      title: start.title,
      state: start.state,
      attempt: start.attempt,
      model: start.model ?? 'default',
      effort: start.effort ?? 'default',
      role: start.role ?? DEFAULT_ROLE,
      ...start.extra,
    });
  }

  runFinished(finish: RunFinish): void {
    const pricing = this.#pricing.current();
    const sum = emptyUsage();
    for (const usage of Object.values(finish.usage)) addUsage(sum, usage);
    const tokens = totalTokens(sum);
    const cost = estimateCost(pricing, finish.usage);

    const totals = this.#totalsFor(finish.repo);
    totals.runs += 1;
    totals.tokens += tokens;
    totals.costUsd += cost;
    totals.agentSeconds += finish.agentSeconds;
    totals.issueCosts.set(finish.issue, (totals.issueCosts.get(finish.issue) ?? 0) + round(cost, 4));
    // `default` like run_started; absent when the caller did not log them (older callers, tests).
    const modelRequested = finish.modelRequested === undefined ? undefined : (finish.modelRequested ?? 'default');
    const effort = finish.effort === undefined ? undefined : (finish.effort ?? 'default');

    this.#append(finish.repo, finish.finishedAt, 'run_finished', {
      issue: finish.issue,
      run: finish.run,
      session: finish.session,
      title: finish.title,
      outcome: finish.outcome,
      role: finish.role ?? DEFAULT_ROLE,
      next_role: finish.nextRole,
      state: finish.state,
      reason: finish.reason,
      attempt: finish.attempt,
      turns: finish.turns,
      model: primaryModel(finish.usage),
      models: Object.keys(finish.usage).join(',') || null,
      model_requested: modelRequested,
      effort,
      input_tokens: sum.inputTokens,
      output_tokens: sum.outputTokens,
      cache_read_tokens: sum.cacheReadTokens,
      cache_write_tokens: sum.cacheWriteTokens,
      total_tokens: tokens,
      cost_usd: round(cost, 4),
      claude_estimate_usd: finish.claudeEstimateUsd === null ? null : round(finish.claudeEstimateUsd, 4),
      agent_seconds: round(finish.agentSeconds, 1),
      context_peak_percent: finish.contextPeakPercent,
      context_compacts: finish.contextCompacts,
      auto_compact_window: finish.autoCompactWindow === undefined ? undefined : (finish.autoCompactWindow ?? 'auto'),
      head_sha: finish.headSha ?? undefined,
      branch: finish.branch ?? undefined,
      mcp_tool_calls: formatToolCalls(finish.mcpToolCalls),
      tool_calls: formatToolCalls(finish.toolCalls),
      subagent_tool_calls: formatToolCalls(finish.subagentToolCalls),
      skill_calls: formatToolCalls(finish.skillCalls),
      agent_calls: formatToolCalls(finish.agentCalls),
      subagents: finish.subagents?.length ? finish.subagents.map(compactSubagent) : undefined,
      subagent_stats: formatToolCalls(finish.subagentStats ?? undefined),
      integrations: finish.integrations?.length ? finish.integrations.map((entry) => `${entry.id}:${entry.status}`).join(',') : undefined,
      integration_tools: formatIntegrationCalls(finish.integrations, 'tools'),
      integration_skills: formatIntegrationCalls(finish.integrations, 'skills'),
      started_at: finish.startedAt,
      mcp_unavailable: finish.mcpUnavailable?.length ? finish.mcpUnavailable.join(',') : undefined,
      repo_runs: totals.runs,
      repo_tokens: totals.tokens,
      repo_cost_usd: round(totals.costUsd, 4),
      repo_agent_seconds: round(totals.agentSeconds, 1),
    });
    for (const [model, usage] of Object.entries(finish.usage)) {
      const { price, key } = priceFor(pricing, model);
      this.#append(finish.repo, finish.finishedAt, 'model_usage', {
        issue: finish.issue,
        run: finish.run,
        model,
        price: key,
        effort,
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cache_read_tokens: usage.cacheReadTokens,
        cache_write_tokens: usage.cacheWriteTokens,
        total_tokens: totalTokens(usage),
        cost_usd: round(costOf(usage, price), 4),
      });
    }
  }

  checkFinished(check: CheckFinish): void {
    this.#append(check.repo, check.at, 'checks_finished', {
      issue: check.issue,
      run: check.run,
      role: check.role,
      target: check.target,
      name: check.name ?? undefined,
      sha: check.sha ?? undefined,
      ok: check.ok,
      result: check.result,
      exit_code: check.exitCode,
      timed_out: check.timedOut || undefined,
      duration_ms: check.durationMs,
      steps: check.steps,
      load: check.load,
    });
  }

  stageResult(line: StageResultLine): void {
    const panel = line.panelVotes ?? null;
    this.#append(line.repo, line.at, 'stage_result', {
      issue: line.issue,
      run: line.run ?? undefined,
      role: line.role,
      kind: line.kind,
      verdict: line.verdict,
      round: line.round ?? undefined,
      target: line.target ?? undefined,
      profile: line.profile ?? undefined,
      complexity: line.complexity ?? undefined,
      type: line.type ?? undefined,
      findings: line.findings || undefined,
      findings_confirmed: line.findingsConfirmed ?? undefined,
      findings_refuted: line.findingsRefuted ?? undefined,
      mutation_score: line.mutationScore ?? undefined,
      panel_candidates: panel?.candidates,
      panel_confirmed: panel ? formatToolCalls(panel.confirmed) : undefined,
      panel_refuted: panel ? formatToolCalls(panel.refuted) : undefined,
      panel_single_refuted: panel?.singleRefuted,
      categories: formatToolCalls(line.categories ?? undefined),
    });
  }

  transitionDenied(denial: TransitionDenial): void {
    this.#append(denial.repo, denial.at, 'transition_denied', {
      issue: denial.issue,
      run: denial.run,
      role: denial.role,
      target: denial.target,
      reason: denial.reason,
    });
  }

  /** Other noteworthy events for the repository history (paused issue, removed workspace, …). */
  note(repo: string, event: string, fields: Record<string, unknown>): void {
    this.#append(repo, new Date(), event, fields);
  }

  /**
   * Cost of all finished runs of an issue (every role), from the repository log. The log is read once per repository;
   * finished runs are added as they are written, so the figure also holds after a restart.
   */
  issueCostUsd(repo: string, issue: string): number {
    return this.#totalsFor(repo).issueCosts.get(issue) ?? 0;
  }

  /** Running totals, read from the existing file the first time a repository is written. */
  #totalsFor(repo: string): RepoTotals {
    let totals = this.#totals.get(repo);
    if (totals === undefined) {
      totals = { runs: 0, tokens: 0, costUsd: 0, agentSeconds: 0, issueCosts: new Map() };
      for (const entry of readEntries(this.fileFor(repo))) {
        if (entry.event !== 'run_finished') continue;
        totals.runs += 1;
        totals.tokens += Number(entry.fields.total_tokens) || 0;
        totals.costUsd += Number(entry.fields.cost_usd) || 0;
        totals.agentSeconds += Number(entry.fields.agent_seconds) || 0;
        const issue = entry.fields.issue;
        if (issue !== undefined) totals.issueCosts.set(issue, (totals.issueCosts.get(issue) ?? 0) + (Number(entry.fields.cost_usd) || 0));
      }
      this.#totals.set(repo, totals);
    }
    return totals;
  }

  #append(repo: string, at: Date, event: string, fields: Record<string, unknown>): void {
    this.#revision += 1;
    let line = `ts=${at.toISOString()} event=${event} repo=${formatValue(repo)}`;
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) continue;
      line += ` ${key}=${formatValue(value)}`;
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.appendFileSync(this.fileFor(repo), `${line}\n`);
      this.#failing = false;
    } catch (error) {
      if (!this.#failing) this.#logger.warn('cannot write the repository log', { file: this.fileFor(repo), error: errorMessage(error) });
      this.#failing = true;
    }
  }
}

/** A subagent as the `subagents` field of `run_finished` carries it. */
export interface LoggedSubagent {
  type: string;
  description: string;
  status: string;
  reason: string | null;
  started_at: string | null;
  ended_at: string | null;
  duration_ms: number | null;
  context_tokens: number | null;
  /** Billed tokens: input + output + cache read + cache write. */
  tokens: number;
  tool_uses: number | null;
  models: string[];
}

function compactSubagent(run: SubagentRun) {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = run.tokens;
  return {
    type: run.subagentType,
    description: run.description,
    status: run.status,
    reason: run.reason ?? undefined,
    started_at: run.startedAt.toISOString(),
    ended_at: run.endedAt?.toISOString(),
    duration_ms: run.durationMs ?? undefined,
    context_tokens: run.contextTokens ?? undefined,
    tokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    tool_uses: run.toolUses ?? undefined,
    models: [...run.models],
  };
}

function formatToolCalls(calls: Record<string, number> | undefined): string | undefined {
  const parts = Object.entries(calls ?? {}).map(([server, count]) => `${server}:${count}`);
  return parts.length === 0 ? undefined : parts.join(',');
}

/** `laravel-boost/search-docs:3,laravel-boost/database-schema:1`; undefined without calls. */
function formatIntegrationCalls(integrations: RunIntegration[] | undefined, kind: 'tools' | 'skills'): string | undefined {
  const parts = (integrations ?? []).flatMap((entry) => Object.entries(entry[kind]).map(([name, count]) => `${entry.id}/${name}:${count}`));
  return parts.length === 0 ? undefined : parts.join(',');
}

/**
 * Parses a `name:count,…` field (tool_calls, subagent_tool_calls, skill_calls, agent_calls, mcp_tool_calls, integration_tools); the count follows the
 * last colon, so names may contain colons (`plugin:skill`). Malformed parts are skipped.
 */
export function parseCounts(value: string | undefined): Record<string, number> {
  const counts: Record<string, number> = {};
  if (value === undefined || value === '') return counts;
  for (const part of value.split(',')) {
    const at = part.lastIndexOf(':');
    const count = Number(part.slice(at + 1));
    if (at <= 0 || !Number.isFinite(count)) continue;
    const name = part.slice(0, at);
    counts[name] = (counts[name] ?? 0) + count;
  }
  return counts;
}

/** Parses the `subagents` field of `run_finished`; absent, malformed or non-array values give `[]`, bad elements are skipped. */
export function parseSubagents(value: string | undefined): LoggedSubagent[] {
  if (value === undefined || value === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const text = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const out: LoggedSubagent[] = [];
  for (const raw of parsed) {
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.type !== 'string' || typeof item.status !== 'string') continue;
    out.push({
      type: item.type,
      description: text(item.description) ?? '',
      status: item.status,
      reason: text(item.reason),
      started_at: text(item.started_at),
      ended_at: text(item.ended_at),
      duration_ms: num(item.duration_ms),
      context_tokens: num(item.context_tokens),
      tokens: num(item.tokens) ?? 0,
      tool_uses: num(item.tool_uses),
      models: Array.isArray(item.models) ? item.models.filter((m): m is string => typeof m === 'string') : [],
    });
  }
  return out;
}

/** Parsed lines per log file, reused while size and mtime are unchanged (the logs are append-only). */
const parsedFiles = new Map<string, { stamp: string; entries: HistoryEntry[] }>();

/** Entries of one log file. The returned array and its entries are shared; callers must not mutate them. */
function readEntries(file: string): HistoryEntry[] {
  let text: string;
  let stamp: string;
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.size}:${stat.mtimeMs}`;
    const cached = parsedFiles.get(file);
    if (cached !== undefined && cached.stamp === stamp) return cached.entries;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    parsedFiles.delete(file);
    return [];
  }
  const entries: HistoryEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const entry = parseHistoryLine(line);
    if (entry !== null) entries.push(entry);
  }
  parsedFiles.set(file, { stamp, entries });
  return entries;
}

export interface HistoryFile {
  repo: string;
  file: string;
  bytes: number;
}

/** Repository logs in a directory, with the repository taken from the lines themselves. */
export function listHistoryFiles(dir: string): HistoryFile[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('.log'));
  } catch {
    return [];
  }
  const files: HistoryFile[] = [];
  for (const name of names.sort()) {
    const file = path.join(dir, name);
    const first = readEntries(file)[0];
    const repo = first?.fields.repo ?? name.replace(/\.log$/, '');
    files.push({ repo, file, bytes: fs.statSync(file).size });
  }
  return files;
}

export function readHistory(dir: string, repo: string | null): { files: HistoryFile[]; entries: HistoryEntry[] } {
  const files = listHistoryFiles(dir).filter((f) => repo === null || f.repo.toLowerCase() === repo.toLowerCase());
  const entries = files.flatMap((f) => readEntries(f.file)).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { files, entries };
}

interface Aggregate {
  runs: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
  cost_usd: number;
  agent_seconds: number;
}

function emptyAggregate(): Aggregate {
  return { runs: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, total_tokens: 0, cost_usd: 0, agent_seconds: 0 };
}

function addTokens(target: Aggregate, usage: ModelTokenUsage, cost: number): void {
  target.input_tokens += usage.inputTokens;
  target.output_tokens += usage.outputTokens;
  target.cache_read_tokens += usage.cacheReadTokens;
  target.cache_write_tokens += usage.cacheWriteTokens;
  target.total_tokens += totalTokens(usage);
  target.cost_usd += cost;
}

function finish<T extends Aggregate>(value: T): T {
  return { ...value, cost_usd: round(value.cost_usd, 4), agent_seconds: round(value.agent_seconds, 1) };
}

function localDate(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function usageFromFields(fields: Record<string, string>): ModelTokenUsage {
  return {
    inputTokens: Number(fields.input_tokens) || 0,
    outputTokens: Number(fields.output_tokens) || 0,
    cacheReadTokens: Number(fields.cache_read_tokens) || 0,
    cacheWriteTokens: Number(fields.cache_write_tokens) || 0,
  };
}

/**
 * Statistics for the logs page. Costs are recomputed from the logged per-model tokens with the
 * current model-costs.yml, so every figure follows the current price mapping.
 */
export function computeHistoryStats(entries: HistoryEntry[], pricing: PricingTable, recentLimit = 200) {
  // Per-run usage from the model lines.
  const runUsage = new Map<string, Array<{ model: string; usage: ModelTokenUsage; cost: number }>>();
  const models = new Map<string, Aggregate & { model: string; price: string; runIds: Set<string> }>();
  for (const entry of entries) {
    if (entry.event !== 'model_usage') continue;
    const model = entry.fields.model ?? 'unknown';
    const usage = usageFromFields(entry.fields);
    const { price, key } = priceFor(pricing, model);
    const cost = costOf(usage, price);
    const run = entry.fields.run ?? `${entry.ts}`;
    runUsage.set(run, [...(runUsage.get(run) ?? []), { model, usage, cost }]);
    let aggregate = models.get(model);
    if (aggregate === undefined) {
      aggregate = { ...emptyAggregate(), model, price: key, runIds: new Set() };
      models.set(model, aggregate);
    }
    aggregate.runIds.add(run);
    addTokens(aggregate, usage, cost);
  }

  const totals = { ...emptyAggregate(), issues: 0, repositories: 0, first_at: null as string | null, last_at: null as string | null };
  const repos = new Map<string, Aggregate & { repo: string; issues: Set<string>; last_at: string | null }>();
  const issues = new Map<string, Aggregate & { issue: string; repo: string; title: string; first_started_at: string | null; last_finished_at: string | null; last_outcome: string | null; last_state: string | null }>();
  const days = new Map<string, Aggregate & { date: string }>();

  for (const entry of entries) {
    totals.first_at ??= entry.ts;
    totals.last_at = entry.ts;
    if (entry.event !== 'run_finished') continue;
    const repo = entry.fields.repo ?? 'unknown';
    const issueKey = entry.fields.issue ?? 'unknown';
    const seconds = Number(entry.fields.agent_seconds) || 0;
    const parts = runUsage.get(entry.fields.run ?? '') ?? [];

    let repoAgg = repos.get(repo);
    if (repoAgg === undefined) {
      repoAgg = { ...emptyAggregate(), repo, issues: new Set(), last_at: null };
      repos.set(repo, repoAgg);
    }
    let issueAgg = issues.get(issueKey);
    if (issueAgg === undefined) {
      issueAgg = { ...emptyAggregate(), issue: issueKey, repo, title: '', first_started_at: null, last_finished_at: null, last_outcome: null, last_state: null };
      issues.set(issueKey, issueAgg);
    }
    const date = localDate(entry.ts);
    let dayAgg = days.get(date);
    if (dayAgg === undefined) {
      dayAgg = { ...emptyAggregate(), date };
      days.set(date, dayAgg);
    }

    for (const target of [totals, repoAgg, issueAgg, dayAgg]) {
      target.runs += 1;
      target.agent_seconds += seconds;
      for (const part of parts) addTokens(target, part.usage, part.cost);
    }
    repoAgg.issues.add(issueKey);
    repoAgg.last_at = entry.ts;
    issueAgg.title = entry.fields.title ?? issueAgg.title;
    issueAgg.first_started_at ??= entry.fields.started_at ?? entry.ts;
    issueAgg.last_finished_at = entry.ts;
    issueAgg.last_outcome = entry.fields.outcome ?? null;
    issueAgg.last_state = entry.fields.state ?? null;
  }
  totals.issues = issues.size;
  totals.repositories = repos.size;

  return {
    totals: finish(totals),
    models: [...models.values()]
      .map(({ runIds, ...rest }) => finish({ ...rest, runs: runIds.size }))
      .sort((a, b) => b.cost_usd - a.cost_usd),
    repositories: [...repos.values()]
      .map(({ issues: set, ...rest }) => finish({ ...rest, issues: set.size }))
      .sort((a, b) => b.cost_usd - a.cost_usd),
    issues: [...issues.values()].map((value) => finish(value)).sort((a, b) => ((a.last_finished_at ?? '') < (b.last_finished_at ?? '') ? 1 : -1)),
    days: [...days.values()].map((value) => finish(value)).sort((a, b) => (a.date < b.date ? 1 : -1)),
    recent: entries
      .filter((entry) => entry.event !== 'model_usage')
      .slice(-recentLimit)
      .reverse()
      .map((entry) => ({ ts: entry.ts, event: entry.event, ...entry.fields })),
  };
}

export type HistoryStats = ReturnType<typeof computeHistoryStats>;
