import fs from 'node:fs';
import path from 'node:path';
import { ClaudeAgentRunner } from './agent/claude.ts';
import { chooseRoleEffort, chooseRoleModel } from './agent/model.ts';
import { PricingStore } from './costs/pricing.ts';
import { HistoryLog } from './history/history.ts';
import { killAllAgentProcessGroups } from './agent/spawn.ts';
import { prepareBrain } from './brain/vault.ts';
import { SystemCollector } from './system/metrics.ts';
import { isLoopbackHost, startHttpServer, type HttpServerHandle } from './http/server.ts';
import { defaultIntegrations } from './integrations/registry.ts';
import type { WorkspaceIntegration } from './integrations/types.ts';
import { Logger, type LogLevel } from './log.ts';
import { planDispatch, type PlanItem, type PlanPaused } from './orchestrator/dispatch-plan.ts';
import { waitingForSubIssues } from './orchestrator/eligibility.ts';
import { Orchestrator } from './orchestrator/orchestrator.ts';
import { RuntimeStateStore, runtimeStateFile } from './orchestrator/runtime-state.ts';
import { hasLimitOverride, withAgentLimits } from './orchestrator/limits.ts';
import {
  configuredRepositoryOrder,
  effectiveRepositories,
  hasRepositoryOverrides,
  repositoryBaseNames,
} from './orchestrator/repository-order.ts';
import { configuredRepositories } from './tracker/github-project/settings.ts';
import { getTrackerFactory } from './tracker/registry.ts';
import type { Issue, TrackerAdapter } from './tracker/types.ts';
import type { LoadedEnvFile } from './util/env.ts';
import { errorCode, errorMessage } from './util/errors.ts';
import { truncate } from './util/text.ts';
import { commandSkills, pluginAgents, resolveIssueCommand } from './workflow/command.ts';
import type { ModelClaudeOverrides, ServiceConfig } from './workflow/config.ts';
import { roleFor, roleName, sessionAgents, sessionBrainMode } from './workflow/roles.ts';
import { WorkflowStore } from './workflow/store.ts';
import { issueTemplateValue, renderPrompt } from './workflow/template.ts';
import { nextStageProblems, unknownBoardColumns, validateDispatch } from './workflow/validate.ts';
import { workspaceKey } from './workspace/manager.ts';

export interface ServiceOptions {
  workflowPath: string;
  /** CLI --port; overrides server.port from WORKFLOW.md. */
  port: number | null;
  logDir: string;
  logFile: string | null;
  logLevel: LogLevel;
  /** Process environment merged with the env file (if any). */
  env: NodeJS.ProcessEnv;
  envFile: LoadedEnvFile | null;
}

/** Names only, never values: which variables came from the env file and which the shell overrode. */
function logEnvFile(logger: Logger, envFile: LoadedEnvFile | null): void {
  if (envFile === null) return;
  logger.info('loaded env file', { file: envFile.file, variables: envFile.applied.join(',') });
  if (envFile.shadowed.length > 0) {
    logger.warn('env file values ignored because the shell environment already sets them', {
      file: envFile.file,
      variables: envFile.shadowed.join(','),
    });
  }
}

/** Runs until SIGINT/SIGTERM. Returns the process exit code. */
/** Dry-run line naming the role, model and effort a candidate would run on (`default` when none is configured). */
export function roleModelLine(role: string, model: string | null, effort: string | null = null): string {
  return `role ${role}, model ${model ?? 'default'}, effort ${effort ?? 'default'}`;
}

/** Dry-run summary of one `claude.by_model` entry. */
function byModelLine(overrides: ModelClaudeOverrides): string {
  const parts: string[] = [];
  if (overrides.permissionMode !== undefined) parts.push(`permission mode ${overrides.permissionMode}`);
  if (overrides.onPermissionRequest !== undefined) parts.push(`on_permission_request ${overrides.onPermissionRequest}`);
  if (overrides.allowedTools?.length) parts.push(`allowed ${overrides.allowedTools.join(', ')}`);
  if (overrides.disallowedTools?.length) parts.push(`disallowed ${overrides.disallowedTools.join(', ')}`);
  return parts.join('; ') || '(no overrides)';
}

