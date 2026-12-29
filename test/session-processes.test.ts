import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeAgentRunner, type QueryFn } from '../src/agent/claude.ts';
import { describeProcesses, killSessionProcesses, SESSION_MARKER } from '../src/agent/processes.ts';
import { killAllAgentProcessGroups } from '../src/agent/spawn.ts';
import type { AgentSession, SessionExtensions, StartSessionParams } from '../src/agent/types.ts';
import { Logger } from '../src/log.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import { AsyncQueue } from '../src/util/async.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { makeIssue, tempDir, until } from './helpers.ts';

/** Real child processes, found again through /proc: Linux only. */
const skip = process.platform !== 'linux' ? 'needs /proc' : false;

/** Every process a test started; killed after it, whatever the outcome. */
const started = new Set<number>();
afterEach(() => {
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  started.clear();
});

/** Running, as opposed to gone or a zombie that only waits to be reaped. */
function alive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2));
  } catch {
    return false;
  }
}

const gone = (pid: number) => until(() => !alive(pid), 5_000, `process ${pid} to end`);

const SERVER = `require('http').createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', () => require('fs').writeFileSync(process.argv[1], String(process.pid)))`;

/**
 * Starts an HTTP server the way an agent's Bash call does: a shell that leads its own process session puts it in the
 * background and exits, so the server is an orphan outside the CLI's process group.
 */
async function startServer(env: NodeJS.ProcessEnv | Options['env'], cwd = tempDir()): Promise<number> {
  const pidFile = path.join(tempDir(), 'pid');
  const shell = spawn('/bin/bash', ['-c', '"$0" -e "$1" "$2" >/dev/null 2>&1 &', process.execPath, SERVER, pidFile], { cwd, env, detached: true, stdio: 'ignore' });
  await new Promise((resolve) => shell.once('exit', resolve));
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '', 10_000, 'the server to listen');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  started.add(pid);
  return pid;
}

/** Stand-in for the SDK's query(): `init` plays the part of the CLI starting, the rest only ends cleanly. */
function fakeQuery(init: (options: Options) => Promise<unknown> = async () => ({})) {
  let captured: Options | undefined;
  const fn: QueryFn = ({ prompt, options }) => {
    captured = options;
    const out = new AsyncQueue<SDKMessage>();
    options?.abortController?.signal.addEventListener('abort', () => out.close());
    void (async () => {
      for await (const _message of prompt as AsyncIterable<SDKUserMessage>);
      out.close();
    })();
    const iterator = out[Symbol.asyncIterator]();
    return {
      next: () => iterator.next(),
      return: async () => ({ value: undefined, done: true }),
      [Symbol.asyncIterator]() {
        return this;
      },
      initializationResult: () => init(options as Options),
      mcpServerStatus: async () => [],
      close: () => out.close(),
    } as unknown as Query;
  };
  return { fn, options: () => captured as Options };
}

function params(overrides: { claude?: Record<string, unknown>; extensions?: SessionExtensions; logger?: Logger; signal?: AbortSignal } = {}): StartSessionParams {
  const config = resolveConfig({ claude: { model: 'opus', ...overrides.claude } }, { workflowPath: '/w/WORKFLOW.md', env: {}, trackerDefaults }).claude;
  const issue = makeIssue({ id: 'a' });
  return {
    cwd: '/tmp',
    issue,
    config,
    tools: [],
    toolContext: () => ({ issue }),
    env: { PATH: '/usr/bin:/bin' },
    logger: overrides.logger ?? Logger.silent(),
    signal: overrides.signal ?? new AbortController().signal,
    onEvent: () => undefined,
    transcriptPath: null,
    ...(overrides.extensions ? { extensions: overrides.extensions } : {}),
  };
}

async function openSession(overrides: Parameters<typeof params>[0] = {}): Promise<{ session: AgentSession; options: Options }> {
  const fake = fakeQuery();
  const session = await new ClaudeAgentRunner({ query: fake.fn }).startSession(params(overrides));
  return { session, options: fake.options() };
}

function capturingLogger() {
  const lines: string[] = [];
  return { lines, logger: Logger.create({ sinks: [{ name: 'memory', write: (line) => void lines.push(line) }] }) };
}

