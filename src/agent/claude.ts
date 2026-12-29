import { randomUUID, type UUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createSdkMcpServer,
  query as sdkQuery,
  tool,
  type CanUseTool,
  type HookCallback,
  type ModelUsage,
  type Options,
  type Query,
  type SandboxSettings,
  type SDKAssistantMessage,
  type SDKMessage,
  type SDKRateLimitInfo,
  type SDKResultMessage,
  type SDKSystemMessage,
  type SDKTaskNotificationMessage,
  type SDKTaskProgressMessage,
  type SDKTaskStartedMessage,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { addUsage, emptyUsage, type ModelTokenUsage } from '../costs/pricing.ts';
import type { AgentToolSpec, Issue, ToolResult } from '../tracker/types.ts';
import { AsyncQueue, settledWithin, sleep, withTimeout } from '../util/async.ts';
import { SymphonyError, errorMessage } from '../util/errors.ts';
import { numericEntries, oneLine, tail, truncate } from '../util/text.ts';

/** Start of the plain-text `tool_result` of a foreground subagent that an API error or the usage limit killed. */
const API_ERROR_PREFIX = 'Agent terminated early due to an API error';

/** The text of a `tool_result` content: a string or an array of text blocks. */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => (part !== null && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : '')).join('\n').trim();
}
import { isWholeLimitMessage, limitScopeOf, parseLimitMessage } from './rate-limit.ts';
import { describeProcesses, SESSION_MARKER } from './processes.ts';
import { killSession, processGroupSpawner, trackSession } from './spawn.ts';
import { contextWindowSuffix, explorerModelFor } from './model-name.ts';
import type {
  AgentEvent,
  AgentRunner,
  ContextSnapshot,
  AgentSession,
  SessionLimitInfo,
  StartSessionParams,
  SubagentRun,
  TokenUsage,
  TurnResult,
} from './types.ts';

export type QueryFn = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

/** MCP server name for provider-native tools; the agent sees them as mcp__tracker__<name>. */
export const TRACKER_SERVER = 'tracker';
export const BRAIN_SERVER = 'brain';
const ASK_USER_TOOL = 'AskUserQuestion';
const STOP_GRACE_MS = 10_000;
const STDERR_TAIL = 4_000;
const CLIENT_APP = 'symphony/0.1.0';
/**
 * Session defaults, overridable through claude.env. Subagents and commands run in the foreground: when a turn ends,
 * Symphony decides what happens next and may end the session, so a background task never reports back. Subagent
 * nesting is capped at one level, so a subagent has no Agent tool. The built-in agents (claude, Explore, general-purpose,
 * Plan, statusline-setup) are off, so every Agent call names a `subagent_type`. A Bash call gets 10 minutes by default (20 at most,
 * finite so a hanging command still ends) instead of Claude Code's 2: a long test or analysis run does not fit into 2 minutes.
 */
const SESSION_ENV_DEFAULTS = { CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_FORK_SUBAGENT: '0', BASH_DEFAULT_TIMEOUT_MS: '600000', BASH_MAX_TIMEOUT_MS: '1200000' };
/**
 * Fork subagents inherit the whole context and the role tools and bypass the Agent(<plugin>:<name>) denies; SDK 0.3.302
 * and later turn them on by default (CLAUDE_CODE_FORK_SUBAGENT in the defaults above). claude.env can set it to `1`.
 */
const FORK_AGENT_TOOL = 'Agent(fork)';
const MCP_STATUS_POLL_MS = 500;
/**
 * Deny rules for a read-only session. Tool names as in the Agent SDK's permission rule validator
 * (`filePatternTools` in @anthropic-ai/claude-agent-sdk sdk.mjs; inputs FileEditInput, FileWriteInput and
 * NotebookEditInput in sdk-tools.d.ts). Deny rules beat allow rules, so these override claude.allowed_tools.
 */
const READ_ONLY_DENY = ['Edit', 'Write', 'NotebookEdit', 'Bash(git commit:*)', 'Bash(git push:*)'];

/** The tool that starts a subagent; older Claude Code versions call it `Task`. */
const AGENT_TOOLS = ['Agent', 'Task'];
/** The plugin explorer, whose model the Agent hook pins below the parent (the front matter is no hard pin). */
const EXPLORER_AGENT = 'symphony:explorer';

/** Plugin prefix of the toolbox agents; only these get the issue context. */
const SYMPHONY_AGENT_PREFIX = 'symphony:';

/** Upper bound (characters) of the context injected into one subagent. */
export const SUBAGENT_CONTEXT_MAX = 4_000;

const RULE_FILES = ['CLAUDE.md', 'AGENTS.md', '.ai/rules/index.md'];

/** Absolute paths of the repository rule files that exist in the workspace. */
function repositoryRules(cwd: string): string[] {
  return RULE_FILES.map((file) => path.join(cwd, file)).filter((file) => fs.existsSync(file));
}

export interface SubagentContextInput {
  identifier: string;
  title: string;
  cwd: string;
  readOnly: boolean;
  role: string | null;
  acceptanceCriteria: string[];
  rules: string[];
}

/** The text a `symphony:*` subagent gets at start, at most SUBAGENT_CONTEXT_MAX characters; acceptance criteria are cut first. */
export function subagentContext(input: SubagentContextInput): string {
  const head = [
    '# Symphony issue context',
    `You run as a subagent in a Symphony session on ${input.identifier}: ${truncate(oneLine(input.title), 200)}.`,
    ...(input.role === null ? [] : [`Role of the session: ${input.role}.${input.readOnly ? ' Read-only: do not edit files, commit or push.' : ' The session may change the workspace.'}`]),
    `Workspace (absolute path): ${input.cwd}. Work only inside it.`,
    input.rules.length > 0 ? `Repository rules: ${input.rules.join(', ')}.` : 'No CLAUDE.md, AGENTS.md or .ai/rules/index.md at the workspace root.',
  ];
  const last = 'Answer with `file:line` for every claim about the code.';
  const lines = [...head];
  if (input.acceptanceCriteria.length > 0) {
    lines.push('Acceptance criteria of the issue:');
    const size = () => lines.join('\n').length + last.length + 1;
    let used = 0;
    for (const criterion of input.acceptanceCriteria) {
      const line = `- ${truncate(oneLine(criterion), 400)}`;
      // Keep room for the "more" line that may follow.
      if (size() + line.length + 1 + 40 > SUBAGENT_CONTEXT_MAX) break;
      lines.push(line);
      used += 1;
    }
    if (used < input.acceptanceCriteria.length) lines.push(`- … ${input.acceptanceCriteria.length - used} more in the issue`);
  }
  lines.push(last);
  const text = lines.join('\n');
  if (text.length <= SUBAGENT_CONTEXT_MAX) return text;
  // Safety net (a very long cwd): cut the middle, keep the closing instruction.
  return `${truncate(text, SUBAGENT_CONTEXT_MAX - last.length - 1)}\n${last}`;
}