export async function runService(options: ServiceOptions): Promise<number> {
  const logger = Logger.create({ level: options.logLevel, file: options.logFile });
  const { env } = options;
  logEnvFile(logger, options.envFile);
  const integrations = defaultIntegrations();

  let store: WorkflowStore;
  try {
    store = await WorkflowStore.open(options.workflowPath, { env, logger, integrations });
  } catch (error) {
    logger.error('startup failed: cannot load the workflow', { code: errorCode(error, 'startup_failed'), error: errorMessage(error) });
    await logger.close();
    return 1;
  }

  const pricing = new PricingStore(path.join(store.current.config.workflowDir, 'model-costs.yml'), logger);
  const history = new HistoryLog(path.join(options.logDir, 'repositories'), pricing, logger);
  const orchestrator = new Orchestrator({
    workflow: store,
    runner: new ClaudeAgentRunner(),
    logger,
    env,
    logDir: options.logDir,
    pricing,
    history,
    integrations,
  });
  process.on('exit', killAllAgentProcessGroups);
  try {
    await orchestrator.start();
  } catch (error) {
    logger.error('startup failed', { code: errorCode(error, 'startup_failed'), error: errorMessage(error) });
    store.close();
    await logger.close();
    return 1;
  }
  store.watch();

  const config = store.current.config;
  // The effective repository list (#690); an instance that serves every repository of the board keeps the configured one.
  const brainRepositories = orchestrator.repositoryNames();
  await prepareBrain(config.brain, brainRepositories.length > 0 ? brainRepositories : configuredRepositories(config.tracker.provider.repositories, env), logger);
  if (config.brain.enabled) await orchestrator.loadBrainChanges();
  await orchestrator.buildBrainIndex();
  const system = new SystemCollector({
    volumes: [
      { name: 'state', path: options.logDir },
      { name: 'workspace', path: config.workspace.root },
    ],
    gpu: config.system.gpu,
    logger,
    container: env.SYMPHONY_CONTAINER || env.HOSTNAME || null,
    usagePaths: { workspaces: config.workspace.root, transcripts: path.join(options.logDir, 'sessions') },
  });
  system.start();
  let http: HttpServerHandle | null = null;
  const port = options.port ?? config.server.port;
  if (port !== null) {
    try {
      const { host, allowRemoteControl } = config.server;
      http = await startHttpServer({ host, port, orchestrator, logger, history: { dir: history.dir, pricing }, system, allowRemoteControl });
      logger.info('dashboard listening', { url: http.url });
      if (!isLoopbackHost(host)) {
        logger.warn('dashboard listens on a non-loopback address; it has no login of its own, put an authenticating reverse proxy in front', {
          host,
          allow_remote_control: allowRemoteControl,
        });
      }
    } catch (error) {
      logger.error('dashboard failed to start; continuing without it', { error: errorMessage(error) });
    }
  }
  logger.info('symphony started', {
    workflow: store.path,
    tracker: config.tracker.kind,
    active_states: config.tracker.activeStates.join(','),
    workspace_root: config.workspace.root,
    max_concurrent_agents: config.agent.maxConcurrentAgents,
    permission_mode: config.claude.permissionMode,
    log_dir: options.logDir,
    repository_logs: history.dir,
    model_costs: pricing.path,
  });

  await new Promise<void>((resolve) => {
    let signals = 0;
    const onSignal = (signal: NodeJS.Signals) => {
      signals += 1;
      if (signals > 1) {
        logger.warn('second signal received; exiting immediately', { signal });
        killAllAgentProcessGroups();
        process.exit(130);
      }
      logger.info('shutdown requested; stopping agents (send the signal again to force)', { signal });
      resolve();
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  });

  await orchestrator.shutdown(store.current.config.hooks.timeoutMs + 30_000);
  system.stop();
  await http?.close();
  store.close();
  logger.info('symphony stopped');
  await logger.close();
  return 0;
}

/**
 * The dispatch plan as the dry run sees it: the board, the config and the model holds of the runtime state; nothing
 * runs or waits for a retry yet. The same function orders the orchestrator's dispatch and the dashboard queue.
 */
export function dryRunPlan(
  issues: readonly Issue[],
  config: ServiceConfig,
  adapter: Pick<TrackerAdapter, 'openSubIssues'>,
  holds: ReadonlyMap<string, { until: Date | null }>,
  now: Date,
  /** Paused issues of the runtime state file, with the reason (a set: paused by the operator): listed as paused, never started. */
  pausedIds: ReadonlySet<string> | ReadonlyMap<string, Pick<PlanPaused, 'source' | 'continuations'>> = new Set(),
  /** Effective repository order (`effectiveRepositories`), best first; `[]` = no rank. */
  repositoryOrder: readonly string[] = [],
  /** Lowercased keys of the repositories paused on the dashboard (#690): their issues wait with `repository_hold`. */
  pausedRepositories: ReadonlySet<string> = new Set(),
): PlanItem[] {
  return planDispatch({
    config,
    now,
    running: [],
    retries: [],
    paused: issues.filter((issue) => pausedIds.has(issue.id)).map((issue) => ({
      issue,
      ...((pausedIds instanceof Map ? (pausedIds.get(issue.id) as Pick<PlanPaused, 'source' | 'continuations'> | undefined) : undefined) ?? { source: 'operator' as const, continuations: 0 }),
    })),
    candidates: issues.filter((issue) => !pausedIds.has(issue.id)),
    holds,
    gate: null,
    waitingForSubIssues: (issue) => waitingForSubIssues(issue, roleFor(issue, config.roles), adapter),
    repositoryOrder,
    pausedRepositories,
  });
}

/**
 * The repository list of the dry run (#690), loaded like the orchestrator does (`RuntimeStateStore.repositoryOverrides`):
 * `scope` for the adapter (null for an empty `.env` list: every repository of the board), the effective order by rank,
 * the paused keys and the `Repository order` line (null with fewer than two repositories and no dashboard change).
 */
export function dryRunRepositories(
  logDir: string | null,
  tracker: ServiceConfig['tracker'],
  env: NodeJS.ProcessEnv,
  logger: Logger,
  now: Date,
): { scope: string[] | null; order: string[]; paused: Set<string>; line: string | null } {
  const store = new RuntimeStateStore(runtimeStateFile(logDir, tracker, env), logger);
  const configured = configuredRepositoryOrder(tracker, env);
  const { overrides } = store.repositoryOverrides(store.load(now).repositories, configured);
  const effective = effectiveRepositories(configured, overrides);
  const order = effective.map((entry) => entry.name);
  const pausedNames = effective.filter((entry) => entry.paused).map((entry) => entry.name);
  const customized = hasRepositoryOverrides(configured, overrides);
  const line =
    order.length >= 2 || customized
      ? `Repository order: ${order.join(', ')}${pausedNames.length > 0 ? ` (paused: ${pausedNames.join(', ')})` : ''}${customized ? ' (set on the dashboard)' : ''}`
      : null;
  return {
    scope: configured.length === 0 ? null : repositoryBaseNames(configured, overrides),
    order,
    paused: new Set(pausedNames.map((name) => name.toLowerCase())),
    line,
  };
}

/** Dry-run lines of one plan item: position and decision, then the reason the dashboard shows as well. */
export function planLines(item: PlanItem, issue: Pick<Issue, 'identifier' | 'state' | 'priority' | 'title'>): string[] {
  const place = item.position === null ? item.group.padEnd(11) : `#${item.position}`.padEnd(4) + ` ${item.decision.padEnd(6)}`;
  return [
    `  ${place} ${issue.identifier}  [${issue.state}${issue.priority === null ? '' : `, p${issue.priority}`}]  ${truncate(issue.title, 70)}`,
    `              ↳ ${item.reason.text}`,
  ];
}

/**
 * Dry-run lines of every integration: service-wide with a null workspace, otherwise about an issue's existing
 * workspace (a new workspace is only cloned when the issue runs). A failing integration contributes nothing.
 */
async function integrationLines(
  integrations: readonly WorkspaceIntegration[],
  configs: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv,
  workspace: string | null,
): Promise<string[]> {
  if (workspace !== null && !fs.existsSync(workspace)) return [];
  const lines: string[] = [];
  for (const integration of integrations) {
    const config = configs[integration.id];
    if (integration.describe === undefined || config === undefined || config === null) continue;
    try {
      lines.push(...(await integration.describe(config, env, workspace)));
    } catch {
      // Display only.
    }
  }
  return lines;
}

/** Validates the workflow, lists what would be dispatched and previews the first prompt. No agents run. */
export async function dryRun(options: Pick<ServiceOptions, 'workflowPath' | 'env' | 'envFile' | 'logLevel'> & { logDir: string | null }): Promise<number> {
  const logger = Logger.create({ level: options.logLevel });
  const out = (line = '') => process.stdout.write(`${line}\n`);
  logEnvFile(logger, options.envFile);
  try {
    const integrations = defaultIntegrations();
    const store = await WorkflowStore.open(options.workflowPath, { env: options.env, logger, integrations });
    const { config } = store.current;
    out(`Workflow:        ${store.path}`);
    out(`Env file:        ${options.envFile?.file ?? '(none)'}`);
    out(`Tracker:         ${config.tracker.kind ?? '(none)'}`);
    out(`Active states:   ${config.tracker.activeStates.join(', ')}`);
    out(`Terminal states: ${config.tracker.terminalStates.join(', ')}`);
    out(`Workspace root:  ${config.workspace.root}`);
    out(`Concurrency:     ${config.agent.maxConcurrentAgents} agents, ${config.agent.maxTurns} turns per session, poll every ${config.polling.intervalMs / 1000}s`);
    out(`Session limit:   ${config.agent.maxSessionLimitRetries} retries, then wait for the reset (0 = wait right away); a model limit holds that model until its reset, else ${config.agent.modelHoldMs / 60_000} min`);
    out(`Continuations:   ${config.agent.maxContinuations === null ? 'unlimited' : `${config.agent.maxContinuations} per issue, then pause`}; delete workspace on ${config.tracker.terminalStates.join('/')}: ${config.workspace.cleanupTerminal ? 'yes' : 'no'}`);
    out(`Claude:          model ${config.claude.model ?? '(Claude Code default)'} (default; a "Model: …" issue label overrides it), effort ${config.claude.effort ?? '(Claude Code default)'} (default; an "Effort: …" issue label overrides it), permission mode ${config.claude.permissionMode}, on_permission_request ${config.claude.onPermissionRequest}`);
    for (const [model, overrides] of config.claude.byModel) out(`                 by_model ${model}: ${byModelLine(overrides)}`);
    if (config.claude.plugins.length > 0 || config.claude.skills !== null) {
      const skills = config.claude.skills === null ? 'Claude Code default' : config.claude.skills === 'all' ? 'all' : config.claude.skills.join(', ');
      out(`Plugins:         ${config.claude.plugins.join(', ') || '(none)'}; skills: ${skills}`);
    }
    for (const line of await integrationLines(integrations, config.integrations, options.env, null)) out(line);
    out();

    const errors = validateDispatch(store.current, null, options.env);
    if (errors.length > 0) {
      out('Dispatch validation failed:');
      for (const error of errors) out(`  - ${error}`);
      return 1;
    }

    const factory = getTrackerFactory(config.tracker.kind);
    if (factory === undefined) return 1;
    const adapter = factory.create({
      provider: config.tracker.provider,
      activeStates: config.tracker.activeStates,
      terminalStates: config.tracker.terminalStates,
      env: options.env,
      logger,
    });
    if (adapter.statusOptions !== undefined) {
      const statusOptions = await adapter.statusOptions();
      const unknown = [...unknownBoardColumns(config, statusOptions), ...nextStageProblems(config, statusOptions)];
      if (unknown.length > 0) {
        out('Board column check failed:');
        for (const error of unknown) out(`  - ${error}`);
        return 1;
      }
      out('Board columns:   all configured columns exist on the board');
      out();
    }
    const skills = commandSkills(config.claude.plugins);
    const now = new Date();
    // The same repository list the orchestrator uses: the dashboard state of the state file (or, on the first start
    // after a change of GITHUB_REPOSITORY, the one it would take over), else GITHUB_REPOSITORY.
    const repositories = dryRunRepositories(options.logDir, config.tracker, options.env, logger, now);
    if (repositories.scope !== null) adapter.setRepositoryScope?.(repositories.scope);
    const issues = await adapter.fetchIssuesByStates(config.tracker.activeStates);
    const runtimeStore = new RuntimeStateStore(runtimeStateFile(options.logDir, config.tracker, options.env), logger);
    const runtime = runtimeStore.load(now);
    const holds = runtime.modelHolds;
    const planHolds = new Map<string, { until: Date | null }>(holds.map((hold) => [hold.model, hold]));
    for (const hold of runtime.operatorHolds) planHolds.set(hold.model, { until: null });
    const planConfig = withAgentLimits(config, runtime.settings);
    const plan = dryRunPlan(
      issues,
      planConfig,
      adapter,
      planHolds,
      now,
      new Map(runtime.pausedIssues.map((pause) => [pause.issueId, pause])),
      repositories.order,
      repositories.paused,
    );
    const byId = new Map(issues.map((issue) => [issue.id, issue]));
    out(`Candidates in active states: ${issues.length}`);
    const slots = planConfig.agent.maxConcurrentAgents;
    const overridden = hasLimitOverride(runtime.settings) ? ', set on the dashboard' : '';
    if (repositories.line !== null) out(repositories.line);
    out(`Dispatch plan (up next in start order, ${slots} free slot${slots === 1 ? '' : 's'}${overridden}):`);
    for (const hold of holds) out(`  model ${hold.model} on hold until ${hold.until.toISOString()}`);
    for (const hold of runtime.operatorHolds) out(`  model ${hold.model} paused by the operator`);
    const first = byId.get((plan.find((item) => item.decision === 'start') ?? plan.find((item) => item.group === 'next'))?.issueId ?? '') ?? null;
    for (const item of plan) {
      const issue = byId.get(item.issueId);
      if (issue === undefined) continue;
      for (const line of planLines(item, issue)) out(line);
      const role = roleFor(issue, config.roles);
      const choice = chooseRoleModel(issue.labels, role, config.claude.model);
      const effortChoice = chooseRoleEffort(issue.labels, role, config.claude.effort);
      out(`              ↳ ${roleModelLine(roleName(role), choice.model, effortChoice.effort)}`);
      const command = resolveIssueCommand(issue.description, skills);
      if (command !== null) out(`              ↳ command /${command.name} → ${command.skill}`);
      if (choice.labelIgnored) out(`              ↳ model label on issue ignored by role policy; using ${choice.model ?? '(Claude Code default)'}`);
      else if (choice.warning !== null) out(`              ↳ model label ignored: ${choice.warning}; using ${choice.model ?? '(Claude Code default)'}`);
      else if (choice.label !== null) out(`              ↳ model ${choice.model} (label "${choice.label}")`);
      if (effortChoice.labelIgnored) out(`              ↳ effort label on issue ignored by role policy; using ${effortChoice.effort ?? '(Claude Code default)'}`);
      else if (effortChoice.warning !== null) out(`              ↳ effort label ignored: ${effortChoice.warning}; using ${effortChoice.effort ?? '(Claude Code default)'}`);
      else if (effortChoice.label !== null) out(`              ↳ effort ${effortChoice.effort} (label "${effortChoice.label}")`);
      const workspace = path.join(config.workspace.root, workspaceKey(issue.identifier));
      for (const line of await integrationLines(integrations, config.integrations, options.env, workspace)) out(`              ↳ ${line}`);
    }

    if (first !== null) {
      out();
      out(`Prompt preview for ${first.identifier}:`);
      try {
        const role = roleFor(first, config.roles);
        // The workspace is not prepared here: preview the subagents as for a workspace every integration applies to.
        const prefixes = integrations.flatMap((integration) => (integration.agentPrefix !== undefined ? [integration.agentPrefix] : []));
        const agents = sessionAgents(pluginAgents(config.claude.plugins), role, prefixes, prefixes).allowed;
        // Same choice for project_types: no workspace to detect apps in, so the ids of all integrations that can detect apps.
        const projectTypes = integrations.filter((integration) => integration.appDirs !== undefined).map((integration) => integration.id);
        const prompt = await renderPrompt(store.current.prompt, {
          issue: issueTemplateValue(first, skills, config.pipeline),
          attempt: null,
          role: roleName(role),
          agents: agents.map((agent) => ({ name: agent.qualified, description: agent.description })),
          // The issue's stage history is not read here: the preview shows an issue without results.
          result_required: role?.result != null,
          brain: sessionBrainMode(config.brain.enabled, role),
          brain_index: null,
          brain_lessons: null,
          recurring_findings: [],
          known_categories: [],
          test_paths: config.pipeline.testPaths,
          docs_paths: config.pipeline.docsPaths,
          project_types: projectTypes,
        });
        const lines = prompt.split('\n');
        for (const line of lines.slice(0, 30)) out(`  | ${line}`);
        if (lines.length > 30) out(`  | … (${lines.length - 30} more lines)`);
      } catch (error) {
        out(`  prompt failed to render: ${errorMessage(error)}`);
        return 1;
      }
    }
    return 0;
  } catch (error) {
    out(`Dry run failed (${errorCode(error, 'error')}): ${errorMessage(error)}`);
    return 1;
  } finally {
    await logger.close();
  }
}
