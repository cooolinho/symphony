import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { BrainAccessLog, type BrainAccess, type BrainAccessPage, type BrainAccessQuery, type BrainClash } from '../brain/access-log.ts';
import { listClashes, type BrainClashView } from '../brain/clashes.ts';
import { createVaultGit, lastVaultCommit, vaultCommitCount } from '../brain/git.ts';
import { BrainIndex, candidatesOf, foldersOf, graphAround, vitalsCounts, vitalsDerived, type BrainCandidate, type BrainGraph, type BrainVitals } from '../brain/index.ts';
import { writeIssueSummary } from '../brain/issue-summary.ts';
import { CATEGORY_TAG_PREFIX } from '../brain/review-recurrence.ts';
import type { ReviewLessonRef } from '../history/analytics.ts';
import { approveCandidate, rejectCandidate, revertDecision, type PromoteOptions, type PromoteResult } from '../brain/promote.ts';
import { RateLimitLog, rateLimitKey, type RateLimitRecord } from '../budget/rate-limit-log.ts';
import { BRAIN_BACKFILL_COMMITS, brainCommitEntries, brainConflictEntry, recentVaultCommits } from '../changes/brain.ts';
import { ChangeStore } from '../changes/store.ts';
import { buildChangesPage, type ClashStatus } from '../changes/feed.ts';
import type { ChangeEntry, ChangeFile, ChangeFilter, ChangesPage, ChangesQuery } from '../changes/types.ts';
import { childEnvironment } from '../agent/env.ts';
import { chooseRoleEffort, chooseRoleModel, effectiveCompactWindow } from '../agent/model.ts';
import { type ActivitySource, collectActivity } from './activity.ts';
import { classify } from '../workflow/classify.ts';
import { MODEL_FAMILIES, modelFamilyOf } from '../agent/rate-limit.ts';
import { contextWindowSuffix } from '../agent/model-name.ts';
import type { AgentEvent, AgentRunner, ContextSnapshot, IntegrationReport, SubagentRun, TokenUsage } from '../agent/types.ts';
import { contextWindowFor, estimateCost, totalTokens, type ModelTokenUsage, type PricingStore } from '../costs/pricing.ts';
import { readHistory, type HistoryEntry, type HistoryLog, type RunOutcome, type RunStart } from '../history/history.ts';
import {
  buildDurationModel,
  forecastDurations,
  issueForecastJson,
  totalForecastJson,
  type DurationForecast,
  type DurationModel,
} from '../history/duration-forecast.ts';
import { durationOpenIssues } from './duration-input.ts';
import { budgetAlerts, budgetReport, usageFromHistory, type BudgetAlert, type BudgetReport, type BudgetUsage } from '../budget/forecast.ts';
import { fiveHourSeries, type FiveHourRange, type FiveHourSeries } from '../budget/five-hour-series.ts';
import { readTranscript, type TranscriptChunk } from '../agent/transcript.ts';
import { defaultIntegrations } from '../integrations/registry.ts';
import type { WorkspaceIntegration } from '../integrations/types.ts';
import type { Logger } from '../log.ts';
import {
  addRepositoryOverride,
  applyRepositoryOrderUpdate,
  configuredRepositoryOrder,
  effectiveRepositories,
  isAddableRepositoryName,
  parseAddRepositoryBody,
  pauseRepositoryOverride,
  removeRepositoryOverride,
  repositoryListChanges,
  resumeRepositoryOverride,
  type RepositoryOverrideChange,
  NO_REPOSITORY_OVERRIDES,
  repositoryBaseNames,
  repositoryOverridesStored,
  type RepositoryOverrides,
  openIssueCounts,
  repositoryOrderJson,
  sameRepositoryOrder,
  type RepositoryOrderSource,
} from './repository-order.ts';
import { getTrackerFactory } from '../tracker/registry.ts';
import type { AutoMergeResult, BoardLink, Issue, MergeWatch, RepositorySetupCheck, StandardLabelsResult, TrackedResult, TrackerAdapter } from '../tracker/types.ts';
import { prepareBrain } from '../brain/vault.ts';
import { SerialQueue, settledWithin } from '../util/async.ts';
import { SymphonyError, errorMessage } from '../util/errors.ts';
import { numericEntries, truncate } from '../util/text.ts';
import { SYMPHONY_VERSION } from '../version.ts';
import { diffStat, type CommitStat } from '../workspace/changes.ts';
import { describeHolder, type LockResult } from '../workspace/lock.ts';
import { WorkspaceManager, type HookIssue, type Workspace } from '../workspace/manager.ts';
import type { ServiceConfig } from '../workflow/config.ts';
import { profileFor } from '../workflow/profile.ts';
import { roleFor, roleName, type RoleConfig } from '../workflow/roles.ts';
import { parseCriteria, uniqueCriteria } from '../workflow/criteria.ts';
import { internalResult, panelVoteCounts, renderResultComment, severeCategoryCounts, verificationCounts, type ResultMeta } from '../workflow/results.ts';
import type { EffectiveWorkflow, WorkflowLoadError } from '../workflow/store.ts';
import { skipCheckProblems, skipReason, stageSkip, type StageSkip } from './skip.ts';
import { checkTimeoutBackoffMs } from './check-backoff.ts';
import {
  attemptOf,
  CHECK_TIMEOUT_HEAD_POLL_MS,
  CHECK_TIMEOUT_LIMIT,
  CHECK_TIMEOUT_MAX_HEADS,
  CHECK_TIMEOUT_SETTLE_MS,
  CHECK_TIMEOUT_SETTLE_TICK_MS,
  renderCheckTimeoutComment,
  sameStand,
  type CheckTimeoutHooks,
  type CheckTimeoutState,
} from './check-timeouts.ts';
import { nextStageProblems, unknownBoardColumns, validateDispatch } from '../workflow/validate.ts';
import {
  CONTINUATION_DELAY_MS,
  MAX_TIMER_MS,
  failureBackoffMs,
  hasRequiredFields,
  hasRequiredLabels,
  isActiveState,
  isRoutable,
  isTerminalState,
  issueRepositoryKey,
  routableWhileRunning,
  sessionLimitWaitMs,
  stateLimit,
  waitingForSubIssues,
} from './eligibility.ts';
import { normalizeStateName } from '../workflow/config.ts';
import { planDispatch, type PlanIssue, type PlanItem, type PlanRetry } from './dispatch-plan.ts';
import { createGuard, entryChecksFor, type CheckCache, type CheckRecord, type GateRun } from './guard.ts';
import { IssueArchive, type ArchivedIssue } from './issue-archive.ts';
import {
  activeReservations,
  applyLimitUpdate,
  effectiveAgentLimits,
  hasLimitOverride,
  heldForOtherRoles,
  limitsJson,
  limitsSummary,
  NO_LIMIT_OVERRIDE,
  reservationProblem,
  sameLimitOverride,
  slotProblems,
  withAgentLimits,
  type AgentLimitOverride,
} from './limits.ts';
import { LabelSyncStore, planLabelSync } from './label-sync.ts';
import { parseLabelsLine } from '../workflow/labels-line.ts';
import { isCreatableLabel } from '../tracker/github-project/labels.ts';
import { RuntimeStateStore, runtimeStateFile, type IssueCounters, type ModelHold, type OperatorHold, type PersistedPause, type RuntimeState } from './runtime-state.ts';
import { buildTeamView, type TeamSubagent, type TeamView } from '../http/team.ts';
import { buildStageHistory, criterionRows, resultRows, type PersistedResult } from './stage-history.ts';
import { blockedBucketColumns, derivePipeline, type PipelineStage, type StageSession } from './pipeline.ts';
import { applySubagent, closeSubagents, copyOf, emptySubagents, subagentJson, subagentsJson, type SubagentBoard } from './subagents.ts';
import { copyToolUsage, countToolUse, emptyToolUsage, integrationJson, integrationUsage, type ToolUsage } from './tool-usage.ts';
import { checkStatusReporter, readGitHead, runAgentAttempt, type RunPhase, type WorkerOutcome } from './worker.ts';
import { interruptedLabels, interruptedTransition, statusUpdatedAt, type InterruptedTransition } from './recovery.ts';
import { applyTransitionLabels, RESULT_TOOL } from './result-tool.ts';
import { securityBaseRef } from './security.ts';
import { readWatchdogStatus } from '../watchdog/heartbeat.ts';

export interface Clock {
  now(): Date;
  monotonicMs(): number;
}

export interface Timers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = { now: () => new Date(), monotonicMs: () => performance.now() };
export const systemTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/** What the orchestrator needs from the workflow store (a fake in tests). */
export interface WorkflowSource {
  readonly path: string;
  readonly current: EffectiveWorkflow;
  readonly lastError: WorkflowLoadError | null;
  refreshIfChanged(): Promise<void>;
}

export type RestartResult =
  | { ok: true; issueIdentifier: string; previous: 'retrying' | 'paused' }
  | { ok: false; reason: 'not_found' | 'running' | 'stopping' | 'not_waiting' };

export type PauseResult =
  | { ok: true; issueIdentifier: string; previous: 'running' | 'retrying' | 'queued' | 'paused' }
  | { ok: false; reason: 'not_found' | 'already_paused' | 'stopping' };

export type ResumeResult = { ok: true; issueIdentifier: string } | { ok: false; reason: 'not_found' | 'not_paused' | 'stopping' };

/** Slot counts of a force-start: `running` includes the forced sessions, `limit` is agent.max_concurrent_agents. */
export interface ForceSlots {
  running: number;
  forced: number;
  limit: number;
}

export type ForceResult =
  | { ok: true; issueIdentifier: string; previous: 'queued' | 'retrying' | 'paused'; slots: ForceSlots }
  | { ok: false; reason: 'not_found' | 'running' | 'stopping' | 'blocked' | 'not_eligible' | 'invalid_workflow' | 'tracker_error' | 'spawn_failed'; message: string }
  | { ok: false; reason: 'model_held'; message: string; model: string }
  | { ok: false; reason: 'repository_held'; message: string; repository: string };

export type ModelControlResult =
  | { ok: true; model: string; issues: number }
  | { ok: false; reason: 'unknown_model' | 'already_paused' | 'not_paused' | 'stopping' };

export type AgentSettingsResult =
  | { ok: true; changed: boolean; limits: ReturnType<typeof limitsJson> }
  | { ok: false; reason: 'invalid'; message: string }
  | { ok: false; reason: 'stopping' };

/** One row of the repository list (#690/#692), with the last setup check of the repository (null before one). */
export interface RepositoryRow {
  name: string;
  rank: number;
  paused: boolean;
  source: RepositoryOrderSource;
  open_issues?: number;
  check: RepositorySetupCheck | null;
}

/** The answer of every repository action (#692): the list after the action, plus the check or labels it produced. */
export type RepositoriesResult =
  | {
      ok: true;
      changed: boolean;
      source: RepositoryOrderSource;
      customized: boolean;
      repositories: RepositoryRow[];
      check?: RepositorySetupCheck;
      labels?: StandardLabelsResult;
    }
  | { ok: false; reason: 'invalid' | 'not_found' | 'tracker_error'; message: string }
  | { ok: false; reason: 'no_access'; message: string; check: RepositorySetupCheck }
  | { ok: false; reason: 'stopping' };

export type RepositoryOrderResult = RepositoriesResult;

export type AdapterFactory = (config: ServiceConfig, env: NodeJS.ProcessEnv, logger: Logger) => TrackerAdapter;

export interface OrchestratorDeps {
  workflow: WorkflowSource;
  runner: AgentRunner;
  logger: Logger;
  env: NodeJS.ProcessEnv;
  /** Root for session transcripts (`<logDir>/sessions/...`), or null. */
  logDir: string | null;
  clock?: Clock;
  timers?: Timers;
  createAdapter?: AdapterFactory;
  /** model-costs.yml; without it costs fall back to Claude Code's own estimate. */
  pricing?: PricingStore | null;
  /** Per-repository run history; null disables it. */
  history?: HistoryLog | null;
  /** Workspace integrations prepared before each session; defaults to the registry. */
  integrations?: readonly WorkspaceIntegration[];
  /** Reads all repository logs for the duration forecast model; defaults to `readHistory(dir, null).entries`. */
  readHistoryEntries?: (dir: string) => HistoryEntry[];
}

/** `paused`: the operator paused the issue; `model_hold`: the operator paused the issue's model. */
type StopKind = 'terminal' | 'inactive' | 'unroutable' | 'missing' | 'stalled' | 'shutdown' | 'paused' | 'model_hold';

interface StopRequest {
  kind: StopKind;
  cleanupWorkspace: boolean;
  reason: string;
  atMs: number;
}

interface RunningEntry {
  issueId: string;
  identifier: string;
  /** Repository for the history log (`owner/name`, or `unknown`). */
  repo: string;
  /** Short id tying the history lines of one run together. */
  runId: string;
  /** Role serving the issue's column at dispatch (`default` without a matching role); fixed for the run. */
  role: string;
  /** The role's configuration at dispatch (`on_missing_result`, its columns); null for the implicit `default` role. */
  roleConfig: RoleConfig | null;
  /** The session recorded its stage result (`report_result` posted the result comment). */
  resultRecorded: boolean;
  /** The recorded result moved the issue (false when the move after the comment failed). */
  resultMoved: boolean;
  /** Started by the operator in an extra slot (`forceStart`): holds no slot of the limits, for this session only. */
  forced: boolean;
  /** Logger for this run's agent events, tagged with `run_id` and `role`. */
  runLog: Logger;
  issue: Issue;
  attempt: number | null;
  startedAt: Date;
  startedAtMs: number;
  /** When the run left PreparingWorkspace; stall detection counts from here until the first agent event. */
  preparedAtMs: number | null;
  phase: RunPhase;
  workspacePath: string | null;
  /** Model the agent session reported at startup (`session_configured`). */
  model: string | null;
  /** Model requested at dispatch (label, role or claude.model); null = Claude Code default. */
  requestedModel: string | null;
  /** Effort requested at dispatch (label, role or claude.effort); null = Claude Code default. */
  effort: string | null;
  /** Auto-compact window in tokens that applies to the run; null = auto. */
  autoCompactWindow: number | null;
  sessionId: string | null;
  threadId: string | null;
  turnId: string | null;
  turnCount: number;
  pid: number | null;
  lastEvent: string | null;
  lastEventAt: Date | null;
  lastEventAtMs: number | null;
  lastMessage: string | null;
  tokens: TokenUsage;
  reported: TokenUsage;
  /** Estimated cost with model-costs.yml (Claude Code's estimate when no price table is configured). */
  costUsd: number;
  reportedCostUsd: number;
  claudeEstimateUsd: number;
  modelUsage: Record<string, ModelTokenUsage>;
  /** Context fill level as of the latest model call; null before the first one. */
  context: ContextSnapshot | null;
  /** MCP servers Symphony added that did not connect in the session. */
  mcpUnavailable: string[];
  /** `run_started` line waiting for the integrations' fields; written once they ran, or when the run ends first. */
  pendingStart: RunStart | null;
  /** `tool_use` events per MCP server (`mcp__<server>__<tool>`); built-in tools are not counted. */
  mcpToolCalls: Record<string, number>;
  /** `tool_use` events per tool and Skill tool calls per skill, built-in tools included. */
  toolUsage: ToolUsage;
  /** The subagents of the session: those running and the last ten finished. */
  subagents: SubagentBoard;
  /** Numeric `subagent_stats` of the latest result (undocumented in Claude Code); null = none seen. */
  subagentStats: Record<string, number> | null;
  /** What the workspace integrations (e.g. Laravel Boost) set up for the session. */
  integrations: IntegrationReport[];
  /** Skills Claude Code loaded at session start (`session_configured`); null until then. */
  sessionSkills: string[] | null;
  headSha: string | null;
  branch: string | null;
  /** Set while an entry check runs: how many ran at the same time at most. */
  checkGate: CheckGateToken | null;
  controller: AbortController;
  stop: StopRequest | null;
  done: Promise<void>;
}

interface RetryEntry {
  issueId: string;
  identifier: string;
  url: string | null;
  attempt: number;
  kind: 'continuation' | 'failure' | 'session_limit';
  dueAtMs: number;
  dueAt: Date;
  error: string | null;
  /** The session limit behind a `session_limit` retry; null for the other kinds. */
  limit: SessionLimitState | null;
  /** Requeued because the dispatch plan gave the slot to another issue: it still competes for the next free one. */
  queued: boolean;
  timer: unknown;
}

/** A session-limit failure as the retry queue keeps it (GET /api/v1/state `retrying[].limit`). */
interface SessionLimitState {
  window: string | null;
  /** `model`: only `model` is limited; the issue waits for the end of the model's hold, not for a quick retry. */
  scope: 'account' | 'model';
  /** Model family of a `model` limit; null for `account`. */
  model: string | null;
  resetsAt: Date | null;
  source: 'event' | 'message' | null;
  /** The original Claude message; the entry's `error` is replaced by queue-state texts such as "waiting for a free slot (2/2 busy)". */
  text: string;
  /** Consecutive session-limit failures of this claim, including this one. */
  hits: number;
  /** agent.max_session_limit_retries when this entry was scheduled. */
  maxRetries: number;
  /** Retries used up: the entry waits for the reset (`due_at` = reset + SESSION_LIMIT_RESET_BUFFER_MS). */
  waiting: boolean;
  overageDisabledReason: string | null;
  /** When the failure was observed. */
  observedAt: Date;
}

function limitJson(limit: SessionLimitState | null) {
  if (limit === null) return null;
  return {
    window: limit.window,
    scope: limit.scope,
    model: limit.model,
    resets_at: limit.resetsAt?.toISOString() ?? null,
    source: limit.source,
    text: limit.text,
    hits: limit.hits,
    max_retries: limit.maxRetries,
    waiting: limit.waiting,
    overage_disabled_reason: limit.overageDisabledReason,
    observed_at: limit.observedAt.toISOString(),
  };
}

/**
 * One entry of an issue's execution timeline (GET /api/v1/<identifier>/timeline): agent events, phase
 * transitions and lifecycle steps of the orchestrator (`run_dispatched`, `run_finished`, `retry_scheduled`,
 * `issue_paused`). `seq` grows per issue, so clients can ask for the entries after the last one they have.
 */
export interface TimelineEvent {
  seq: number;
  at: string;
  kind: 'lifecycle' | 'phase' | 'agent';
  event: string;
  /** Severity the orchestrator logs this event with. */
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string | null;
  run: string | null;
  turn: number | null;
  detail: Record<string, unknown> | null;
}

/** One agent session (run) of a claimed issue. */
interface SessionInfo {
  run: string;
  attempt: number | null;
  role: string;
  state: string;
  /** Model chosen at dispatch; null = Claude Code default (the session reports the actual one). */
  model: string | null;
  /** Effort chosen at dispatch; null = Claude Code default. */
  effort: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  outcome: RunOutcome | null;
  /** JSONL transcript of the session, or null when transcripts are disabled. */
  transcript: string | null;
  /** The subagents of the run (the last finished ones); filled when the run ends, empty while it runs. */
  subagents: SubagentRun[];
}

/** Board fields of an issue kept while it is claimed, so retrying and paused issues keep their context. */
interface IssueMeta {
  state: string;
  /** First non-empty description line only, enough for `parseIssueCommand` via `roleFor`. */
  description: string | null;
  labels: string[];
  priority: number | null;
  createdAt: Date | null;
  blockedBy: Issue['blocked_by'];
  dispatchNote: string | null;
  parent: unknown;
  subIssues: unknown[];
  /** Branch the tracker links to the issue; null when none. */
  branchName: string | null;
  /** The checkboxes under the body's criteria headings, read before the description is cut. */
  criteria: Array<{ text: string; checked: boolean }>;
}

/** First non-empty line of a description; what command detection and the pipeline need. */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** Why an issue was paused, for the timeline entry of its Resume. */
function pausedBecause(paused: PausedEntry): string {
  if (paused.source === 'operator') return 'by the operator';
  if (paused.source === 'budget') return 'because its cost budget was used up';
  if (paused.source === 'check_timeout') return 'because its entry check timed out twice on the same commit';
  return `after ${paused.continuations} continuation session(s)`;
}

function firstLine(text: string | null): string | null {
  return text?.split(/\r?\n/).find((line) => line.trim() !== '') ?? null;
}

function issueMeta(issue: Issue, criteriaHeadings: readonly string[] | undefined): IssueMeta {
  return {
    criteria: uniqueCriteria(parseCriteria(issue.description, criteriaHeadings)).map(({ text, checked }) => ({ text, checked })),
    state: issue.state,
    description: firstLine(issue.description),
    labels: issue.labels,
    priority: issue.priority,
    createdAt: issue.created_at,
    blockedBy: issue.blocked_by,
    dispatchNote: typeof issue.native_ref?.dispatch_note === 'string' ? issue.native_ref.dispatch_note : null,
    parent: issue.native_ref?.parent ?? null,
    subIssues: Array.isArray(issue.native_ref?.sub_issues) ? issue.native_ref.sub_issues : [],
    branchName: issue.branch_name,
  };
}

/** `issue` object of GET /api/v1/<identifier>. */
function metaJson(meta: IssueMeta | null, missing: readonly string[] = []) {
  if (meta === null) return null;
  return {
    state: meta.state,
    labels: meta.labels,
    priority: meta.priority,
    blocked_by: meta.blockedBy,
    dispatch_note: meta.dispatchNote,
    parent: meta.parent,
    sub_issues: meta.subIssues,
    branch_name: meta.branchName ?? null,
    /** Names of the issue's `Labels:` line the repository does not have (a hint, it blocks nothing). */
    missing_labels: [...missing],
  };
}

/** Per-issue debugging context kept while the issue is claimed. */
interface IssueRecord {
  identifier: string;
  url: string | null;
  title: string;
  repo: string | null;
  workspacePath: string | null;
  runs: number;
  /** Continuation sessions dispatched since the issue was claimed (agent.max_continuations). */
  continuations: number;
  /** Consecutive session-limit failures; reset by every run that ends without one. */
  sessionLimitHits: number;
  /** Consecutive runs that ended on a timed-out or busy hand-off check; reset by every run that ends otherwise. */
  checkTimeoutHits: number;
  lastError: string | null;
  /** Execution timeline of the claim, the newest TIMELINE_EVENTS entries. */
  timeline: TimelineEvent[];
  nextSeq: number;
  /** Sessions of the claim, the newest MAX_SESSIONS. */
  sessions: SessionInfo[];
  /** Commit, branch and MCP tool usage of the running or last run. */
  lastRun: RunTrace | null;
  /** Passing entry-check results per HEAD and script (docs/configuration.md#checks); in memory, dropped with the claim. */
  checkCache: CheckCache;
  /** The latest entry check of any run for this issue. */
  lastCheck: CheckRecord | null;
  /** The newest entry gate of the current run: running, or finished until the next gate or run. */
  gate: GateRun | null;
  /** Board fields of the issue at the last dispatch or reconcile; null before the first dispatch. */
  meta: IssueMeta | null;
  /** The issue's stage results as the latest result-driven session saw or reported them; empty before the first one. */
  results: PersistedResult[];
}

interface RunTrace {
  headSha: string | null;
  branch: string | null;
  mcpToolCalls: Record<string, number>;
  toolUsage: ToolUsage;
  integrations: IntegrationReport[];
  sessionSkills: string[] | null;
  /** MCP servers that did not connect at session start. */
  mcpUnavailable: string[];
  subagents: SubagentBoard;
  subagentStats: Record<string, number> | null;
}

function traceOf(entry: RunningEntry): RunTrace {
  return {
    headSha: entry.headSha,
    branch: entry.branch,
    mcpToolCalls: { ...entry.mcpToolCalls },
    toolUsage: copyToolUsage(entry.toolUsage),
    integrations: entry.integrations,
    sessionSkills: entry.sessionSkills,
    mcpUnavailable: [...entry.mcpUnavailable],
    subagents: { running: new Map(entry.subagents.running), finished: [...entry.subagents.finished] },
    subagentStats: entry.subagentStats === null ? null : { ...entry.subagentStats },
  };
}

function traceJson(trace: RunTrace | null) {
  if (trace === null) return null;
  return {
    head_sha: trace.headSha,
    branch: trace.branch,
    mcp_tool_calls: trace.mcpToolCalls,
    tool_calls: trace.toolUsage.tools,
    subagent_tool_calls: trace.toolUsage.subagentTools,
    skill_calls: trace.toolUsage.skills,
    agent_calls: trace.toolUsage.agents,
    subagents: subagentsJson(trace.subagents),
    subagent_stats: trace.subagentStats,
    integrations: trace.integrations.map((report) => integrationJson(report, trace.toolUsage, trace.sessionSkills, trace.mcpUnavailable)),
  };
}

function gateJson(gate: GateRun | null, nowMs: number) {
  if (gate === null) return null;
  return {
    target: gate.target,
    role: gate.role,
    sha: gate.sha,
    started_at: gate.startedAt.toISOString(),
    finished_at: gate.finishedAt?.toISOString() ?? null,
    checks: gate.checks.map((check) => ({
      name: check.name,
      status: check.status,
      started_at: check.startedAt?.toISOString() ?? null,
      duration_ms: check.status === 'running' && check.startedAt !== null ? Math.max(0, nowMs - check.startedAt.getTime()) : check.durationMs,
      timeout_ms: check.timeoutMs,
      cached: check.cached,
      exit_code: check.exitCode,
      output: check.output,
    })),
  };
}

function checkJson(check: CheckRecord | null) {
  if (check === null) return null;
  return {
    target: check.target,
    name: check.name,
    role: check.role,
    sha: check.sha,
    ok: check.ok,
    result: check.result,
    exit_code: check.exitCode,
    timed_out: check.timedOut,
    duration_ms: check.durationMs,
    finished_at: check.finishedAt.toISOString(),
  };
}

/** The newest agent events with a message, for the dashboard. */
function recentEvents(timeline: TimelineEvent[]) {
  return timeline
    .filter((event) => event.kind === 'agent' && event.message !== null)
    .slice(-RECENT_EVENTS)
    .map((event) => ({ at: event.at, event: event.event, message: event.message }));
}

/** `mcp__<server>__<tool>` → `<server>`; null for built-in tools. */
function mcpServerOf(tool: string): string | null {
  const match = /^mcp__(.+?)__/.exec(tool);
  return match?.[1] ?? null;
}

/**
 * A paused issue: claimed, but not running or retrying. `continuations`: held back after agent.max_continuations,
 * lifted by any change on the board. `operator`: paused from the dashboard, lifted only by Resume, a terminal state or
 * leaving the board. `check_timeout`: the entry check timed out twice in a row on the same commit; lifted by Resume, a
 * change on the board or a new commit (#706). All but `budget` are persisted in the runtime state file.
 */
interface PausedEntry {
  issueId: string;
  identifier: string;
  url: string | null;
  title: string | null;
  state: string;
  updatedAtMs: number | null;
  continuations: number;
  pausedAt: Date;
  /** `budget`: the issue's cost reached agent.max_issue_cost_usd. */
  source: 'continuations' | 'operator' | 'budget' | 'check_timeout';
  /**
   * Monotonic end of the window in which `updated_at` is adopted instead of compared, because Symphony's own label and
   * comment change it; Infinity while they are written, null = the pause compares.
   */
  settleUntilMs: number | null;
  /** The comment of a `check_timeout` pause; `pending` also after a failed one (a restart tries again). */
  notice: 'none' | 'pending' | 'sent';
  /** When the comment was posted; null when it was not. */
  noticeAt: Date | null;
  /** This process already tried to write the comment. */
  noticeStarted: boolean;
  /** HEAD of the pull request when the issue was paused; null when unknown. */
  remoteHead: string | null;
  /** When the HEADs of a `check_timeout` pause were last looked up (monotonic). */
  remoteCheckedAtMs: number | null;
  /** Retry attempt of the claim when it was paused; Resume starts with it. */
  attempt: number | null;
  /** Cost and cap of a `budget` pause. */
  budget?: IssueBudget;
}

/** An issue's cost against agent.max_issue_cost_usd, both in USD. */
interface IssueBudget {
  costUsd: number;
  limitUsd: number;
}

/** What holds a model: a limit (until its reset) or the operator (until the release). */
type ActiveHold = { model: string; source: 'limit' | 'operator'; since: Date; until: Date | null };

/** Session-limit windows that apply to the whole account; a wait for one of them pauses new dispatches. */
const ACCOUNT_WIDE_WINDOWS = new Set(['five_hour', 'seven_day']);

/** New dispatches are held back while a worker waits for an account-wide session limit to reset. */
interface DispatchGate {
  until: Date;
  window: string;
  issueIdentifier: string;
}

const RECENT_EVENTS = 50;
/**
 * Ticks the first start of an issue (one that never ran: no runs, no results, no archive) waits for a failing label
 * sync of its `Labels:` line before it starts without. Later starts never wait.
 */
const LABEL_SYNC_HOLD_TICKS = 3;
const TIMELINE_EVENTS = 2000;
const MAX_SESSIONS = 20;
const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
/** Lifecycle events logged at info level; everything else is debug. */
const LIFECYCLE_EVENTS = new Set([
  'context_compacted',
  'session_started',
  'session_configured',
  'startup_failed',
  'turn_started',
  'turn_completed',
  'turn_failed',
  'turn_cancelled',
  'turn_timeout',
  'turn_input_required',
  'approval_denied',
  'agent_exited',
  'tracker_tool',
  'brain_tool',
  'transition_denied',
  'checks_started',
  'checks_cached',
  'checks_skipped',
  'checks_finished',
]);
/** Events that usually need an operator's attention. */
const WARNING_EVENTS = new Set(['agent_error', 'startup_failed', 'turn_failed', 'turn_timeout']);

function defaultAdapterFactory(config: ServiceConfig, env: NodeJS.ProcessEnv, logger: Logger): TrackerAdapter {
  const factory = getTrackerFactory(config.tracker.kind);
  if (factory === undefined) throw new SymphonyError('unsupported_tracker_kind', `unsupported tracker.kind ${config.tracker.kind}`);
  return factory.create({
    provider: config.tracker.provider,
    activeStates: config.tracker.activeStates,
    terminalStates: config.tracker.terminalStates,
    env,
    logger,
  });
}

function usageDelta(next: TokenUsage, previous: TokenUsage): TokenUsage {
  // Absolute totals; a decrease means the session counter restarted, so count it from zero.
  const pick = (a: number, b: number) => (a >= b ? a - b : a);
  return {
    inputTokens: pick(next.inputTokens, previous.inputTokens),
    outputTokens: pick(next.outputTokens, previous.outputTokens),
    totalTokens: pick(next.totalTokens, previous.totalTokens),
  };
}

/** Session totals as the dashboard counts them (input includes cache reads and writes), from per-model totals. */
function tokensOfModelUsage(usage: Record<string, ModelTokenUsage>): TokenUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const model of Object.values(usage)) {
    inputTokens += model.inputTokens + model.cacheReadTokens + model.cacheWriteTokens;
    outputTokens += model.outputTokens;
  }
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

function primaryModelOf(usage: Record<string, ModelTokenUsage>): string | null {
  let best: string | null = null;
  let most = -1;
  for (const [model, tokens] of Object.entries(usage)) {
    if (totalTokens(tokens) > most) {
      best = model;
      most = totalTokens(tokens);
    }
  }
  return best;
}

function tokensJson(usage: TokenUsage) {
  return { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, total_tokens: usage.totalTokens };
}

/** A running entry gate; `peak` is the most gates that ran at the same time meanwhile, this one included. */
interface CheckGateToken {
  peak: number;
}

type IssueState = Pick<RuntimeState, 'pausedIssues' | 'issueCounters'>;

/** What a tracker needs to complete an interrupted transition (`#recoverTransition`). */
type RecoveryAdapter = TrackerAdapter & Required<Pick<TrackerAdapter, 'readResults' | 'setStatus' | 'addLabels' | 'removeLabels'>>;