/** `subagent_type` of an Agent tool call; Claude Code's default when unset is `general-purpose`; kept as the fallback for old logs. */
/** A message from inside a subagent: it names its subagent (`agent_id`) or the Agent tool call that started it. */
function isSubagentMessage(message: SDKAssistantMessage): boolean {
  return message.parent_tool_use_id != null || (typeof message.agent_id === 'string' && message.agent_id !== '');
}

function subagentOf(input: unknown): string {
  const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>).subagent_type : undefined;
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : 'general-purpose';
}

/** The `description` of an Agent tool call, else the start of its `prompt`, on one line. */
function subagentDescriptionOf(input: unknown): string {
  const record = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const text = [record.description, record.prompt].find((value) => typeof value === 'string' && value.trim() !== '');
  return typeof text === 'string' ? truncate(oneLine(text), 200) : '';
}

const NO_HUMAN_ANSWER =
  'Nobody can answer questions in this unattended run. Decide on your own using the issue, the repository and ' +
  'your best judgment. If a decision truly needs a human, explain it in a comment on the issue and move the issue ' +
  'to a status that asks for human attention.';

/** Runs each issue in a Claude Code session through the Claude Agent SDK. */
export class ClaudeAgentRunner implements AgentRunner {
  #query: QueryFn;

  constructor(options: { query?: QueryFn } = {}) {
    this.#query = options.query ?? sdkQuery;
  }