describe('processes of an agent session', { skip }, () => {
  it('ends a background server in its own process session when the session stops', async () => {
    const { lines, logger } = capturingLogger();
    const { session, options } = await openSession({ logger });
    const server = await startServer(options.env);
    assert.ok(alive(server));
    await session.stop();
    await gone(server);
    const warnings = lines.filter((line) => line.includes('level=warn'));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /count=1/);
    assert.match(warnings[0]!, /createServer/);
    assert.doesNotMatch(warnings[0]!, /PATH=|SYMPHONY_SESSION_ID/);
  });

  it('leaves the processes of a parallel session and processes without the marker alone', async () => {
    const cwd = tempDir();
    const first = await openSession();
    const second = await openSession();
    const own = await startServer(first.options.env, cwd);
    const other = await startServer(second.options.env, cwd);
    const unmarked = await startServer({ PATH: '/usr/bin:/bin' }, cwd);
    await first.session.stop();
    await gone(own);
    assert.ok(alive(other));
    assert.ok(alive(unmarked));
    await second.session.stop();
    await gone(other);
    assert.ok(alive(unmarked));
  });

  it('cleans up after the CLI has already exited, and logs nothing without leftovers', async () => {
    const { lines, logger } = capturingLogger();
    const { session, options } = await openSession({ logger });
    const cli = options.spawnClaudeCodeProcess!({ command: '/bin/true', args: [], cwd: '/tmp', env: options.env ?? {}, signal: new AbortController().signal });
    await new Promise((resolve) => cli.once('exit', resolve));
    await session.stop();
    assert.deepEqual(lines.filter((line) => line.includes('level=warn')), []);

    const next = await openSession();
    const exited = next.options.spawnClaudeCodeProcess!({ command: '/bin/true', args: [], cwd: '/tmp', env: next.options.env ?? {}, signal: new AbortController().signal });
    await new Promise((resolve) => exited.once('exit', resolve));
    const server = await startServer(next.options.env);
    await next.session.stop();
    await gone(server);
  });

  it('cleans up when the session fails to start', async () => {
    let server = 0;
    const fake = fakeQuery(async (options) => {
      server = await startServer(options.env);
      throw new Error('boom');
    });
    await assert.rejects(new ClaudeAgentRunner({ query: fake.fn }).startSession(params()), /boom/);
    await gone(server);
  });

  it('cleans up after an aborted session', async () => {
    const abort = new AbortController();
    const { session, options } = await openSession({ signal: abort.signal });
    const server = await startServer(options.env);
    abort.abort('cancelled');
    await session.stop();
    await gone(server);
  });

  it('ends the processes of every open session on the emergency exit paths', async () => {
    const first = await openSession();
    const second = await openSession();
    const servers: number[] = [];
    for (const { options } of [first, second]) {
      // The CLI is what marks a session as open for the exit paths.
      options.spawnClaudeCodeProcess!({ command: '/bin/true', args: [], cwd: '/tmp', env: options.env ?? {}, signal: new AbortController().signal });
      servers.push(await startServer(options.env));
    }
    const write = process.stderr.write;
    let stderr = '';
    process.stderr.write = ((chunk: string) => ((stderr += chunk), true)) as typeof process.stderr.write;
    try {
      killAllAgentProcessGroups();
    } finally {
      process.stderr.write = write;
    }
    for (const server of servers) await gone(server);
    assert.match(stderr, /2 leftover process/);
    await first.session.stop();
    await second.session.stop();
  });

  it('gives every session its own marker that neither claude.env nor extensions override', async () => {
    const override = { SYMPHONY_SESSION_ID: 'forged' };
    const extensions: SessionExtensions = { mcpServers: { srv: { command: 'srv', args: [], env: { ...override, KEEP: '1' } } }, contextSections: [], additionalDirectories: [], env: override };
    const first = await openSession({ claude: { env: override }, extensions });
    const second = await openSession();
    assert.equal(first.options.env?.SYMPHONY_SESSION_ID, first.session.threadId);
    assert.equal(second.options.env?.SYMPHONY_SESSION_ID, second.session.threadId);
    assert.notEqual(first.session.threadId, second.session.threadId);
    assert.deepEqual((first.options.mcpServers?.srv as { env?: unknown }).env, { KEEP: '1' });
    await first.session.stop();
    await second.session.stop();
  });
});

describe('search for the processes of a session', () => {
  it('never throws: no /proc, unreadable entries, processes that vanish', () => {
    assert.deepEqual(killSessionProcesses(['x'], path.join(tempDir(), 'missing')), []);

    const proc = tempDir();
    const entry = (pid: string, environ?: string) => {
      fs.mkdirSync(path.join(proc, pid));
      if (environ !== undefined) fs.writeFileSync(path.join(proc, pid, 'environ'), environ);
    };
    // Above the kernel's highest pid, so no real process is ever signalled.
    entry('999999001');
    fs.mkdirSync(path.join(proc, '999999002', 'environ'), { recursive: true });
    entry('999999003', `PATH=/bin\0${SESSION_MARKER}=x\0`);
    entry('self', `${SESSION_MARKER}=x\0`);
    assert.deepEqual(killSessionProcesses(['x'], proc), []);
  });

  it('bounds the logged command lines in number and length', () => {
    const processes = Array.from({ length: 25 }, (_, index) => ({ pid: index, pgid: index, command: 'x'.repeat(5_000) }));
    const lines = describeProcesses(processes);
    assert.equal(lines.length, 11);
    assert.ok(lines.every((line) => line.length < 250));
    assert.equal(lines.at(-1), 'and 15 more');
  });
});