function canRecover(adapter: TrackerAdapter): adapter is RecoveryAdapter {
  return adapter.readResults !== undefined && adapter.setStatus !== undefined && adapter.addLabels !== undefined && adapter.removeLabels !== undefined;
}

/** How a transition recovery ended: moved, declined (the stage runs), changed (moved by someone else) or failed (retried). */
type RecoveryOutcome =
  | { kind: 'moved'; status: string; check: CheckRecord | null; labels: { added: string[]; removed: string[] }; warnings: string[] }
  | { kind: 'declined' | 'changed' | 'failed'; reason: string };

/**
 * The single authority over scheduling state (spec 7-8): polling, dispatch, reconciliation,
 * retries. Mutations run through one serial queue; agent events only update counters.
 */
export class Orchestrator {
  #deps: OrchestratorDeps;
  #clock: Clock;
  #timers: Timers;
  #logger: Logger;
  #createAdapter: AdapterFactory;
  #serial = new SerialQueue();

  #running = new Map<string, RunningEntry>();
  #claimed = new Set<string>();
  /** Stage skips, transition recoveries and merge retries in flight (see `#skipStage`, `#recoverTransition`, `#retryMerges`); `stop` waits for them. */
  #skips = new Set<Promise<void>>();
  /** Issues whose `auto_merge` retry (`#retryMerges`) is in flight. */
  #mergeRetries = new Set<string>();
  /** Aborted at shutdown: stops the entry check of a transition recovery. */
  #halt = new AbortController();
  /** The result comment of an interrupted transition whose recovery was declined, by issue id: its stage runs instead. */
  #recoveryDeclined = new Map<string, string>();
  /** Issues whose `skipped` comment is posted but whose move failed, by issue id: the retry must not post it again. */
  #skipCommented = new Map<string, { key: string; url: string | null }>();
  #retries = new Map<string, RetryEntry>();
  #completed = new Set<string>();
  #archive: IssueArchive;
  #rateLimitLog: RateLimitLog;
  readonly #brainAccess: BrainAccessLog;
  readonly #brainIndex: BrainIndex;
  /** Commits and merges of the agent sessions and the changes to the brain (`<logDir>/changes/`). */
  #changes: ChangeStore;
  #records = new Map<string, IssueRecord>();
  #paused = new Map<string, PausedEntry>();
  /** Entry-check timeouts in a row on the same commit, by issue id; persisted in the runtime state file (#706). */
  #checkTimeouts = new Map<string, CheckTimeoutState & { identifier: string }>();
  /** Continuation counts of the runtime state file whose issue has no record yet, by issue id. */
  #restoredContinuations = new Map<string, { identifier: string; continuations: number }>();
  /** Refreshes that close the settle window of a `check_timeout` pause. */
  #settleTimers = new Set<unknown>();
  /** Entry gates running now, of sessions and transition recoveries. */
  #gatesRunning = new Set<CheckGateToken>();
  /** The pause and counter block last written, as JSON: `#persistIssueState` writes only changes. */
  #lastIssueState = '';
  /** The block as it was when the shutdown began: stopping workers release their issues, which must not lose it. */
  #frozenIssueState: IssueState | null = null;
  /** Cap of the budget comment already posted per issue, so a Resume that pauses again does not comment twice. */
  #budgetNotified = new Map<string, number>();
  /** Issues whose workspace this process created or used; checked for terminal states after release. */
  #watched = new Map<string, string>();
  #cleanups = new Map<string, Promise<void>>();
  #totals = { inputTokens: 0, outputTokens: 0, totalTokens: 0, endedSeconds: 0, costUsd: 0, claudeEstimateUsd: 0 };
  /** The latest rate-limit event per rateLimitType (five_hour, seven_day, ...). */
  #rateLimits = new Map<string, RateLimitRecord>();
  /** The latest `turn_completed` of any run: session limits observed before it are gone. */
  #lastTurnSuccessAt: Date | null = null;
  /** The dispatch gate the last tick logged, to log its start and end once. */
  #loggedGate: DispatchGate | null = null;
  /** Why the reservations were ignored at the last tick, to log it once. */
  #loggedReservationProblem: string | null = null;
  #loggedSlotProblems = '';
  /** Models on hold after a model-scoped usage limit, by family; persisted in the runtime state file. */
  #modelHolds = new Map<string, ModelHold>();
  /** Models the operator paused, by family; no end of their own, persisted in the runtime state file. */
  #operatorHolds = new Map<string, OperatorHold>();
  /** Agent slots set on the dashboard; they take precedence over `WORKFLOW.md`, persisted in the runtime state file. */
  #limitOverride: AgentLimitOverride = NO_LIMIT_OVERRIDE;
  /**
   * Repository list set on the dashboard (#690): added, removed, paused and the order, as deviations from
   * `GITHUB_REPOSITORY`; persisted in the runtime state file. An empty `.env` list ignores it.
   */
  #repositoryOverrides: RepositoryOverrides = { ...NO_REPOSITORY_OVERRIDES };
  /** The last setup check per repository of the effective list (lowercased key, #692); in memory only. */
  readonly #repositoryChecks = new Map<string, RepositorySetupCheck>();
  /** Repositories that left the list while an agent of them ran (lowercased key → name, #692): see `#drainRepository`. */
  readonly #drainingRepositories = new Map<string, string>();
  #runtimeState: RuntimeStateStore;
  /** Declared labels (`Labels:` line) settled per issue, one file per repository under `<logDir>/labels/`. */
  #labelStore: LabelSyncStore;
  /** Names of an issue's `Labels:` line its repository does not have, by issue id, from the last label sync. */
  #missingLabels = new Map<string, string[]>();
  /** Consecutive failed label syncs per issue id; the first start waits for at most LABEL_SYNC_HOLD_TICKS of them. */
  #labelSyncFailures = new Map<string, number>();
  /** Issues whose label sync failed in the last tick; a failure series is logged once, when it starts. */
  #labelSyncFailing = new Set<string>();
  /** Issues whose record the label sync created (unclaimed): dropped when the issue leaves the fetched columns. */
  #syncRecords = new Set<string>();

  #pollIntervalMs: number;
  #tickTimer: unknown = null;
  #tickInFlight = false;
  #refreshPending = false;
  #stopping = false;
  #shutdown: Promise<void> | null = null;
  #lastTickAt: Date | null = null;
  #dispatchErrors: string[] = [];
  #lastTrackerError: { at: Date; message: string } | null = null;
  #adapterCache: { version: number; adapter: TrackerAdapter } | null = null;
  #statusOptionsCache: { version: number; options: string[] } | null = null;
  #boardLinkCache: { version: number; board: BoardLink | null } | null = null;
  /** The last successful board fetch: active-column candidates plus blocked-column issues, for the dashboard. */
  #board: { fetchedAt: Date; candidates: Issue[]; parked: Issue[] } | null = null;
  /** Duration forecast model, rebuilt when the logs (history revision), the workflow or the UTC day change. */
  #durationModel: { key: string; model: DurationModel } | null = null;
  #listeners = new Set<() => void>();