  async startSession(params: StartSessionParams): Promise<AgentSession> {
    const session = new ClaudeSession(params, this.#query);
    await session.start();
    return session;
  }
}

interface PendingTurn {
  turnId: string;
  resolve: (result: TurnResult) => void;
  timer: NodeJS.Timeout | null;
}

export function usageFromModelUsage(modelUsage: Record<string, ModelUsage> | undefined): TokenUsage {
  return sessionTokens(modelUsageBreakdown(modelUsage));
}

/** Session totals as the dashboard counts them: input includes cache reads and writes. */
export function sessionTokens(modelUsage: Record<string, ModelTokenUsage>): TokenUsage {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const usage of Object.values(modelUsage)) {
    inputTokens += usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
    outputTokens += usage.outputTokens;
  }
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

/** Per-model session totals from a result message, with uncached input and cache traffic apart. */
export function modelUsageBreakdown(modelUsage: Record<string, ModelUsage> | undefined): Record<string, ModelTokenUsage> {
  const breakdown: Record<string, ModelTokenUsage> = {};
  for (const [model, usage] of Object.entries(modelUsage ?? {})) {
    breakdown[model] = {
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      cacheReadTokens: usage.cacheReadInputTokens ?? 0,
      cacheWriteTokens: usage.cacheCreationInputTokens ?? 0,
    };
  }
  return breakdown;
}

function describeResult(result: SDKResultMessage): string {
  if (result.subtype === 'success') return result.is_error ? `turn ended with an error: ${truncate(oneLine(result.result), 500)}` : 'ok';
  const reason: Record<string, string> = {
    error_max_turns: 'Claude Code stopped at its max-turns limit',
    error_max_budget_usd: 'claude.max_budget_usd was exceeded',
    error_during_execution: 'error during execution',
    error_max_structured_output_retries: 'structured output retries exhausted',
  };
  const errors = result.errors.length > 0 ? `: ${truncate(oneLine(result.errors.join('; ')), 500)}` : '';
  return `${reason[result.subtype] ?? result.subtype}${errors}`;
}

/** resetsAt from the SDK is Unix seconds; a value above 1e11 is taken as milliseconds. */
function dateFromResetsAt(value: unknown): Date | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const date = new Date(value > 1e11 ? value : value * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Claude Code's tool that loads a skill; its input names the skill. */
const SKILL_TOOL = 'Skill';

/** The skill a Skill tool call loads (`skill`, or `command` in older Claude Code versions), or null. */
function skillNameOf(input: unknown): string | null {
  const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const name = value.skill ?? value.command;
  return typeof name === 'string' && name.trim() !== '' ? name.trim().replace(/^\//, '') : null;
}

function summarizeToolInput(name: string, input: unknown): string {
  const value = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const primary = value.command ?? value.file_path ?? value.path ?? value.pattern ?? value.url ?? value.description ?? value.skill;
  const text = typeof primary === 'string' ? primary : JSON.stringify(input ?? {});
  return `${name}: ${truncate(oneLine(text), 160)}`;
}

function toCallToolResult(result: ToolResult): { content: Array<{ type: 'text'; text: string }>; isError?: boolean } {
  const payload = result.ok ? result.data : { error: result.error };
  return { content: [{ type: 'text', text: JSON.stringify(payload ?? null, null, 2) }], isError: !result.ok };
}

function symphonyContext(issue: Issue, toolNames: string[], brainNames: string[], sections: string[], extra: string | null): string {
  const lines = [
    '# Symphony',
    `You are running unattended under the Symphony orchestrator, working on ${issue.identifier} in a dedicated ` +
      'workspace: the current working directory. Keep all changes inside it.',
    'No human watches this session or can answer questions while it runs. Make reasonable decisions on your own.',
    'Run subagents and commands in the foreground and use their results in the same turn. When your turn ends, ' +
      'Symphony takes over: nothing you started keeps running and no notification reaches you, so never end a turn to wait for something.',
  ];
  if (toolNames.length > 0) {
    lines.push(`Read and update the issue on the tracker with these tools: ${toolNames.join(', ')}.`);
  }
  if (brainNames.length > 0) {
    lines.push(
      brainNames.some((name) => name.endsWith('brain_write'))
        ? `Search, read and write the knowledge vault (approved notes first; new notes start as candidate) with these tools: ${brainNames.join(', ')}.`
        : `Search and read the knowledge vault (approved notes first; candidate notes are unreviewed) with these tools: ${brainNames.join(', ')}.`,
    );
  }
  for (const section of sections) lines.push('', section);
  if (extra !== null) lines.push('', extra);
  return lines.join('\n');
}

class ClaudeSession implements AgentSession {
  readonly threadId: UUID = randomUUID();
  #params: StartSessionParams;
  #queryFn: QueryFn;
  #input = new AsyncQueue<SDKUserMessage>();
  #abort = new AbortController();
  #query: Query | null = null;
  #reader: Promise<void> | null = null;
  #pid: number | null = null;
  #pending: PendingTurn | null = null;
  /** Evidence of a usage limit for the pending turn only; cleared when a turn starts and settles. */
  #limitEvent: SDKRateLimitInfo | null = null;
  #limitAssistantText: string | null = null;
  #turnNumber = 0;
  #turnId: string | null = null;
  #stderr = '';
  #transcript: fs.WriteStream | null = null;
  #ended = false;
  #endReason: string | null = null;
  #cancelReason: string | null = null;
  #initSeen = false;
  #stopped: Promise<void> | null = null;
  #mcpStatus: Record<string, string> | undefined;
  /** Per-model totals of the last turn result: cumulative for the session, as Claude Code reports them. */
  #resultUsage: Record<string, ModelTokenUsage> = {};
  /** Model calls since the last turn result, by message id (the blocks of one response share the id and usage). */
  #turnCalls = new Map<string, { model: string; usage: ModelTokenUsage }>();
  /** Context fill level as of the latest main-conversation call; null before the first call or compaction. */
  #context: ContextSnapshot | null = null;
  /** Model of the session as Claude Code reports it at init (keeps a "[1m]" suffix the API ids lack). */
  #sessionModel: string | null = null;
  /** The subagents still running, by the id of the tool call that started them, with their model calls by message id. */
  #subagents = new Map<string, { run: SubagentRun; calls: Map<string, ModelTokenUsage> }>();
  /** The subagents that ended, by tool call id: a `task_notification` may arrive after the `tool_result`. */
  #endedSubagents = new Map<string, SubagentRun>();
  /** `agent_id` of a subagent's messages (= `task_id` of its task events) to the tool call id that started it. */
  #subagentIds = new Map<string, string>();
  /** Descriptions of the live background tasks, as the latest `background_tasks_changed` lists them. */
  #backgroundTasks: string[] = [];

  constructor(params: StartSessionParams, queryFn: QueryFn) {
    this.#params = params;
    this.#queryFn = queryFn;
  }

  get pid(): number | null {
    return this.#pid;
  }

  get mcpStatus(): Record<string, string> | undefined {
    return this.#mcpStatus;
  }

  async start(): Promise<void> {
    const { cwd, signal, config } = this.#params;
    if (!path.isAbsolute(cwd) || path.resolve(cwd) !== cwd) {
      throw new SymphonyError('invalid_workspace_cwd', `agent cwd must be an absolute normalized path (got ${cwd})`);
    }
    if (signal.aborted) throw new SymphonyError('turn_cancelled', 'cancelled before the agent started');
    signal.addEventListener('abort', () => this.#cancel(String(signal.reason ?? 'cancelled by the orchestrator')), { once: true });

    this.#openTranscript();
    this.#query = this.#queryFn({ prompt: this.#input, options: this.#options() });
    this.#reader = this.#read(this.#query);

    try {
      await withTimeout(
        this.#query.initializationResult(),
        config.readTimeoutMs,
        () => new SymphonyError('response_timeout', `Claude Code did not finish starting within ${config.readTimeoutMs}ms`),
      );
    } catch (error) {
      const detail = this.#stderr.trim() === '' ? '' : ` (stderr: ${tail(oneLine(this.#stderr), 500)})`;
      const message = `${errorMessage(error)}${detail}`;
      this.#emit('startup_failed', { message });
      await this.stop();
      throw new SymphonyError(error instanceof SymphonyError ? error.code : 'startup_failed', message, { cause: error });
    }
    await this.#settleMcpStatus(this.#query);
    this.#emit('session_started', { message: `Claude Code session ${this.threadId} started`, detail: { cwd } });
  }

  runTurn(prompt: string): Promise<TurnResult> {
    if (this.#pending !== null) return Promise.reject(new Error('a turn is already running on this session'));
    const turnId = String(++this.#turnNumber);
    this.#turnId = turnId;
    this.#clearLimitEvidence();
    if (this.#ended || this.#stopped !== null) {
      return Promise.resolve({ ok: false, turnId, code: 'port_exit', message: this.#endReason ?? 'the agent session has ended' });
    }

    return new Promise<TurnResult>((resolve) => {
      this.#pending = { turnId, resolve, timer: null };
      this.#armTurnTimer();
      this.#emit('turn_started', { message: `turn ${turnId} started` });
      this.#recordPrompt(Number(turnId), prompt);
      try {
        this.#input.push({
          type: 'user',
          message: { role: 'user', content: prompt },
          parent_tool_use_id: null,
          session_id: this.threadId,
          uuid: randomUUID(),
        });
      } catch (error) {
        this.#settle({ ok: false, turnId, code: 'port_exit', message: errorMessage(error) });
      }
    });
  }

  stop(): Promise<void> {
    this.#stopped ??= (async () => {
      if (this.#pending !== null) {
        this.#settle({ ok: false, turnId: this.#pending.turnId, code: 'turn_cancelled', message: 'session stopped' });
      }
      this.#closeSubagents();
      this.#input.close();
      if (this.#reader !== null && !(await settledWithin(this.#reader, STOP_GRACE_MS))) {
        this.#query?.close();
        await settledWithin(this.#reader, STOP_GRACE_MS);
      }
      // Commands the agent left running belong to this session; end them with it.
      const leftovers = killSession(this.threadId, this.#pid);
      if (leftovers.length > 0) {
        this.#params.logger.warn('killed leftover processes of the agent session', { count: leftovers.length, commands: describeProcesses(leftovers) });
      }
      this.#transcript?.end();
      this.#transcript = null;
    })();
    return this.#stopped;
  }

  #options(): Options {
    const { config, issue, tools, env, cwd, extensions, policy } = this.#params;
    const toolNames = tools.map((spec) => `mcp__${TRACKER_SERVER}__${spec.name}`);
    const brainTools = this.#params.brainTools ?? [];
    const brainNames = brainTools.map((spec) => `mcp__${BRAIN_SERVER}__${spec.name}`);
    const extensionServers = Object.entries(extensions?.mcpServers ?? {});
    for (const reserved of [TRACKER_SERVER, BRAIN_SERVER]) {
      if (extensionServers.some(([name]) => name === reserved)) {
        throw new SymphonyError('invalid_session_extensions', `MCP server name "${reserved}" is reserved`);
      }
    }
    const extensionAllowed: string[] = [];
    const extensionDenied: string[] = [];
    for (const [name, server] of extensionServers) {
      const autoApprove = server.autoApprove ?? 'all';
      // A bare server name allows every tool of that server.
      if (autoApprove === 'all') extensionAllowed.push(`mcp__${name}`);
      else extensionAllowed.push(...autoApprove.map((toolName) => `mcp__${name}__${toolName}`));
      extensionDenied.push(...(server.deny ?? []).map((toolName) => `mcp__${name}__${toolName}`));
    }
    const readOnlyDenied = policy?.readOnly === true ? READ_ONLY_DENY : [];
    const deniedAgents = this.#params.deniedAgents ?? [];
    const options: Options = {
      cwd,
      env: { ...env, ...SESSION_ENV_DEFAULTS, ...extensions?.env,
        // claude.env wins; Claude Code applies min(window, model window).
        ...(config.autoCompactWindow !== null ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(config.autoCompactWindow) } : {}),
        // Last, so nothing overrides it: stop() finds the session's processes by this value.
        ...config.env, CLAUDE_AGENT_SDK_CLIENT_APP: CLIENT_APP, [SESSION_MARKER]: this.threadId },
      abortController: this.#abort,
      sessionId: this.threadId,
      title: truncate(`${issue.identifier}: ${issue.title}`, 200),
      permissionMode: config.permissionMode,
      canUseTool: this.#canUseTool,
      allowedTools: [...new Set([...config.allowedTools, ...toolNames, ...brainNames, ...extensionAllowed])],
      disallowedTools: [
        ...new Set([...config.disallowedTools, ASK_USER_TOOL, FORK_AGENT_TOOL, ...extensionDenied, ...readOnlyDenied, ...deniedAgents.map((name) => `Agent(${name})`)]),
      ],
      settingSources: config.settingSources,
      strictMcpConfig: config.strictMcpConfig,
      systemPrompt: {
        type: 'preset',
        preset: 'claude_code',
        append: symphonyContext(issue, toolNames, brainNames, extensions?.contextSections ?? [], config.appendSystemPrompt),
      },
      persistSession: config.persistSession,
      spawnClaudeCodeProcess: processGroupSpawner({
        onSpawn: (pid) => {
          this.#pid = pid;
          trackSession(this.threadId);
        },
        onStderr: (text) => {
          this.#stderr = tail(this.#stderr + text, STDERR_TAIL);
        },
      }),
    };
    if (config.permissionMode === 'bypassPermissions') options.allowDangerouslySkipPermissions = true;
    if (config.model !== null) options.model = config.model;
    if (config.fallbackModel !== null) options.fallbackModel = config.fallbackModel;
    if (config.effort !== null) options.effort = config.effort;
    if (config.maxBudgetUsd !== null) options.maxBudgetUsd = config.maxBudgetUsd;
    if (config.sandbox !== null) options.sandbox = config.sandbox as SandboxSettings;
    if (config.executable !== null) options.pathToClaudeCodeExecutable = config.executable;
    if (config.plugins.length > 0) options.plugins = config.plugins.map((plugin) => ({ type: 'local' as const, path: plugin }));
    if (config.skills !== null) options.skills = config.skills;
    // The deny rules refuse the call, but the denied agents still appear in `init.agents`; the `PreToolUse` hook also refuses a call that names one
    // and pins the explorer's model in every session (docs/agent-claude.md#subagents). `SubagentStart` injects the issue context.
    options.hooks = { SubagentStart: [{ hooks: [this.#injectSubagentContext] }], PreToolUse: [{ matcher: AGENT_TOOLS.join('|'), hooks: [this.#agentPolicy] }] };
    if ((extensions?.additionalDirectories.length ?? 0) > 0) options.additionalDirectories = extensions?.additionalDirectories;
    const mcpServers: NonNullable<Options['mcpServers']> = {};
    for (const [name, server] of Object.entries(extensions?.mcpServers ?? {})) {
      // An MCP server's env is merged over the session's: it must not replace the marker.
      const { [SESSION_MARKER]: _marker, ...serverEnv } = server.env ?? {};
      mcpServers[name] = { type: 'stdio', command: server.command, args: server.args, ...(server.env ? { env: serverEnv } : {}) };
    }
    if (tools.length > 0) mcpServers[TRACKER_SERVER] = this.#sdkServer(TRACKER_SERVER, tools, 'tracker_tool');
    if (brainTools.length > 0) mcpServers[BRAIN_SERVER] = this.#sdkServer(BRAIN_SERVER, brainTools, 'brain_tool');
    if (Object.keys(mcpServers).length > 0) options.mcpServers = mcpServers;
    return options;
  }

  /** In-process MCP server for a set of tool specs; `event` is the agent event reported per call. */
  #sdkServer(name: string, tools: AgentToolSpec[], event: string) {
    const { toolContext, toolTimeoutMs, config } = this.#params;
    // Claude Code bounds a tool call by the server's `timeout`, else MCP_TOOL_TIMEOUT, else ~28 hours
    // (docs/agent-claude.md#timeouts). An explicit MCP_TOOL_TIMEOUT in claude.env wins over Symphony's value.
    const timeout = toolTimeoutMs !== undefined && config.env.MCP_TOOL_TIMEOUT === undefined ? toolTimeoutMs : undefined;
    return createSdkMcpServer({
      name,
      version: '0.1.0',
      alwaysLoad: true,
      ...(timeout !== undefined ? { timeout } : {}),
      tools: tools.map((spec) =>
        tool(spec.name, spec.description, spec.inputSchema, async (args) => {
          const started = Date.now();
          let result: ToolResult;
          try {
            result = await spec.execute(args as Record<string, unknown>, toolContext());
          } catch (error) {
            result = { ok: false, error: { category: 'tool_error', message: errorMessage(error) } };
          }
          this.#emit(event, {
            message: result.ok ? `${spec.name} ok` : `${spec.name} failed: ${truncate(result.error.message, 200)}`,
            detail: { tool: spec.name, ok: result.ok, mutates: spec.mutates, duration_ms: Date.now() - started },
          });
          return toCallToolResult(result);
        }),
      ),
    });
  }

  /** Symphony's appended system prompt does not reach subagents; this tells a `symphony:*` one which issue and workspace it works in. */
  #injectSubagentContext: HookCallback = async (input) => {
    if (input.hook_event_name !== 'SubagentStart' || typeof input.agent_type !== 'string' || !input.agent_type.startsWith(SYMPHONY_AGENT_PREFIX)) return {};
    const { issue, cwd, policy, subagentContext: context } = this.#params;
    const additionalContext = subagentContext({
      identifier: issue.identifier,
      title: issue.title,
      cwd,
      readOnly: policy?.readOnly === true,
      role: context?.role ?? null,
      acceptanceCriteria: context?.acceptanceCriteria ?? [],
      rules: repositoryRules(cwd),
    });
    return { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext } };
  };

  /** Refuses an Agent tool call for a subagent the role or workspace does not allow (`deniedAgents`); pins the explorer's model. */
  #agentPolicy: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !AGENT_TOOLS.includes(input.tool_name)) return {};
    const agent = subagentOf(input.tool_input);
    if ((this.#params.deniedAgents ?? []).includes(agent)) {
      this.#emit('approval_denied', { message: `subagent ${agent} denied by policy`, detail: { tool: input.tool_name, agent } });
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `The subagent ${agent} is not available to this role in this workspace. Do the work yourself or use another subagent.`,
        },
      };
    }
    if (agent !== EXPLORER_AGENT) return {};
    const model = explorerModelFor(this.#sessionModel ?? this.#params.config.model);
    if (model === null) return {};
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...(input.tool_input as Record<string, unknown>), model },
      },
    };
  };

  /** Approval policy (docs/agent-claude.md): questions are auto-answered, the rest follows config. */
  #canUseTool: CanUseTool = async (toolName, input, options) => {
    if (toolName === ASK_USER_TOOL) {
      this.#emit('turn_input_required', { message: 'agent asked for user input; answered that no human is available' });
      return { behavior: 'deny', message: NO_HUMAN_ANSWER };
    }
    const detail = { tool: toolName, reason: options.decisionReason ?? null, blocked_path: options.blockedPath ?? null };
    if (this.#params.config.onPermissionRequest === 'approve') {
      this.#emit('approval_auto_approved', { message: `${toolName} approved by policy`, detail });
      return { behavior: 'allow', updatedInput: input };
    }
    this.#emit('approval_denied', { message: `${toolName} denied by policy`, detail });
    return {
      behavior: 'deny',
      message:
        `The orchestrator's permission policy does not allow ${toolName} here and no human can approve it. ` +
        'Use an approach that does not need approval, or record what you need on the issue.',
    };
  };

  async #read(query: Query): Promise<void> {
    try {
      for await (const message of query) {
        this.#record(message);
        if (this.#pending !== null) this.#armTurnTimer();
        this.#handle(message);
      }
      this.#finish(null);
    } catch (error) {
      this.#finish(error);
    }
  }

  #finish(error: unknown): void {
    this.#ended = true;
    this.#closeSubagents();
    const cancelled = this.#abort.signal.aborted;
    const stderr = this.#stderr.trim() === '' ? '' : ` (stderr: ${tail(oneLine(this.#stderr), 500)})`;
    if (cancelled) this.#endReason = this.#cancelReason ?? 'cancelled';
    else if (error !== null) this.#endReason = `agent stream failed: ${errorMessage(error)}${stderr}`;
    else this.#endReason = `Claude Code exited${stderr}`;

    if (this.#pending !== null) {
      const code = cancelled ? 'turn_cancelled' : error !== null ? 'response_error' : 'port_exit';
      this.#settle({ ok: false, turnId: this.#pending.turnId, code, message: this.#endReason });
    }
    if (!cancelled && this.#stopped === null) this.#emit('agent_exited', { message: this.#endReason });
  }

  #handle(message: SDKMessage): void {
    switch (message.type) {
      case 'system':
        // The list replaces the previous one; ambient tasks (watchers) are not work the agent waits for.
        if (message.subtype === 'background_tasks_changed') {
          this.#backgroundTasks = message.tasks.filter((task) => task.ambient !== true).map((task) => task.description);
        }
        if (message.subtype === 'init') this.#onInit(message);
        else if (message.subtype === 'api_retry') {
          this.#emit('api_retry', {
            message: `API retry ${message.attempt}/${message.max_retries} (${message.error}) in ${message.retry_delay_ms}ms`,
          });
        } else if (message.subtype === 'permission_denied') {
          this.#emit('permission_denied', { message: `${message.tool_name} denied: ${truncate(oneLine(message.message), 200)}` });
        } else if (message.subtype === 'compact_boundary') {
          this.#onCompact(message);
        } else if (
          (message.subtype === 'task_started' || message.subtype === 'task_progress' || message.subtype === 'task_notification') &&
          this.#onTask(message)
        ) {
          // Matched to a subagent by its tool call id: the figures are on the board, not in the timeline.
        } else {
          this.#emit('notification', { message: `system/${message.subtype}` });
        }
        return;
      case 'assistant':
        this.#onAssistant(message);
        return;
      case 'result':
        this.#onResult(message);
        return;
      case 'rate_limit_event':
        if (this.#pending !== null && message.rate_limit_info.status === 'rejected') this.#limitEvent = message.rate_limit_info;
        this.#emit('rate_limit', { message: `rate limit ${message.rate_limit_info.status}`, rateLimits: message.rate_limit_info });
        return;
      case 'auth_status':
        if (message.error !== undefined) this.#emit('agent_error', { message: `authentication: ${message.error}` });
        return;
      case 'user':
        this.#endSubagents(message);
        this.#emit('tool_result', {});
        return;
      default:
        this.#emit('other_message', { message: message.type });
    }
  }

  #onInit(message: SDKSystemMessage): void {
    if (this.#initSeen) return;
    this.#initSeen = true;
    if (typeof message.model === 'string') this.#sessionModel = message.model;
    const requested = this.#params.config.permissionMode;
    if (message.permissionMode !== requested) {
      this.#params.logger.warn('Claude Code is not using the requested permission mode', {
        requested,
        actual: message.permissionMode,
        model: message.model,
        // A model without auto mode (Haiku) silently runs in "default", where unattended runs deny every prompt.
        ...(requested === 'auto' ? { hint: 'the model may not support auto mode; set claude.by_model.<model>.permission_mode' } : {}),
      });
    }
    const tracker = message.mcp_servers.find((server) => server.name === TRACKER_SERVER);
    if (this.#params.tools.length > 0 && tracker?.status !== 'connected') {
      this.#params.logger.warn('tracker tools are not connected in the agent session', { status: tracker?.status ?? 'missing' });
    }
    const brain = message.mcp_servers.find((server) => server.name === BRAIN_SERVER);
    if ((this.#params.brainTools?.length ?? 0) > 0 && brain?.status !== 'connected') {
      this.#params.logger.warn('brain tools are not connected in the agent session', { status: brain?.status ?? 'missing' });
    }
    for (const failure of message.plugin_errors ?? []) {
      this.#params.logger.warn('a Claude Code plugin did not load', { plugin: failure.plugin, type: failure.type, error: failure.message });
    }
    this.#emit('session_configured', {
      message: `model ${message.model}, permission mode ${message.permissionMode}`,
      detail: {
        model: message.model,
        permission_mode: message.permissionMode,
        claude_code_version: message.claude_code_version,
        api_key_source: message.apiKeySource,
        mcp_servers: message.mcp_servers.map((server) => `${server.name}:${server.status}`),
        ...(this.#mcpStatus !== undefined ? { mcp_status: this.#mcpStatus } : {}),
        plugins: (message.plugins ?? []).map((plugin) => plugin.name),
        skills: message.skills?.length ?? 0,
        skill_names: [...(message.skills ?? [])],
      },
    });
  }

  /**
   * Waits until no MCP server Symphony added is `pending` (stdio servers may take up to MCP_TIMEOUT to
   * connect), claude.read_timeout_ms elapses or the session is aborted. Records the final statuses and
   * warns about servers that did not connect. Never throws.
   */
  async #settleMcpStatus(query: Query): Promise<void> {
    const names = Object.keys(this.#params.extensions?.mcpServers ?? {});
    if (names.length === 0) return;
    const { logger, config } = this.#params;
    const signal = this.#abort.signal;
    const deadline = Date.now() + config.readTimeoutMs;
    const statuses: Record<string, string> = Object.fromEntries(names.map((name) => [name, 'pending']));
    try {
      while (!signal.aborted) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        // Bounded by the deadline and the abort signal: null means no answer in time.
        const answer = query.mcpServerStatus();
        answer.catch(() => undefined);
        const wait = new AbortController();
        const reported = await Promise.race([
          answer,
          sleep(remaining, AbortSignal.any([signal, wait.signal])).then(() => null),
        ]).finally(() => wait.abort());
        if (reported === null) break;
        for (const name of names) statuses[name] = reported.find((server) => server.name === name)?.status ?? 'missing';
        if (!names.some((name) => statuses[name] === 'pending')) break;
        await sleep(Math.min(MCP_STATUS_POLL_MS, deadline - Date.now()), signal);
      }
    } catch (error) {
      if (!signal.aborted) logger.warn('cannot read the MCP server status of the agent session', { error: errorMessage(error) });
    }
    this.#mcpStatus = statuses;
    if (signal.aborted) return;
    for (const [name, status] of Object.entries(statuses)) {
      if (status !== 'connected') {
        logger.warn('an MCP server Symphony added is not connected in the agent session', { server: name, status });
      }
    }
  }

  #clearLimitEvidence(): void {
    this.#limitEvent = null;
    this.#limitAssistantText = null;
  }

  /**
   * The usage limit behind a turn result, or null. A failed result is a limit with any evidence (limit wording in
   * the result or a `rate_limit` assistant message, or a rejected rate-limit event with HTTP 429). A successful
   * result only when its whole text is a limit message, since a normal answer may mention limits.
   */
  #classifySessionLimit(message: SDKResultMessage, succeeded: boolean): SessionLimitInfo | null {
    const resultText = message.subtype === 'success' ? message.result : '';
    if (succeeded && !isWholeLimitMessage(resultText)) return null;
    const event = this.#limitEvent;
    const assistantText = this.#limitAssistantText;
    const now = new Date();
    const fromResult = resultText.trim() !== '' ? parseLimitMessage(resultText, now) : null;
    const fromAssistant = assistantText !== null && assistantText.trim() !== '' ? parseLimitMessage(assistantText, now) : null;
    const parsed = fromResult ?? fromAssistant;
    const is429 = 'api_error_status' in message && message.api_error_status === 429;
    if (parsed === null && assistantText === null && !(event !== null && is429)) return null;

    const eventReset = event === null ? null : dateFromResetsAt(event.resetsAt);
    const text = resultText.trim() !== '' ? resultText : (assistantText ?? '');
    const window = event?.rateLimitType ?? parsed?.window ?? null;
    // The text names the model when the event cannot (see limitScopeOf).
    const { scope, model } = limitScopeOf(window, parsed?.model ?? null);
    return {
      window,
      scope,
      model,
      resetsAt: eventReset ?? parsed?.resetsAt ?? null,
      source: eventReset !== null ? 'event' : parsed?.resetsAt ? 'message' : null,
      text,
      overageDisabledReason: event?.overageDisabledReason ?? null,
    };
  }

  #onAssistant(message: SDKAssistantMessage): void {
    if (message.error !== undefined) {
      if (this.#pending !== null && message.error === 'rate_limit') {
        const text = message.message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
        this.#limitAssistantText = text;
      }
      this.#emit('agent_error', { message: `Claude API error: ${message.error}` });
      return;
    }
    this.#trackCall(message);
    this.#addSubagentUsage(message);
    // One event per tool call (a message may call several tools in parallel); a text event only without tool calls.
    let calls = 0;
    const subagent = isSubagentMessage(message);
    for (const block of message.message.content) {
      if (block.type !== 'tool_use') continue;
      calls++;
      const skill = block.name === SKILL_TOOL ? skillNameOf(block.input) : null;
      const agent = AGENT_TOOLS.includes(block.name) ? subagentOf(block.input) : null;
      this.#emit('tool_use', {
        message: summarizeToolInput(block.name, block.input),
        detail: { tool: block.name, ...(skill !== null ? { skill } : {}), ...(agent !== null ? { agent } : {}), ...(subagent ? { subagent: true } : {}) },
      });
      if (agent !== null && typeof block.id === 'string') this.#startSubagent(block.id, agent, block.input);
    }
    if (calls > 0) return;
    for (const block of message.message.content) {
      if (block.type === 'text' && block.text.trim() !== '') {
        this.#emit('assistant_message', { message: truncate(oneLine(block.text), 300) });
        return;
      }
    }
    this.#emit('assistant_message', {});
  }

  /**
   * Adds a model call to the live per-model totals and reports them right away, so a run that ends before its
   * turn result (stopped, stalled, crashed, session limit) still has tokens, cost and model. Every model Claude
   * Code reports is counted under its own id. The turn result replaces these totals with Claude Code's own.
   */
  #trackCall(message: SDKAssistantMessage): void {
    const body = message.message;
    const usage = body.usage;
    if (usage === undefined || usage === null || typeof body.model !== 'string') return;
    this.#turnCalls.set(body.id ?? `${this.#turnId ?? 'turn'}:${this.#turnCalls.size}`, {
      model: body.model,
      usage: {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadTokens: usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
      },
    });
    // Subagent calls run in their own context; only the main conversation fills the session's window.
    if (!isSubagentMessage(message)) {
      const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      const window =
        contextWindowSuffix(this.#sessionModel ?? '') ??
        contextWindowSuffix(this.#params.config.model ?? '') ??
        this.#params.contextWindow?.(body.model) ??
        null;
      const percent = window === null ? null : Math.round((tokens / window) * 1000) / 10;
      const previous = this.#context;
      this.#context = {
        model: body.model,
        window,
        tokens,
        percent,
        peakPercent: percent === null ? (previous?.peakPercent ?? null) : Math.max(previous?.peakPercent ?? 0, percent),
        peakTokens: Math.max(previous?.peakTokens ?? 0, tokens),
        compacts: previous?.compacts ?? 0,
        preTokens: previous?.preTokens ?? null,
      };
    }
    this.#emit('model_call', { modelUsage: this.#liveUsage(), ...(this.#context ? { context: { ...this.#context } } : {}) });
  }

  /** An automatic or manual compaction: counts it and remembers the size before it. */
  #onCompact(message: SDKMessage & { subtype: 'compact_boundary' }): void {
    const metadata: { trigger?: unknown; pre_tokens?: unknown } = (message as { compact_metadata?: object }).compact_metadata ?? {};
    const preTokens = typeof metadata.pre_tokens === 'number' ? metadata.pre_tokens : null;
    const trigger = typeof metadata.trigger === 'string' ? metadata.trigger : 'unknown';
    const previous = this.#context;
    this.#context = {
      model: previous?.model ?? this.#sessionModel ?? this.#params.config.model ?? 'unknown',
      window: previous?.window ?? null,
      tokens: previous?.tokens ?? 0,
      percent: previous?.percent ?? null,
      peakPercent: previous?.peakPercent ?? null,
      peakTokens: previous?.peakTokens ?? 0,
      compacts: (previous?.compacts ?? 0) + 1,
      preTokens,
    };
    this.#emit('context_compacted', {
      message: `context compacted (${trigger}, ${preTokens ?? '?'} tokens before)`,
      context: { ...this.#context },
      detail: { trigger, pre_tokens: preTokens },
    });
  }

  #startSubagent(toolUseId: string, subagentType: string, input: unknown): void {
    const run: SubagentRun = {
      toolUseId,
      subagentType,
      description: subagentDescriptionOf(input),
      startedAt: new Date(),
      endedAt: null,
      status: 'running',
      tokens: emptyUsage(),
      contextTokens: null,
      toolUses: null,
      durationMs: null,
      models: [],
      reason: null,
    };
    this.#subagents.set(toolUseId, { run, calls: new Map() });
    this.#emitSubagent(run, `subagent ${subagentType} started${run.description === '' ? '' : `: ${run.description}`}`, {
      tool_use_id: toolUseId,
      subagent_type: subagentType,
      status: 'running',
    });
  }

  /** Adds the model call of a message from inside a subagent to that subagent; the last state per message id counts. */
  #addSubagentUsage(message: SDKAssistantMessage): void {
    const agentId = typeof message.agent_id === 'string' && message.agent_id !== '' ? message.agent_id : undefined;
    const parent = message.parent_tool_use_id;
    // The agent id names the run directly (nested or concurrent runs included); the parent tool call id is the fallback
    // for shapes without it and teaches the id for the next message.
    let key = agentId === undefined ? undefined : this.#subagentIds.get(agentId);
    if (key === undefined && typeof parent === 'string' && this.#subagents.has(parent)) {
      key = parent;
      if (agentId !== undefined) this.#subagentIds.set(agentId, parent);
    }
    const entry = key === undefined ? undefined : this.#subagents.get(key);
    const usage = message.message.usage;
    if (entry === undefined || usage === undefined || usage === null) return;
    const model: unknown = message.message.model;
    if (typeof model === 'string' && !entry.run.models.includes(model)) entry.run.models.push(model);
    entry.calls.set(message.message.id ?? `${key}:${entry.calls.size}`, {
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    });
    entry.run.tokens = emptyUsage();
    for (const call of entry.calls.values()) addUsage(entry.run.tokens, call);
    this.#emitSubagent(entry.run);
  }

  /**
   * Takes Claude Code's own figures of a subagent from its `task_*` message, found by the tool call id; false when no
   * subagent matches. The notification may come after the `tool_result`, so ended runs are searched too.
   */
  #onTask(message: SDKTaskStartedMessage | SDKTaskProgressMessage | SDKTaskNotificationMessage): boolean {
    const toolUseId = message.tool_use_id;
    const taskId = typeof message.task_id === 'string' && message.task_id !== '' ? message.task_id : undefined;
    // A task event names its run by tool call id; that pair also teaches the task id. Without a known tool call id
    // (nested or resumed runs, newer shapes) the task id found earlier names the run.
    const known = (key: string | undefined) => (key === undefined ? undefined : (this.#subagents.get(key)?.run ?? this.#endedSubagents.get(key)));
    const run = known(typeof toolUseId === 'string' ? toolUseId : undefined) ?? known(taskId === undefined ? undefined : this.#subagentIds.get(taskId));
    if (run === undefined) return false;
    if (taskId !== undefined) this.#subagentIds.set(taskId, run.toolUseId);
    if (message.subtype !== 'task_started') {
      const usage = message.usage;
      if (usage !== undefined && usage !== null) {
        if (Number.isFinite(usage.total_tokens)) run.contextTokens = usage.total_tokens;
        if (Number.isFinite(usage.tool_uses)) run.toolUses = usage.tool_uses;
        if (Number.isFinite(usage.duration_ms)) run.durationMs = usage.duration_ms;
      }
    }
    if (message.subtype === 'task_notification' && (message.status === 'failed' || message.status === 'stopped')) {
      const summary = typeof message.summary === 'string' ? truncate(oneLine(message.summary), 200) : '';
      const reason = summary === '' ? `task ${message.status}` : summary;
      if (run.status === 'running') {
        run.reason = reason; // the tool_result that follows ends it as error
      } else {
        run.status = 'error';
        run.reason = reason;
        this.#emitEnded(run);
        return true;
      }
    }
    this.#emitSubagent(run);
    return true;
  }

  /** Ends the subagents whose Agent tool call a `tool_result` block answers; results of their own tools are ignored. */
  #endSubagents(message: SDKUserMessage): void {
    const content: unknown = message.message.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const entry = this.#subagents.get(block.tool_use_id);
      if (entry === undefined) continue;
      const text = toolResultText(block.content);
      const reason = block.is_error === true || text.startsWith(API_ERROR_PREFIX) ? truncate(oneLine(text), 200) || 'error' : (entry.run.reason ?? null);
      this.#endSubagent(entry.run, reason === null ? 'ok' : 'error', reason);
    }
  }

  /** A session that ends leaves no subagent running. */
  #closeSubagents(): void {
    for (const { run } of [...this.#subagents.values()]) this.#endSubagent(run, 'error', run.reason ?? 'session ended');
  }

  #endSubagent(run: SubagentRun, status: 'ok' | 'error', reason: string | null = null): void {
    run.endedAt = new Date();
    run.status = status;
    run.reason = reason;
    this.#subagents.delete(run.toolUseId);
    this.#endedSubagents.set(run.toolUseId, run);
    this.#emitEnded(run);
  }

  /** The timeline and trace entry of a finished subagent; the reason of a failed one is part of it. */
  #emitEnded(run: SubagentRun): void {
    const suffix = (run.reason ?? null) === null ? '' : `: ${run.reason}`;
    this.#emitSubagent(run, `subagent ${run.subagentType} ${run.status}${suffix}`, {
      tool_use_id: run.toolUseId,
      subagent_type: run.subagentType,
      status: run.status,
      ...((run.reason ?? null) === null ? {} : { reason: run.reason }),
      duration_ms: (run.endedAt ?? new Date()).getTime() - run.startedAt.getTime(),
    });
  }

  /** Reports a copy of the run; without a message the update (tokens) stays out of the timeline and the trace. */
  #emitSubagent(run: SubagentRun, message?: string, detail?: Record<string, unknown>): void {
    this.#emit('subagent', {
      subagent: { ...run, tokens: { ...run.tokens }, models: [...run.models] },
      ...(message !== undefined ? { message } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  /** Session totals per model so far: the last turn result plus the model calls since. */
  #liveUsage(): Record<string, ModelTokenUsage> {
    const totals: Record<string, ModelTokenUsage> = {};
    for (const [model, usage] of Object.entries(this.#resultUsage)) totals[model] = { ...usage };
    for (const call of this.#turnCalls.values()) addUsage((totals[call.model] ??= emptyUsage()), call.usage);
    return totals;
  }

  /** A window the result reports for the context model overrides the file: the peak is recomputed against it. */
  #applyReportedWindow(message: SDKResultMessage): void {
    const previous = this.#context;
    if (previous === null) return;
    const entries = Object.entries(message.modelUsage ?? {});
    const wanted = previous.model.toLowerCase();
    const entry = entries.find(([name]) => name.toLowerCase() === wanted) ?? entries.find(([name]) => wanted.includes(name.toLowerCase()) || name.toLowerCase().includes(wanted));
    const reported = (entry?.[1] as { contextWindow?: unknown } | undefined)?.contextWindow;
    if (typeof reported !== 'number' || !Number.isFinite(reported) || reported <= 0) return;
    this.#context = {
      ...previous,
      window: reported,
      percent: Math.round((previous.tokens / reported) * 1000) / 10,
      peakPercent: Math.round(((previous.peakTokens ?? previous.tokens) / reported) * 1000) / 10,
    };
  }

  #onResult(message: SDKResultMessage): void {
    const reportedSuccess = message.subtype === 'success' && !message.is_error;
    // A result without model usage (some error results) keeps the totals counted from the model calls.
    const reported = modelUsageBreakdown(message.modelUsage);
    this.#resultUsage = Object.keys(reported).length > 0 ? reported : this.#liveUsage();
    this.#turnCalls.clear();
    const usage = sessionTokens(this.#resultUsage);
    const sessionLimit = this.#pending !== null ? this.#classifySessionLimit(message, reportedSuccess) : null;
    // A "successful" turn whose whole answer is a limit message failed: no continuation, no `turn_completed`.
    const succeeded = reportedSuccess && sessionLimit === null;
    const failure = reportedSuccess ? `turn ended with a usage limit: ${truncate(oneLine(sessionLimit?.text ?? ''), 500)}` : describeResult(message);
    const backgroundTasks = [...this.#backgroundTasks];
    // `subagent_stats` (spawned, refused, ...) is undocumented, seen in Claude Code 2.1.288: an extra signal, read defensively.
    const subagentStats = numericEntries((message as unknown as Record<string, unknown>).subagent_stats);
    this.#applyReportedWindow(message);
    this.#emit(succeeded ? 'turn_completed' : 'turn_failed', {
      message: succeeded ? `turn completed (${message.num_turns} model calls)` : failure,
      usage,
      modelUsage: this.#resultUsage,
      ...(this.#context ? { context: { ...this.#context } } : {}),
      costUsd: message.total_cost_usd,
      detail: {
        subtype: message.subtype,
        stop_reason: message.stop_reason,
        duration_ms: message.duration_ms,
        ...(backgroundTasks.length > 0 ? { background_tasks: backgroundTasks } : {}),
        ...(subagentStats ? { subagent_stats: subagentStats } : {}),
        ...(sessionLimit
          ? {
              session_limit: {
                window: sessionLimit.window,
                scope: sessionLimit.scope,
                model: sessionLimit.model,
                resets_at: sessionLimit.resetsAt?.toISOString() ?? null,
                source: sessionLimit.source,
              },
            }
          : {}),
      },
    });
    const pending = this.#pending;
    if (pending === null) return;
    if (succeeded) {
      this.#settle({
        ok: true,
        turnId: pending.turnId,
        resultText: message.subtype === 'success' ? message.result : '',
        ...(backgroundTasks.length > 0 ? { backgroundTasks } : {}),
      });
    }
    else if (sessionLimit) this.#settle({ ok: false, turnId: pending.turnId, code: 'session_limit', message: failure, sessionLimit });
    else this.#settle({ ok: false, turnId: pending.turnId, code: 'turn_failed', message: failure });
  }

  #armTurnTimer(): void {
    const pending = this.#pending;
    if (pending === null) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    const timeoutMs = this.#params.config.turnTimeoutMs;
    pending.timer = setTimeout(() => {
      if (this.#pending !== pending) return;
      const message = `no agent output for ${timeoutMs}ms`;
      this.#emit('turn_timeout', { message });
      this.#settle({ ok: false, turnId: pending.turnId, code: 'turn_timeout', message });
      void this.#query?.interrupt().catch(() => undefined);
    }, timeoutMs);
  }

  #settle(result: TurnResult): void {
    const pending = this.#pending;
    if (pending === null) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    this.#pending = null;
    this.#clearLimitEvidence();
    pending.resolve(result);
  }

  #cancel(reason: string): void {
    if (this.#cancelReason !== null) return;
    this.#cancelReason = reason;
    if (this.#pending !== null) {
      this.#emit('turn_cancelled', { message: reason });
      this.#settle({ ok: false, turnId: this.#pending.turnId, code: 'turn_cancelled', message: reason });
    }
    this.#input.close();
    this.#abort.abort(reason);
  }

  #emit(event: string, fields: Partial<Omit<AgentEvent, 'event' | 'timestamp'>>): void {
    const turnId = this.#turnId;
    this.#params.onEvent({
      event,
      timestamp: new Date(),
      pid: this.#pid,
      threadId: this.threadId,
      turnId,
      sessionId: turnId === null ? null : `${this.threadId}-${turnId}`,
      turnCount: this.#turnNumber,
      ...fields,
    });
  }

  #openTranscript(): void {
    const file = this.#params.transcriptPath;
    if (file === null) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.#transcript = fs.createWriteStream(file, { flags: 'a' });
      this.#transcript.on('error', (error) => {
        this.#params.logger.warn('session transcript write failed; transcript disabled', { error: error.message });
        this.#transcript = null;
      });
    } catch (error) {
      this.#params.logger.warn('cannot open session transcript', { path: file, error: errorMessage(error) });
    }
  }

  #record(message: SDKMessage): void {
    this.#transcript?.write(`${JSON.stringify({ at: new Date().toISOString(), message })}\n`);
  }

  /** The prompt of a turn goes into the transcript too; the SDK does not echo it back (see agent/transcript.ts). */
  #recordPrompt(turn: number, text: string): void {
    this.#transcript?.write(`${JSON.stringify({ at: new Date().toISOString(), prompt: { turn, text } })}\n`);
  }
}