  constructor(deps: OrchestratorDeps) {
    this.#deps = deps;
    this.#clock = deps.clock ?? systemClock;
    this.#timers = deps.timers ?? systemTimers;
    this.#logger = deps.logger;
    this.#createAdapter = deps.createAdapter ?? defaultAdapterFactory;
    this.#pollIntervalMs = deps.workflow.current.config.polling.intervalMs;
    this.#archive = new IssueArchive(deps.logDir === null ? null : path.join(deps.logDir, 'issues'), deps.logger);
    this.#brainIndex = new BrainIndex(deps.logger);
    this.#brainAccess = new BrainAccessLog(deps.logDir === null ? null : path.join(deps.logDir, 'brain'), deps.logger, {
      onClash: (line, clash) => this.#recordBrainClash(line, clash),
    });
    this.#rateLimitLog = new RateLimitLog(deps.logDir === null ? null : path.join(deps.logDir, 'budget'), deps.logger);
    this.#changes = new ChangeStore(deps.logDir === null ? null : path.join(deps.logDir, 'changes'), deps.logger);
    this.#changes.load();
    const tracker = deps.workflow.current.config.tracker;
    this.#runtimeState = new RuntimeStateStore(runtimeStateFile(deps.logDir, tracker, deps.env), deps.logger);
    this.#labelStore = new LabelSyncStore(deps.logDir === null ? null : path.join(deps.logDir, 'labels'), deps.logger);
    const restored = this.#runtimeState.load(this.#clock.now());
    for (const hold of restored.modelHolds) {
      this.#modelHolds.set(hold.model, hold);
      this.#logger.info(`model ${hold.model} on hold until ${hold.until.toISOString()} (restored)`, { model: hold.model, issue_identifier: hold.issueIdentifier });
    }
    for (const hold of restored.operatorHolds) {
      this.#operatorHolds.set(hold.model, hold);
      this.#logger.info(`model ${hold.model} paused by the operator (restored)`, { model: hold.model });
    }
    if (hasLimitOverride(restored.settings)) {
      this.#limitOverride = restored.settings;
      this.#logger.info('agent slots set on the dashboard (restored)', limitsSummary(deps.workflow.current.config, restored.settings));
    }
    const configuredOrder = configuredRepositoryOrder(tracker, deps.env);
    // The state file is named after the repositories: after a change of GITHUB_REPOSITORY the repository block of the
    // previous file moves over once (cleaned for the new list, see adoptRepositoryOverrides).
    const { overrides, adopted: adoptedOrder } = this.#runtimeState.repositoryOverrides(restored.repositories, configuredOrder);
    this.#repositoryOverrides = overrides;
    if (configuredOrder.length > 0 && repositoryOverridesStored(overrides)) {
      const effective = effectiveRepositories(configuredOrder, overrides);
      if (overrides.order !== null) {
        this.#logger.info(
          adoptedOrder
            ? `repository order taken over from the previous state file: ${overrides.order.join(', ')}`
            : `repository order set on the dashboard (restored): ${effective.map((entry) => entry.name).join(', ')}`,
        );
      }
      if (overrides.added.length > 0 || overrides.removed.length > 0 || overrides.paused.length > 0) {
        const paused = effective.filter((entry) => entry.paused).map((entry) => entry.name);
        this.#logger.info(
          `repositories set on the dashboard (${adoptedOrder ? 'taken over from the previous state file' : 'restored'}): ${repositoryBaseNames(configuredOrder, overrides).join(', ')}; paused: ${paused.length > 0 ? paused.join(', ') : 'none'}`,
        );
      }
    }
    // Restored pauses keep their claim; the next reconcile fills in the board fields or releases them.
    for (const pause of restored.pausedIssues) {
      this.#paused.set(pause.issueId, {
        issueId: pause.issueId,
        identifier: pause.identifier,
        url: pause.url,
        title: pause.title,
        state: pause.state ?? '',
        updatedAtMs: pause.updatedAtMs,
        continuations: pause.continuations,
        pausedAt: pause.since,
        source: pause.source,
        // Without a stored `updated_at` the next reconcile adopts the board's.
        settleUntilMs: pause.source === 'operator' || pause.updatedAtMs !== null ? null : 0,
        notice: pause.source !== 'check_timeout' ? 'none' : pause.notified ? 'sent' : 'pending',
        noticeAt: pause.notifiedAt,
        noticeStarted: false,
        remoteHead: pause.remoteHead,
        remoteCheckedAtMs: null,
        attempt: pause.attempt,
      });
      this.#claimed.add(pause.issueId);
      this.#logger.info(pause.source === 'operator' ? 'issue paused by the operator (restored)' : 'paused issue restored', {
        issue_id: pause.issueId,
        issue_identifier: pause.identifier,
        ...(pause.source === 'operator' ? {} : { source: pause.source }),
      });
    }
    for (const counters of restored.issueCounters) {
      const { issueId, identifier, continuations, checkTimeouts } = counters;
      if (continuations > 0) this.#restoredContinuations.set(issueId, { identifier, continuations });
      if (checkTimeouts !== null) this.#checkTimeouts.set(issueId, { ...checkTimeouts, identifier });
    }
    this.#lastIssueState = JSON.stringify(this.#issueState());
    if (adoptedOrder) this.#saveRuntimeState();
  }

  /** Startup validation (fails startup), terminal workspace cleanup, then an immediate first tick. */
  async start(): Promise<void> {
    const workflow = this.#deps.workflow.current;
    await this.#loadStatusOptions(workflow);
    const errors = this.#validate(workflow);
    if (errors.length > 0) throw new SymphonyError('startup_validation_failed', errors.join('; '));
    this.#pollIntervalMs = workflow.config.polling.intervalMs;
    await this.#startupCleanup(workflow);
    this.#rateLimitLog.pruneIfDue(this.#clock.now());
    this.loadBrainAccess();
    this.#scheduleTick(0);
  }

  /** Stops dispatching, cancels retries and stops running workers (bounded wait). */
  shutdown(timeoutMs: number): Promise<void> {
    this.#shutdown ??= (async () => {
      this.#persistIssueState();
      this.#frozenIssueState = this.#issueState();
      this.#stopping = true;
      if (this.#tickTimer !== null) this.#timers.clearTimeout(this.#tickTimer);
      this.#tickTimer = null;
      for (const retry of this.#retries.values()) this.#timers.clearTimeout(retry.timer);
      this.#retries.clear();
      for (const timer of this.#settleTimers) this.#timers.clearTimeout(timer);
      this.#settleTimers.clear();
      const entries = [...this.#running.values()];
      for (const entry of entries) {
        this.#requestStop(entry, { kind: 'shutdown', cleanupWorkspace: false, reason: 'orchestrator shutting down' });
      }
      if (entries.length > 0) {
        this.#logger.info('waiting for running agents to stop', { count: entries.length });
        await settledWithin(Promise.all(entries.map((entry) => entry.done)), timeoutMs);
      }
      this.#halt.abort();
      await settledWithin(Promise.all(this.#skips), timeoutMs);
      this.#notify();
    })();
    return this.#shutdown;
  }

  /** Queues an immediate poll + reconcile (POST /api/v1/refresh). Repeated requests coalesce. */
  requestRefresh(): { queued: boolean; coalesced: boolean } {
    if (this.#stopping) return { queued: false, coalesced: false };
    const coalesced = this.#refreshPending;
    this.#refreshPending = true;
    if (!coalesced && !this.#tickInFlight) this.#scheduleTick(0);
    return { queued: true, coalesced };
  }

  /**
   * Puts a worker that waits in the retry queue, or is paused, back into the retry queue without delay.
   * An operator override: the session-limit and continuation counters start again, and the next run is a
   * plain attempt (never a continuation, so `agent.max_continuations` cannot pause it again).
   * `#onRetryTimer` still re-checks eligibility, validation and free slots.
   */
  restartWorker(key: string): Promise<RestartResult> {
    return this.#serial.run(async (): Promise<RestartResult> => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const matches = (id: string, identifier: string) => id === key || identifier === key;
      if ([...this.#running.values()].some((e) => matches(e.issueId, e.identifier))) return { ok: false, reason: 'running' };
      const retry = [...this.#retries.values()].find((r) => matches(r.issueId, r.identifier));
      const paused = retry === undefined ? [...this.#paused.values()].find((p) => matches(p.issueId, p.identifier)) : undefined;
      const waiting = retry ?? paused;
      if (waiting === undefined) {
        const claimed = [...this.#claimed].some((id) => matches(id, this.#records.get(id)?.identifier ?? ''));
        return { ok: false, reason: claimed ? 'not_waiting' : 'not_found' };
      }
      const issueId = waiting.issueId;
      const record = this.#restartClaim(issueId, waiting.identifier, waiting.url, retry?.attempt ?? paused?.attempt ?? 1, 'restarted by the operator');
      const previous = retry !== undefined ? 'retrying' : 'paused';
      if (record !== undefined) {
        this.#trace(record, {
          kind: 'lifecycle',
          event: 'worker_restarted',
          level: 'info',
          message: `restarted by the operator (was ${previous})`,
          run: null,
          turn: null,
          detail: { previous },
        });
      }
      this.#deps.history?.note(record?.repo ?? 'unknown', 'worker_restarted', {
        issue: waiting.identifier,
        title: record?.title ?? null,
        previous,
      });
      this.#logger.info('worker restarted by the operator', { issue_id: issueId, issue_identifier: waiting.identifier, previous });
      this.#notify();
      return { ok: true, issueIdentifier: waiting.identifier, previous };
    });
  }

  /** Counters reset, pause lifted, and an immediate retry (`#onRetryTimer` re-checks eligibility and slots). */
  #restartClaim(issueId: string, identifier: string, url: string | null, attempt: number, error: string): IssueRecord | undefined {
    const record = this.#resetCounters(issueId);
    this.#unpause(issueId);
    this.#scheduleRetry(issueId, attempt, { identifier, url, kind: 'failure', error, limit: null }, 0);
    return record;
  }

  /** An operator's restart: session limits, continuations and entry-check timeouts count from zero again. */
  #resetCounters(issueId: string): IssueRecord | undefined {
    this.#checkTimeouts.delete(issueId);
    this.#restoredContinuations.delete(issueId);
    const record = this.#records.get(issueId);
    if (record !== undefined) {
      record.sessionLimitHits = 0;
      record.continuations = 0;
    }
    return record;
  }

  /** Drops a pause, also from the runtime state file (kept there while shutting down). */
  #unpause(issueId: string): void {
    if (this.#paused.delete(issueId)) this.#persistIssueState();
  }

  /**
   * Pauses an issue from the dashboard: running (its agent stops at once, workspace kept, no retry follows), retrying
   * (the timer is cancelled), queued on the board (it is claimed) or paused after its continuations. Only Resume, a
   * terminal state or leaving the board lifts it; board changes such as comments, labels or column moves do not.
   */
  pauseIssue(key: string): Promise<PauseResult> {
    return this.#serial.run((): PauseResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const matches = (id: string, identifier: string) => id === key || identifier === key;
      const now = this.#clock.now();
      const entry = [...this.#running.values()].find((e) => matches(e.issueId, e.identifier));
      const existing = [...this.#paused.values()].find((p) => matches(p.issueId, p.identifier));
      if (entry !== undefined && entry.stop !== null) return { ok: false, reason: existing?.source === 'operator' ? 'already_paused' : 'stopping' };
      if (existing !== undefined && existing.source === 'operator') return { ok: false, reason: 'already_paused' };
      const retry = [...this.#retries.values()].find((r) => matches(r.issueId, r.identifier));
      const candidate =
        entry === undefined && retry === undefined && existing === undefined
          ? this.#board?.candidates.find((issue) => matches(issue.id, issue.identifier) && !this.#claimed.has(issue.id) && !this.#cleanups.has(issue.id))
          : undefined;
      let previous: 'running' | 'retrying' | 'queued' | 'paused';
      let paused: PausedEntry;
      const base = (issueId: string, identifier: string, url: string | null, title: string | null, state: string, attempt: number | null): PausedEntry => ({
        issueId,
        identifier,
        url,
        title,
        state,
        updatedAtMs: null,
        continuations: this.#records.get(issueId)?.continuations ?? 0,
        pausedAt: now,
        source: 'operator',
        settleUntilMs: null,
        notice: 'none',
        noticeAt: null,
        noticeStarted: false,
        remoteHead: null,
        remoteCheckedAtMs: null,
        attempt,
      });
      if (existing !== undefined) {
        previous = 'paused';
        paused = { ...existing, source: 'operator', pausedAt: now, settleUntilMs: null, notice: 'none', noticeAt: null };
      } else if (entry !== undefined) {
        previous = 'running';
        paused = base(entry.issueId, entry.identifier, entry.issue.url, entry.issue.title, entry.issue.state, entry.attempt);
      } else if (retry !== undefined) {
        previous = 'retrying';
        this.#cancelRetry(retry.issueId);
        const meta = this.#records.get(retry.issueId)?.meta;
        paused = base(retry.issueId, retry.identifier, retry.url, this.#records.get(retry.issueId)?.title ?? null, meta?.state ?? '', retry.attempt);
      } else if (candidate !== undefined) {
        previous = 'queued';
        const record = this.#record(candidate);
        record.repo ??= this.#repositoryOf(candidate);
        record.meta = issueMeta(candidate, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
        paused = base(candidate.id, candidate.identifier, candidate.url, candidate.title, candidate.state, null);
      } else {
        return { ok: false, reason: 'not_found' };
      }
      this.#paused.set(paused.issueId, paused);
      this.#claimed.add(paused.issueId);
      this.#saveRuntimeState();
      if (entry !== undefined) this.#requestStop(entry, { kind: 'paused', cleanupWorkspace: false, reason: 'paused by the operator' });
      const record = this.#records.get(paused.issueId);
      if (record !== undefined) {
        this.#trace(record, {
          kind: 'lifecycle',
          event: 'issue_paused',
          level: 'info',
          message: `paused by the operator (was ${previous})`,
          run: entry?.runId ?? null,
          turn: null,
          detail: { source: 'operator', previous, state: paused.state },
        });
      }
      this.#deps.history?.note(entry?.repo ?? record?.repo ?? 'unknown', 'issue_paused', {
        issue: paused.identifier,
        title: paused.title ?? record?.title ?? null,
        state: paused.state,
        source: 'operator',
        previous,
      });
      this.#logger.info('issue paused by the operator', { issue_id: paused.issueId, issue_identifier: paused.identifier, previous });
      this.#notify();
      return { ok: true, issueIdentifier: paused.identifier, previous };
    });
  }

  /** Lifts a pause (operator or continuations): the issue starts fresh like Resume now (counters reset, attempt kept). */
  resumeIssue(key: string): Promise<ResumeResult> {
    return this.#serial.run((): ResumeResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const matches = (id: string, identifier: string) => id === key || identifier === key;
      const paused = [...this.#paused.values()].find((p) => matches(p.issueId, p.identifier));
      if (paused === undefined) {
        const known =
          [...this.#claimed].some((id) => matches(id, this.#records.get(id)?.identifier ?? '')) ||
          [...this.#running.values()].some((e) => matches(e.issueId, e.identifier)) ||
          (this.#board?.candidates ?? []).some((issue) => matches(issue.id, issue.identifier));
        return { ok: false, reason: known ? 'not_paused' : 'not_found' };
      }
      // Still stopping after the pause: it resumes once the agent exited.
      if (this.#running.has(paused.issueId)) return { ok: false, reason: 'stopping' };
      const record = this.#restartClaim(paused.issueId, paused.identifier, paused.url, paused.attempt ?? 1, 'resumed by the operator');
      if (record !== undefined) {
        this.#trace(record, {
          kind: 'lifecycle',
          event: 'issue_resumed',
          level: 'info',
          message: `resumed by the operator (paused ${pausedBecause(paused)})`,
          run: null,
          turn: null,
          detail: { source: paused.source },
        });
      }
      this.#deps.history?.note(record?.repo ?? 'unknown', 'issue_resumed', {
        issue: paused.identifier,
        title: record?.title ?? paused.title,
        source: paused.source,
      });
      this.#logger.info('issue resumed by the operator', { issue_id: paused.issueId, issue_identifier: paused.identifier, source: paused.source });
      this.#notify();
      return { ok: true, issueIdentifier: paused.identifier };
    });
  }

  /**
   * Starts an issue now in an extra slot (Start now): a candidate in Up next, a waiting retry (backoff, session limit,
   * continuation) or a paused issue (the pause is lifted). Bypasses the retry wait, the account-wide dispatch gate, the
   * global and column limits and the reservations; the counters reset as with Retry now. Respects the board (blockers,
   * open sub-issues for `wait_for_sub_issues`, required labels, an active column) and model holds. The session is
   * `forced` and holds no slot; what follows it (continuation, hand-off, retry) queues like any other work.
   */
  forceStart(key: string): Promise<ForceResult> {
    return this.#serial.run(async (): Promise<ForceResult> => {
      const stopping: ForceResult = { ok: false, reason: 'stopping', message: 'the orchestrator is shutting down' };
      if (this.#stopping) return stopping;
      const matches = (id: string, identifier: string) => id === key || identifier === key;
      if ([...this.#running.values()].some((e) => matches(e.issueId, e.identifier))) {
        return { ok: false, reason: 'running', message: `issue ${key} is already running` };
      }
      const retry = [...this.#retries.values()].find((r) => matches(r.issueId, r.identifier));
      const paused = retry === undefined ? [...this.#paused.values()].find((p) => matches(p.issueId, p.identifier)) : undefined;
      const candidate =
        retry === undefined && paused === undefined
          ? this.#board?.candidates.find((issue) => matches(issue.id, issue.identifier) && !this.#claimed.has(issue.id))
          : undefined;
      const issueId = retry?.issueId ?? paused?.issueId ?? candidate?.id;
      const draining = this.#drainingRepositoryOf(retry?.identifier ?? paused?.identifier ?? candidate?.identifier ?? key);
      if (draining !== null) return { ok: false, reason: 'not_eligible', message: `repository ${draining} was removed from this instance` };
      if (issueId === undefined) return { ok: false, reason: 'not_found', message: `issue ${key} is not queued, waiting or paused` };
      if (this.#cleanups.has(issueId)) return { ok: false, reason: 'not_eligible', message: 'the workspace of this issue is being removed' };
      const previous = retry !== undefined ? 'retrying' : paused !== undefined ? 'paused' : 'queued';

      const workflow = this.#deps.workflow.current;
      const config = workflow.config;
      await this.#loadStatusOptions(workflow);
      const errors = this.#validate(workflow);
      if (errors.length > 0) return { ok: false, reason: 'invalid_workflow', message: `dispatch validation failed: ${errors[0]}` };
      let adapter: TrackerAdapter;
      let issue: Issue | undefined;
      try {
        adapter = this.#adapterFor(workflow);
        issue = (await adapter.fetchIssuesByIds([issueId])).find((fresh) => fresh.id === issueId);
      } catch (error) {
        return { ok: false, reason: 'tracker_error', message: `issue refresh failed: ${errorMessage(error)}` };
      }
      if (this.#stopping) return stopping;
      if (this.#running.has(issueId)) return { ok: false, reason: 'running', message: `issue ${key} is already running` };
      if (issue === undefined) return { ok: false, reason: 'not_found', message: `issue ${key} is no longer visible on the tracker` };
      if (!hasRequiredFields(issue) || !isActiveState(issue.state, config.tracker)) {
        return { ok: false, reason: 'not_eligible', message: `issue is in "${issue.state}", not an active column` };
      }
      if (issue.dispatchable !== true) {
        const note = typeof issue.native_ref?.dispatch_note === 'string' && issue.native_ref.dispatch_note !== '' ? issue.native_ref.dispatch_note : 'not dispatchable';
        return { ok: false, reason: 'blocked', message: note };
      }
      if (!hasRequiredLabels(issue, config.tracker.requiredLabels)) {
        return { ok: false, reason: 'not_eligible', message: `missing required labels (${config.tracker.requiredLabels.join(', ')})` };
      }
      // Same order as the plan (#690): a paused repository comes before open sub-issues and a model hold.
      const pausedRepository = this.#pausedRepository(issue, config);
      if (pausedRepository !== null) {
        return {
          ok: false,
          reason: 'repository_held',
          message: `repository ${pausedRepository} is paused; resume the repository first`,
          repository: pausedRepository,
        };
      }
      const subIssues = waitingForSubIssues(issue, roleFor(issue, config.roles), adapter);
      if (subIssues.length > 0) return { ok: false, reason: 'blocked', message: `waiting for sub-issues ${subIssues.join(', ')}` };
      const hold = this.#holdFor(issue, config);
      if (hold !== null) {
        const message =
          hold.until === null
            ? `model ${hold.model} is paused by the operator; resume the model first`
            : `model ${hold.model} is on hold until ${hold.until.toISOString()}; it cannot start before`;
        return { ok: false, reason: 'model_held', message, model: hold.model };
      }

      this.#resetCounters(issueId);
      this.#unpause(issueId);
      this.#cancelRetry(issueId);
      const attempt = retry?.attempt ?? paused?.attempt ?? null;
      this.#dispatch(issue, attempt, workflow, adapter, false, true);
      const entry = this.#running.get(issueId);
      if (entry === undefined) {
        // The spawn failed: #dispatch queued a retry.
        this.#notify();
        return { ok: false, reason: 'spawn_failed', message: this.#retries.get(issueId)?.error ?? 'failed to spawn agent' };
      }
      const slots = this.#slotsJson();
      const forcedRecord = this.#records.get(issueId);
      if (forcedRecord !== undefined) {
        this.#trace(forcedRecord, {
          kind: 'lifecycle',
          event: 'worker_forced',
          level: 'info',
          message: `started by the operator in an extra slot (was ${previous}; ${slots.running}/${slots.limit} running, ${slots.forced} forced)`,
          run: entry.runId,
          turn: null,
          detail: { previous, running: slots.running, forced: slots.forced, limit: slots.limit },
        });
      }
      this.#deps.history?.note(entry.repo, 'worker_forced', {
        issue: issue.identifier,
        title: issue.title,
        previous,
        running: slots.running,
        forced: slots.forced,
        limit: slots.limit,
      });
      this.#logger.info('issue started by the operator in an extra slot', { issue_id: issueId, issue_identifier: issue.identifier, previous, ...slots });
      this.#notify();
      return { ok: true, issueIdentifier: issue.identifier, previous, slots };
    });
  }

  /**
   * Changes the agent slots from the dashboard (`PUT /api/v1/settings/agents`, see `applyLimitUpdate`). The override
   * takes precedence over `WORKFLOW.md` and its reloads and applies from the next tick, which is requested at once.
   * Lowering below the running count stops nobody: nothing new starts until the count is below the limit.
   */
  updateAgentSettings(body: unknown): Promise<AgentSettingsResult> {
    return this.#serial.run((): AgentSettingsResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const result = applyLimitUpdate(this.#limitOverride, body, this.#deps.workflow.current.config);
      if (!result.ok) return { ok: false, reason: 'invalid', message: result.message };
      return this.#setLimitOverride(result.override, 'dashboard');
    });
  }

  /** Removes the dashboard override (`DELETE /api/v1/settings/agents`): `WORKFLOW.md` applies again. */
  resetAgentSettings(): Promise<AgentSettingsResult> {
    return this.#serial.run((): AgentSettingsResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      return this.#setLimitOverride(NO_LIMIT_OVERRIDE, 'reset');
    });
  }

  #setLimitOverride(override: AgentLimitOverride, source: 'dashboard' | 'reset'): AgentSettingsResult {
    const config = this.#deps.workflow.current.config;
    if (sameLimitOverride(override, this.#limitOverride)) return { ok: true, changed: false, limits: limitsJson(config, override, this.#runningByRole()) };
    const previous = limitsSummary(config, this.#limitOverride);
    this.#limitOverride = override;
    this.#saveRuntimeState();
    const current = limitsSummary(config, override);
    const detail = { source, old: previous, new: current, running: this.#running.size };
    const columns = (limits: Record<string, number>) => Object.entries(limits).map(([state, limit]) => `${state}=${limit}`).join(', ');
    for (const repo of this.#knownRepos()) {
      this.#deps.history?.note(repo, 'settings_changed', {
        source,
        old_max_concurrent_agents: previous.max_concurrent_agents,
        new_max_concurrent_agents: current.max_concurrent_agents,
        old_by_state: columns(previous.max_concurrent_agents_by_state),
        new_by_state: columns(current.max_concurrent_agents_by_state),
        old_reserved: columns(previous.reserved_slots_by_role),
        new_reserved: columns(current.reserved_slots_by_role),
        running: this.#running.size,
      });
    }
    this.#logger.info(
      `agent slots ${source === 'reset' ? 'reset to WORKFLOW.md' : 'changed on the dashboard'}: ${previous.max_concurrent_agents} -> ${current.max_concurrent_agents}`,
      detail,
    );
    // A raised limit starts the next agents with this tick.
    this.requestRefresh();
    this.#notify();
    return { ok: true, changed: true, limits: limitsJson(config, override, this.#runningByRole()) };
  }

  /**
   * Changes the repository order from the dashboard (`PUT /api/v1/settings/repositories`, see
   * `applyRepositoryOrderUpdate`). The override applies from the next tick, which is requested at once; running agents
   * keep running.
   */
  updateRepositoryOrder(body: unknown): Promise<RepositoryOrderResult> {
    return this.#serial.run((): RepositoryOrderResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const configured = this.#configuredRepositories(this.#deps.workflow.current.config);
      // A permutation of the effective list (#690), named in base order in the messages.
      const result = applyRepositoryOrderUpdate(body, repositoryBaseNames(configured, this.#repositoryOverrides));
      if (!result.ok) return { ok: false, reason: 'invalid', message: result.message };
      if (sameRepositoryOrder(result.order, this.#rankedRepositoryNames(this.#deps.workflow.current.config))) return this.#repositoriesOk(false);
      this.#commitRepositories({ ...this.#repositoryOverrides, order: result.order }, 'dashboard', true);
      return this.#repositoriesOk(true);
    });
  }

  /**
   * Returns to `GITHUB_REPOSITORY` (`DELETE /api/v1/settings/repositories`, #692): added, removed and paused
   * repositories and the order set on the dashboard are dropped. An agent of a repository that leaves the list runs
   * to its end (see `#drainRepository`).
   */
  resetRepositories(): Promise<RepositoriesResult> {
    return this.#serial.run((): RepositoriesResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      if (!repositoryOverridesStored(this.#repositoryOverrides)) return this.#repositoriesOk(false);
      const hadOrder = this.#repositoryOverrides.order !== null;
      const lines = this.#commitRepositories({ added: [], removed: [], paused: [], order: null }, 'reset', hadOrder);
      if (lines === 0) this.#logger.info('repositories reset to .env', { source: 'reset', repositories: this.#rankedRepositoryNames(this.#deps.workflow.current.config).join(', ') });
      return this.#repositoriesOk(true);
    });
  }

  /** The former name of `resetRepositories` (#675); it now resets the list and the pauses too. */
  resetRepositoryOrder(): Promise<RepositoryOrderResult> {
    return this.resetRepositories();
  }

  /**
   * Adds a repository from the dashboard (`POST /api/v1/settings/repositories`, body `{ "name": "owner/name" }`, #692).
   * The name is checked first, then the tracker checks access, board and labels (outside the serial queue: it is a
   * network call). Without access nothing is stored; missing labels and an empty board only show as hints. The
   * repository ranks last under a dashboard order and is served from the next tick, which is requested at once.
   */
  async addRepository(body: unknown): Promise<RepositoriesResult> {
    if (this.#stopping) return { ok: false, reason: 'stopping' };
    const parsed = parseAddRepositoryBody(body);
    if (!parsed.ok) return { ok: false, reason: 'invalid', message: parsed.message };
    const name = parsed.name.trim();
    if (!isAddableRepositoryName(name)) return { ok: false, reason: 'invalid', message: `${parsed.name} is not a repository name; use owner/name` };
    const workflow = this.#deps.workflow.current;
    const pre = addRepositoryOverride(this.#configuredRepositories(workflow.config), this.#repositoryOverrides, name);
    if (!pre.ok) return { ok: false, reason: 'invalid', message: pre.message };
    let check: RepositorySetupCheck | undefined;
    try {
      const adapter = this.#adapterFor(workflow);
      if (adapter.checkRepository !== undefined) check = await adapter.checkRepository(name);
    } catch (error) {
      return { ok: false, reason: 'tracker_error', message: `repository check failed: ${errorMessage(error)}` };
    }
    if (check !== undefined && !check.access.ok) return { ok: false, reason: 'no_access', message: check.access.message, check };
    // GitHub's spelling when it names a repository (a renamed one answers with its new name).
    const spelled = check !== undefined && isAddableRepositoryName(check.repository) ? check.repository.trim() : name;
    const result = await this.#serial.run((): RepositoriesResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const next = addRepositoryOverride(this.#configuredRepositories(this.#deps.workflow.current.config), this.#repositoryOverrides, spelled);
      if (!next.ok) return { ok: false, reason: 'invalid', message: next.message };
      this.#commitRepositories(next.overrides, 'dashboard', false);
      if (check !== undefined) this.#repositoryChecks.set(spelled.toLowerCase(), check);
      return this.#repositoriesOk(true, check === undefined ? {} : { check });
    });
    // The brain folder of the repository (`Repos/<repo>/index.md`); prepareBrain only logs its errors.
    if (result.ok) await prepareBrain(this.#deps.workflow.current.config.brain, [spelled], this.#logger);
    return result;
  }

  /** Removes a repository from the effective list (#692); the last one stays. Its running agents run to their end. */
  removeRepository(name: string): Promise<RepositoriesResult> {
    return this.#changeRepositories(removeRepositoryOverride, name);
  }

  /** Pauses a repository (#692): none of its issues starts a new session; running agents keep running. */
  pauseRepository(name: string): Promise<RepositoriesResult> {
    return this.#changeRepositories(pauseRepositoryOverride, name);
  }

  /** Resumes a paused repository (#692); its waiting issues start from the next tick, which is requested at once. */
  resumeRepository(name: string): Promise<RepositoriesResult> {
    return this.#changeRepositories(resumeRepositoryOverride, name);
  }

  #changeRepositories(
    change: (env: readonly string[], overrides: RepositoryOverrides, name: string) => RepositoryOverrideChange,
    name: string,
  ): Promise<RepositoriesResult> {
    return this.#serial.run((): RepositoriesResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const result = change(this.#configuredRepositories(this.#deps.workflow.current.config), this.#repositoryOverrides, typeof name === 'string' ? name : '');
      if (!result.ok) return { ok: false, reason: result.reason, message: result.message };
      if (!result.changed) return this.#repositoriesOk(false);
      this.#commitRepositories(result.overrides, 'dashboard', false);
      return this.#repositoriesOk(true);
    });
  }

  /**
   * Checks the setup of a repository (#692): access, board and standard labels; for any valid name, also one not in
   * the list. Changes nothing but the stored check of a listed repository.
   */
  async checkRepository(name: string): Promise<RepositoriesResult> {
    if (this.#stopping) return { ok: false, reason: 'stopping' };
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!isAddableRepositoryName(trimmed)) return { ok: false, reason: 'invalid', message: `${String(name)} is not a repository name; use owner/name` };
    let check: RepositorySetupCheck;
    try {
      const adapter = this.#adapterFor(this.#deps.workflow.current);
      if (adapter.checkRepository === undefined) return { ok: false, reason: 'invalid', message: 'this tracker cannot check a repository' };
      check = await adapter.checkRepository(trimmed);
    } catch (error) {
      return { ok: false, reason: 'tracker_error', message: `repository check failed: ${errorMessage(error)}` };
    }
    return this.#serial.run((): RepositoriesResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      this.#rememberCheck(trimmed, check);
      return this.#repositoriesOk(false, { check });
    });
  }

  /**
   * Creates the standard labels a repository of the effective list lacks (#692; existing labels stay untouched), then
   * checks the repository again. Only for listed repositories, with the spelling of the list.
   */
  async createRepositoryLabels(name: string): Promise<RepositoriesResult> {
    if (this.#stopping) return { ok: false, reason: 'stopping' };
    const key = typeof name === 'string' ? name.trim().toLowerCase() : '';
    const listed = this.#effectiveRepositories(this.#deps.workflow.current.config).find((entry) => entry.name.toLowerCase() === key);
    if (listed === undefined) return { ok: false, reason: 'not_found', message: `${String(name)} is not in the repository list` };
    let adapter: TrackerAdapter;
    let labels: StandardLabelsResult;
    try {
      adapter = this.#adapterFor(this.#deps.workflow.current);
      if (adapter.createStandardLabels === undefined) return { ok: false, reason: 'invalid', message: 'this tracker cannot create labels' };
      labels = await adapter.createStandardLabels(listed.name);
    } catch (error) {
      return { ok: false, reason: 'tracker_error', message: `creating the labels failed: ${errorMessage(error)}` };
    }
    this.#logger.info(`standard labels created in ${listed.name}: ${labels.created.length > 0 ? labels.created.join(', ') : 'none'}`, {
      repository: listed.name,
      created: labels.created.length,
      failures: labels.failures.length,
    });
    let check: RepositorySetupCheck | undefined;
    if (adapter.checkRepository !== undefined) {
      try {
        check = await adapter.checkRepository(listed.name);
      } catch (error) {
        this.#logger.warn('repository check after creating the labels failed', { repository: listed.name, error: errorMessage(error) });
      }
    }
    return this.#serial.run((): RepositoriesResult => {
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      if (check !== undefined) this.#rememberCheck(listed.name, check);
      return this.#repositoriesOk(false, check === undefined ? { labels } : { labels, check });
    });
  }

  /** Stores a setup check when the repository is in the effective list at this moment (bounded memory). */
  #rememberCheck(name: string, check: RepositorySetupCheck): void {
    const key = name.trim().toLowerCase();
    if (this.#rankedRepositoryNames(this.#deps.workflow.current.config).some((entry) => entry.toLowerCase() === key)) this.#repositoryChecks.set(key, check);
  }

  /** The repository list in the shape of `repository_order`, each row with its stored setup check. */
  #repositoriesJson(configured: readonly string[], openIssues?: ReadonlyMap<string, number>) {
    const json = repositoryOrderJson(configured, this.#repositoryOverrides, openIssues);
    return {
      ...json,
      repositories: json.repositories.map((entry): RepositoryRow => ({ ...entry, check: this.#repositoryChecks.get(entry.name.toLowerCase()) ?? null })),
    };
  }

  #repositoriesOk(changed: boolean, extra: { check?: RepositorySetupCheck; labels?: StandardLabelsResult } = {}): RepositoriesResult {
    return { ok: true, changed, ...this.#repositoriesJson(this.#configuredRepositories(this.#deps.workflow.current.config)), ...extra };
  }

  /**
   * The one place that changes the repository list (#692): stores the overrides, lets repositories that left the
   * list drain, applies the adapter scope, writes the repository log and info lines and requests a tick. With
   * `noteOrder` it also writes the order lines of #675. Returns the number of list changes logged.
   */
  #commitRepositories(next: RepositoryOverrides, source: 'dashboard' | 'reset', noteOrder: boolean): number {
    const workflow = this.#deps.workflow.current;
    const configured = this.#configuredRepositories(workflow.config);
    const before = effectiveRepositories(configured, this.#repositoryOverrides);
    this.#repositoryOverrides = next;
    this.#saveRuntimeState();
    const after = effectiveRepositories(configured, next);
    const changes = repositoryListChanges(before, after);
    for (const name of changes.removed) this.#drainRepository(name);
    for (const entry of after) this.#drainingRepositories.delete(entry.name.toLowerCase());
    const listed = new Set(after.map((entry) => entry.name.toLowerCase()));
    for (const key of [...this.#repositoryChecks.keys()]) if (!listed.has(key)) this.#repositoryChecks.delete(key);
    try {
      this.#applyRepositoryScope(this.#adapterFor(workflow), workflow.config);
    } catch {
      // An adapter that cannot be built is reported by #validate; the next tick applies the scope.
    }
    const repositories = after.map((entry) => entry.name).join(', ');
    const where = source === 'reset' ? 'by the reset to .env' : 'on the dashboard';
    let lines = 0;
    const note = (names: string[], event: string, verb: string) => {
      for (const name of names) {
        this.#deps.history?.note(name, event, { source, repositories });
        this.#logger.info(`repository ${name} ${verb} ${where}`, { repository: name, source, repositories, running: this.#running.size });
        lines++;
      }
    };
    note(changes.added, 'repository_added', 'added');
    note(changes.removed, 'repository_removed', 'removed');
    note(changes.paused, 'repository_paused', 'paused');
    note(changes.resumed, 'repository_resumed', 'resumed');
    if (noteOrder) {
      const detail = {
        source,
        old: before.map((entry) => entry.name).join(', '),
        new: after.map((entry) => entry.name).join(', '),
        running: this.#running.size,
      };
      const names = repositoryBaseNames(configured, next);
      const repos = names.length > 0 ? names : this.#knownRepos();
      for (const repo of repos) this.#deps.history?.note(repo, 'repository_order_changed', { source, old: detail.old, new: detail.new });
      this.#logger.info(`repository order ${source === 'reset' ? 'reset to .env' : 'changed on the dashboard'}: ${detail.old} -> ${detail.new}`, detail);
    }
    // The new list, rank and pauses apply to the next tick's dispatch.
    this.requestRefresh();
    this.#notify();
    return lines;
  }

  /**
   * A repository left the effective list: its waiting retries and paused issues are released, its board rows go,
   * and while an agent of it runs or an issue of it is claimed it drains (stays in the adapter scope, nothing new
   * starts) so the agent runs to its end instead of being stopped as "no longer visible".
   */
  #drainRepository(name: string): void {
    const key = name.trim().toLowerCase();
    this.#releaseWaiting(key, name);
    if (this.#board !== null) {
      const keep = (issue: Issue) => issueRepositoryKey(issue) !== key;
      this.#board = { ...this.#board, candidates: this.#board.candidates.filter(keep), parked: this.#board.parked.filter(keep) };
    }
    if (this.#repositoryBusy(key)) {
      this.#drainingRepositories.set(key, name);
      this.#logger.info(`repository ${name} drains: its running agents run to their end, nothing new starts`, { repository: name, running: this.#running.size });
    }
  }

  /** Releases the retries and paused issues of a repository that do not run. */
  #releaseWaiting(key: string, name: string): void {
    const waiting = [...this.#retries.values(), ...this.#paused.values()].filter(
      (entry) => !this.#running.has(entry.issueId) && issueRepositoryKey({ identifier: entry.identifier }) === key,
    );
    for (const entry of new Map(waiting.map((item) => [item.issueId, item])).values()) {
      this.#logger.info(`repository ${name} was removed from this instance; releasing claim`, { issue_id: entry.issueId, issue_identifier: entry.identifier });
      this.#release(entry.issueId);
    }
  }

  /** True while an agent of the repository runs or an issue of it is claimed. */
  #repositoryBusy(key: string): boolean {
    if ([...this.#running.values()].some((entry) => issueRepositoryKey({ identifier: entry.identifier }) === key)) return true;
    return [...this.#claimed].some((issueId) => this.#claimRepositoryKey(issueId) === key);
  }

  /** The lowercased repository of a claimed issue: from its running entry, record, retry or pause; '' when unknown. */
  #claimRepositoryKey(issueId: string): string {
    const identifier =
      this.#running.get(issueId)?.identifier ??
      this.#records.get(issueId)?.identifier ??
      this.#retries.get(issueId)?.identifier ??
      this.#paused.get(issueId)?.identifier;
    return identifier === undefined ? '' : issueRepositoryKey({ identifier });
  }

  /** The name of the draining repository an issue belongs to, else null. */
  #drainingRepositoryOf(identifier: string): string | null {
    if (this.#drainingRepositories.size === 0) return null;
    return this.#drainingRepositories.get(issueRepositoryKey({ identifier })) ?? null;
  }

  /**
   * Start of a tick: releases what waits in draining repositories, and a repository whose agents have ended and whose
   * claims are gone leaves the drain (and with the scope applied next, the adapter scope).
   */
  #settleDrainingRepositories(): void {
    for (const [key, name] of [...this.#drainingRepositories]) {
      this.#releaseWaiting(key, name);
      if (this.#repositoryBusy(key)) continue;
      this.#drainingRepositories.delete(key);
      this.#logger.info(`repository ${name} drained: no agent of it runs any more`, { repository: name });
    }
  }

  /** The `.env` list (`GITHUB_REPOSITORY` / `tracker.provider.repositories`) of the current workflow, in `.env` order. */
  #configuredRepositories(config: ServiceConfig): string[] {
    return configuredRepositoryOrder(config.tracker, this.#deps.env);
  }

  /** The effective repository list (#690), computed anew on every call so a reload of WORKFLOW.md applies. */
  #effectiveRepositories(config: ServiceConfig) {
    return effectiveRepositories(this.#configuredRepositories(config), this.#repositoryOverrides);
  }

  /** The effective repository names by rank, best first; `[]` for an empty `.env` list. */
  #rankedRepositoryNames(config: ServiceConfig): string[] {
    return this.#effectiveRepositories(config).map((entry) => entry.name);
  }

  /**
   * The effective repository names in base order (`.env` order, then added ones), for `health.repositories` and the
   * brain; `[]` when the instance serves every repository of the board.
   */
  repositoryNames(): string[] {
    return repositoryBaseNames(this.#configuredRepositories(this.#deps.workflow.current.config), this.#repositoryOverrides);
  }

  /** The issue's repository when it is paused on the dashboard, else null. */
  #pausedRepository(issue: Pick<Issue, 'identifier' | 'native_ref'>, config: ServiceConfig): string | null {
    const key = issueRepositoryKey(issue);
    if (key === '') return null;
    return this.#effectiveRepositories(config).find((entry) => entry.paused && entry.name.toLowerCase() === key)?.name ?? null;
  }

  /** Lowercased keys of the paused repositories, for the dispatch plan. */
  #pausedRepositoryKeys(config: ServiceConfig): Set<string> {
    return new Set(this.#effectiveRepositories(config).filter((entry) => entry.paused).map((entry) => entry.name.toLowerCase()));
  }

  /**
   * Sets the adapter's repository scope to the effective list (#690). Nothing for an empty `.env` list: the instance
   * serves every repository of the board and the stored dashboard state is ignored.
   */
  #applyRepositoryScope(adapter: TrackerAdapter, config: ServiceConfig): void {
    const configured = this.#configuredRepositories(config);
    if (configured.length === 0) return;
    const names = repositoryBaseNames(configured, this.#repositoryOverrides);
    const listed = new Set(names.map((name) => name.toLowerCase()));
    // A draining repository stays visible until its agents end, so reconciliation does not stop them (#692).
    for (const [key, name] of this.#drainingRepositories) if (!listed.has(key)) names.push(name);
    adapter.setRepositoryScope?.(names);
  }

  /**
   * Pauses a model family from the dashboard: an operator hold without an end, next to the limit holds. Running agents
   * of that model stop at once (workspace kept) and wait with reason `model_hold`; no issue of it starts, nor falls
   * back to another model, until `releaseModel`.
   */
  holdModel(model: string): Promise<ModelControlResult> {
    return this.#serial.run((): ModelControlResult => {
      const family = model.trim().toLowerCase();
      if (!(MODEL_FAMILIES as readonly string[]).includes(family)) return { ok: false, reason: 'unknown_model' };
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      if (this.#operatorHolds.has(family)) return { ok: false, reason: 'already_paused' };
      const hold: OperatorHold = { model: family, since: this.#clock.now() };
      this.#operatorHolds.set(family, hold);
      this.#saveRuntimeState();
      const stopped = [...this.#running.values()].filter((entry) => entry.stop === null && modelFamilyOf(entry.requestedModel) === family);
      const detail = { model: family, source: 'operator', since: hold.since.toISOString(), until: null };
      for (const entry of stopped) {
        this.#requestStop(entry, { kind: 'model_hold', cleanupWorkspace: false, reason: `model ${family} paused by the operator` });
        const record = this.#records.get(entry.issueId);
        if (record !== undefined) {
          this.#trace(record, { kind: 'lifecycle', event: 'model_hold', level: 'info', message: `model ${family} paused by the operator`, run: entry.runId, turn: null, detail });
        }
      }
      for (const repo of this.#knownRepos()) this.#deps.history?.note(repo, 'model_hold', { ...detail, stopped: stopped.length });
      this.#logger.info(`model ${family} paused by the operator`, { model: family, stopped: stopped.length });
      this.#notify();
      return { ok: true, model: family, issues: stopped.length };
    });
  }

  /** Lifts the operator hold of a model: its waiting issues retry at once (still subject to free slots and limit holds). */
  releaseModel(model: string): Promise<ModelControlResult> {
    return this.#serial.run((): ModelControlResult => {
      const family = model.trim().toLowerCase();
      if (!(MODEL_FAMILIES as readonly string[]).includes(family)) return { ok: false, reason: 'unknown_model' };
      if (this.#stopping) return { ok: false, reason: 'stopping' };
      const hold = this.#operatorHolds.get(family);
      if (hold === undefined) return { ok: false, reason: 'not_paused' };
      this.#operatorHolds.delete(family);
      this.#saveRuntimeState();
      const config = this.#deps.workflow.current.config;
      const waiting = [...this.#retries.values()].filter(
        (retry) => modelFamilyOf(this.#modelFor(this.#planIssue(retry.issueId, retry.identifier, null), config)) === family,
      );
      const detail = { model: family, source: 'operator', since: hold.since.toISOString() };
      for (const retry of waiting) {
        const { issueId, attempt, identifier, url, kind, limit } = retry;
        this.#scheduleRetry(issueId, attempt, { identifier, url, kind, error: `model ${family} released by the operator`, limit }, 0);
        const record = this.#records.get(issueId);
        if (record !== undefined) {
          this.#trace(record, { kind: 'lifecycle', event: 'model_hold_ended', level: 'info', message: `model ${family} released by the operator`, run: null, turn: null, detail });
        }
      }
      for (const repo of this.#knownRepos()) this.#deps.history?.note(repo, 'model_hold_ended', { ...detail, requeued: waiting.length });
      this.#logger.info(`model ${family} released by the operator`, { model: family, requeued: waiting.length });
      // New candidates of the model start with the next tick.
      this.requestRefresh();
      this.#notify();
      return { ok: true, model: family, issues: waiting.length };
    });
  }

  /** Repositories of the claimed issues, for history lines that belong to no single issue. */
  #knownRepos(): string[] {
    const repos = new Set<string>();
    for (const entry of this.#running.values()) repos.add(entry.repo);
    for (const record of this.#records.values()) if (record.repo !== null) repos.add(record.repo);
    return repos.size > 0 ? [...repos] : ['unknown'];
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Runs one tick right away (tests and --dry-run style tooling). */
  tickNow(): Promise<void> {
    return this.#serial.run(() => this.#tick());
  }

  // ---------------------------------------------------------------- ticks

  #scheduleTick(delayMs: number): void {
    if (this.#stopping) return;
    if (this.#tickTimer !== null) this.#timers.clearTimeout(this.#tickTimer);
    this.#tickTimer = this.#timers.setTimeout(() => {
      this.#tickTimer = null;
      if (this.#tickInFlight) {
        this.#refreshPending = true;
        return;
      }
      this.#tickInFlight = true;
      void this.#serial
        .run(() => this.#tick())
        .finally(() => {
          this.#tickInFlight = false;
          this.#scheduleTick(this.#refreshPending ? 0 : this.#pollIntervalMs);
        });
    }, delayMs);
  }

  async #tick(): Promise<void> {
    if (this.#stopping) return;
    this.#refreshPending = false;
    this.#rateLimitLog.pruneIfDue(this.#clock.now());
    try {
      await this.#deps.workflow.refreshIfChanged();
      const workflow = this.#deps.workflow.current;
      const config = workflow.config;
      this.#pollIntervalMs = config.polling.intervalMs;
      this.#settleDrainingRepositories();
      try {
        this.#applyRepositoryScope(this.#adapterFor(workflow), config);
      } catch {
        // An adapter that cannot be built is reported by #validate.
      }

      await this.#reconcile(workflow);

      await this.#loadStatusOptions(workflow);
      const errors = this.#validate(workflow);
      if (errors.join('\n') !== this.#dispatchErrors.join('\n') && errors.length > 0) {
        this.#logger.error('dispatch validation failed; skipping dispatch until fixed', { errors: errors.join('; ') });
      } else if (errors.length === 0 && this.#dispatchErrors.length > 0) {
        this.#logger.info('dispatch validation passes again');
      }
      this.#dispatchErrors = errors;
      if (errors.length > 0) return;

      this.#expireModelHolds();
      // The board is fetched even while the dispatch gate is closed, so the dashboard stays current.
      this.#logGate(this.#dispatchGate());
      this.#logReservationProblem(config);

      const adapter = this.#adapterFor(workflow);
      let all: Issue[];
      const blockedStates = this.#blockedStates(config);
      // Issues waiting for pull request checks before auto_merge sit in a column no stage works on; fetched with the board.
      const watch = adapter.mergeWatch?.() ?? null;
      const states = [...config.tracker.activeStates, ...blockedStates];
      const watchOnly = watch !== null && !states.some((state) => normalizeStateName(state) === normalizeStateName(watch.column));
      // The backlog is read too (unchanged issues from the adapter's cache), so its `Labels:` lines apply before a start.
      const known = new Set([...states, ...(watch !== null ? [watch.column] : [])].map(normalizeStateName));
      const backlogOnly = [...new Set((adapter.backlogColumns?.() ?? []).filter((column) => !known.has(normalizeStateName(column))))];
      const inBacklog = (issue: Issue) => backlogOnly.some((column) => normalizeStateName(column) === normalizeStateName(issue.state));
      try {
        const wanted = [...states, ...(watchOnly ? [watch.column] : []), ...backlogOnly];
        all = backlogOnly.length > 0 ? await adapter.fetchIssuesByStates(wanted, { quietStates: backlogOnly }) : await adapter.fetchIssuesByStates(wanted);
        this.#lastTrackerError = null;
      } catch (error) {
        this.#trackerFailure('candidate fetch failed; skipping dispatch this tick', error);
        return;
      }
      // A repository removed while its agent runs stays in the scope (#692), but none of its issues is served.
      if (this.#drainingRepositories.size > 0) all = all.filter((issue) => !this.#drainingRepositories.has(issueRepositoryKey(issue)));
      // Before the description is cut and before anything starts: the labels of the `Labels:` lines.
      const held = await this.#syncDeclaredLabels(all, adapter, inBacklog);
      const fetched = backlogOnly.length > 0 ? all.filter((issue) => !inBacklog(issue)) : all;
      const candidates = fetched.filter((issue) => isActiveState(issue.state, config.tracker));
      // Only the first description line is kept: enough for command detection, without large texts in memory.
      const strip = (issue: Issue): Issue => ({ ...issue, description: firstLine(issue.description) });
      for (const issue of all) {
        const record = this.#records.get(issue.id);
        if (record !== undefined) record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
      }
      const listed = watchOnly ? fetched.filter((issue) => normalizeStateName(issue.state) !== normalizeStateName(watch.column)) : fetched;
      this.#board = {
        fetchedAt: this.#clock.now(),
        candidates: candidates.map(strip),
        parked: listed.filter((issue) => !isActiveState(issue.state, config.tracker)).map(strip),
      };
      this.#dropOrphanCounters(candidates);
      if (watch !== null) this.#retryMerges(watch, fetched, adapter);

      const byId = new Map(candidates.map((issue) => [issue.id, issue]));
      await this.#startPlanned(this.#plan(config, adapter), async (item) => {
        const issue = byId.get(item.issueId);
        if (issue === undefined || held.has(issue.id) || !this.#shouldDispatch(issue, config, adapter)) return;
        const budget = this.#budgetExceeded(issue, this.#repositoryOf(issue), config);
        if (budget !== null) this.#pauseForBudget(issue, adapter, budget, null);
        else await this.#start(issue, null, workflow, adapter, false);
      });
    } catch (error) {
      this.#logger.error('tick failed', { error: errorMessage(error) });
    } finally {
      this.#lastTickAt = this.#clock.now();
      this.#notify();
    }
  }

  /**
   * Adds the labels of the issues' `Labels:` lines (description only) that the issue lacks and its repository has, with
   * one lookup per repository (`addExistingLabels`); never creates or removes a label. A declared label Symphony once
   * saw on the issue or added is settled (`LabelSyncStore`) and not added again, so a label removed by hand stays off.
   * Updates `issue.labels` in place, so the first run's model and effort see them. Returns the issues whose sync failed
   * and never ran (their first start waits, for at most LABEL_SYNC_HOLD_TICKS ticks). A failure is a warning in the
   * issue's log, once per failure series; it never marks the tracker as failing. Never throws.
   */
  async #syncDeclaredLabels(issues: readonly Issue[], adapter: TrackerAdapter, inBacklog: (issue: Issue) => boolean = () => false): Promise<Set<string>> {
    const held = new Set<string>();
    if (adapter.addExistingLabels === undefined) return held;
    try {
      const missing = new Map<string, string[]>();
      const failures = new Map<string, number>();
      const failing = new Set<string>();
      const requests: Array<{ issue: Issue; names: string[]; repo: string }> = [];
      for (const issue of issues) {
        const issueState = issue.native_ref?.issue_state;
        if (typeof issueState === 'string' && issueState.toUpperCase() !== 'OPEN') continue;
        const declared = parseLabelsLine(issue.description);
        if (declared.length === 0) continue;
        const repo = adapter.issueRepository?.(issue) ?? 'unknown';
        const plan = planLabelSync({ declared, current: issue.labels, settled: this.#labelStore.settled(repo, issue.identifier), ignore: isCreatableLabel });
        this.#labelStore.set(repo, issue.identifier, plan.settled);
        if (plan.pending.length > 0) requests.push({ issue, names: plan.pending, repo });
      }
      if (requests.length > 0) {
        const results = await adapter.addExistingLabels(requests.map(({ issue, names }) => ({ issue, names })));
        for (const [index, request] of requests.entries()) {
          const { issue, repo } = request;
          const result = results[index] ?? { issue, added: [], unknown: [], error: 'the tracker returned no result' };
          if (result.error !== null) {
            failing.add(issue.id);
            if (!this.#labelSyncFailing.has(issue.id)) this.#issueLogger(issue).warn('label sync failed; trying again next tick', { error: result.error });
            const before = this.#missingLabels.get(issue.id);
            if (before !== undefined) missing.set(issue.id, before);
            // Failures in the backlog do not use up the hold: it protects the first start after the issue left it.
            // An issue that already ran is never held: the hold is for the first start only.
            if (inBacklog(issue) || this.#hasRun(issue)) continue;
            const count = (this.#labelSyncFailures.get(issue.id) ?? 0) + 1;
            failures.set(issue.id, count);
            if (count <= LABEL_SYNC_HOLD_TICKS) held.add(issue.id);
            else if (count === LABEL_SYNC_HOLD_TICKS + 1) {
              this.#issueLogger(issue).warn(`label sync failed ${count} times; the issue starts without the labels of its Labels: line`, { error: result.error });
            }
            continue;
          }
          if (result.unknown.length > 0) missing.set(issue.id, [...result.unknown]);
          if (result.added.length === 0 && result.unknown.length === 0) continue;
          // A released issue keeps its archive: the sync never puts a record in front of it (the archived detail shows
          // `missing_labels` too, and `label_synced` goes onto the archived timeline).
          const archived = this.#records.has(issue.id) || this.#claimed.has(issue.id) ? null : this.#archive.get(issue.identifier);
          const record = archived === null ? this.#syncRecord(issue, repo) : null;
          if (result.added.length === 0) continue;
          issue.labels = [...new Set([...issue.labels, ...result.added.map((name) => name.trim().toLowerCase())])];
          this.#labelStore.set(repo, issue.identifier, [...this.#labelStore.settled(repo, issue.identifier), ...result.added]);
          for (const label of result.added) {
            const event = {
              kind: 'lifecycle',
              event: 'label_synced',
              level: 'info',
              message: `added the label "${label}" from the Labels: line`,
              run: null,
              turn: null,
              detail: { label },
            } as const;
            if (record !== null) this.#trace(record, event);
            else if (archived !== null) {
              archived.timeline.push({ seq: archived.next_seq++, at: this.#clock.now().toISOString(), ...event });
              if (archived.timeline.length > TIMELINE_EVENTS) archived.timeline.shift();
            }
            this.#issueLogger(issue).info('label synced', { label });
            this.#deps.history?.note(repo, 'label_synced', { issue: issue.identifier, title: issue.title, label, state: issue.state });
          }
          if (record !== null) record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
          if (archived !== null) this.#archive.save(archived);
        }
      }
      for (const [id, names] of missing) this.#missingLabels.set(id, names);
      for (const id of [...this.#missingLabels.keys()]) if (!missing.has(id)) this.#missingLabels.delete(id);
      this.#labelSyncFailures = failures;
      this.#labelSyncFailing = failing;
    } catch (error) {
      this.#logger.warn('label sync failed', { error: errorMessage(error) });
    } finally {
      this.#labelStore.flush();
      const read = new Set(issues.map((issue) => issue.id));
      for (const id of [...this.#syncRecords]) {
        if (this.#claimed.has(id)) {
          this.#syncRecords.delete(id);
        } else if (!read.has(id)) {
          this.#records.delete(id);
          this.#syncRecords.delete(id);
        }
      }
    }
    return held;
  }

  /** Whether the issue ever ran: its record has runs or results, or it has an archive (released after a run). */
  #hasRun(issue: Issue): boolean {
    const record = this.#records.get(issue.id);
    if (record !== undefined && (record.runs > 0 || record.results.length > 0)) return true;
    return this.#archive.get(issue.identifier) !== null;
  }

  /** The issue's record; one the label sync creates for an unclaimed issue is remembered in `#syncRecords`. */
  #syncRecord(issue: Issue, repo: string): IssueRecord {
    const existed = this.#records.has(issue.id);
    const record = this.#record(issue);
    if (!existed && !this.#claimed.has(issue.id)) {
      this.#syncRecords.add(issue.id);
      record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
    }
    record.repo ??= repo;
    return record;
  }

  /**
   * Retries `auto_merge` for issues waiting for pull request checks (`MergeWatch`), one attempt per issue at a time and
   * never for a claimed issue. Runs beside the tick like a stage skip; `stop` waits for it.
   */
  #retryMerges(watch: MergeWatch, issues: readonly Issue[], adapter: TrackerAdapter): void {
    for (const issue of issues) {
      if (!watch.awaiting(issue) || this.#claimed.has(issue.id) || this.#mergeRetries.has(issue.id)) continue;
      this.#mergeRetries.add(issue.id);
      const log = this.#issueLogger(issue);
      const work = (async () => {
        try {
          const result = await watch.retry(issue);
          if (result.awaiting_checks === true) return;
          if (result.merged) {
            const workspace = await this.#workspaces(this.#deps.workflow.current)
              .pathFor(issue.identifier)
              .then((target) => target.path)
              .catch(() => null);
            await this.#recordMerge(issue, adapter.issueRepository?.(issue) ?? 'unknown', 'symphony', result, workspace, adapter);
          }
          const record = this.#record(issue);
          record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
          this.#trace(record, {
            kind: 'lifecycle',
            event: 'merge_retried',
            level: result.merged ? 'info' : 'warn',
            message: result.merged ? `auto_merge merged after waiting for checks: ${result.reason}` : `auto_merge after waiting for checks: ${result.reason}`,
            run: null,
            turn: null,
            detail: { merged: result.merged, pull_request: result.pull_request, status: result.status, reason: result.reason, checks: result.checks ?? null },
          });
          log.info('merge retried', { merged: result.merged, status: result.status, reason: result.reason });
          this.#deps.history?.note(adapter.issueRepository?.(issue) ?? 'unknown', 'merge_retried', {
            issue: issue.identifier,
            title: issue.title,
            merged: result.merged,
            status: result.status,
            reason: result.reason,
          });
        } catch (error) {
          log.warn('merge retry failed; trying again next tick', { error: errorMessage(error) });
        } finally {
          this.#mergeRetries.delete(issue.id);
          this.#notify();
        }
      })();
      this.#skips.add(work);
      void work.finally(() => this.#skips.delete(work));
    }
  }

  #validate(workflow: EffectiveWorkflow): string[] {
    const errors = validateDispatch(workflow, this.#deps.workflow.lastError, this.#deps.env);
    if (errors.length === 0) {
      try {
        this.#adapterFor(workflow);
      } catch (error) {
        errors.push(errorMessage(error));
      }
    }
    if (this.#statusOptionsCache?.version === workflow.version) {
      errors.push(...unknownBoardColumns(workflow.config, this.#statusOptionsCache.options));
      errors.push(...nextStageProblems(workflow.config, this.#statusOptionsCache.options));
      errors.push(...skipCheckProblems(workflow.config, this.#statusOptionsCache.options));
    } else if (errors.length === 0 && this.#adapterFor(workflow).statusOptions === undefined) {
      errors.push(...nextStageProblems(workflow.config, null)); // a tracker without columns has no board order
    }
    return errors;
  }

  /**
   * Fetches the board's status options once per workflow version (adapters without `statusOptions` skip
   * the check). A failure is a tracker error, not a validation error, and is retried on the next call.
   */
  async #loadStatusOptions(workflow: EffectiveWorkflow): Promise<void> {
    await this.#loadBoardLink(workflow);
    if (this.#statusOptionsCache?.version === workflow.version) return;
    let adapter: TrackerAdapter;
    try {
      adapter = this.#adapterFor(workflow);
    } catch {
      return; // reported by #validate
    }
    if (adapter.statusOptions === undefined) return;
    try {
      this.#statusOptionsCache = { version: workflow.version, options: await adapter.statusOptions() };
    } catch (error) {
      this.#trackerFailure('board status options fetch failed; skipping the column check', error);
    }
  }

  /** Fetches the board link once per workflow version; a failure is only logged (status options report the same error). */
  async #loadBoardLink(workflow: EffectiveWorkflow): Promise<void> {
    if (this.#boardLinkCache?.version === workflow.version) return;
    let adapter: TrackerAdapter;
    try {
      adapter = this.#adapterFor(workflow);
    } catch {
      return; // reported by #validate
    }
    if (adapter.board === undefined) {
      this.#boardLinkCache = { version: workflow.version, board: null };
      return;
    }
    try {
      this.#boardLinkCache = { version: workflow.version, board: await adapter.board() };
    } catch (error) {
      this.#logger.debug('board link fetch failed; the dashboard shows no board link', { error: errorMessage(error) });
    }
  }

  /** The board link for the dashboard header from the cache; null before the first load or when unknown. */
  boardLink(): BoardLink | null {
    return this.#boardLinkCache?.board ?? null;
  }

  /** Columns fetched alongside the active states so the dashboard can list blocked issues. */
  #blockedStates(config: ServiceConfig): string[] {
    return blockedBucketColumns(config.roles, config.tracker.activeStates, config.tracker.terminalStates);
  }

  /** One adapter per workflow version, so a reload never changes an in-flight session's tracker. */
  #adapterFor(workflow: EffectiveWorkflow): TrackerAdapter {
    if (this.#adapterCache?.version !== workflow.version) {
      const adapter = this.#createAdapter(workflow.config, this.#deps.env, this.#logger);
      this.#applyRepositoryScope(adapter, workflow.config);
      this.#adapterCache = { version: workflow.version, adapter };
    }
    return this.#adapterCache.adapter;
  }

  #workspaces(workflow: EffectiveWorkflow): WorkspaceManager {
    const { config } = workflow;
    return new WorkspaceManager(
      { root: config.workspace.root, hooks: config.hooks, workflowDir: config.workflowDir },
      this.#childEnv(config),
      this.#logger,
    );
  }

  #childEnv(config: ServiceConfig): NodeJS.ProcessEnv {
    const secrets = getTrackerFactory(config.tracker.kind)?.secretEnvironmentNames(config.tracker.provider) ?? [];
    return childEnvironment(this.#deps.env, secrets);
  }

  #trackerFailure(message: string, error: unknown): void {
    const text = errorMessage(error);
    this.#lastTrackerError = { at: this.#clock.now(), message: text };
    this.#logger.warn(message, { error: text });
  }

  // ---------------------------------------------------------------- dispatch

  /**
   * Derived from the waiting retry entries, never stored: an entry that expires, is released or restarted, or
   * a later successful turn lifts the gate by itself. Lasts until the latest `dueAt` of the gating entries.
   */
  #dispatchGate(): DispatchGate | null {
    const now = this.#clock.now().getTime();
    const since = this.#lastTurnSuccessAt?.getTime() ?? -Infinity;
    let gate: DispatchGate | null = null;
    for (const retry of this.#retries.values()) {
      const limit = retry.limit;
      if (retry.kind !== 'session_limit' || limit === null || !limit.waiting || limit.scope === 'model') continue;
      if (limit.window === null || !ACCOUNT_WIDE_WINDOWS.has(limit.window)) continue;
      if (limit.observedAt.getTime() <= since || retry.dueAt.getTime() <= now) continue;
      if (gate === null || retry.dueAt > gate.until) gate = { until: retry.dueAt, window: limit.window, issueIdentifier: retry.identifier };
    }
    return gate;
  }

  #logGate(gate: DispatchGate | null): void {
    const previous = this.#loggedGate;
    this.#loggedGate = gate;
    if (gate !== null && previous === null) {
      this.#logger.info(`dispatch paused until ${gate.until.toISOString()}: session limit (${gate.window})`, {
        window: gate.window,
        issue_identifier: gate.issueIdentifier,
      });
    } else if (gate === null && previous !== null) {
      this.#logger.info('dispatch resumed: no worker waits for an account-wide session limit any more');
    }
  }

  #logReservationProblem(config: ServiceConfig): void {
    const limits = effectiveAgentLimits(config, this.#limitOverride);
    const problem = reservationProblem(limits);
    if (problem !== this.#loggedReservationProblem) {
      if (problem !== null) this.#logger.warn(problem);
      else this.#logger.info('reserved slots apply again');
      this.#loggedReservationProblem = problem;
    }
    const starved = slotProblems(config, limits);
    const key = starved.join('\n');
    if (key === this.#loggedSlotProblems) return;
    for (const line of starved) this.#logger.warn(line);
    if (starved.length === 0) this.#logger.info('every role that results lead to gets a slot again');
    this.#loggedSlotProblems = key;
  }

  /** Running sessions that hold a slot: all but the forced ones, which run in an extra slot each. */
  #slotted(): RunningEntry[] {
    return [...this.#running.values()].filter((entry) => !entry.forced);
  }

  #forcedCount(): number {
    return this.#running.size - this.#slotted().length;
  }

  /** Running sessions that hold a slot, by role name (`RunningEntry.role`). */
  #runningByRole(): Map<string, number> {
    const byRole = new Map<string, number>();
    for (const entry of this.#slotted()) byRole.set(entry.role, (byRole.get(entry.role) ?? 0) + 1);
    return byRole;
  }

  /** Free slots for `issue`: the total less the unused reservations of other roles, capped by its column limit. */
  #slotsFor(issue: Issue, config: ServiceConfig): number {
    const normalized = normalizeStateName(issue.state);
    const slotted = this.#slotted();
    let inState = 0;
    for (const entry of slotted) {
      if (normalizeStateName(entry.issue.state) === normalized) inState++;
    }
    const limits = effectiveAgentLimits(config, this.#limitOverride);
    const held = heldForOtherRoles(roleName(roleFor(issue, config.roles)), activeReservations(limits), this.#runningByRole());
    const free = limits.maxConcurrentAgents - slotted.length - held.slots;
    return Math.max(Math.min(free, stateLimit(issue.state, limits) - inState), 0);
  }

  #shouldDispatch(issue: Issue, config: ServiceConfig, adapter: TrackerAdapter): boolean {
    return (
      hasRequiredFields(issue) &&
      isActiveState(issue.state, config.tracker) &&
      isRoutable(issue, config.tracker) &&
      !this.#running.has(issue.id) &&
      !this.#claimed.has(issue.id) &&
      !this.#cleanups.has(issue.id) &&
      this.#slotsFor(issue, config) > 0 &&
      this.#holdFor(issue, config) === null &&
      this.#pausedRepository(issue, config) === null &&
      waitingForSubIssues(issue, roleFor(issue, config.roles), adapter).length === 0
    );
  }

  /** A claimed issue as the dispatch plan sees it: its newest board fields (dispatch, run end, tick, reconcile). */
  #planIssue(issueId: string, identifier: string, state: string | null): PlanIssue {
    const meta = this.#records.get(issueId)?.meta ?? null;
    const board = meta === null ? this.#board?.candidates.find((issue) => issue.id === issueId) : undefined;
    if (board !== undefined) return board;
    return {
      id: issueId,
      identifier,
      state: state ?? meta?.state ?? '',
      priority: meta?.priority ?? null,
      created_at: meta?.createdAt ?? null,
      labels: meta?.labels ?? [],
      description: meta?.description ?? null,
    };
  }

  #planRetry(retry: RetryEntry, now: number, issue: PlanIssue | null = null): PlanRetry {
    return {
      issue: issue ?? this.#planIssue(retry.issueId, retry.identifier, null),
      kind: retry.kind,
      attempt: retry.attempt,
      dueAt: retry.dueAt,
      // A continuation keeps its slot, unless it waits out a backoff (a timed-out hand-off check): then it frees the slot.
      due: (retry.kind === 'continuation' && retry.dueAt.getTime() - now <= CONTINUATION_DELAY_MS) || retry.queued || retry.dueAt.getTime() <= now,
      limit: retry.limit,
    };
  }

  /**
   * The dispatch plan of the current state (src/orchestrator/dispatch-plan.ts). `fired` is a retry whose timer
   * just fired: it is out of the retry queue while it runs, and due whatever its `dueAt` says.
   */
  #plan(config: ServiceConfig, adapter: TrackerAdapter | null, fired: { retry: RetryEntry; issue: Issue } | null = null): PlanItem[] {
    const now = this.#clock.now();
    const retries = [...this.#retries.values()].map((retry) => this.#planRetry(retry, now.getTime()));
    if (fired !== null) retries.push({ ...this.#planRetry(fired.retry, now.getTime(), fired.issue), due: true });
    const gate = this.#dispatchGate();
    return planDispatch({
      config: withAgentLimits(config, this.#limitOverride),
      repositoryOrder: this.#rankedRepositoryNames(config),
      pausedRepositories: this.#pausedRepositoryKeys(config),
      now,
      running: this.#slotted().map((entry) => ({ state: entry.issue.state, role: entry.role })),
      retries,
      paused: this.#pausedEntries().map((paused) => ({
        issue: this.#planIssue(paused.issueId, paused.identifier, paused.state),
        source: paused.source,
        continuations: paused.continuations,
        ...(paused.budget !== undefined ? { budget: paused.budget } : {}),
      })),
      candidates: (this.#board?.candidates ?? []).filter(
        (issue) => !this.#claimed.has(issue.id) && !this.#running.has(issue.id) && !this.#cleanups.has(issue.id),
      ),
      holds: this.#planHolds(),
      gate: gate === null ? null : { until: gate.until, window: gate.window },
      waitingForSubIssues: (issue) => (adapter === null ? [] : waitingForSubIssues(issue, roleFor(issue, config.roles), adapter)),
    });
  }

  /**
   * Starts what the plan gives a slot to, in plan order: retries that are due through the retry path (it refreshes
   * the issue first), new candidates through `startNew`. A continuation inside its short delay keeps its slot and
   * starts from its own timer.
   */
  async #startPlanned(plan: PlanItem[], startNew: ((item: PlanItem) => Promise<void>) | null): Promise<void> {
    const now = this.#clock.now().getTime();
    for (const item of plan) {
      if (this.#stopping) return;
      if (item.group !== 'next' || item.decision !== 'start') continue;
      if (item.kind === 'new') {
        await startNew?.(item);
        continue;
      }
      const retry = this.#retries.get(item.issueId);
      if (retry !== undefined && (retry.queued || retry.dueAt.getTime() <= now)) await this.#onRetryTimer(item.issueId);
    }
  }

  // ---------------------------------------------------------------- model holds

  /** The model a session for the issue runs with, as `#dispatch` chooses it: label, else complexity-based, else role, else claude.model. */
  #modelFor(issue: Pick<Issue, 'state' | 'description' | 'labels'>, config: ServiceConfig): string | null {
    return chooseRoleModel(issue.labels, roleFor(issue, config.roles), config.claude.model).model;
  }

  /** The active hold of the model the issue would run with; null for Claude Code's default model (never held). */
  #holdFor(issue: Pick<Issue, 'state' | 'description' | 'labels'>, config: ServiceConfig): ActiveHold | null {
    const family = modelFamilyOf(this.#modelFor(issue, config));
    return family === null ? null : this.#activeHold(family);
  }

  /** What holds the model now: the operator's hold first (it has no end), else an unexpired limit hold. */
  #activeHold(family: string): ActiveHold | null {
    const operator = this.#operatorHolds.get(family);
    if (operator !== undefined) return { model: family, source: 'operator', since: operator.since, until: null };
    const limit = this.#activeLimitHold(family);
    return limit === null ? null : { model: family, source: 'limit', since: limit.since, until: limit.until };
  }

  #activeLimitHold(family: string): ModelHold | null {
    const hold = this.#modelHolds.get(family);
    return hold !== undefined && hold.until.getTime() > this.#clock.now().getTime() ? hold : null;
  }

  /** Holds as the dispatch plan reads them: an operator hold has no end (`until: null`). */
  #planHolds(): Map<string, { until: Date | null }> {
    const holds = new Map<string, { until: Date | null }>(this.#modelHolds);
    for (const family of this.#operatorHolds.keys()) holds.set(family, { until: null });
    return holds;
  }

  /** How long a retry waits for a hold: until a limit hold ends; an operator hold wakes it on release. */
  #holdDelayMs(hold: ActiveHold): number {
    return hold.until === null ? MAX_TIMER_MS : Math.max(hold.until.getTime() - this.#clock.now().getTime(), 1_000);
  }

  /** Paused issues without the ones whose agent is still stopping (they show as running until it exited). */
  #pausedEntries(): PausedEntry[] {
    return [...this.#paused.values()].filter((paused) => !this.#running.has(paused.issueId));
  }

  /**
   * Sets or extends the hold of a model after a model-scoped limit: until the reset + 60 s when the message names
   * one, else for agent.model_hold_ms. A later limit while held extends the hold, never shortens it.
   */
  #holdModelForLimit(family: string, entry: RunningEntry, text: string, resetsAt: Date | null): ModelHold {
    const now = this.#clock.now();
    const waitMs = sessionLimitWaitMs(resetsAt, now) ?? this.#deps.workflow.current.config.agent.modelHoldMs;
    const until = new Date(now.getTime() + waitMs);
    const existing = this.#activeLimitHold(family);
    const hold: ModelHold = {
      model: family,
      source: 'limit',
      since: existing?.since ?? now,
      until: existing !== null && existing.until > until ? existing.until : until,
      text,
      issueIdentifier: entry.identifier,
      repo: entry.repo,
    };
    this.#modelHolds.set(family, hold);
    this.#saveRuntimeState();
    const extended = existing !== null;
    const message = `model ${family} on hold until ${hold.until.toISOString()}`;
    this.#issueLogger(entry.issue).warn(`${message}${extended ? ' (extended)' : ''}: model limit`, { model: family, text });
    const record = this.#records.get(entry.issueId);
    if (record !== undefined) {
      this.#trace(record, {
        kind: 'lifecycle',
        event: 'model_hold',
        level: 'warn',
        message: `${message}: ${text}`,
        run: entry.runId,
        turn: null,
        detail: { model: family, since: hold.since.toISOString(), until: hold.until.toISOString(), extended, text },
      });
    }
    this.#deps.history?.note(entry.repo, 'model_hold', {
      issue: entry.identifier,
      title: entry.issue.title,
      model: family,
      since: hold.since.toISOString(),
      until: hold.until.toISOString(),
      extended,
      text,
    });
    return hold;
  }

  /** Drops the holds whose time is up; the next issue of that model is the probe. */
  #expireModelHolds(): void {
    const now = this.#clock.now();
    let changed = false;
    for (const [family, hold] of this.#modelHolds) {
      if (hold.until.getTime() > now.getTime()) continue;
      this.#modelHolds.delete(family);
      changed = true;
      this.#logger.info(`model ${family} hold ended`, { model: family, since: hold.since.toISOString(), until: hold.until.toISOString() });
      const record = [...this.#records.values()].find((candidate) => candidate.identifier === hold.issueIdentifier);
      if (record !== undefined) {
        this.#trace(record, {
          kind: 'lifecycle',
          event: 'model_hold_ended',
          level: 'info',
          message: `model ${family} hold ended`,
          run: null,
          turn: null,
          detail: { model: family, since: hold.since.toISOString(), until: hold.until.toISOString() },
        });
      }
      this.#deps.history?.note(hold.repo, 'model_hold_ended', {
        issue: hold.issueIdentifier,
        model: family,
        since: hold.since.toISOString(),
        until: hold.until.toISOString(),
      });
    }
    if (changed) this.#saveRuntimeState();
  }

  /** The part of the runtime state that is about issues: pauses and counters (#706). */
  #issueState(): IssueState {
    const pausedIssues: PersistedPause[] = [];
    for (const paused of this.#paused.values()) {
      if (paused.source === 'budget') continue;
      // An operator pause ignores the board, so nothing of it is stored.
      const operator = paused.source === 'operator';
      pausedIssues.push({
        issueId: paused.issueId,
        identifier: paused.identifier,
        url: paused.url,
        since: paused.pausedAt,
        source: paused.source,
        title: operator ? null : paused.title,
        state: operator ? null : paused.state,
        updatedAtMs: operator || paused.settleUntilMs !== null ? null : paused.updatedAtMs,
        continuations: paused.continuations,
        attempt: operator ? null : paused.attempt,
        remoteHead: paused.remoteHead,
        notified: paused.notice === 'sent',
        notifiedAt: paused.noticeAt,
      });
    }
    const counters = new Map<string, IssueCounters>();
    const counter = (issueId: string, identifier: string): IssueCounters => {
      const known = counters.get(issueId) ?? { issueId, identifier, continuations: 0, checkTimeouts: null };
      counters.set(issueId, known);
      return known;
    };
    for (const [id, restored] of this.#restoredContinuations) counter(id, restored.identifier).continuations = restored.continuations;
    for (const [id, record] of this.#records) if (record.continuations > 0) counter(id, record.identifier).continuations = record.continuations;
    for (const [id, { identifier, ...state }] of this.#checkTimeouts) counter(id, identifier).checkTimeouts = state;
    return { pausedIssues, issueCounters: [...counters.values()] };
  }

  /** Writes pauses and counters when they changed; never while shutting down (see `#frozenIssueState`). */
  #persistIssueState(): void {
    if (this.#stopping || JSON.stringify(this.#issueState()) === this.#lastIssueState) return;
    this.#saveRuntimeState();
  }

  /** Counters of issues that are neither claimed nor waiting in an active column belong to work that ended. */
  #dropOrphanCounters(candidates: readonly Issue[]): void {
    const listed = new Set(candidates.map((issue) => issue.id));
    for (const counters of [this.#checkTimeouts, this.#restoredContinuations]) {
      for (const id of counters.keys()) if (!this.#claimed.has(id) && !listed.has(id)) counters.delete(id);
    }
  }

  #saveRuntimeState(): void {
    const issueState = this.#frozenIssueState ?? this.#issueState();
    this.#lastIssueState = JSON.stringify(issueState);
    this.#runtimeState.save({
      modelHolds: [...this.#modelHolds.values()],
      operatorHolds: [...this.#operatorHolds.values()],
      ...issueState,
      settings: this.#limitOverride,
      repositories: this.#repositoryOverrides,
    }, this.#configuredRepositories(this.#deps.workflow.current.config));
  }

  #modelHoldJson(hold: ModelHold) {
    return {
      model: hold.model,
      source: hold.source,
      since: hold.since.toISOString(),
      until: hold.until.toISOString(),
      text: hold.text,
      issue_identifier: hold.issueIdentifier,
    };
  }

  #operatorHoldJson(hold: OperatorHold) {
    return { model: hold.model, source: 'operator' as const, since: hold.since.toISOString(), until: null, text: 'paused by the operator', issue_identifier: null };
  }

  /**
   * Model families in use (running, planned, or held), each with its holds, for the dashboard's Pause / Resume per model.
   */
  #modelControls(plan: PlanItem[]) {
    const families = new Set<string>([...this.#operatorHolds.keys()]);
    for (const hold of this.#modelHolds.values()) if (this.#activeLimitHold(hold.model) === hold) families.add(hold.model);
    for (const entry of this.#running.values()) {
      const family = modelFamilyOf(entry.requestedModel);
      if (family !== null) families.add(family);
    }
    for (const item of plan) {
      const family = modelFamilyOf(item.model);
      if (family !== null) families.add(family);
    }
    return MODEL_FAMILIES.filter((family) => families.has(family)).map((family) => ({
      model: family,
      paused: this.#operatorHolds.has(family),
      paused_since: this.#operatorHolds.get(family)?.since.toISOString() ?? null,
      limit_until: this.#activeLimitHold(family)?.until.toISOString() ?? null,
    }));
  }

  /**
   * Passes a stage without a session: posts the `skipped` result (comment and marker) and moves the issue on. The issue
   * stays claimed meanwhile, so no tick dispatches it; its record (and with it the timeline) lives on for the next stage.
   * A failure is logged and leaves the issue where it is: the next tick decides again.
   */
  #skipStage(issue: Issue, skip: StageSkip, workflow: EffectiveWorkflow, repo: string, adapter: Required<Pick<TrackerAdapter, 'postComment' | 'setStatus'>>): void {
    const log = this.#issueLogger(issue);
    const record = this.#record(issue);
    record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
    record.repo = repo;
    this.#claimed.add(issue.id);
    const summary = `Stage ${skip.role} skipped: ${skip.reason}. No session was started; the issue moves on to "${skip.target}".`;
    const meta: ResultMeta = {
      role: skip.role,
      run: null,
      round: null,
      profile: skip.profile,
      workflow_hash: workflow.contentHash,
      head_sha: null,
      checks: null,
      target: skip.target,
      created_at: this.#clock.now().toISOString(),
    };
    const work = (async () => {
      try {
        // A failed move leaves the issue in its column, so the next tick skips again; the comment is posted only once.
        const key = `${issue.state}\u0000${skip.target}`;
        let posted = this.#skipCommented.get(issue.id);
        if (posted?.key !== key) {
          const comment = await adapter.postComment(issue, renderResultComment(internalResult('skipped', summary), meta));
          posted = { key, url: comment.url };
          this.#skipCommented.set(issue.id, posted);
        }
        const change = await adapter.setStatus(issue, skip.target);
        this.#skipCommented.delete(issue.id);
        this.#trace(record, {
          kind: 'lifecycle',
          event: 'stage_skipped',
          level: 'info',
          message: `${skip.role} stage skipped in "${issue.state}" (${skip.reason}); moved to "${change.status}" without a session`,
          run: null,
          turn: null,
          detail: { role: skip.role, state: issue.state, target: change.status, reason: skip.reason, profile: skip.profile, comment_url: posted.url },
        });
        log.info('stage skipped', { role: skip.role, state: issue.state, target: change.status, reason: skip.reason });
        this.#deps.history?.note(repo, 'stage_skipped', { issue: issue.identifier, title: issue.title, role: skip.role, from: issue.state, to: change.status, reason: skip.reason });
      } catch (error) {
        log.warn('skipping stage failed; the issue stays', { role: skip.role, state: issue.state, target: skip.target, error: errorMessage(error) });
      } finally {
        this.#claimed.delete(issue.id);
        this.#notify();
      }
    })();
    this.#skips.add(work);
    void work.finally(() => this.#skips.delete(work));
  }

  /**
   * Starts the stage of the issue's column (`#dispatch`), unless the issue's newest result recorded a hand-off whose move
   * never happened: `#recoverTransition` then completes it without a session. Only a result-driven role on a tracker
   * that reports when the column last changed reads the results for that; its run reuses them. An operator's restart
   * (`force`) never comes here: it always runs the stage.
   */
  async #start(issue: Issue, attempt: number | null, workflow: EffectiveWorkflow, adapter: TrackerAdapter, continuation: boolean): Promise<void> {
    if (this.#checkTimeouts.has(issue.id)) {
      const head = await this.#workspaceHead(issue.identifier, workflow);
      if (this.#stopping) {
        this.#release(issue.id);
        return;
      }
      if (this.#checkTimeoutDue(issue.id, issue.state, head)) {
        const record = this.#record(issue);
        record.repo ??= this.#repositoryOf(issue);
        record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
        this.#pauseForCheckTimeout({ issueId: issue.id, identifier: issue.identifier, url: issue.url, title: issue.title, state: issue.state, attempt });
        return;
      }
    }
    const role = roleFor(issue, workflow.config.roles);
    let tracked: TrackedResult[] | null = null;
    if (role?.result != null && statusUpdatedAt(issue) !== null && canRecover(adapter)) {
      try {
        tracked = await adapter.readResults(issue);
      } catch (error) {
        // The run reads them again, and fails with results_read_error when the tracker still refuses.
        this.#issueLogger(issue).debug('reading the stage results before dispatch failed', { error: errorMessage(error) });
      }
      if (this.#stopping) {
        this.#release(issue.id);
        return;
      }
      const interrupted = tracked === null ? null : interruptedTransition(issue, role, tracked);
      if (tracked !== null && interrupted !== null && this.#recoveryDeclined.get(issue.id) !== interrupted.result.url) {
        this.#recoverTransition(issue, role, interrupted, tracked, attempt, workflow, adapter);
        return;
      }
    }
    this.#dispatch(issue, attempt, workflow, adapter, continuation, false, tracked);
  }

  /**
   * Completes a hand-off whose result comment was posted but whose move did not happen (see `interruptedTransition`),
   * without a session. The issue stays claimed meanwhile. Afterwards (`#afterRecovery`) the next stage follows as a
   * continuation, like after any hand-off; a denied move or a failed entry check runs the stage instead, an issue that
   * moved meanwhile is left to the next tick, and an error is retried with backoff.
   */
  #recoverTransition(
    issue: Issue,
    role: RoleConfig,
    interrupted: InterruptedTransition,
    tracked: readonly TrackedResult[],
    attempt: number | null,
    workflow: EffectiveWorkflow,
    adapter: RecoveryAdapter,
  ): void {
    const record = this.#record(issue);
    record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
    record.repo = adapter.issueRepository?.(issue) ?? 'unknown';
    this.#claimed.add(issue.id);
    const work = (async () => {
      let outcome: RecoveryOutcome;
      try {
        outcome = await this.#completeTransition(issue, role, interrupted, tracked, workflow, adapter, record);
      } catch (error) {
        outcome = { kind: 'failed', reason: errorMessage(error) };
      }
      await this.#serial.run(() => this.#afterRecovery(issue, role, interrupted, attempt, record, outcome));
    })();
    this.#skips.add(work);
    void work.finally(() => this.#skips.delete(work));
  }

  /**
   * The move of `#recoverTransition`. It passes the transition guard like `report_result`: `may_move_to`, then the
   * target's entry check, run in the issue's workspace (the stage's work; a workspace that no longer exists declines).
   * Right before the move a fresh read confirms that the column and `status_updated_at` are unchanged, so a human's
   * move during the check is never undone. The labels follow the move (`interruptedLabels`).
   */
  async #completeTransition(
    issue: Issue,
    role: RoleConfig,
    interrupted: InterruptedTransition,
    tracked: readonly TrackedResult[],
    workflow: EffectiveWorkflow,
    adapter: RecoveryAdapter,
    record: IssueRecord,
  ): Promise<RecoveryOutcome> {
    const { config } = workflow;
    const { target } = interrupted;
    const workspaces = this.#workspaces(workflow);
    const hookIssue: HookIssue = { id: issue.id, identifier: issue.identifier, url: issue.url, branch_name: issue.branch_name, env: adapter.hookEnvironment?.(issue) ?? {} };
    let lock: Extract<LockResult, { ok: true }> | null = null;
    try {
      let workspace: Workspace | null = null;
      if (entryChecksFor(target, role, config).length > 0) {
        const acquired = await workspaces.lock(issue.identifier);
        if (!acquired.ok) return { kind: 'failed', reason: `workspace locked by ${describeHolder(acquired.holder, acquired.lockPath)}` };
        lock = acquired;
        workspace = await workspaces.ensure(hookIssue);
        if (workspace.createdNow) return { kind: 'declined', reason: `the entry check for "${target}" needs the stage's workspace, which no longer existed` };
        record.workspacePath = workspace.path;
        this.#watched.set(issue.id, issue.identifier);
      }
      let check: CheckRecord | null = null;
      const gate = this.#enterGate();
      const guard = createGuard({
        role,
        config,
        workspace,
        issue: () => hookIssue,
        manager: workspaces,
        signal: this.#halt.signal,
        onEvent: (event, message, detail) =>
          this.#trace(record, { kind: 'lifecycle', event, level: event === 'transition_denied' ? 'warn' : 'info', message, run: null, turn: null, detail }),
        onCheckFinished: (finished) => {
          check = finished;
          record.lastCheck = finished;
        },
        onGateUpdate: (gate) => {
          record.gate = gate;
        },
        ...checkStatusReporter(config, adapter, issue),
        timeouts: this.#timeoutHooks(issue.id, issue.identifier, () => issue.state, () => workspace?.path ?? null, () => gate.peak, () => this.#pullRequestHead(issue, adapter)),
      });
      const decision = await guard(target, RESULT_TOOL).finally(() => this.#gatesRunning.delete(gate));
      if (!decision.allow) {
        const reason = `${decision.category}: ${decision.message}`;
        return decision.category === 'transition_denied' || decision.category === 'check_failed' ? { kind: 'declined', reason } : { kind: 'failed', reason };
      }
      if (this.#halt.signal.aborted) return { kind: 'failed', reason: 'orchestrator shutting down' };
      const fresh = (await adapter.fetchIssuesByIds([issue.id])).find((candidate) => candidate.id === issue.id);
      if (fresh === undefined) return { kind: 'changed', reason: 'the issue is no longer visible on the tracker' };
      if (normalizeStateName(fresh.state) !== normalizeStateName(issue.state) || statusUpdatedAt(fresh)?.toISOString() !== interrupted.statusUpdatedAt) {
        return { kind: 'changed', reason: `the issue was moved meanwhile (now in "${fresh.state}")` };
      }
      const change = await adapter.setStatus(fresh, target, { checkedSha: decision.check?.sha ?? null });
      const boardColumns = this.#statusOptionsCache?.version === workflow.version ? this.#statusOptionsCache.options : null;
      const warnings: string[] = [];
      const labels = await applyTransitionLabels(adapter, fresh, interruptedLabels(interrupted, tracked, role, config, boardColumns, fresh), warnings);
      return { kind: 'moved', status: change.status, check, labels, warnings };
    } finally {
      await lock?.release().catch((error: unknown) => this.#issueLogger(issue).warn('workspace lock could not be released', { error: errorMessage(error) }));
    }
  }

  /** What follows a transition recovery; see `#recoverTransition`. Runs in the serial queue. */
  #afterRecovery(issue: Issue, role: RoleConfig, interrupted: InterruptedTransition, attempt: number | null, record: IssueRecord, outcome: RecoveryOutcome): void {
    const log = this.#issueLogger(issue);
    const from = issue.state;
    const { target } = interrupted;
    const comment = interrupted.result.url;
    const retryInfo = { identifier: issue.identifier, url: issue.url, limit: null };
    const trace = (event: string, level: TimelineEvent['level'], message: string, detail: Record<string, unknown>) =>
      this.#trace(record, { kind: 'lifecycle', event, level, message, run: null, turn: null, detail: { role: role.name, from, target, comment_url: comment, ...detail } });
    if (outcome.kind === 'moved') {
      this.#recoveryDeclined.delete(issue.id);
      // A hand-off is progress, as after a run whose result moved the issue.
      record.continuations = 0;
      trace('transition_recovered', 'info', `completed the interrupted move of the ${role.name} result from "${from}" to "${outcome.status}" without a session`, {
        status: outcome.status,
        check: outcome.check?.result ?? null,
        labels: outcome.labels,
        ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
      });
      log.info('interrupted transition completed', { role: role.name, from, target: outcome.status, comment_url: comment });
      this.#deps.history?.note(record.repo ?? 'unknown', 'transition_recovered', { issue: issue.identifier, title: issue.title, role: role.name, from, to: outcome.status, comment_url: comment });
    } else if (outcome.kind === 'declined') {
      this.#recoveryDeclined.set(issue.id, comment);
      trace('transition_recovery_declined', 'warn', `the interrupted move to "${target}" was not completed (${outcome.reason}); the ${role.name} stage runs again`, { reason: outcome.reason });
      log.warn('interrupted transition not completed; the stage runs again', { role: role.name, from, target, reason: outcome.reason });
    } else if (outcome.kind === 'changed') {
      log.info('interrupted transition left alone', { role: role.name, from, target, reason: outcome.reason });
    } else {
      record.lastError = `transition recovery failed: ${outcome.reason}`;
      log.warn('completing the interrupted transition failed; retrying', { role: role.name, from, target, error: outcome.reason });
    }
    if (this.#stopping) {
      this.#release(issue.id);
    } else if (this.#paused.has(issue.id)) {
      // The operator paused the issue meanwhile: the claim stays until Resume.
    } else if (outcome.kind === 'moved') {
      this.#scheduleRetry(issue.id, 1, { ...retryInfo, kind: 'continuation', error: null });
    } else if (outcome.kind === 'failed') {
      this.#scheduleRetry(issue.id, (attempt ?? 0) + 1, { ...retryInfo, kind: 'failure', error: `transition recovery failed: ${outcome.reason}` });
    } else {
      // The next tick decides afresh: it runs the declined stage, or whatever the issue's new column needs.
      this.#claimed.delete(issue.id);
      this.requestRefresh();
    }
    this.#notify();
  }

  #dispatch(
    issue: Issue,
    attempt: number | null,
    workflow: EffectiveWorkflow,
    adapter: TrackerAdapter,
    continuation = false,
    forced = false,
    results: readonly TrackedResult[] | null = null,
  ): void {
    const log = this.#issueLogger(issue);
    const controller = new AbortController();
    const config = workflow.config;
    const role = roleFor(issue, config.roles);
    const name = roleName(role);
    // A fresh stage the profile or a condition leaves out costs no session. Restarts by the operator, retries and
    // continuations of a stage that already ran are never skipped.
    if (!forced && !continuation && attempt === null) {
      const skip = stageSkip(issue, role, config, this.#statusOptionsCache?.version === workflow.version ? this.#statusOptionsCache.options : null);
      if (skip !== null && adapter.postComment !== undefined && adapter.setStatus !== undefined) {
        this.#skipStage(issue, skip, workflow, adapter.issueRepository?.(issue) ?? 'unknown', { postComment: adapter.postComment.bind(adapter), setStatus: adapter.setStatus.bind(adapter) });
        return;
      }
    }
    const runId = randomUUID().replace(/-/g, '').slice(0, 12);
    const entry: RunningEntry = {
      issueId: issue.id,
      identifier: issue.identifier,
      repo: adapter.issueRepository?.(issue) ?? 'unknown',
      runId,
      role: name,
      roleConfig: role,
      resultRecorded: false,
      resultMoved: false,
      forced,
      runLog: log.child({ run_id: runId, role: name }),
      issue,
      attempt,
      startedAt: this.#clock.now(),
      startedAtMs: this.#clock.monotonicMs(),
      preparedAtMs: null,
      phase: 'PreparingWorkspace',
      workspacePath: null,
      model: null,
      requestedModel: null,
      effort: null,
      autoCompactWindow: null,
      sessionId: null,
      threadId: null,
      turnId: null,
      turnCount: 0,
      pid: null,
      lastEvent: null,
      lastEventAt: null,
      lastEventAtMs: null,
      lastMessage: null,
      tokens: ZERO_USAGE,
      reported: ZERO_USAGE,
      costUsd: 0,
      reportedCostUsd: 0,
      claudeEstimateUsd: 0,
      modelUsage: {},
      context: null,
      mcpUnavailable: [],
      pendingStart: null,
      mcpToolCalls: {},
      toolUsage: emptyToolUsage(),
      subagents: emptySubagents(),
      subagentStats: null,
      integrations: [],
      sessionSkills: null,
      headSha: null,
      branch: null,
      checkGate: null,
      controller,
      stop: null,
      done: Promise.resolve(),
    };
    this.#running.set(issue.id, entry);
    this.#claimed.add(issue.id);
    this.#cancelRetry(issue.id);
    const record = this.#record(issue);
    record.runs++;
    record.gate = null;
    if (continuation) {
      record.continuations++;
      this.#persistIssueState();
    }
    record.repo = entry.repo;
    record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
    // A "Model: <model>" label picks the model for this run, else model_by_complexity, else the role's claude.model, else claude.model.
    const { complexity } = classify(issue.labels);
    const choice = chooseRoleModel(issue.labels, role, config.claude.model);
    // Likewise an "Effort: <level>" label picks the effort, else the role's claude.effort, else claude.effort.
    const effortChoice = chooseRoleEffort(issue.labels, role, config.claude.effort);
    entry.requestedModel = choice.model;
    entry.effort = effortChoice.effort;
    entry.autoCompactWindow = effectiveCompactWindow(config.claude, role?.claude);
    record.sessions.push({
      run: runId,
      attempt,
      role: name,
      state: issue.state,
      model: choice.model,
      effort: effortChoice.effort,
      startedAt: entry.startedAt,
      finishedAt: null,
      outcome: null,
      transcript: null,
      subagents: [],
    });
    if (record.sessions.length > MAX_SESSIONS) record.sessions.shift();
    this.#trace(record, {
      kind: 'lifecycle',
      event: 'run_dispatched',
      level: 'info',
      message: `${continuation ? 'continuation session' : attempt === null ? 'session' : `retry attempt ${attempt}`} started as ${name} in "${issue.state}"`,
      run: runId,
      turn: null,
      detail: {
        attempt,
        role: name,
        state: issue.state,
        model: choice.model,
        model_label: choice.label,
        model_label_ignored: choice.labelIgnored,
        model_source: choice.source,
        complexity,
        effort: effortChoice.effort,
        auto_compact_window: entry.autoCompactWindow ?? 'auto',
        effort_label: effortChoice.label,
        effort_label_ignored: effortChoice.labelIgnored,
        continuation,
        forced,
      },
    });
    if (choice.warning !== null) log.warn('model label ignored', { warning: choice.warning, model: choice.model ?? 'Claude Code default' });
    if (effortChoice.warning !== null) {
      log.warn('effort label ignored', { warning: effortChoice.warning, effort: effortChoice.effort ?? 'Claude Code default' });
    }
    log.info('dispatching issue', {
      state: issue.state,
      attempt,
      continuation: continuation ? record.continuations : undefined,
      forced: forced || undefined,
      role: entry.role,
      model: choice.model ?? 'Claude Code default',
      model_label: choice.label ?? undefined,
      effort: effortChoice.effort ?? 'Claude Code default',
      effort_label: effortChoice.label ?? undefined,
      title: truncate(issue.title, 120),
    });
    entry.pendingStart = {
      repo: entry.repo,
      issue: issue.identifier,
      title: issue.title,
      state: issue.state,
      attempt,
      model: choice.model,
      effort: effortChoice.effort,
      role: entry.role,
      run: entry.runId,
      at: entry.startedAt,
    };

    let worker: Promise<WorkerOutcome>;
    try {
      worker = runAgentAttempt({
        issue,
        ...(results !== null ? { results } : {}),
        runId,
        attempt,
        workflow,
        model: choice.model,
        effort: effortChoice.effort,
        role,
        adapter,
        runner: this.#deps.runner,
        contextWindow: (model) => {
          const table = this.#deps.pricing?.current();
          return table === undefined ? contextWindowSuffix(model) : contextWindowFor(table, model);
        },
        integrations: this.#deps.integrations ?? defaultIntegrations(),
        workspaces: this.#workspaces(workflow),
        childEnv: this.#childEnv(config),
        logger: log,
        signal: controller.signal,
        checkCache: record.checkCache,
        checkTimeouts: this.#timeoutHooks(issue.id, issue.identifier, () => entry.issue.state, () => entry.workspacePath, () => entry.checkGate?.peak ?? 1, () => this.#pullRequestHead(entry.issue, adapter)),
        transcriptDir: this.#deps.logDir === null ? null : path.join(this.#deps.logDir, 'sessions'),
        brainAccess: this.#brainAccess,
        onBrainCommit: (vault, sha, paths) => this.#recordBrainCommit(vault, sha, paths),
        brainIndex: this.#brainIndex,
        archive: this.#archive,
        continueWith: (fresh) => {
          const current = this.#deps.workflow.current.config;
          if (!isActiveState(fresh.state, current.tracker)) return `issue left the active states ("${fresh.state}")`;
          if (!routableWhileRunning(fresh, role, current.tracker, adapter)) return 'issue is no longer dispatchable (assignee, blockers or labels)';
          const nextRole = roleFor(fresh, current.roles);
          const next = roleName(nextRole);
          if (next !== entry.role) return `role changed (${entry.role} → ${next})`;
          // The role's work for now is done: it starts again once these sub-issues are closed.
          const waiting = waitingForSubIssues(fresh, nextRole, adapter);
          return waiting.length > 0 ? `waiting for sub-issues ${waiting.join(', ')}` : null;
        },
        callbacks: {
          phase: (phase) => {
            if (entry.phase === 'PreparingWorkspace' && phase !== 'PreparingWorkspace') entry.preparedAtMs = this.#clock.monotonicMs();
            // The stall clock starts fresh after a check; the agent was waiting for its tool call meanwhile.
            if (entry.phase === 'RunningChecks' && phase !== 'RunningChecks') entry.lastEventAtMs = this.#clock.monotonicMs();
            if (entry.phase !== phase && this.#running.get(entry.issueId) === entry) {
              this.#trace(record, {
                kind: 'phase',
                event: 'phase',
                level: 'debug',
                message: `${entry.phase} → ${phase}`,
                run: runId,
                turn: entry.turnCount,
                detail: { from: entry.phase, to: phase },
              });
            }
            if (phase === 'Finishing') closeSubagents(entry.subagents, this.#clock.now());
            if (phase === 'RunningChecks') entry.checkGate ??= this.#enterGate();
            else this.#leaveGate(entry);
            entry.phase = phase;
          },
          transcript: (file) => {
            const session = record.sessions.find((candidate) => candidate.run === runId);
            if (session !== undefined) session.transcript = file;
          },
          workspace: (workspace) => {
            entry.workspacePath = workspace.path;
            record.workspacePath = workspace.path;
            this.#watched.set(issue.id, issue.identifier);
          },
          agentEvent: (event) => this.#onAgentEvent(entry, event),
          gitHead: (head) => {
            entry.headSha = head.headSha;
            entry.branch = head.branch;
          },
          issueRefreshed: (fresh) => {
            if (this.#running.get(entry.issueId) === entry) entry.issue = fresh;
          },
          integrationsPrepared: (fields, reports) => {
            entry.integrations = reports;
            this.#flushStart(entry, fields);
          },
          mcpUnavailable: (servers) => {
            entry.mcpUnavailable = servers;
          },
          resultRecorded: () => {
            entry.resultRecorded = true;
          },
          resultMoved: () => {
            entry.resultMoved = true;
          },
          gateUpdated: (gate) => {
            record.gate = gate;
          },
          checkFinished: (check) => {
            record.lastCheck = check;
            this.#deps.history?.checkFinished({
              repo: entry.repo,
              issue: entry.identifier,
              run: entry.runId,
              role: check.role,
              target: check.target,
              name: check.name,
              sha: check.sha,
              exitCode: check.exitCode,
              timedOut: check.timedOut,
              durationMs: check.durationMs,
              ok: check.ok,
              result: check.result,
              steps: check.steps,
              load: check.load,
              at: check.finishedAt,
            });
          },
          results: (results) => {
            record.results = results;
          },
          stageResult: ({ result, meta }) => {
            const { complexity, type } = classify(entry.issue.labels);
            const counts = verificationCounts(result, complexity === 'L' || complexity === 'XL');
            this.#deps.history?.stageResult({
              repo: entry.repo,
              issue: entry.identifier,
              run: meta.run,
              role: meta.role,
              kind: result.kind,
              verdict: result.verdict,
              round: meta.round,
              target: meta.target,
              profile: meta.profile,
              complexity,
              type,
              findingsConfirmed: counts?.confirmed ?? null,
              findingsRefuted: counts?.refuted ?? null,
              panelVotes: panelVoteCounts(result),
              categories: severeCategoryCounts(result),
              findings: result.kind === 'review' || result.kind === 'security' ? result.findings.length : 0,
              mutationScore: result.kind === 'test' ? (result.mutation_score ?? null) : null,
              at: new Date(meta.created_at),
            });
          },
          commits: (commits) => this.#recordCommits(entry, adapter, commits),
          merged: (result) => {
            // The immediate merge attempt on entering the trigger column; a wait for checks is logged by merge_retried later.
            if (result.awaiting_checks !== true) {
              this.#deps.history?.note(entry.repo, 'auto_merge', {
                issue: entry.identifier,
                title: entry.issue.title,
                merged: result.merged,
                status: result.status,
                reason: result.reason,
              });
            }
            const work = this.#recordMerge(entry.issue, entry.repo, entry.role, result, entry.workspacePath, adapter);
            this.#skips.add(work);
            void work.finally(() => this.#skips.delete(work));
          },
          transitionDenied: (target, message) => {
            this.#deps.history?.transitionDenied({
              repo: entry.repo,
              issue: entry.identifier,
              run: entry.runId,
              role: entry.role,
              target,
              reason: message,
              at: this.#clock.now(),
            });
          },
        },
      });
    } catch (error) {
      this.#flushStart(entry);
      this.#running.delete(issue.id);
      record.sessionLimitHits = 0;
      this.#scheduleRetry(issue.id, (attempt ?? 0) + 1, {
        identifier: issue.identifier,
        url: issue.url,
        kind: 'failure',
        error: `failed to spawn agent: ${errorMessage(error)}`,
        limit: null,
      });
      return;
    }
    entry.done = worker.then(
      (outcome) => this.#serial.run(() => this.#onWorkerExit(entry, outcome)),
      (error: unknown) =>
        this.#serial.run(() =>
          this.#onWorkerExit(entry, { kind: 'failed', code: 'worker_crashed', message: errorMessage(error), phase: entry.phase }),
        ),
    );
  }

  #onWorkerExit(entry: RunningEntry, outcome: WorkerOutcome): void {
    if (this.#running.get(entry.issueId) !== entry) return;
    this.#running.delete(entry.issueId);
    this.#leaveGate(entry);
    // Drops the count when the session ended in another column or on another commit; `#scheduleRetry` acts on the rest.
    this.#checkTimeoutDue(entry.issueId, entry.issue.state, entry.headSha);
    const agentSeconds = (this.#clock.monotonicMs() - entry.startedAtMs) / 1000;
    this.#totals.endedSeconds += agentSeconds;
    const result = this.#runResult(entry, outcome);
    // A crashed or stopped worker never reaches `Finishing`: what still runs ended with the session.
    closeSubagents(entry.subagents, this.#clock.now());
    this.#recordRun(entry, result, agentSeconds);
    const finished = this.#records.get(entry.issueId);
    if (finished) {
      finished.lastRun = traceOf(entry);
      // A hand-off with a result is progress, not a loop: the round limits bound result-driven hand-offs. A result
      // whose move failed is none, so a move that keeps failing ends at max_continuations instead of looping.
      if (entry.resultMoved) finished.continuations = 0;
      // The worker refreshes the issue after each turn: the column it ended in decides what comes next.
      finished.meta = issueMeta(entry.issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
      const session = finished.sessions.find((candidate) => candidate.run === entry.runId);
      if (session !== undefined) {
        session.finishedAt = this.#clock.now();
        session.outcome = result.result;
        session.subagents = entry.subagents.finished.map(copyOf);
      }
      this.#trace(finished, {
        kind: 'lifecycle',
        event: 'run_finished',
        level: result.result === 'failed' || result.result === 'stalled' ? 'error' : result.result === 'continuing' || result.result === 'handed_off' ? 'info' : 'warn',
        message: `${result.result}: ${result.reason}`,
        run: entry.runId,
        turn: entry.turnCount,
        detail: {
          outcome: result.result,
          reason: result.reason,
          ...(outcome.kind === 'failed' ? { code: outcome.code, phase: outcome.phase } : {}),
          ...(result.nextRole !== undefined ? { next_role: result.nextRole } : {}),
          state: entry.issue.state,
          turns: entry.turnCount,
          agent_seconds: Math.round(agentSeconds * 10) / 10,
          context_peak_percent: entry.context?.peakPercent ?? null,
          context_compacts: entry.context?.compacts ?? 0,
          auto_compact_window: entry.autoCompactWindow ?? 'auto',
          tokens: tokensJson(entry.tokens),
          cost_usd: Math.round(entry.costUsd * 10_000) / 10_000,
          model: primaryModelOf(entry.modelUsage) ?? entry.model,
        },
      });
      // A snapshot on disk, so the detail view survives a restart even before the issue is released.
      this.#archive.save(this.#archivedOf(entry.issueId, finished, false));
    }
    const log = this.#issueLogger(entry.issue);
    const record = this.#records.get(entry.issueId);
    const nextAttempt = (entry.attempt ?? 0) + 1;
    const stop = entry.stop;
    const retryInfo = { identifier: entry.identifier, url: entry.issue.url, limit: null };
    // Every run that ends without a session limit starts the count again.
    const sessionLimit = stop === null && outcome.kind === 'failed' ? (outcome.sessionLimit ?? null) : null;
    if (record && sessionLimit === null) record.sessionLimitHits = 0;
    const checkTimedOut = stop === null && outcome.kind === 'normal' && outcome.checkTimedOut === true;
    if (record) record.checkTimeoutHits = checkTimedOut ? record.checkTimeoutHits + 1 : 0;

    if (stop !== null) {
      if (stop.kind === 'stalled' && !this.#stopping) {
        entry.phase = 'Stalled';
        if (record) record.lastError = stop.reason;
        log.warn('stalled agent stopped; retrying', { reason: stop.reason });
        this.#scheduleRetry(entry.issueId, nextAttempt, { ...retryInfo, kind: 'failure', error: `stalled: ${stop.reason}` });
      } else if (stop.kind === 'paused' && this.#paused.has(entry.issueId)) {
        // Keeps the claim and the pause; no retry until Resume.
        entry.phase = 'CanceledByReconciliation';
        log.info('agent stopped; issue paused by the operator', { reason: stop.reason });
      } else if (stop.kind === 'model_hold' && !this.#stopping) {
        // Waits for the release of the model; never runs on another model meanwhile.
        entry.phase = 'CanceledByReconciliation';
        log.info('agent stopped; waiting for the model hold to end', { reason: stop.reason });
        const family = modelFamilyOf(entry.requestedModel);
        const hold = family === null ? null : this.#activeHold(family);
        this.#scheduleRetry(entry.issueId, entry.attempt ?? 1, { ...retryInfo, kind: 'failure', error: stop.reason }, hold === null ? 0 : this.#holdDelayMs(hold));
      } else {
        entry.phase = 'CanceledByReconciliation';
        log.info('agent stopped', { reason: stop.reason, cleanup_workspace: stop.cleanupWorkspace });
        this.#release(entry.issueId);
        if (stop.cleanupWorkspace) this.#cleanupWorkspace(entry.issue);
      }
      this.#notify();
      return;
    }

    if (this.#stopping) {
      this.#release(entry.issueId);
    } else if (outcome.kind === 'normal') {
      entry.phase = 'Succeeded';
      this.#completed.add(entry.issueId);
      log.info('agent run finished', { turns: outcome.turns, reason: outcome.reason });
      const missing = outcome.missingResult === true && !entry.resultRecorded ? entry.roleConfig : null;
      if (missing?.onMissingResult != null) {
        // The claim stays until the check has decided: continue as before, or end the stage.
        void this.#serial.run(() => this.#endStageWithoutResult(entry, missing, retryInfo, outcome.backgroundTasks ?? []));
      } else if (checkTimedOut) {
        // The check would run again at once on the same busy host (#333: six timeouts in a row): wait first.
        const delayMs = checkTimeoutBackoffMs(record?.checkTimeoutHits ?? 1);
        this.#scheduleRetry(entry.issueId, 1, { ...retryInfo, kind: 'continuation', error: null }, delayMs);
      } else {
        this.#scheduleRetry(entry.issueId, 1, { ...retryInfo, kind: 'continuation', error: null });
      }
    } else if (outcome.kind === 'cancelled') {
      entry.phase = 'CanceledByReconciliation';
      this.#release(entry.issueId);
    } else {
      entry.phase = outcome.code === 'turn_timeout' ? 'TimedOut' : 'Failed';
      const error = `${outcome.code}: ${outcome.message}`;
      if (record) record.lastError = error;
      log.warn('agent run failed', { code: outcome.code, phase: outcome.phase, error: outcome.message });
      if (sessionLimit !== null && record) {
        const hits = ++record.sessionLimitHits;
        const config = this.#deps.workflow.current.config;
        const maxRetries = config.agent.maxSessionLimitRetries;
        // An invalid reset time counts as unknown (and would break toISOString()).
        const resetsAtDate = sessionLimit.resetsAt !== null && Number.isFinite(sessionLimit.resetsAt.getTime()) ? sessionLimit.resetsAt : null;
        const limit: SessionLimitState = {
          window: sessionLimit.window,
          scope: sessionLimit.scope,
          model: sessionLimit.model,
          resetsAt: resetsAtDate,
          source: sessionLimit.source,
          text: sessionLimit.text,
          hits,
          maxRetries,
          waiting: false,
          overageDisabledReason: sessionLimit.overageDisabledReason,
          observedAt: this.#clock.now(),
        };
        // A model limit holds its model and the issue waits for the end of the hold: it is not transient, so no
        // quick retries. Otherwise, within the cap the backoff follows the session-limit count; beyond it the retry
        // waits for the reset, or, without a usable reset time, the usual attempt-based backoff applies.
        const now = this.#clock.now();
        const waitMs = hits > maxRetries ? sessionLimitWaitMs(resetsAtDate, now) : null;
        let delayMs: number;
        if (sessionLimit.scope === 'model' && sessionLimit.model !== null) {
          const hold = this.#holdModelForLimit(sessionLimit.model, entry, sessionLimit.text, resetsAtDate);
          limit.waiting = true;
          delayMs = Math.max(hold.until.getTime() - now.getTime(), 0);
        } else if (waitMs !== null) {
          limit.waiting = true;
          delayMs = waitMs;
          const retryAt = new Date(now.getTime() + waitMs).toISOString();
          const resetsAt = resetsAtDate?.toISOString() ?? null;
          log.warn('session limit: retries used up; waiting for the reset', { window: sessionLimit.window, resets_at: resetsAt, retry_at: retryAt, hits });
          this.#trace(record, {
            kind: 'lifecycle',
            event: 'session_limit_wait',
            level: 'warn',
            message: `session limit: retries used up; waiting for the reset until ${retryAt}`,
            run: entry.runId,
            turn: null,
            detail: { window: sessionLimit.window, resets_at: resetsAt, retry_at: retryAt, source: sessionLimit.source, hits, max_retries: maxRetries },
          });
          this.#deps.history?.note(entry.repo, 'session_limit_wait', {
            issue: entry.identifier,
            title: entry.issue.title,
            state: entry.issue.state,
            window: sessionLimit.window,
            resets_at: resetsAt,
            retry_at: retryAt,
            hits,
            max_retries: maxRetries,
            source: sessionLimit.source,
          });
        } else {
          if (hits > maxRetries) {
            log.warn('session limit: reset time unknown; retrying with backoff', {
              window: sessionLimit.window,
              resets_at: resetsAtDate?.toISOString() ?? null,
              hits,
            });
          }
          delayMs = failureBackoffMs(hits <= maxRetries ? hits : nextAttempt, config.agent.maxRetryBackoffMs);
        }
        this.#scheduleRetry(entry.issueId, nextAttempt, { ...retryInfo, kind: 'session_limit', error: `worker exited: ${error}`, limit }, delayMs);
      } else {
        this.#scheduleRetry(entry.issueId, nextAttempt, { ...retryInfo, kind: 'failure', error: `worker exited: ${error}` });
      }
    }
    this.#notify();
  }

  /**
   * A run of a result-driven role ended without a result (after the reminder, or at the turn limit). Only after a
   * fresh fetch confirms the issue is still in the role's column does Symphony comment and move it to the role's
   * `on_missing_result`, then release it. An issue moved meanwhile (a human, another run) is left alone and the
   * normal continuation follows; a tracker error is retried like a failed run. `backgroundTasks` were still running
   * when the session ended; the comment names them, since an agent waiting for one is the usual cause.
   */
  async #endStageWithoutResult(
    entry: RunningEntry,
    role: RoleConfig,
    retryInfo: { identifier: string; url: string | null; limit: null },
    backgroundTasks: string[],
  ): Promise<void> {
    const issueId = entry.issueId;
    const target = role.onMissingResult;
    // A stop, pause or release in between has already dealt with the issue.
    if (target === null || this.#running.has(issueId) || this.#retries.has(issueId) || !this.#claimed.has(issueId) || this.#paused.has(issueId)) return;
    if (this.#stopping) {
      this.#release(issueId);
      return;
    }
    const log = this.#issueLogger(entry.issue);
    const resume = (error: string | null) =>
      this.#scheduleRetry(issueId, error === null ? 1 : (entry.attempt ?? 0) + 1, { ...retryInfo, kind: error === null ? 'continuation' : 'failure', error });
    const adapter = this.#adapterFor(this.#deps.workflow.current);
    let fresh: Issue | undefined;
    try {
      fresh = (await adapter.fetchIssuesByIds([issueId])).find((candidate) => candidate.id === issueId);
    } catch (error) {
      log.warn('could not confirm the column of a stage that ended without a result', { error: errorMessage(error) });
      resume(`missing-result check failed: ${errorMessage(error)}`);
      return;
    }
    if (this.#stopping) {
      this.#release(issueId);
      return;
    }
    if (fresh === undefined || !role.states.includes(normalizeStateName(fresh.state))) {
      log.info('stage ended without a result, but the issue has moved on; not moving it again', { state: fresh?.state ?? null });
      resume(null);
      return;
    }
    if (adapter.setStatus === undefined) {
      resume(`the ${adapter.kind} tracker cannot move issues`);
      return;
    }
    const body =
      `**Stage ended without a result.** The ${role.name} session for "${fresh.state}" ended without calling ` +
      `\`report_result\` (after ${entry.turnCount} turn${entry.turnCount === 1 ? '' : 's'}), so Symphony moved the issue to "${target}" (\`roles.${role.name}.on_missing_result\`). ` +
      (backgroundTasks.length > 0
        ? `Still running in the background when the session ended, and stopped with it: ${backgroundTasks.map((task) => `"${task}"`).join(', ')}. `
        : '') +
      'A human needs to look at it.';
    try {
      await adapter.postComment?.(fresh, body);
    } catch (error) {
      // The move matters more than the note: an issue left in the column would start the same stage again.
      log.warn('could not post the missing-result comment', { error: errorMessage(error) });
    }
    try {
      await adapter.setStatus(fresh, target);
    } catch (error) {
      log.warn('could not move the issue after a stage ended without a result', { target, error: errorMessage(error) });
      resume(`moving the issue to "${target}" failed: ${errorMessage(error)}`);
      return;
    }
    log.warn('stage ended without a result; issue moved', { from: fresh.state, to: target, role: role.name });
    this.#deps.history?.note(entry.repo, 'missing_result', { issue: entry.identifier, title: fresh.title, role: role.name, from: fresh.state, to: target });
    const record = this.#records.get(issueId);
    if (record !== undefined) {
      this.#trace(record, {
        kind: 'lifecycle',
        event: 'missing_result',
        level: 'warn',
        message: `stage ended without a result; moved from "${fresh.state}" to "${target}"`,
        run: entry.runId,
        turn: entry.turnCount,
        detail: { role: role.name, from: fresh.state, to: target, ...(backgroundTasks.length > 0 ? { background_tasks: backgroundTasks } : {}) },
      });
    }
    this.#release(issueId);
    this.#notify();
  }

  /** Writes the pending `run_started` line (once), with fields the integrations added. */
  #flushStart(entry: RunningEntry, extra: Record<string, string> = {}): void {
    const start = entry.pendingStart;
    if (start === null) return;
    entry.pendingStart = null;
    this.#deps.history?.runStarted({ ...start, extra });
  }

  /** How a run ended, as the repository history and the timeline report it. */
  #runResult(entry: RunningEntry, outcome: WorkerOutcome): { result: RunOutcome; reason: string; nextRole?: string } {
    const config = this.#deps.workflow.current.config;
    let result: RunOutcome;
    let reason: string;
    let nextRole: string | undefined;
    if (entry.stop !== null && entry.resultMoved && (entry.stop.kind === 'inactive' || entry.stop.kind === 'terminal')) {
      // The run's own result moved the issue out of the active states; reconciliation saw it before the turn ended.
      result = 'handed_off';
      reason = entry.stop.reason;
    } else if (entry.stop !== null) {
      result = entry.stop.kind === 'stalled' ? 'stalled' : entry.stop.kind === 'shutdown' ? 'shutdown' : 'stopped';
      reason = entry.stop.reason;
    } else if (outcome.kind === 'normal') {
      result = isActiveState(entry.issue.state, config.tracker) ? 'continuing' : 'handed_off';
      reason = outcome.reason;
      if (result === 'continuing') {
        // Moved to a column served by another role: the next session runs as that role.
        const next = roleName(roleFor(entry.issue, config.roles));
        if (next !== entry.role) {
          result = 'handed_off';
          nextRole = next;
        }
      }
    } else if (outcome.kind === 'cancelled') {
      result = 'stopped';
      reason = outcome.message;
    } else {
      result = outcome.sessionLimit ? 'session_limit' : 'failed';
      reason = `${outcome.code}: ${outcome.message}`;
    }
    return nextRole === undefined ? { result, reason } : { result, reason, nextRole };
  }

  /** Writes the finished run to the repository history. */
  #recordRun(entry: RunningEntry, { result, reason, nextRole }: { result: RunOutcome; reason: string; nextRole?: string }, agentSeconds: number): void {
    this.#flushStart(entry);
    const history = this.#deps.history;
    if (history === null || history === undefined) return;
    history.runFinished({
      repo: entry.repo,
      issue: entry.identifier,
      title: entry.issue.title,
      run: entry.runId,
      session: entry.threadId,
      attempt: entry.attempt,
      outcome: result,
      role: entry.role,
      ...(nextRole !== undefined ? { nextRole } : {}),
      state: entry.issue.state,
      reason,
      turns: entry.turnCount,
      startedAt: entry.startedAt,
      finishedAt: this.#clock.now(),
      agentSeconds,
      contextPeakPercent: entry.context?.peakPercent ?? null,
      contextCompacts: entry.context?.compacts ?? 0,
      autoCompactWindow: entry.autoCompactWindow,
      modelRequested: entry.requestedModel,
      effort: entry.effort,
      usage: entry.modelUsage,
      claudeEstimateUsd: entry.claudeEstimateUsd > 0 ? entry.claudeEstimateUsd : null,
      mcpUnavailable: entry.mcpUnavailable,
      headSha: entry.headSha,
      branch: entry.branch,
      mcpToolCalls: entry.mcpToolCalls,
      toolCalls: entry.toolUsage.tools,
      subagentToolCalls: entry.toolUsage.subagentTools,
      skillCalls: entry.toolUsage.skills,
      agentCalls: entry.toolUsage.agents,
      subagents: entry.subagents.finished,
      subagentStats: entry.subagentStats,
      integrations: entry.integrations.map((report) => ({ id: report.id, status: report.status, ...integrationUsage(report, entry.toolUsage) })),
    });
  }

  #repositoryOf(issue: Issue): string {
    try {
      return this.#adapterFor(this.#deps.workflow.current).issueRepository?.(issue) ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  // ---------------------------------------------------------------- retries

  #scheduleRetry(
    issueId: string,
    attempt: number,
    info: { identifier: string; url: string | null; kind: RetryEntry['kind']; error: string | null; limit: SessionLimitState | null; queued?: boolean },
    delayMs?: number,
  ): void {
    if (this.#stopping) {
      this.#release(issueId);
      return;
    }
    // The one place every retry and continuation passes: a third run of the check is never scheduled.
    const known = this.#records.get(issueId);
    if (this.#checkTimeoutDue(issueId, known?.meta?.state ?? null, null)) {
      this.#pauseForCheckTimeout({ issueId, identifier: info.identifier, url: info.url, title: known?.title ?? null, state: known?.meta?.state ?? '', attempt });
      return;
    }
    this.#cancelRetry(issueId);
    const delay =
      delayMs ??
      (info.kind === 'continuation'
        ? CONTINUATION_DELAY_MS
        : failureBackoffMs(attempt, this.#deps.workflow.current.config.agent.maxRetryBackoffMs));
    const timer = this.#timers.setTimeout(() => void this.#serial.run(() => this.#onRetryTimer(issueId)), Math.min(delay, MAX_TIMER_MS));
    this.#retries.set(issueId, {
      issueId,
      identifier: info.identifier,
      url: info.url,
      attempt,
      kind: info.kind,
      dueAtMs: this.#clock.monotonicMs() + delay,
      dueAt: new Date(this.#clock.now().getTime() + delay),
      error: info.error,
      limit: info.limit,
      queued: info.queued ?? false,
      timer,
    });
    this.#claimed.add(issueId);
    const record = this.#records.get(issueId);
    const last = record?.timeline.at(-1);
    const repeated =
      last?.event === 'retry_scheduled' && last.detail?.attempt === attempt && last.detail?.kind === info.kind && last.detail?.error === info.error;
    if (record !== undefined && !repeated) {
      this.#trace(record, {
        kind: 'lifecycle',
        event: 'retry_scheduled',
        level: info.kind === 'continuation' ? 'info' : 'warn',
        message:
          info.kind === 'continuation'
            ? `continuation in ${Math.round(delay / 1000)}s`
            : info.kind === 'session_limit' && info.limit?.waiting
              ? `session limit: waiting for the reset, retry in ${Math.round(delay / 1000)}s`
              : info.kind === 'session_limit' && info.limit !== null
              ? `session limit: retry ${info.limit.hits} of ${info.limit.maxRetries} in ${Math.round(delay / 1000)}s`
              : `retry ${attempt} in ${Math.round(delay / 1000)}s: ${info.error ?? 'unknown error'}`,
        run: null,
        turn: null,
        detail: {
          attempt,
          kind: info.kind,
          delay_ms: delay,
          due_at: new Date(this.#clock.now().getTime() + delay).toISOString(),
          error: info.error,
          limit: limitJson(info.limit),
        },
      });
    }
    this.#logger.info('retry scheduled', {
      issue_id: issueId,
      issue_identifier: info.identifier,
      attempt,
      kind: info.kind,
      delay_ms: delay,
      error: info.error,
    });
  }

  #cancelRetry(issueId: string): void {
    const retry = this.#retries.get(issueId);
    if (retry === undefined) return;
    this.#timers.clearTimeout(retry.timer);
    this.#retries.delete(issueId);
  }

  async #onRetryTimer(issueId: string): Promise<void> {
    const retry = this.#retries.get(issueId);
    if (retry === undefined) return;
    // A tick may start a due retry before its timer fires.
    this.#timers.clearTimeout(retry.timer);
    this.#retries.delete(issueId);
    if (this.#paused.has(issueId)) return;
    if (this.#stopping) {
      this.#release(issueId);
      return;
    }
    const draining = this.#drainingRepositoryOf(retry.identifier);
    if (draining !== null) {
      this.#logger.info(`repository ${draining} was removed from this instance; releasing claim`, { issue_id: issueId, issue_identifier: retry.identifier });
      this.#release(issueId);
      return;
    }
    if (retry.kind === 'session_limit' && retry.limit?.waiting) {
      // The timer fired early (wall-clock jump, suspend) or was clamped: keep waiting for the remaining time.
      const remainingMs = retry.dueAt.getTime() - this.#clock.now().getTime();
      if (remainingMs > 1_000) {
        this.#scheduleRetry(
          issueId,
          retry.attempt,
          { identifier: retry.identifier, url: retry.url, kind: retry.kind, error: retry.error, limit: retry.limit },
          remainingMs,
        );
        return;
      }
    }
    // A session-limit retry keeps its kind and limit; any other kind is requeued as a failure, as before.
    // A woken waiting entry is past its reset: it now waits for a short backoff, not for the reset again.
    const limit = retry.limit?.waiting ? { ...retry.limit, waiting: false } : retry.limit;
    const requeue = (error: string) =>
      this.#scheduleRetry(issueId, retry.attempt + 1, {
        identifier: retry.identifier,
        url: retry.url,
        kind: retry.kind === 'session_limit' ? 'session_limit' : 'failure',
        error,
        limit,
      });

    const workflow = this.#deps.workflow.current;
    const config = workflow.config;
    let adapter: TrackerAdapter;
    let refreshed: Issue[];
    try {
      adapter = this.#adapterFor(workflow);
      refreshed = await adapter.fetchIssuesByIds([issueId]);
    } catch (error) {
      requeue(`retry refresh failed: ${errorMessage(error)}`);
      return;
    }
    if (this.#stopping) {
      this.#release(issueId);
      return;
    }

    const issue = refreshed.find((candidate) => candidate.id === issueId);
    const log = this.#logger.child({ issue_id: issueId, issue_identifier: issue?.identifier ?? retry.identifier });
    if (issue === undefined) {
      log.info('issue no longer visible; releasing claim');
      this.#release(issueId);
      return;
    }
    if (isTerminalState(issue.state, config.tracker)) {
      log.info('issue is terminal; releasing claim', { state: issue.state, cleanup_workspace: config.workspace.cleanupTerminal });
      this.#release(issueId);
      if (config.workspace.cleanupTerminal) this.#cleanupWorkspace(issue);
      return;
    }
    if (!hasRequiredFields(issue) || !isActiveState(issue.state, config.tracker) || !isRoutable(issue, config.tracker)) {
      log.info('issue no longer eligible; releasing claim', { state: issue.state, dispatchable: issue.dispatchable });
      this.#release(issueId);
      return;
    }
    const waiting = waitingForSubIssues(issue, roleFor(issue, config.roles), adapter);
    if (waiting.length > 0) {
      // Not a pause: the next tick dispatches the issue again once its sub-issues are closed.
      log.info('issue waits for its open sub-issues; releasing claim', { sub_issues: waiting.join(', ') });
      this.#release(issueId);
      return;
    }
    const continuations = this.#records.get(issueId)?.continuations ?? 0;
    const maxContinuations = config.agent.maxContinuations;
    if (retry.kind === 'continuation' && maxContinuations !== null && continuations >= maxContinuations) {
      this.#pause(issue, continuations, maxContinuations);
      return;
    }
    const budget = this.#budgetExceeded(issue, this.#repositoryOf(issue), config);
    if (budget !== null) {
      this.#pauseForBudget(issue, adapter, budget, retry.attempt);
      return;
    }
    await this.#loadStatusOptions(workflow);
    if (this.#stopping) {
      this.#release(issueId);
      return;
    }
    const errors = this.#validate(workflow);
    if (errors.length > 0) {
      requeue(`dispatch validation failed: ${errors[0]}`);
      return;
    }
    const hold = this.#holdFor(issue, config);
    if (hold !== null) {
      // The model is on hold (also for an operator restart): wait for its end, keep kind, attempt and limit.
      const error = hold.until === null ? `model ${hold.model} paused by the operator` : `model ${hold.model} on hold until ${hold.until.toISOString()}`;
      this.#scheduleRetry(issueId, retry.attempt, { identifier: retry.identifier, url: retry.url, kind: retry.kind, error, limit: retry.limit }, this.#holdDelayMs(hold));
      return;
    }
    const plan = this.#plan(config, adapter, { retry, issue });
    const index = plan.findIndex((item) => item.issueId === issueId);
    const item = plan[index];
    if (item !== undefined && item.decision === 'wait') {
      // No slot for it (a column limit, or the plan gives the free slot to work ahead of it): not a failure. Keep
      // kind and attempt; it keeps competing for the next free slot, at the latest after one poll interval.
      this.#scheduleRetry(
        issueId,
        retry.attempt,
        { identifier: retry.identifier, url: retry.url, kind: retry.kind, error: item.reason.text, limit, queued: true },
        config.polling.intervalMs,
      );
      // Start the due work the slot went to now instead of at its own timer.
      await this.#startPlanned(plan.slice(0, index), null);
      return;
    }
    await this.#start(issue, retry.attempt, workflow, adapter, retry.kind === 'continuation');
  }

  #release(issueId: string): void {
    this.#cancelRetry(issueId);
    this.#claimed.delete(issueId);
    // The details stay available (agent detail view, Logs page "Detail") after the release.
    const record = this.#records.get(issueId);
    if (record !== undefined && record.runs > 0) this.#archive.save(this.#archivedOf(issueId, record, true));
    this.#records.delete(issueId);
    // The timeouts stay until a tick finds the issue neither claimed nor in an active column (`#dropOrphanCounters`).
    this.#restoredContinuations.delete(issueId);
    this.#paused.delete(issueId);
    this.#persistIssueState();
  }

  /** The issue's debugging context in the archive's JSON shape. */
  #archivedOf(issueId: string, record: IssueRecord, released: boolean): ArchivedIssue {
    const state = record.meta?.state ?? record.sessions.at(-1)?.state ?? '';
    return {
      version: 2,
      issue_meta: metaJson(record.meta),
      pipeline: this.#pipelineFor({ state, description: record.meta?.description ?? null, labels: record.meta?.labels }, issueId, this.#deps.workflow.current),
      issue_id: issueId,
      issue_identifier: record.identifier,
      issue_url: record.url,
      title: record.title,
      repo: record.repo,
      workspace_path: record.workspacePath,
      runs: record.runs,
      continuations: record.continuations,
      last_error: record.lastError,
      archived_at: this.#clock.now().toISOString(),
      released,
      completed_before: this.#completed.has(issueId),
      timeline: record.timeline.slice(),
      next_seq: record.nextSeq,
      sessions: record.sessions.map((session) => this.#sessionJson(session)),
      results: resultRows(record.results),
      criteria: criterionRows(record.meta?.criteria ?? [], record.results),
      run_trace: traceJson(record.lastRun),
      last_check: checkJson(record.lastCheck),
      ...this.#roundsOf(record.meta?.labels ?? [], record.results),
    };
  }

  /** Workflow profile of the issue and its loop round: 1 + the review, test and security rounds sent back so far, of the review limit. */
  #roundsOf(labels: readonly string[], results: readonly PersistedResult[]): { profile: string | null; rounds: { current: number; max: number } } {
    const pipeline = this.#deps.workflow.current.config.pipeline;
    const profile = profileFor(pipeline, classify(labels).type);
    const history = buildStageHistory(results);
    return {
      profile: profile?.name ?? null,
      rounds: { current: 1 + history.reviewRounds + history.testRounds + history.securityRounds, max: profile?.maxReviewRounds ?? pipeline.maxReviewRounds },
    };
  }

  /** Number of the issue's pull request from the newest recorded code change that knows one; null without. */
  #pullRequestOf(identifier: string): number | null {
    return this.#changes.matching({ type: 'code', issue: identifier }).find((entry) => entry.pr !== null)?.pr?.number ?? null;
  }

  #sessionJson(session: SessionInfo) {
    return {
      run: session.run,
      attempt: session.attempt,
      role: session.role,
      state: session.state,
      model: session.model,
      effort: session.effort,
      started_at: session.startedAt.toISOString(),
      finished_at: session.finishedAt?.toISOString() ?? null,
      outcome: session.outcome,
      transcript: session.transcript,
      subagents: session.subagents.map(subagentJson),
    };
  }

  /** Holds an issue that stays active after its continuation sessions, until it changes. */
  #pause(issue: Issue, continuations: number, limit: number): void {
    this.#paused.set(issue.id, {
      issueId: issue.id,
      identifier: issue.identifier,
      url: issue.url,
      title: issue.title,
      state: issue.state,
      updatedAtMs: issue.updated_at?.getTime() ?? null,
      continuations,
      pausedAt: this.#clock.now(),
      source: 'continuations',
      settleUntilMs: null,
      notice: 'none',
      noticeAt: null,
      noticeStarted: false,
      remoteHead: null,
      remoteCheckedAtMs: null,
      attempt: null,
    });
    this.#claimed.add(issue.id);
    this.#persistIssueState();
    const record = this.#records.get(issue.id);
    if (record !== undefined) {
      this.#trace(record, {
        kind: 'lifecycle',
        event: 'issue_paused',
        level: 'warn',
        message: `paused after ${continuations} continuation session(s) in "${issue.state}"; change the issue on the board to resume`,
        run: null,
        turn: null,
        detail: { source: 'continuations', state: issue.state, continuations, max_continuations: limit },
      });
    }
    this.#deps.history?.note(this.#repositoryOf(issue), 'issue_paused', {
      issue: issue.identifier,
      title: issue.title,
      state: issue.state,
      source: 'continuations',
      continuations,
      max_continuations: limit,
    });
    this.#issueLogger(issue).warn(
      'issue paused: still active after its continuation sessions; change it on the board (status, comment, labels) to resume',
      { state: issue.state, continuations, max_continuations: limit },
    );
  }

  /**
   * The issue's cost against `agent.max_issue_cost_usd`: finished runs of every role from the repository history plus the
   * running run. null while the issue is within its budget or has no cap.
   */
  #budgetExceeded(issue: Pick<Issue, 'id' | 'identifier'>, repo: string, config: ServiceConfig): IssueBudget | null {
    const limitUsd = config.agent.maxIssueCostUsd;
    if (limitUsd === null) return null;
    const costUsd = (this.#deps.history?.issueCostUsd(repo, issue.identifier) ?? 0) + (this.#running.get(issue.id)?.costUsd ?? 0);
    return costUsd >= limitUsd ? { costUsd, limitUsd } : null;
  }

  /**
   * Holds an issue whose budget is used up instead of starting its next session (a running session is never stopped).
   * Only Resume, a raised or removed cap, a terminal state or leaving the board lifts the pause.
   */
  #pauseForBudget(issue: Issue, adapter: TrackerAdapter, budget: IssueBudget, attempt: number | null): void {
    const repo = this.#repositoryOf(issue);
    const record = this.#record(issue);
    record.repo ??= repo;
    record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
    this.#cancelRetry(issue.id);
    this.#paused.set(issue.id, {
      issueId: issue.id,
      identifier: issue.identifier,
      url: issue.url,
      title: issue.title,
      state: issue.state,
      updatedAtMs: null,
      continuations: record.continuations,
      pausedAt: this.#clock.now(),
      source: 'budget',
      settleUntilMs: null,
      notice: 'none',
      noticeAt: null,
      noticeStarted: false,
      remoteHead: null,
      remoteCheckedAtMs: null,
      attempt,
      budget,
    });
    this.#claimed.add(issue.id);
    const spent = `${formatUsd(budget.costUsd)} of ${formatUsd(budget.limitUsd)}`;
    this.#trace(record, {
      kind: 'lifecycle',
      event: 'issue_paused',
      level: 'warn',
      message: `paused: the issue cost ${spent} (agent.max_issue_cost_usd); the next stage does not start`,
      run: null,
      turn: null,
      detail: { source: 'budget', state: issue.state, cost_usd: round4(budget.costUsd), max_issue_cost_usd: budget.limitUsd },
    });
    this.#deps.history?.note(repo, 'issue_paused', {
      issue: issue.identifier,
      title: issue.title,
      state: issue.state,
      source: 'budget',
      cost_usd: round4(budget.costUsd),
      max_issue_cost_usd: budget.limitUsd,
    });
    this.#issueLogger(issue).warn('issue paused: its cost budget is used up; raise agent.max_issue_cost_usd or press Resume', {
      state: issue.state,
      cost_usd: round4(budget.costUsd),
      max_issue_cost_usd: budget.limitUsd,
    });
    this.#notifyBudget(issue, adapter, budget);
    this.#notify();
  }

  /** One comment on the issue per cap, so the board says why nothing starts. A failed comment is only logged. */
  #notifyBudget(issue: Issue, adapter: TrackerAdapter, budget: IssueBudget): void {
    if (this.#budgetNotified.get(issue.id) === budget.limitUsd || adapter.commentOnIssue === undefined) return;
    this.#budgetNotified.set(issue.id, budget.limitUsd);
    const body =
      `**Cost budget used up.** The agents spent ${formatUsd(budget.costUsd)} on this issue; the limit \`agent.max_issue_cost_usd\` is ` +
      `${formatUsd(budget.limitUsd)}. The next stage ("${issue.state}") does not start.\n\n` +
      'To continue, raise `agent.max_issue_cost_usd` in `WORKFLOW.md` (the issue then resumes by itself) or press *Resume* on the dashboard.';
    adapter.commentOnIssue(issue, body).catch((error: unknown) => {
      this.#budgetNotified.delete(issue.id);
      this.#issueLogger(issue).warn('budget comment failed', { error: errorMessage(error) });
    });
  }

  // ---------------------------------------------------------------- repeated entry-check timeouts (#706)

  #enterGate(): CheckGateToken {
    const token: CheckGateToken = { peak: 1 };
    this.#gatesRunning.add(token);
    for (const running of this.#gatesRunning) running.peak = Math.max(running.peak, this.#gatesRunning.size);
    return token;
  }

  #leaveGate(entry: RunningEntry): void {
    if (entry.checkGate === null) return;
    this.#gatesRunning.delete(entry.checkGate);
    entry.checkGate = null;
  }

  /** What the guard and the turn loop of the issue tell the count, and ask it. */
  #timeoutHooks(issueId: string, identifier: string, column: () => string, workspacePath: () => string | null, parallel: () => number, pullRequestHead: () => Promise<string | null>): CheckTimeoutHooks {
    let remoteHead: string | null = null;
    return {
      started: () => {
        // Not awaited: the check outlasts this lookup, and an unknown HEAD is adopted later.
        remoteHead = null;
        void pullRequestHead().then((sha) => (remoteHead = sha));
      },
      head: async () => {
        const at = workspacePath();
        return at === null ? null : ((await readGitHead(at))?.headSha ?? null);
      },
      blocked: (head) => this.#checkTimeoutDue(issueId, column(), head),
      integrated: (sha) => {
        const state = this.#checkTimeouts.get(issueId);
        // Without a known HEAD every commit counts as the same one; a merge must not narrow that.
        if (state === undefined || state.heads.length === 0) return;
        this.#rememberHead(state, sha);
        this.#persistIssueState();
      },
      timedOut: (check, head) => {
        this.#checkTimeoutDue(issueId, column(), head);
        const state = this.#checkTimeouts.get(issueId) ?? { identifier, column: normalizeStateName(column()), heads: [], attempts: [], remoteHead };
        if (head !== null) this.#rememberHead(state, head);
        const attempt = attemptOf(check, parallel());
        state.attempts.push(attempt);
        this.#checkTimeouts.set(issueId, state);
        const count = state.attempts.length;
        const message = `entry check timed out ${count} of ${CHECK_TIMEOUT_LIMIT} times in a row on the same commit`;
        const detail = { target: check.target, name: check.name, sha: head, count, limit: CHECK_TIMEOUT_LIMIT, step: attempt.step, load: attempt.load, parallel: attempt.parallel };
        const record = this.#records.get(issueId);
        if (record !== undefined) {
          this.#trace(record, { kind: 'lifecycle', event: 'check_timeout_counted', level: 'warn', message, run: this.#running.get(issueId)?.runId ?? null, turn: null, detail });
        }
        this.#logger.warn(message, { issue_id: issueId, issue_identifier: identifier, ...detail });
        this.#persistIssueState();
        return count >= CHECK_TIMEOUT_LIMIT;
      },
      passed: () => {
        if (this.#checkTimeouts.delete(issueId)) this.#persistIssueState();
      },
      reached: () => (this.#checkTimeouts.get(issueId)?.attempts.length ?? 0) >= CHECK_TIMEOUT_LIMIT,
    };
  }

  #rememberHead(state: CheckTimeoutState, sha: string): void {
    if (state.heads.includes(sha)) return;
    state.heads.push(sha);
    if (state.heads.length > CHECK_TIMEOUT_MAX_HEADS) state.heads.shift();
  }

  /**
   * True when the entry check of the issue timed out {@link CHECK_TIMEOUT_LIMIT} times in a row. A known other column or
   * another commit ends the count (null = unknown, which never does).
   */
  #checkTimeoutDue(issueId: string, column: string | null, head: string | null): boolean {
    const state = this.#checkTimeouts.get(issueId);
    if (state === undefined) return false;
    if ((column !== null && normalizeStateName(column) !== state.column) || !sameStand(state, head)) {
      this.#checkTimeouts.delete(issueId);
      this.#persistIssueState();
      return false;
    }
    return state.attempts.length >= CHECK_TIMEOUT_LIMIT;
  }

  async #workspaceHead(identifier: string, workflow: EffectiveWorkflow): Promise<string | null> {
    try {
      const { path: workspacePath } = await this.#workspaces(workflow).pathFor(identifier);
      return (await readGitHead(workspacePath))?.headSha ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Holds an issue whose entry check timed out twice in a row on the same commit. The next reconcile labels and comments
   * it (`#notifyCheckTimeout`). Resume, a change on the board or a new commit lifts the pause.
   */
  #pauseForCheckTimeout(issue: { issueId: string; identifier: string; url: string | null; title: string | null; state: string; attempt: number | null }): void {
    const { issueId, identifier } = issue;
    const timeouts = this.#checkTimeouts.get(issueId);
    const last = timeouts?.attempts.at(-1);
    this.#cancelRetry(issueId);
    this.#paused.set(issueId, {
      ...issue,
      updatedAtMs: null,
      continuations: this.#records.get(issueId)?.continuations ?? 0,
      pausedAt: this.#clock.now(),
      source: 'check_timeout',
      settleUntilMs: 0,
      notice: 'pending',
      noticeAt: null,
      noticeStarted: false,
      remoteHead: timeouts?.remoteHead ?? null,
      remoteCheckedAtMs: null,
    });
    this.#claimed.add(issueId);
    const count = timeouts?.attempts.length ?? CHECK_TIMEOUT_LIMIT;
    const facts = { source: 'check_timeout', state: issue.state, timeouts: count, target: last?.target ?? null, check: last?.name ?? null };
    const record = this.#records.get(issueId);
    if (record !== undefined) {
      this.#trace(record, {
        kind: 'lifecycle',
        event: 'issue_paused',
        level: 'warn',
        message: `paused: the entry check${last === undefined ? '' : ` for "${last.target}"`} timed out twice in a row on the same commit; press Resume, change the issue on the board or push a new commit`,
        run: null,
        turn: null,
        detail: facts,
      });
    }
    this.#deps.history?.note(record?.repo ?? 'unknown', 'issue_paused', { issue: identifier, title: issue.title, ...facts });
    this.#logger.warn('issue paused: its entry check timed out twice in a row on the same commit; press Resume, change it on the board or push a new commit', {
      issue_id: issueId,
      issue_identifier: identifier,
      ...facts,
    });
    this.#persistIssueState();
    this.#notify();
    this.requestRefresh();
  }

  /**
   * Label and comment of a `check_timeout` pause. A failure is only logged, the pause stays. Both change the issue on the
   * board, so `updated_at` is adopted, not compared, until {@link CHECK_TIMEOUT_SETTLE_MS} after them.
   */
  #notifyCheckTimeout(issue: Issue, adapter: TrackerAdapter, paused: PausedEntry, config: ServiceConfig): void {
    paused.noticeStarted = true;
    paused.settleUntilMs = Number.POSITIVE_INFINITY;
    const log = this.#issueLogger(issue);
    const timeouts = this.#checkTimeouts.get(issue.id);
    const body = (head: string | null) =>
      renderCheckTimeoutComment({
        mention: config.checks.timeoutMention ?? adapter.boardOwner?.() ?? null,
        column: issue.state === '' ? null : issue.state,
        attempts: timeouts?.attempts ?? [],
        head,
      });
    const work = (async () => {
      const label = config.pipeline.limitLabel;
      try {
        const result = await adapter.addLabels?.(issue, [label], { create: true });
        if (result === undefined) log.warn('label of the entry-check pause not set: the tracker has no labels', { label });
        else if (result.unknown.length > 0) log.warn('label of the entry-check pause not set: it does not exist', { label });
      } catch (error) {
        log.warn('label of the entry-check pause failed', { label, error: errorMessage(error) });
      }
      if (adapter.commentOnIssue === undefined) {
        log.warn('comment of the entry-check pause not written: the tracker cannot comment');
        return;
      }
      try {
        await adapter.commentOnIssue(issue, body(timeouts?.heads.at(-1) ?? timeouts?.attempts.at(-1)?.sha ?? null));
        paused.notice = 'sent';
        paused.noticeAt = this.#clock.now();
        this.#noticeSent(issue.id, paused.noticeAt);
      } catch (error) {
        log.warn('comment of the entry-check pause failed', { error: errorMessage(error) });
      }
    })().finally(() => {
      paused.settleUntilMs = this.#clock.monotonicMs() + CHECK_TIMEOUT_SETTLE_MS;
      this.#persistIssueState();
      if (this.#stopping) return;
      const timer = this.#timers.setTimeout(() => {
        this.#settleTimers.delete(timer);
        this.requestRefresh();
      }, CHECK_TIMEOUT_SETTLE_TICK_MS);
      this.#settleTimers.add(timer);
    });
    this.#skips.add(work);
    void work.finally(() => this.#skips.delete(work));
  }

  /** A comment that went out while shutting down still reaches the runtime state: the next start must not repeat it. */
  #noticeSent(issueId: string, at: Date): void {
    const frozen = this.#frozenIssueState?.pausedIssues.find((pause) => pause.issueId === issueId && pause.source === 'check_timeout');
    if (frozen === undefined) return;
    frozen.notified = true;
    frozen.notifiedAt = at;
    frozen.updatedAtMs = null;
    this.#saveRuntimeState();
  }

  async #pullRequestHead(issue: Issue, adapter: TrackerAdapter): Promise<string | null> {
    try {
      return (await adapter.branchPullRequest?.(issue))?.head_sha ?? null;
    } catch (error) {
      this.#issueLogger(issue).debug('pull request of a paused issue not read', { error: errorMessage(error) });
      return null;
    }
  }

  /** Paused issues (`check_timeout`) that got a new commit, in the workspace or on the pull request; looked up once a minute. */
  async #movedTimeoutPauses(byId: ReadonlyMap<string, Issue>, adapter: TrackerAdapter, workflow: EffectiveWorkflow): Promise<ReadonlySet<string>> {
    const moved = new Set<string>();
    const now = this.#clock.monotonicMs();
    const due = this.#pausedEntries().filter(
      (paused) => paused.source === 'check_timeout' && (paused.remoteCheckedAtMs === null || now - paused.remoteCheckedAtMs >= CHECK_TIMEOUT_HEAD_POLL_MS),
    );
    await Promise.all(
      due.map(async (paused) => {
        const issue = byId.get(paused.issueId);
        if (issue === undefined) return;
        paused.remoteCheckedAtMs = now;
        const [workspaceHead, remoteHead] = await Promise.all([this.#workspaceHead(issue.identifier, workflow), this.#pullRequestHead(issue, adapter)]);
        const heads = this.#checkTimeouts.get(paused.issueId);
        if (heads !== undefined && !sameStand(heads, workspaceHead)) moved.add(paused.issueId);
        if (remoteHead === null) return;
        if (paused.remoteHead === null) paused.remoteHead = remoteHead;
        else if (paused.remoteHead !== remoteHead && heads?.heads.includes(remoteHead) !== true) moved.add(paused.issueId);
      }),
    );
    this.#persistIssueState();
    return moved;
  }

  // ---------------------------------------------------------------- reconciliation

  async #reconcile(workflow: EffectiveWorkflow): Promise<void> {
    const config = workflow.config;
    const now = this.#clock.monotonicMs();

    // Part A: stall detection, plus a watchdog for workers that ignore a stop request.
    const stallMs = config.claude.stallTimeoutMs;
    const abandonAfterMs = config.hooks.timeoutMs * 2 + 60_000;
    for (const entry of [...this.#running.values()]) {
      if (entry.stop !== null) {
        if (now - entry.stop.atMs > abandonAfterMs) {
          this.#issueLogger(entry.issue).error('worker did not exit after a stop request; abandoning it', { reason: entry.stop.reason });
          this.#onWorkerExit(entry, { kind: 'cancelled', message: 'abandoned after stop request' });
        }
        continue;
      }
      // Workspace preparation (hooks, composer, Boost) and entry checks have their own timeouts and emit no agent events.
      if (stallMs <= 0 || entry.phase === 'PreparingWorkspace' || entry.phase === 'RunningChecks') continue;
      const elapsed = now - (entry.lastEventAtMs ?? entry.preparedAtMs ?? entry.startedAtMs);
      if (elapsed > stallMs) {
        this.#requestStop(entry, { kind: 'stalled', cleanupWorkspace: false, reason: `no agent activity for ${Math.round(elapsed / 1000)}s` });
      }
    }

    // Part B: tracker state refresh for everything still running, plus paused issues and released
    // issues that still have a workspace (so it is deleted as soon as they reach a terminal state).
    const ids = [...this.#running.values()].filter((entry) => entry.stop === null).map((entry) => entry.issueId);
    const pausedIds = this.#pausedEntries().map((paused) => paused.issueId);
    const waitingIds = [...this.#retries.values()]
      .filter((retry) => retry.kind === 'session_limit' && retry.limit?.waiting === true)
      .map((retry) => retry.issueId);
    const watchedIds = config.workspace.cleanupTerminal
      ? [...this.#watched.keys()].filter((id) => !this.#claimed.has(id) && !this.#cleanups.has(id))
      : [];
    if (ids.length === 0 && pausedIds.length === 0 && waitingIds.length === 0 && watchedIds.length === 0) return;
    let refreshed: Issue[];
    let adapter: TrackerAdapter;
    try {
      adapter = this.#adapterFor(workflow);
      refreshed = await adapter.fetchIssuesByIds([...ids, ...pausedIds, ...waitingIds, ...watchedIds]);
    } catch (error) {
      this.#trackerFailure('running-issue refresh failed; keeping workers running', error);
      return;
    }
    const byId = new Map(refreshed.map((issue) => [issue.id, issue]));
    for (const [id, issue] of byId) {
      const record = this.#records.get(id);
      if (record !== undefined) record.meta = issueMeta(issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings);
    }
    for (const id of ids) {
      const entry = this.#running.get(id);
      if (entry === undefined || entry.stop !== null) continue;
      const issue = byId.get(id);
      if (issue === undefined) {
        this.#requestStop(entry, { kind: 'missing', cleanupWorkspace: false, reason: 'issue is no longer visible on the tracker' });
      } else if (isTerminalState(issue.state, config.tracker)) {
        entry.issue = issue;
        this.#requestStop(entry, {
          kind: 'terminal',
          cleanupWorkspace: config.workspace.cleanupTerminal,
          reason: `issue moved to terminal state "${issue.state}"`,
        });
      } else if (isActiveState(issue.state, config.tracker) && routableWhileRunning(issue, entry.roleConfig, config.tracker, adapter)) {
        // Sub-issues the session opened itself (an architect's work packages) do not stop it before it reports.
        entry.issue = issue;
      } else if (isActiveState(issue.state, config.tracker)) {
        entry.issue = issue;
        this.#requestStop(entry, { kind: 'unroutable', cleanupWorkspace: false, reason: 'issue is no longer dispatchable (assignee, blockers or labels)' });
      } else {
        entry.issue = issue;
        this.#requestStop(entry, { kind: 'inactive', cleanupWorkspace: false, reason: `issue moved to non-active state "${issue.state}"` });
      }
    }

    for (const id of watchedIds) {
      const issue = byId.get(id);
      if (issue === undefined) {
        this.#watched.delete(id);
      } else if (isTerminalState(issue.state, config.tracker)) {
        this.#issueLogger(issue).info('issue reached a terminal state; removing its workspace', { state: issue.state });
        this.#cleanupWorkspace(issue);
      }
    }

    // A waiting entry only follows the board; a changed issue does not end the wait early.
    for (const id of waitingIds) {
      const retry = this.#retries.get(id);
      if (retry === undefined || retry.kind !== 'session_limit' || retry.limit?.waiting !== true) continue;
      const issue = byId.get(id);
      const log = this.#logger.child({ issue_id: id, issue_identifier: issue?.identifier ?? retry.identifier });
      if (issue === undefined) {
        log.info('waiting issue is no longer visible; releasing it');
        this.#release(id);
      } else if (isTerminalState(issue.state, config.tracker)) {
        log.info('waiting issue is terminal; releasing it', { state: issue.state });
        this.#release(id);
        if (config.workspace.cleanupTerminal) this.#cleanupWorkspace(issue);
      } else if (!isActiveState(issue.state, config.tracker) || !isRoutable(issue, config.tracker)) {
        log.info('waiting issue left the active states; releasing it', { state: issue.state });
        this.#release(id);
      }
    }

    const moved = await this.#movedTimeoutPauses(byId, adapter, workflow);
    if (this.#stopping) return;
    for (const id of pausedIds) {
      const paused = this.#paused.get(id);
      if (paused === undefined) continue;
      const issue = byId.get(id);
      const log = this.#logger.child({ issue_id: id, issue_identifier: issue?.identifier ?? paused.identifier });
      if (issue === undefined) {
        log.info('paused issue is no longer visible; releasing it');
        this.#release(id);
      } else if (isTerminalState(issue.state, config.tracker)) {
        log.info('paused issue is terminal; releasing it', { state: issue.state });
        this.#release(id);
        if (config.workspace.cleanupTerminal) this.#cleanupWorkspace(issue);
      } else if (paused.source === 'operator') {
        // Only Resume lifts an operator pause: comments, labels and column moves (also to Backlog and back) do not.
        paused.state = issue.state;
        paused.title = issue.title;
        paused.url = issue.url;
      } else if (!isActiveState(issue.state, config.tracker) || !isRoutable(issue, config.tracker)) {
        log.info('paused issue left the active states; releasing it', { state: issue.state });
        this.#release(id);
      } else if (paused.source === 'budget') {
        // Board changes do not lift a budget pause: Resume does, or a raised or removed agent.max_issue_cost_usd.
        paused.state = issue.state;
        paused.title = issue.title;
        paused.url = issue.url;
        const budget = this.#budgetExceeded(issue, this.#records.get(id)?.repo ?? this.#repositoryOf(issue), config);
        if (budget === null) {
          log.info('resuming paused issue', { reason: 'agent.max_issue_cost_usd raised or removed' });
          this.#release(id);
        } else {
          paused.budget = budget;
        }
      } else {
        const column = normalizeStateName(paused.state);
        if (paused.settleUntilMs !== null) {
          // Symphony's own label and comment, or a restored pause without `updated_at`: adopt what the board says, but
          // not a change made while Symphony was down, after the window.
          const missed = paused.settleUntilMs === 0 && paused.noticeAt !== null && (issue.updated_at?.getTime() ?? 0) > paused.noticeAt.getTime() + CHECK_TIMEOUT_SETTLE_MS;
          if (!missed) paused.updatedAtMs = issue.updated_at?.getTime() ?? null;
          if (column === '') paused.state = issue.state;
          if (now >= paused.settleUntilMs) paused.settleUntilMs = null;
        }
        const changed = (column !== '' && normalizeStateName(issue.state) !== column) || (issue.updated_at?.getTime() ?? null) !== paused.updatedAtMs;
        if (paused.source === 'check_timeout') {
          paused.title = issue.title;
          paused.url = issue.url;
          if (changed || moved.has(id)) {
            log.info('resuming paused issue', { reason: changed ? 'issue changed on the tracker' : 'new commit' });
            this.#checkTimeouts.delete(id);
            this.#release(id);
          } else if (paused.notice === 'pending' && !paused.noticeStarted) {
            this.#notifyCheckTimeout(issue, adapter, paused, config);
          }
          continue;
        }
        const limit = config.agent.maxContinuations;
        if (changed || limit === null || paused.continuations < limit) {
          // Releasing makes it a fresh candidate for this tick's dispatch pass.
          log.info('resuming paused issue', { reason: changed ? 'issue changed on the tracker' : 'agent.max_continuations raised' });
          this.#release(id);
        }
      }
    }
  }

  #requestStop(entry: RunningEntry, stop: Omit<StopRequest, 'atMs'>): void {
    if (entry.stop !== null) return;
    entry.stop = { ...stop, atMs: this.#clock.monotonicMs() };
    this.#issueLogger(entry.issue).info('stopping agent', { reason: stop.reason, kind: stop.kind });
    entry.controller.abort(stop.reason);
  }

  /** Hook view of an issue, including adapter-provided variables such as the repository. */
  #hookIssue(issue: Issue): HookIssue {
    let env: Record<string, string> = {};
    try {
      env = this.#adapterFor(this.#deps.workflow.current).hookEnvironment?.(issue) ?? {};
    } catch {
      // No usable adapter right now; hooks still get the core SYMPHONY_* variables.
    }
    return { id: issue.id, identifier: issue.identifier, url: issue.url, branch_name: issue.branch_name, env };
  }

  #cleanupWorkspace(issue: Issue): void {
    if (this.#cleanups.has(issue.id)) return;
    const cleanup = this.#workspaces(this.#deps.workflow.current)
      .remove(this.#hookIssue(issue))
      .then((removed) => {
        this.#watched.delete(issue.id);
        if (removed) this.#deps.history?.note(this.#repositoryOf(issue), 'workspace_removed', { issue: issue.identifier, state: issue.state });
      })
      .catch((error: unknown) => {
        this.#issueLogger(issue).warn('workspace cleanup failed', { error: errorMessage(error) });
      })
      .finally(() => this.#cleanups.delete(issue.id));
    this.#cleanups.set(issue.id, cleanup);
  }

  async #startupCleanup(workflow: EffectiveWorkflow): Promise<void> {
    if (!workflow.config.workspace.cleanupTerminal) {
      this.#logger.info('startup cleanup skipped (workspace.cleanup_terminal is false)');
      return;
    }
    let issues: Issue[];
    try {
      issues = await this.#adapterFor(workflow).fetchIssuesByStates(workflow.config.tracker.terminalStates);
    } catch (error) {
      this.#logger.warn('startup cleanup skipped: could not fetch terminal issues', { error: errorMessage(error) });
      return;
    }
    const workspaces = this.#workspaces(workflow);
    let removed = 0;
    for (const issue of issues) {
      try {
        if (await workspaces.remove(this.#hookIssue(issue))) removed++;
      } catch (error) {
        this.#issueLogger(issue).warn('startup workspace cleanup failed', { error: errorMessage(error) });
      }
    }
    this.#logger.info('startup cleanup finished', { terminal_issues: issues.length, workspaces_removed: removed });
  }

  // ---------------------------------------------------------------- agent events

  #onAgentEvent(entry: RunningEntry, event: AgentEvent): void {
    if (this.#running.get(entry.issueId) !== entry) return;
    entry.lastEvent = event.event;
    entry.lastEventAt = event.timestamp;
    entry.lastEventAtMs = this.#clock.monotonicMs();
    if (event.pid !== null) entry.pid = event.pid;
    if (event.threadId !== null) entry.threadId = event.threadId;
    if (event.turnId !== null) entry.turnId = event.turnId;
    if (event.sessionId !== null) entry.sessionId = event.sessionId;
    entry.turnCount = event.turnCount;
    if (event.message !== undefined && event.message !== '') entry.lastMessage = event.message;
    if (event.event === 'tool_use' && typeof event.detail?.tool === 'string') {
      const server = mcpServerOf(event.detail.tool);
      if (server !== null) entry.mcpToolCalls[server] = (entry.mcpToolCalls[server] ?? 0) + 1;
      countToolUse(
        entry.toolUsage,
        event.detail.tool,
        typeof event.detail.skill === 'string' ? event.detail.skill : null,
        typeof event.detail.agent === 'string' ? event.detail.agent : null,
        event.detail.subagent === true,
      );
    }
    if (event.event === 'subagent' && event.subagent !== undefined) applySubagent(entry.subagents, event.subagent);
    if (event.event === 'turn_completed' || event.event === 'turn_failed') {
      const stats = numericEntries(event.detail?.subagent_stats);
      if (stats !== null) entry.subagentStats = stats;
    }
    if (event.event === 'session_configured' && typeof event.detail?.model === 'string') entry.model = event.detail.model;
    if (event.event === 'session_configured' && Array.isArray(event.detail?.skill_names)) {
      entry.sessionSkills = event.detail.skill_names.filter((name): name is string => typeof name === 'string');
    }

    // Per-model totals alone (a model call in the middle of a turn) also move the session's token counters.
    const usage = event.usage ?? (event.modelUsage !== undefined ? tokensOfModelUsage(event.modelUsage) : undefined);
    if (usage !== undefined) {
      const delta = usageDelta(usage, entry.reported);
      this.#totals.inputTokens += delta.inputTokens;
      this.#totals.outputTokens += delta.outputTokens;
      this.#totals.totalTokens += delta.totalTokens;
      entry.tokens = usage;
      entry.reported = usage;
    }
    if (event.costUsd !== undefined) {
      this.#totals.claudeEstimateUsd += Math.max(0, event.costUsd - entry.claudeEstimateUsd);
      entry.claudeEstimateUsd = event.costUsd;
    }
    if (event.modelUsage !== undefined) entry.modelUsage = event.modelUsage;
    if (event.context !== undefined) entry.context = event.context;
    if (event.modelUsage !== undefined || event.costUsd !== undefined) {
      const pricing = this.#deps.pricing?.current();
      const cost = pricing !== undefined ? estimateCost(pricing, entry.modelUsage) : entry.claudeEstimateUsd;
      this.#totals.costUsd += cost >= entry.reportedCostUsd ? cost - entry.reportedCostUsd : cost;
      entry.costUsd = cost;
      entry.reportedCostUsd = cost;
    }
    if (event.rateLimits !== undefined) {
      const record: RateLimitRecord = {
        at: this.#clock.now().toISOString(),
        run_id: entry.runId,
        issue: entry.identifier,
        role: entry.role,
        model: entry.model ?? entry.requestedModel,
        rate_limit_info: event.rateLimits,
      };
      this.#rateLimits.set(rateLimitKey(event.rateLimits), record);
      this.#rateLimitLog.append(record);
    }
    // Outside #serial: only the timestamp, the dispatch gate is derived from it on demand.
    if (event.event === 'turn_completed') this.#lastTurnSuccessAt = this.#clock.now();

    const failedTool = event.event === 'tracker_tool' && event.detail?.ok === false;
    const level = WARNING_EVENTS.has(event.event) || failedTool ? 'warn' : LIFECYCLE_EVENTS.has(event.event) ? 'info' : 'debug';

    const record = this.#records.get(entry.issueId);
    const hasMessage = event.message !== undefined && event.message !== '';
    if (record !== undefined && (hasMessage || event.detail !== undefined || event.usage !== undefined)) {
      const detail: Record<string, unknown> = { ...(event.detail ?? {}) };
      if (event.usage !== undefined) {
        detail.usage = tokensJson(event.usage);
        detail.cost_usd = Math.round(entry.costUsd * 10_000) / 10_000;
      }
      this.#trace(record, {
        kind: 'agent',
        event: event.event,
        level,
        message: hasMessage ? (event.message as string) : null,
        run: entry.runId,
        turn: event.turnCount,
        detail: Object.keys(detail).length > 0 ? detail : null,
        at: event.timestamp,
      });
    }

    entry.runLog.log(level, `agent ${event.event}`, {
      session_id: event.sessionId ?? event.threadId,
      thread_id: event.threadId,
      detail: event.message,
      ...(event.detail ?? {}),
    });
  }

  // ---------------------------------------------------------------- observability

  #record(issue: Issue): IssueRecord {
    let record = this.#records.get(issue.id);
    if (record === undefined) {
      const continuations = this.#restoredContinuations.get(issue.id)?.continuations ?? 0;
      this.#restoredContinuations.delete(issue.id);
      record = {
        identifier: issue.identifier,
        url: issue.url,
        title: issue.title,
        repo: null,
        workspacePath: null,
        runs: 0,
        continuations,
        sessionLimitHits: 0,
        checkTimeoutHits: 0,
        lastError: null,
        timeline: [],
        nextSeq: 1,
        sessions: [],
        lastRun: null,
        checkCache: new Map(),
        lastCheck: null,
        gate: null,
        meta: null,
        results: [],
      };
      this.#records.set(issue.id, record);
    }
    record.identifier = issue.identifier;
    record.url = issue.url;
    record.title = issue.title;
    return record;
  }

  /** Appends to the issue's timeline, keeping the newest TIMELINE_EVENTS entries. */
  #trace(record: IssueRecord, event: Omit<TimelineEvent, 'seq' | 'at'> & { at?: Date }): void {
    const { at, ...rest } = event;
    record.timeline.push({ seq: record.nextSeq++, at: (at ?? this.#clock.now()).toISOString(), ...rest });
    if (record.timeline.length > TIMELINE_EVENTS) record.timeline.shift();
  }

  /** Finds the record of a claimed issue by id or identifier. */
  #findRecord(key: string): { issueId: string; record: IssueRecord } | null {
    for (const [issueId, record] of this.#records) if (issueId === key || record.identifier === key) return { issueId, record };
    return null;
  }

  /** One `code` change per commit of the session, with the branch's pull request when the tracker knows one. Never throws. */
  async #recordCommits(entry: RunningEntry, adapter: TrackerAdapter, commits: CommitStat[]): Promise<void> {
    const fresh = commits.filter((commit) => !this.#changes.has(`code:${entry.repo}:${commit.sha}`));
    if (fresh.length === 0) return;
    let pr: ChangeEntry['pr'] = null;
    try {
      const pull = (await adapter.branchPullRequest?.(entry.issue)) ?? null;
      if (pull !== null) pr = { number: pull.number, status: pull.checks.state };
    } catch (error) {
      entry.runLog.warn('could not read the pull request of the branch', { error: errorMessage(error) });
    }
    for (const commit of fresh) {
      this.#changes.append({
        id: `code:${entry.repo}:${commit.sha}`,
        type: 'code',
        at: commit.at,
        repo: entry.repo,
        issue: entry.identifier,
        role: entry.role,
        title: commit.subject,
        files: commit.files,
        pr,
        diff: commit.diff,
        status: 'committed',
        branch: entry.branch,
      });
    }
    this.#notify();
  }

  /** A `code` change for a merged pull request, with the branch's files against its base (none without a workspace). Never throws. */
  async #recordMerge(issue: Issue, repo: string, role: string, result: AutoMergeResult,
    workspacePath: string | null,
    adapter: TrackerAdapter,
  ): Promise<void> {
    if (!result.merged) return;
    const log = this.#issueLogger(issue);
    let files: ChangeFile[] = [];
    if (workspacePath === null) {
      log.warn('merge recorded without files: the issue has no workspace');
    } else {
      try {
        files = await diffStat(workspacePath, securityBaseRef(issue.native_ref?.base_branch));
      } catch (error) {
        log.warn('merge recorded without files', { error: errorMessage(error) });
      }
    }
    const at = this.#clock.now().toISOString();
    const number = result.pull_request;
    this.#changes.append({
      id: number !== null ? `code:${repo}:merge:${number}` : `code:${repo}:merge:${issue.identifier}:${at}`,
      type: 'code',
      at,
      repo,
      issue: issue.identifier,
      role,
      title: number !== null ? `Merged #${number}: ${issue.title}` : issue.title,
      files,
      pr: number !== null ? { number, status: result.checks?.state ?? 'success' } : null,
      diff: null,
      status: 'merged',
      branch: issue.branch_name ?? null,
    });
    this.#notify();
    await this.#writeIssueSummary(issue, repo, result, adapter, log);
  }

  /** `Issues/<repo>/<nr>.md` in the brain vault after a merge (E8-3); only with `brain.enabled`. Never throws. */
  async #writeIssueSummary(issue: Issue, repo: string, result: AutoMergeResult, adapter: TrackerAdapter, log: Logger): Promise<void> {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return;
    try {
      const tracked = adapter.readResults ? await adapter.readResults(issue) : [];
      const results = tracked.map(({ result: stage, meta, url }) => ({ result: stage, meta, url }));
      const number = issue.identifier.slice(issue.identifier.lastIndexOf('#') + 1);
      const pullRequest = result.pull_request;
      const written = await writeIssueSummary(
        {
          repo,
          identifier: issue.identifier,
          number,
          title: issue.title,
          description: issue.description,
          pullRequest,
          pullRequestUrl: result.pull_request_url ?? (pullRequest !== null ? `https://github.com/${repo}/pull/${pullRequest}` : null),
        },
        results,
        this.#deps.history ?? null,
        { vaultPath: brain.path, versioning: createVaultGit(brain.path, log, { onCommit: (sha, paths) => this.#onVaultCommit(brain.path, sha, paths) }), extraCostUsd: this.#running.get(issue.id)?.costUsd ?? 0 },
      );
      log.info('issue summary written', { path: written.path, changed: written.changed });
    } catch (error) {
      log.warn('issue summary not written', { error: errorMessage(error) });
    }
  }

  /** Index update plus brain changes for a commit of the orchestrator's own vault git (promote, issue summary). */
  async #onVaultCommit(vault: string, sha: string, paths: string[]): Promise<void> {
    await this.#brainIndex.update(vault, paths);
    await this.#recordBrainCommit(vault, sha, paths);
  }

  /** One `brain` change per path of a vault commit. Never throws. */
  async #recordBrainCommit(vault: string, sha: string, paths: string[]): Promise<void> {
    try {
      const entries = await brainCommitEntries(vault, sha, { paths, known: (id) => this.#changes.has(id) });
      let added = false;
      for (const entry of entries) added = this.#changes.append(entry) || added;
      if (added) this.#notify();
    } catch (error) {
      this.#deps.logger.warn('cannot record the brain change', { sha, error: errorMessage(error) });
    }
  }

  /** The `conflict` change of a rejected brain write. Never throws. */
  #recordBrainClash(line: BrainAccess, clash: BrainClash): void {
    try {
      const brain = this.#deps.workflow.current.config.brain;
      const entry = brain.enabled ? brainConflictEntry(brain.path, line, clash) : null;
      if (entry !== null && this.#changes.append(entry)) this.#notify();
    } catch (error) {
      this.#deps.logger.warn('cannot record the brain conflict', { clash: clash.id, error: errorMessage(error) });
    }
  }

  /** Adds the changes of the newest vault commits (oldest first) that are not recorded yet. Warns instead of throwing. */
  async loadBrainChanges(): Promise<void> {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return;
    try {
      for (const sha of await recentVaultCommits(brain.path, BRAIN_BACKFILL_COMMITS)) {
        for (const entry of await brainCommitEntries(brain.path, sha, { known: (id) => this.#changes.has(id) })) this.#changes.append(entry);
      }
      this.#notify();
    } catch (error) {
      this.#deps.logger.warn('cannot load the brain changes', { path: brain.path, error: errorMessage(error) });
    }
  }

  /** Recorded commits and merges, newest first, one page (`GET /api/v1/changes`, E6-3a). */
  listChanges(filter: ChangeFilter = {}): ChangeEntry[] {
    return this.#changes.list(filter);
  }

  /** One page of the feed with counts and (first page) stats; "today" is the calendar day in `timeZone`. */
  changesPage(query: ChangesQuery, timeZone: string): ChangesPage {
    let clashStatus: ClashStatus = () => null;
    if (this.#deps.workflow.current.config.brain.enabled) {
      const clashes = new Map(this.#brainAccess.clashes().map((clash) => [clash.id, clash.status] as const));
      clashStatus = (id) => clashes.get(id) ?? null;
    }
    return buildChangesPage(this.#changes, query, this.#clock.now(), timeZone, clashStatus);
  }

  #issueLogger(issue: Pick<Issue, 'id' | 'identifier'>): Logger {
    return this.#logger.child({ issue_id: issue.id, issue_identifier: issue.identifier });
  }

  #notify(): void {
    this.#persistIssueState();
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#logger.warn('status listener failed', { error: errorMessage(error) });
      }
    }
  }

  #runningRow(entry: RunningEntry, now: number) {
    return {
      issue_id: entry.issueId,
      issue_identifier: entry.identifier,
      issue_url: entry.issue.url,
      title: entry.issue.title,
      state: entry.issue.state,
      role: entry.role,
      /** Started with Start now in an extra slot: it holds no slot of the limits. */
      forced: entry.forced,
      phase: entry.phase,
      attempt: entry.attempt,
      session_id: entry.sessionId,
      thread_id: entry.threadId,
      turn_count: entry.turnCount,
      pid: entry.pid,
      last_event: entry.lastEvent,
      last_message: entry.lastMessage ?? '',
      started_at: entry.startedAt.toISOString(),
      last_event_at: entry.lastEventAt?.toISOString() ?? null,
      seconds_running: Math.round((now - entry.startedAtMs) / 100) / 10,
      context: {
        tokens: entry.context?.tokens ?? 0,
        window: entry.context?.window ?? null,
        percent: entry.context?.percent ?? null,
        compacts: entry.context?.compacts ?? 0,
      },
      workspace: entry.workspacePath,
      tokens: tokensJson(entry.tokens),
      // The model that used the most tokens; until the first model call, the one the session started with.
      model: primaryModelOf(entry.modelUsage) ?? entry.model,
      effort: entry.effort,
      cost_usd: Math.round(entry.costUsd * 10_000) / 10_000,
      claude_estimate_usd: Math.round(entry.claudeEstimateUsd * 10_000) / 10_000,
      repo: entry.repo,
      stopping: entry.stop?.reason ?? null,
      head_sha: entry.headSha,
      branch: entry.branch,
      mcp_tool_calls: entry.mcpToolCalls,
      tool_calls: entry.toolUsage.tools,
      subagent_tool_calls: entry.toolUsage.subagentTools,
      skill_calls: entry.toolUsage.skills,
      agent_calls: entry.toolUsage.agents,
      subagents: subagentsJson(entry.subagents),
      integrations: entry.integrations.map((report) => integrationJson(report, entry.toolUsage, entry.sessionSkills, entry.mcpUnavailable)),
    };
  }

  #retryRow(retry: RetryEntry, now: number) {
    return {
      issue_id: retry.issueId,
      issue_identifier: retry.identifier,
      issue_url: retry.url,
      attempt: retry.attempt,
      kind: retry.kind,
      due_at: retry.dueAt.toISOString(),
      due_in_ms: Math.max(0, Math.round(retry.dueAtMs - now)),
      error: retry.error,
      limit: limitJson(retry.limit),
    };
  }

  #pausedRow(paused: PausedEntry) {
    const timeouts = paused.source === 'check_timeout' ? this.#checkTimeouts.get(paused.issueId) : undefined;
    const last = timeouts?.attempts.at(-1);
    return {
      issue_id: paused.issueId,
      issue_identifier: paused.identifier,
      issue_url: paused.url,
      state: paused.state,
      source: paused.source,
      continuations: paused.continuations,
      paused_at: paused.pausedAt.toISOString(),
      ...(paused.budget !== undefined ? { cost_usd: round4(paused.budget.costUsd), max_issue_cost_usd: paused.budget.limitUsd } : {}),
      ...(paused.source === 'check_timeout'
        ? { check_timeout: { count: timeouts?.attempts.length ?? CHECK_TIMEOUT_LIMIT, target: last?.target ?? null, check: last?.name ?? null } }
        : {}),
    };
  }

  /** The issue's stations across the board, with the sessions of its claim attributed to them. */
  #pipelineFor(issue: { state: string; description: string | null; labels?: readonly string[] }, issueId: string, workflow: EffectiveWorkflow): PipelineStage[] {
    const config = workflow.config;
    // The subagents stay out of the stages: they are listed on the sessions of the detail.
    const sessions: StageSession[] = (this.#records.get(issueId)?.sessions ?? []).map((session) => {
      const { subagents: _subagents, ...rest } = this.#sessionJson(session);
      return rest;
    });
    return derivePipeline({
      issue,
      roles: config.roles,
      activeStates: config.tracker.activeStates,
      terminalStates: config.tracker.terminalStates,
      boardColumns: this.#statusOptionsCache?.version === workflow.version ? this.#statusOptionsCache.options : null,
      sessions,
      skip: (config.roles ?? []).filter((role) => skipReason({ labels: issue.labels ?? [] }, role, config) !== null).map((role) => role.name),
      profile: profileFor(config.pipeline, classify(issue.labels ?? []).type),
      results: this.#records.get(issueId)?.results ?? [],
    });
  }

  /** Review rounds (changes_needed since the last reset) of an issue; null without a record. */
  #reviewRounds(issueId: string): number | null {
    const record = this.#records.get(issueId);
    return record === undefined ? null : buildStageHistory(record.results ?? []).reviewRounds;
  }

  /** Spent and allowed cost of an issue (finished runs of every role plus the running one); null without a cap. */
  #budgetRow(issue: Pick<Issue, 'id' | 'identifier'>, repo: string | null, config: ServiceConfig): { cost_usd: number; max_issue_cost_usd: number } | null {
    const limit = config.agent.maxIssueCostUsd;
    if (limit === null || repo === null) return null;
    const spent = (this.#deps.history?.issueCostUsd(repo, issue.identifier) ?? 0) + (this.#running.get(issue.id)?.costUsd ?? 0);
    return { cost_usd: round4(spent), max_issue_cost_usd: limit };
  }

  /** One `issues[]` row of GET /api/v1/state: an issue in flight with its pipeline, live status and place in the plan. */
  #issueRow(
    status: 'running' | 'retrying' | 'paused' | 'queued',
    issue: { id: string; identifier: string; url: string | null; title: string | null; state: string; description: string | null; labels?: readonly string[] },
    workflow: EffectiveWorkflow,
    now: number,
    rows: { running?: RunningEntry; retry?: RetryEntry; paused?: PausedEntry; dispatchNote?: string | null; modelHold?: ActiveHold | null; plan?: PlanItem },
  ) {
    const record = this.#records.get(issue.id);
    const meta = record?.meta ?? null;
    const plan = rows.plan ?? null;
    return {
      issue_id: issue.id,
      issue_identifier: issue.identifier,
      issue_url: issue.url,
      title: issue.title ?? record?.title ?? null,
      repo: rows.running?.repo ?? record?.repo ?? null,
      state: issue.state,
      status,
      /** Dashboard section: `running`, else the dispatch plan group (`next`, `waiting`, `paused`). */
      section: plan?.group ?? 'running',
      /** Place in the dispatch order (`next` only). */
      position: plan?.position ?? null,
      decision: plan?.decision ?? null,
      reason: plan === null ? null : { code: plan.reason.code, text: plan.reason.text },
      /** Model the next session would run with (the running session reports its own in `running.model`). */
      model: plan?.model ?? rows.running?.requestedModel ?? null,
      labels: meta?.labels ?? [],
      /** Names of the issue's `Labels:` line its repository does not have; a hint, it blocks nothing. */
      missing_labels: this.#missingLabels.get(issue.id) ?? [],
      priority: plan?.priority ?? meta?.priority ?? null,
      /** True when the orchestrator holds debugging context, so /issue?id=… has something to show. */
      tracked: record !== undefined,
      /** The issue's cost against `agent.max_issue_cost_usd`; null without a cap or a repository. */
      budget: this.#budgetRow(issue, rows.running?.repo ?? record?.repo ?? null, workflow.config),
      stages: this.#pipelineFor({ state: issue.state, description: issue.description, labels: issue.labels }, issue.id, workflow),
      review_rounds: this.#reviewRounds(issue.id),
      running: rows.running === undefined ? null : this.#runningRow(rows.running, now),
      retry: rows.retry === undefined ? null : this.#retryRow(rows.retry, now),
      paused: rows.paused === undefined ? null : this.#pausedRow(rows.paused),
      dispatch_note: rows.dispatchNote ?? null,
      /** The hold of the model this waiting issue would run with: it does not start before `until`. */
      model_hold: rows.modelHold
        ? { model: rows.modelHold.model, source: rows.modelHold.source, until: rows.modelHold.until?.toISOString() ?? null }
        : null,
      /** Duration forecast of the issue (docs/usage.md#duration-forecast-dauer-prognose); set by #issueRows. */
      duration_forecast: null as ReturnType<typeof issueForecastJson>,
    };
  }

  /** `issues[]`, `queue[]` and `blocked[]` of GET /api/v1/state: running sessions, then the dispatch plan. */
  #issueRows(workflow: EffectiveWorkflow, now: number, plan: PlanItem[], durations: DurationForecast | null = null) {
    const config = workflow.config;
    const at = this.#clock.now();
    const forecastOf = (identifier: string) => (durations === null ? null : issueForecastJson(durations.issues.get(identifier), at));
    const byId = new Map((this.#board?.candidates ?? []).map((issue) => [issue.id, issue]));
    const issues = [];
    for (const entry of this.#running.values()) {
      const { issue } = entry;
      issues.push(this.#issueRow('running', { ...issue, description: firstLine(issue.description) }, workflow, now, { running: entry }));
    }
    const blocked = [];
    const parked = [];
    const blockedRow = (issue: Issue, reason: string, code: string, forecast: ReturnType<typeof forecastOf> = null) => ({
      issue_id: issue.id,
      issue_identifier: issue.identifier,
      issue_url: issue.url,
      title: issue.title,
      repo: this.#records.get(issue.id)?.repo ?? null,
      state: issue.state,
      reason,
      reason_code: code,
      blocked_by: issue.blocked_by,
      labels: issue.labels,
      missing_labels: this.#missingLabels.get(issue.id) ?? [],
      updated_at: issue.updated_at?.toISOString() ?? null,
      tracked: this.#records.has(issue.id),
      review_rounds: this.#reviewRounds(issue.id),
      duration_forecast: forecast,
    });
    for (const item of plan) {
      const board = byId.get(item.issueId);
      const retry = this.#retries.get(item.issueId);
      const paused = this.#paused.get(item.issueId);
      const meta = this.#records.get(item.issueId)?.meta;
      if (item.group === 'blocked') {
        if (board !== undefined) blocked.push(blockedRow(board, item.reason.text, item.reason.code, forecastOf(item.identifier)));
      } else if (item.kind === 'new') {
        if (board === undefined) continue;
        const note = typeof board.native_ref?.dispatch_note === 'string' ? board.native_ref.dispatch_note : null;
        issues.push(this.#issueRow('queued', board, workflow, now, { dispatchNote: note, modelHold: this.#holdFor(board, config), plan: item }));
      } else if (paused !== undefined) {
        const title = board?.title ?? paused.title;
        const row = { id: paused.issueId, identifier: paused.identifier, url: paused.url, title, state: paused.state, description: meta?.description ?? null, labels: board?.labels ?? meta?.labels };
        issues.push(this.#issueRow('paused', row, workflow, now, { paused, plan: item }));
      } else if (retry !== undefined) {
        const held = board ?? (meta ? { state: meta.state, description: meta.description, labels: meta.labels } : null);
        const row = {
          id: retry.issueId,
          identifier: retry.identifier,
          url: retry.url,
          title: board?.title ?? null,
          state: meta?.state ?? board?.state ?? '',
          description: meta?.description ?? board?.description ?? null,
          labels: board?.labels ?? meta?.labels,
        };
        issues.push(this.#issueRow('retrying', row, workflow, now, { retry, modelHold: held === null ? null : this.#holdFor(held, config), plan: item }));
      }
    }
    // Issues in a blocked-bucket column first, then candidates that are not dispatchable or lack a required label.
    const listed = new Set(issues.map((row) => row.issue_id));
    for (const issue of this.#board?.parked ?? []) {
      if (!listed.has(issue.id)) parked.push(blockedRow(issue, `in column "${issue.state}"`, 'column'));
    }
    const queue = plan
      .filter((item) => item.group !== 'blocked')
      .map((item) => ({
        position: item.position,
        issue_id: item.issueId,
        issue_identifier: item.identifier,
        status: item.group,
        kind: item.kind,
        decision: item.decision,
        reason: { code: item.reason.code, text: item.reason.text },
        due_at: item.dueAt?.toISOString() ?? null,
        state: item.state,
        priority: item.priority,
        model: item.model,
      }));
    for (const row of issues) row.duration_forecast = forecastOf(row.issue_identifier);
    return { issues, queue, blocked: [...parked, ...blocked] };
  }

  #slotsJson(): ForceSlots {
    return {
      running: this.#running.size,
      forced: this.#forcedCount(),
      limit: effectiveAgentLimits(this.#deps.workflow.current.config, this.#limitOverride).maxConcurrentAgents,
    };
  }

  /** Limit forecast per subscription window for GET /api/v1/budget; tokens count from `run_finished` on. */
  budget(): BudgetReport {
    return budgetReport(this.#budgetInputs());
  }

  /** The 5-hour utilisation over time for GET /api/v1/budget/five-hour, from the same input as budget(). */
  budgetFiveHour(range: FiveHourRange): FiveHourSeries {
    return fiveHourSeries({ ...this.#budgetInputs(), range });
  }

  #budgetInputs(): { now: Date; usage: BudgetUsage[]; events: RateLimitRecord[] } {
    const entries = this.#deps.history ? readHistory(this.#deps.history.dir, null).entries : [];
    return { now: this.#clock.now(), usage: usageFromHistory(entries), events: this.#rateLimitLog.readRateLimitEvents() };
  }

  /** Rate-limit events (optionally since a date) for the statistics page. */
  rateLimitEvents(since?: Date): RateLimitRecord[] {
    return this.#rateLimitLog.readRateLimitEvents(since);
  }

  /** Builds the brain index at startup; does nothing without `brain.enabled`. */
  async buildBrainIndex(): Promise<void> {
    const brain = this.#deps.workflow.current.config.brain;
    if (brain.enabled) await this.#brainIndex.rebuild(brain.path);
  }

  /** Vitals for GET /api/v1/brain/vitals; null without `brain.enabled`. */
  async brainVitals(): Promise<BrainVitals | null> {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return null;
    const index = await this.#brainIndex.current(brain.path);
    const now = this.#clock.now();
    const today = this.#brainAccess.todayCounts(now);
    const counts = vitalsCounts(index);
    const [lastCommit, commitCount] = await Promise.all([lastVaultCommit(brain.path), vaultCommitCount(brain.path)]);
    return {
      ...counts,
      ...vitalsDerived(counts),
      path: brain.path,
      obsidian_url: brain.obsidianUrl === '' ? null : brain.obsidianUrl,
      folders: foldersOf(index),
      writes_today: today.writes,
      reads_today: { total: today.reads, by_folder: today.by_folder },
      clashes: { week: this.#brainAccess.weekClashes(now) },
      commits: { total: commitCount ?? 0 },
      clash_window_min: Math.round(brain.clashWindowMs / 60_000),
      last_commit: lastCommit,
    };
  }

  /**
   * The review lessons of the vault for the category statistics of GET /api/v1/history/analytics: one entry per lesson
   * and `review/<category>` tag, since its `created` date (else `updated`); empty without `brain.enabled` or when the
   * vault cannot be read.
   */
  async reviewLessons(): Promise<ReviewLessonRef[]> {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return [];
    try {
      const index = await this.#brainIndex.current(brain.path);
      const refs: ReviewLessonRef[] = [];
      for (const [notePath, note] of index.notes) {
        if (note.type !== 'lesson' || (note.status !== 'approved' && note.status !== 'candidate')) continue;
        const since = note.created ?? note.updated;
        if (since === null || Number.isNaN(Date.parse(since))) continue;
        for (const tag of note.tags ?? []) {
          if (!tag.startsWith(CATEGORY_TAG_PREFIX) || tag.length === CATEGORY_TAG_PREFIX.length) continue;
          refs.push({ repo: note.repo, category: tag.slice(CATEGORY_TAG_PREFIX.length), path: notePath, since: new Date(Date.parse(since)).toISOString() });
        }
      }
      return refs.sort((a, b) => a.path.localeCompare(b.path) || a.category.localeCompare(b.category));
    } catch (error) {
      this.#deps.logger.warn('review lessons for the analytics unavailable', { error: errorMessage(error) });
      return [];
    }
  }

  /** Candidate notes for GET /api/v1/brain/candidates; null without `brain.enabled`. */
  async brainCandidates(): Promise<BrainCandidate[] | null> {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return null;
    return candidatesOf(await this.#brainIndex.current(brain.path));
  }

  /** The graph around a note for GET /api/v1/brain/graph; null without `brain.enabled`. */
  async brainGraph(root: string, depth: number): Promise<{ ok: true; graph: BrainGraph } | { ok: false; reason: 'root_not_found' } | null> {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return null;
    const graph = graphAround(await this.#brainIndex.current(brain.path), root, depth);
    return graph === null ? { ok: false, reason: 'root_not_found' } : { ok: true, graph };
  }

  /** Reads the brain access log (clashes of the last 7 days, daily counts); called by `start()`. */
  loadBrainAccess(): void {
    this.#brainAccess.load(this.#clock.now());
  }

  /** One page of the access log for GET /api/v1/brain/access; null without `brain.enabled`. */
  brainAccess(query: BrainAccessQuery): BrainAccessPage | null {
    if (!this.#deps.workflow.current.config.brain.enabled) return null;
    return this.#brainAccess.readAccess(query);
  }

  /** Clashes with their versions for GET /api/v1/brain/clashes; null without `brain.enabled`. */
  async brainClashes(status: 'open' | 'resolved' | null): Promise<BrainClashView[] | null> {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return null;
    return listClashes(this.#brainAccess, brain.path, status);
  }

  /** Marks a clash resolved (POST /api/v1/brain/clashes/<id>/resolve); null without `brain.enabled`. */
  brainResolveClash(id: string): { ok: true } | { ok: false; reason: 'not_found' | 'already_resolved' } | null {
    if (!this.#deps.workflow.current.config.brain.enabled) return null;
    const clash = this.#brainAccess.clash(id);
    if (clash === null) return { ok: false, reason: 'not_found' };
    if (clash.status === 'resolved' || !this.#brainAccess.markResolved(id, this.#clock.now())) return { ok: false, reason: 'already_resolved' };
    return { ok: true };
  }

  #promoteOptions(): PromoteOptions | null {
    const brain = this.#deps.workflow.current.config.brain;
    if (!brain.enabled) return null;
    return {
      vault: brain.path,
      git: createVaultGit(brain.path, this.#logger, { onCommit: (sha, paths) => this.#onVaultCommit(brain.path, sha, paths) }),
      index: () => this.#brainIndex.current(brain.path),
      logger: this.#logger,
      now: () => this.#clock.now(),
    };
  }

  /** Approves a candidate note (POST /api/v1/brain/candidates/<path>/approve); null without `brain.enabled`. */
  async brainApprove(notePath: string): Promise<PromoteResult | null> {
    const options = this.#promoteOptions();
    return options === null ? null : approveCandidate(options, notePath);
  }

  /** Rejects a candidate note (POST …/reject); null without `brain.enabled`. */
  async brainReject(notePath: string): Promise<PromoteResult | null> {
    const options = this.#promoteOptions();
    return options === null ? null : rejectCandidate(options, notePath);
  }

  /** Reverts the last approve (at the new path) or reject of the note (POST …/revert); null without `brain.enabled`. */
  async brainRevert(notePath: string): Promise<PromoteResult | null> {
    const options = this.#promoteOptions();
    return options === null ? null : revertDecision(options, notePath);
  }

  /** Windows whose limit is forecast to be hit before the reset, for the dashboard alerts (E2-4a). */
  budgetAlerts(): BudgetAlert[] {
    return budgetAlerts(this.budget());
  }

  /** The duration forecast model of the repository logs; read again only when a line was written (or workflow/day changed). */
  #durationModelFor(workflow: EffectiveWorkflow, now: Date): DurationModel {
    const history = this.#deps.history ?? null;
    const key = `${history?.revision ?? 'none'}|${workflow.version}|${now.toISOString().slice(0, 10)}`;
    if (this.#durationModel?.key === key) return this.#durationModel.model;
    const read = this.#deps.readHistoryEntries ?? ((dir: string) => readHistory(dir, null).entries);
    const entries = history === null ? [] : read(history.dir);
    const config = workflow.config;
    const model = buildDurationModel(entries, { now, activeStates: config.tracker.activeStates, blockedStates: this.#blockedStates(config) });
    this.#durationModel = { key, model };
    return model;
  }

  /** Per-issue times and the total of the duration forecast for the running sessions and the dispatch plan. */
  #durationForecast(workflow: EffectiveWorkflow, plan: readonly PlanItem[]): DurationForecast {
    const now = this.#clock.now();
    const config = workflow.config;
    const byId = new Map((this.#board?.candidates ?? []).map((issue) => [issue.id, issue]));
    const issues = durationOpenIssues({
      running: [...this.#running.values()].map((entry) => ({ identifier: entry.identifier, state: entry.issue.state, labels: entry.issue.labels, forced: entry.forced })),
      plan,
      issueOf: (item) => {
        const board = byId.get(item.issueId);
        if (board !== undefined) return { labels: board.labels, blocked_by: board.blocked_by };
        const meta = this.#records.get(item.issueId)?.meta;
        return meta ? { labels: meta.labels, blocked_by: meta.blockedBy } : null;
      },
      terminalStates: config.tracker.terminalStates,
    });
    return forecastDurations(this.#durationModelFor(workflow, now), {
      now,
      slots: effectiveAgentLimits(config, this.#limitOverride).maxConcurrentAgents,
      issues,
    });
  }

  /** `duration_forecast` of GET /api/v1/<identifier>: null when the issue is not open (not running and not in the plan). */
  #issueDurationJson(identifier: string) {
    const workflow = this.#deps.workflow.current;
    let adapter: TrackerAdapter | null = null;
    try {
      adapter = this.#adapterFor(workflow);
    } catch {
      // As in snapshot(): the plan then ignores sub-issues.
    }
    const forecast = this.#durationForecast(workflow, this.#plan(workflow.config, adapter));
    return issueForecastJson(forecast.issues.get(identifier), this.#clock.now());
  }

  /** Runtime snapshot for GET /api/v1/state (spec 13.3). */
  snapshot() {
    const now = this.#clock.monotonicMs();
    const workflow = this.#deps.workflow.current;
    const config = workflow.config;
    const configuredRepositories = this.#configuredRepositories(config);
    const repositories = repositoryBaseNames(configuredRepositories, this.#repositoryOverrides);
    let activeSeconds = 0;
    for (const entry of this.#running.values()) activeSeconds += (now - entry.startedAtMs) / 1000;
    const gate = this.#dispatchGate();
    let adapter: TrackerAdapter | null = null;
    try {
      adapter = this.#adapterFor(workflow);
    } catch {
      // Reported by the tick's validation; the plan then ignores sub-issues.
    }
    const plan = this.#plan(config, adapter);
    const durations = this.#durationForecast(workflow, plan);
    const { issues, queue, blocked } = this.#issueRows(workflow, now, plan, durations);
    return {
      generated_at: this.#clock.now().toISOString(),
      counts: {
        running: this.#running.size,
        /** Running sessions started with Start now: `running` may exceed the limit by this many. */
        forced: this.#forcedCount(),
        retrying: this.#retries.size,
        paused: this.#pausedEntries().length,
        claimed: this.#claimed.size,
        queued: queue.filter((item) => item.kind === 'new' && item.status === 'next').length,
        blocked: blocked.length,
      },
      issues,
      queue,
      blocked,
      /** Duration forecast of everything open (docs/usage.md#duration-forecast-dauer-prognose); not the budget forecast. */
      duration_forecast: totalForecastJson(durations.total),
      board_fetched_at: this.#board?.fetchedAt.toISOString() ?? null,
      tracker: { board: this.boardLink() },
      pipeline_config: {
        board_columns: this.#statusOptionsCache?.version === workflow.version ? this.#statusOptionsCache.options : null,
        roles:
          config.roles === null
            ? null
            : config.roles.map((role) => ({ name: role.name, states: role.states, read_only: role.readOnly, commands: role.commands })),
        blocked_states: this.#blockedStates(config),
      },
      running: [...this.#running.values()].map((entry) => this.#runningRow(entry, now)),
      retrying: [...this.#retries.values()].sort((a, b) => a.dueAtMs - b.dueAtMs).map((retry) => this.#retryRow(retry, now)),
      paused: this.#pausedEntries().map((paused) => this.#pausedRow(paused)),
      // Operator holds first (no end), then limit holds soonest first; a model can have both.
      model_holds: [
        ...[...this.#operatorHolds.values()].map((hold) => this.#operatorHoldJson(hold)),
        ...[...this.#modelHolds.values()]
          .filter((hold) => this.#activeLimitHold(hold.model) === hold)
          .sort((a, b) => a.until.getTime() - b.until.getTime())
          .map((hold) => this.#modelHoldJson(hold)),
      ],
      model_controls: this.#modelControls(plan),
      limits: limitsJson(config, this.#limitOverride, this.#runningByRole()),
      repository_order: this.#repositoriesJson(configuredRepositories, openIssueCounts([...issues, ...blocked])),
      agent_totals: {
        input_tokens: this.#totals.inputTokens,
        output_tokens: this.#totals.outputTokens,
        total_tokens: this.#totals.totalTokens,
        seconds_running: Math.round((this.#totals.endedSeconds + activeSeconds) * 10) / 10,
        cost_usd: Math.round(this.#totals.costUsd * 10_000) / 10_000,
        claude_estimate_usd: Math.round(this.#totals.claudeEstimateUsd * 10_000) / 10_000,
      },
      rate_limits: Object.fromEntries(this.#rateLimits),
      health: {
        stopping: this.#stopping,
        symphony_version: SYMPHONY_VERSION,
        workflow_path: this.#deps.workflow.path,
        workflow_version: workflow.version,
        workflow_loaded_at: workflow.loadedAt.toISOString(),
        workflow_error: this.#deps.workflow.lastError
          ? { code: this.#deps.workflow.lastError.code, message: this.#deps.workflow.lastError.message }
          : null,
        dispatch_errors: this.#dispatchErrors,
        dispatch_gate:
          gate === null
            ? null
            : { reason: 'session_limit' as const, window: gate.window, until: gate.until.toISOString(), issue_identifier: gate.issueIdentifier },
        last_tick_at: this.#lastTickAt?.toISOString() ?? null,
        /** The Blocked watchdog's heartbeat (docs/watchdog.md); null when it is not set up (`watchdog.state_dir`) or never ran. */
        watchdog: readWatchdogStatus(config.watchdog.stateDir, this.#clock.now()),
        last_tracker_error: this.#lastTrackerError
          ? { at: this.#lastTrackerError.at.toISOString(), message: this.#lastTrackerError.message }
          : null,
        tracker_kind: config.tracker.kind,
        /** Remaining tracker API budget from its last response (GitHub: the rate-limit headers); null while unknown. */
        tracker_api: adapter?.apiBudget?.() ?? null,
        /** Effective repositories (owner/name, base order: `.env`, then added on the dashboard); null = every repository on the board. */
        repositories: repositories.length > 0 ? repositories : null,
        active_states: config.tracker.activeStates,
        terminal_states: config.tracker.terminalStates,
        poll_interval_ms: this.#pollIntervalMs,
        max_concurrent_agents: effectiveAgentLimits(config, this.#limitOverride).maxConcurrentAgents,
        max_turns: config.agent.maxTurns,
        max_continuations: config.agent.maxContinuations,
        max_session_limit_retries: config.agent.maxSessionLimitRetries,
        cleanup_terminal: config.workspace.cleanupTerminal,
        completed_count: this.#completed.size,
        pricing_file: this.#deps.pricing?.path ?? null,
        pricing_error: this.#deps.pricing?.lastError ?? null,
        history_dir: this.#deps.history?.dir ?? null,
        // The shell fetches the brain data of the alerts bell only when the brain is on.
        brain_enabled: config.brain.enabled === true,
      },
    };
  }

  /**
   * Debug details for GET /api/v1/<issue_identifier>: the live claim, else the archived details of a finished
   * claim (`status` = `finished`); null when the issue is unknown.
   */
  issueDetail(key: string) {
    const now = this.#clock.monotonicMs();
    const matches = (id: string, identifier: string) => id === key || identifier === key;
    const entry = [...this.#running.values()].find((e) => matches(e.issueId, e.identifier));
    const retry = [...this.#retries.values()].find((r) => matches(r.issueId, r.identifier));
    const paused = [...this.#paused.values()].find((p) => matches(p.issueId, p.identifier));
    let issueId = entry?.issueId ?? retry?.issueId ?? paused?.issueId;
    if (issueId === undefined) {
      for (const [id, record] of this.#records) if (matches(id, record.identifier)) issueId = id;
    }
    if (issueId === undefined) {
      const archived = this.#archive.get(key);
      return archived === null ? null : this.#archivedDetail(archived);
    }
    const record = this.#records.get(issueId);
    const identifier = entry?.identifier ?? retry?.identifier ?? record?.identifier ?? key;
    const pricing = this.#deps.pricing?.current();
    const meta = entry !== undefined ? issueMeta(entry.issue, this.#deps.workflow.current.config.pipeline.criteriaHeadings) : (record?.meta ?? null);
    const state = entry?.issue.state ?? paused?.state ?? meta?.state ?? record?.sessions.at(-1)?.state ?? '';
    return {
      issue_identifier: identifier,
      issue_id: issueId,
      issue_url: entry?.issue.url ?? retry?.url ?? record?.url ?? null,
      title: entry?.issue.title ?? record?.title ?? null,
      repo: entry?.repo ?? record?.repo ?? null,
      status:
        entry !== undefined ? (entry.stop !== null ? 'stopping' : 'running') : retry !== undefined ? 'retrying' : paused !== undefined ? 'paused' : 'claimed',
      role: entry?.role ?? null,
      issue: metaJson(meta, this.#missingLabels.get(issueId)),
      ...this.#roundsOf(meta?.labels ?? [], record?.results ?? []),
      pull_request: this.#pullRequestOf(identifier),
      pipeline: this.#pipelineFor({ state, description: meta?.description ?? null, labels: meta?.labels }, issueId, this.#deps.workflow.current),
      results: resultRows(record?.results ?? []),
      criteria: criterionRows(meta?.criteria ?? [], record?.results ?? []),
      workspace: { path: entry?.workspacePath ?? record?.workspacePath ?? null },
      attempts: {
        runs: record?.runs ?? 0,
        continuations: record?.continuations ?? 0,
        restart_count: Math.max((record?.runs ?? 1) - 1, 0),
        current_retry_attempt: retry?.attempt ?? entry?.attempt ?? null,
      },
      run_trace: entry !== undefined ? traceJson(traceOf(entry)) : traceJson(record?.lastRun ?? null),
      running: entry === undefined ? null : this.#runningRow(entry, now),
      retry: retry === undefined ? null : this.#retryRow(retry, now),
      paused: paused === undefined ? null : this.#pausedRow(paused),
      logs: { session_transcripts_dir: this.#deps.logDir === null ? null : path.join(this.#deps.logDir, 'sessions') },
      // Per-model usage of the running session, priced like cost_usd (model-costs.yml).
      usage_by_model:
        entry === undefined
          ? null
          : Object.fromEntries(
              Object.entries(entry.modelUsage).map(([model, usage]) => [
                model,
                {
                  input_tokens: usage.inputTokens,
                  output_tokens: usage.outputTokens,
                  cache_read_tokens: usage.cacheReadTokens,
                  cache_write_tokens: usage.cacheWriteTokens,
                  total_tokens: totalTokens(usage),
                  cost_usd: pricing === undefined ? null : Math.round(estimateCost(pricing, { [model]: usage }) * 10_000) / 10_000,
                },
              ]),
            ),
      sessions: (record?.sessions ?? []).map((session) => this.#sessionJson(session)),
      timeline_seq: (record?.nextSeq ?? 1) - 1,
      recent_events: recentEvents(record?.timeline ?? []),
      last_error: record?.lastError ?? null,
      last_check: checkJson(record?.lastCheck ?? null),
      gate: gateJson(record?.gate ?? null, Date.now()),
      tracked: { completed_before: this.#completed.has(issueId) },
      /** Agent slots now, for the Start now confirmation: `running` includes the `forced` sessions. */
      slots: this.#slotsJson(),
      /** Duration forecast of the issue (docs/usage.md#duration-forecast-dauer-prognose); null when it is not open. */
      duration_forecast: this.#issueDurationJson(identifier),
      archived: null as { archived_at: string; released: boolean } | null,
    };
  }

  /** issueDetail for a finished claim served from the archive: the same shape, without live parts. */
  #archivedDetail(archived: ArchivedIssue) {
    const lastSession = archived.sessions.at(-1);
    return {
      issue_identifier: archived.issue_identifier,
      issue_id: archived.issue_id,
      issue_url: archived.issue_url,
      title: archived.title,
      repo: archived.repo,
      status: 'finished',
      role: lastSession?.role ?? null,
      // The archive holds the board fields of its release; the hint of the `Labels:` line is the current one.
      issue: archived.issue_meta == null ? null : ({ ...archived.issue_meta, missing_labels: this.#missingLabels.get(archived.issue_id) ?? [] } as typeof archived.issue_meta),
      profile: archived.profile ?? null,
      rounds: archived.rounds ?? null,
      pull_request: this.#pullRequestOf(archived.issue_identifier),
      pipeline: archived.pipeline ?? [],
      results: archived.results,
      criteria: archived.criteria ?? [],
      workspace: { path: archived.workspace_path },
      attempts: {
        runs: archived.runs,
        continuations: archived.continuations,
        restart_count: Math.max(archived.runs - 1, 0),
        current_retry_attempt: null,
      },
      run_trace: archived.run_trace,
      running: null,
      retry: null,
      paused: null,
      logs: { session_transcripts_dir: this.#deps.logDir === null ? null : path.join(this.#deps.logDir, 'sessions') },
      usage_by_model: null,
      sessions: archived.sessions,
      timeline_seq: archived.next_seq - 1,
      recent_events: recentEvents(archived.timeline),
      last_error: archived.last_error,
      last_check: archived.last_check,
      gate: null,
      tracked: { completed_before: archived.completed_before },
      slots: this.#slotsJson(),
      // A finished claim whose issue is open again (queued anew) still gets its forecast.
      duration_forecast: this.#issueDurationJson(archived.issue_identifier),
      archived: { archived_at: archived.archived_at, released: archived.released },
    };
  }

  /** Timeline and sessions of a claimed issue, else of an archived one; null when the issue is unknown. */
  #findTrace(key: string): { identifier: string; timeline: TimelineEvent[]; nextSeq: number; sessions: Array<{ run: string; transcript: string | null }> } | null {
    const found = this.#findRecord(key);
    if (found !== null) return { identifier: found.record.identifier, timeline: found.record.timeline, nextSeq: found.record.nextSeq, sessions: found.record.sessions };
    const archived = this.#archive.get(key);
    if (archived === null) return null;
    return { identifier: archived.issue_identifier, timeline: archived.timeline, nextSeq: archived.next_seq, sessions: archived.sessions };
  }

  /** Timeline entries after `after` (a `seq`) for GET /api/v1/<identifier>/timeline; null when the issue is unknown. */
  issueTimeline(key: string, after = 0) {
    const trace = this.#findTrace(key);
    if (trace === null) return null;
    const events = trace.timeline.filter((event) => event.seq > after);
    return {
      issue_identifier: trace.identifier,
      latest_seq: trace.nextSeq - 1,
      // Older entries than the first one here were dropped (TIMELINE_EVENTS).
      first_seq: trace.timeline[0]?.seq ?? trace.nextSeq,
      events,
    };
  }

  /** Tool calls of the last `minutes` minutes for GET /api/v1/activity: claimed issues first, then in-memory archives. */
  activity(minutes: number) {
    const now = this.#clock.now().getTime();
    const sinceMs = now - minutes * 60_000;
    const sources: ActivitySource[] = [...this.#records.values()].map((r) => ({ identifier: r.identifier, timeline: r.timeline, sessions: r.sessions }));
    for (const a of this.#archive.recent()) {
      if (Date.parse(a.archived_at) >= sinceMs) sources.push({ identifier: a.issue_identifier, timeline: a.timeline, sessions: a.sessions });
    }
    return {
      generated_at: new Date(now).toISOString(),
      minutes,
      since: new Date(sinceMs).toISOString(),
      events: collectActivity(sources, sinceMs, now),
    };
  }

  /** Team view for GET /api/v1/<identifier>/team; null when the issue is unknown. */
  issueTeam(key: string): TeamView | null {
    const detail = this.issueDetail(key);
    if (detail === null) return null;
    const config = this.#deps.workflow.current.config;
    return buildTeamView({
      pipeline: detail.pipeline,
      results: detail.results,
      issueState: typeof detail.issue?.state === 'string' ? detail.issue.state : (detail.running?.state ?? null),
      running: detail.running,
      runSubagents: new Map(detail.sessions.map((session) => [session.run, (session.subagents ?? []) as TeamSubagent[]])),
      timeline: this.#findTrace(key)?.timeline ?? [],
      now: this.#clock.now().getTime(),
      roles: config.roles?.map((role) => ({ name: role.name, result: role.result, maxTurns: role.maxTurns })) ?? null,
      maxTurns: config.agent.maxTurns,
      compactThreshold: config.budget.compactThreshold,
      compactWindow: effectiveCompactWindow(config.claude),
      compactWindows: Object.fromEntries((config.roles ?? []).map((r) => [r.name, effectiveCompactWindow(config.claude, r.claude)])),
    });
  }

  /** The transcript file of a session (the latest when `run` is null), or null. */
  issueTranscriptFile(key: string, run: string | null): string | null {
    const trace = this.#findTrace(key);
    if (trace === null) return null;
    const session = run === null ? trace.sessions.at(-1) : trace.sessions.find((candidate) => candidate.run === run);
    return session?.transcript ?? null;
  }

  /**
   * Normalized transcript lines of a session from byte `from` on (GET /api/v1/<identifier>/transcript); null when
   * the issue is unknown. Model calls are priced with model-costs.yml.
   */
  issueTranscript(key: string, run: string | null, from = 0): ({ run: string | null; available: boolean; reason: string | null } & Partial<TranscriptChunk>) | null {
    const trace = this.#findTrace(key);
    if (trace === null) return null;
    const session = run === null ? trace.sessions.at(-1) : trace.sessions.find((candidate) => candidate.run === run);
    if (session === undefined) return { run, available: false, reason: 'unknown session' };
    if (session.transcript === null) {
      return { run: session.run, available: false, reason: this.#deps.logDir === null ? 'session transcripts are disabled (no log directory)' : 'no transcript yet' };
    }
    const chunk = readTranscript(session.transcript, from, { pricing: this.#deps.pricing?.current() ?? null });
    if (chunk === null) return { run: session.run, available: false, reason: 'transcript file not found' };
    return { run: session.run, available: true, reason: null, ...chunk };
  }
}
