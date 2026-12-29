// Independent acceptance tests of #708: processes an agent session started end with the session.
// The sessions run through the real Agent SDK against a scripted stand-in for the `claude` executable, so the
// environment, the CLI's process group and the stop sequence are the production ones. The stand-in starts its
// background server the way a Bash tool call does: from a shell that leads its own process session and exits.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it, mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ClaudeAgentRunner } from '../src/agent/claude.ts';
import type { AgentSession, StartSessionParams } from '../src/agent/types.ts';
import { Logger } from '../src/log.ts';
import { trackerDefaults } from '../src/tracker/registry.ts';
import { resolveConfig } from '../src/workflow/config.ts';
import { makeIssue, tempDir, until } from './helpers.ts';

const skip = process.platform !== 'linux' ? 'needs /proc' : false;
const ROOT = path.resolve(import.meta.dirname, '..');

/** Pid files a test's processes write; everything named in them is killed after the test, whatever its outcome. */
const pidDirs: string[] = [];
const started = new Set<number>();
const children: ChildProcess[] = [];

afterEach(() => {
  mock.restoreAll();
  for (const dir of pidDirs.splice(0)) {
    for (const file of fs.readdirSync(dir)) if (file.endsWith('.pid')) started.add(Number(fs.readFileSync(path.join(dir, file), 'utf8')));
  }
  for (const child of children.splice(0)) child.kill('SIGKILL');
  for (const pid of started) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  started.clear();
});

function pidDir(): string {
  const dir = tempDir();
  pidDirs.push(dir);
  return dir;
}

interface Stat {
  state: string;
  ppid: number;
  pgid: number;
  sid: number;
}

function statOf(pid: number): Stat | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [state, ppid, pgid, sid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { state: state!, ppid: Number(ppid), pgid: Number(pgid), sid: Number(sid) };
  } catch {
    return null;
  }
}

const alive = (pid: number) => !['Z', 'X', undefined].includes(statOf(pid)?.state);
const gone = (pid: number) => until(() => !alive(pid), 5_000, `process ${pid} to end`);
const environOf = (pid: number) => fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');

async function pidFrom(file: string): Promise<number> {
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '', 10_000, `${file} to be written`);
  const pid = Number(fs.readFileSync(file, 'utf8'));
  started.add(pid);
  return pid;
}

const SERVER = `require('http').createServer((q, r) => r.end('ok')).listen(0, '127.0.0.1', () => require('fs').writeFileSync(process.argv[1], String(process.pid)))`;

/** A background server started by a shell of its own process session that exits at once: an orphan. */
async function startOrphan(env: Record<string, string | undefined>, cwd = tempDir(), extraArgs: string[] = []): Promise<number> {
  const file = path.join(pidDir(), 'server.pid');
  const shell = spawn('/bin/bash', ['-c', '"$0" -e "$1" "$2" "${@:3}" >/dev/null 2>&1 &', process.execPath, SERVER, file, ...extraArgs], {
    cwd,
    env,
    detached: true,
    stdio: 'ignore',
  });
  await new Promise((resolve) => shell.once('exit', resolve));
  return pidFrom(file);
}

/**
 * Stand-in for the `claude` executable, speaking the SDK's stream-json control protocol. FAKE_MODE:
 * turn (background server, then a result), busy (server, never answers), exit (server, then the CLI dies),
 * fail-start (server, then dies during initialize), silent-start (server, never answers initialize).
 */
const FAKE_CLI = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import readline from 'node:readline';
const dir = process.env.FAKE_DIR;
const mode = process.env.FAKE_MODE;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
const written = (file) => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== '';
fs.writeFileSync(dir + '/cli.pid', String(process.pid));
async function bashCall() {
  const shell = spawn('/bin/bash', ['-c', 'echo $$ > "$3"; "$0" -e "$1" "$2" >/dev/null 2>&1 &', process.execPath, ${JSON.stringify(SERVER)}, dir + '/server.pid', dir + '/shell.pid'], { detached: true, stdio: 'ignore' });
  await new Promise((resolve) => shell.once('exit', resolve));
  while (!written(dir + '/server.pid')) await sleep(20);
}
// Like a stdio MCP server: a helper in the CLI's own process group.
function helper() {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(dir + '/helper.pid', String(child.pid));
}
const input = readline.createInterface({ input: process.stdin });
input.on('close', () => process.exit(0));
input.on('line', async (line) => {
  const message = JSON.parse(line);
  if (message.type === 'control_request') {
    const initialize = message.request.subtype === 'initialize';
    if (initialize && mode === 'fail-start') { await bashCall(); process.exit(1); }
    if (initialize && mode === 'silent-start') { await bashCall(); return; }
    const response = initialize
      ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [], pid: process.pid }
      : { mcpServers: [] };
    send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
    return;
  }
  if (message.type !== 'user') return;
  helper();
  await bashCall();
  if (mode === 'exit') process.exit(0);
  if (mode !== 'turn') return;
  send({ type: 'result', subtype: 'success', is_error: false, result: 'done', duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, modelUsage: {}, permission_denials: [],
    session_id: message.session_id, uuid: '00000000-0000-4000-8000-000000000001' });
});
`;

const SECRET = 'hunter2-do-not-log';

function capture() {
  const lines: string[] = [];
  return { lines, logger: Logger.create({ sinks: [{ name: 'memory', write: (line) => void lines.push(line) }] }) };
}
const warnings = (lines: string[]) => lines.filter((line) => line.includes('level=warn'));

function fakeSession(mode: string, options: { claude?: Record<string, unknown>; logger?: Logger; signal?: AbortSignal; cwd?: string } = {}) {
  const dir = pidDir();
  const executable = path.join(tempDir(), 'fake-claude.mjs');
  fs.writeFileSync(executable, FAKE_CLI);
  const issue = makeIssue({ id: 'a' });
  const config = resolveConfig({ claude: { model: 'opus', executable, ...options.claude } }, { workflowPath: '/w/WORKFLOW.md', env: {}, trackerDefaults }).claude;
  const params: StartSessionParams = {
    cwd: options.cwd ?? tempDir(),
    issue,
    config,
    tools: [],
    toolContext: () => ({ issue }),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tempDir(), FAKE_DIR: dir, FAKE_MODE: mode, APP_SECRET: SECRET },
    logger: options.logger ?? Logger.silent(),
    signal: options.signal ?? new AbortController().signal,
    onEvent: () => undefined,
    transcriptPath: null,
  };
  return {
    start: () => new ClaudeAgentRunner().startSession(params),
    pid: (name: string) => pidFrom(path.join(dir, `${name}.pid`)),
    cwd: params.cwd,
  };
}

/** Starts a turn that the stand-in never answers and waits until its server listens. */
async function busyServer(session: AgentSession, fake: ReturnType<typeof fakeSession>) {
  const turn = session.runTurn('start a server');
  const server = await fake.pid('server');
  assert.ok(alive(server));
  return { turn, server };
}

describe('#708 sessions over the real SDK', { skip }, () => {
  it('normal end: the orphaned server in its own process session is gone, one warning names it without environment', async () => {
    const { lines, logger } = capture();
    const fake = fakeSession('turn', { logger });
    const session = await fake.start();
    assert.equal((await session.runTurn('start a server')).ok, true);
    const [cli, shell, server, helper] = [await fake.pid('cli'), await fake.pid('shell'), await fake.pid('server'), await fake.pid('helper')];

    // The shape of the reported leftover: the shell is gone, another parent, a process session that is not the CLI's.
    const stat = statOf(server)!;
    assert.equal(alive(shell), false);
    assert.notEqual(stat.ppid, shell);
    assert.notEqual(stat.ppid, cli);
    assert.equal(stat.sid, shell);
    assert.notEqual(stat.pgid, statOf(cli)!.pgid);
    assert.ok(environOf(server).includes(`SYMPHONY_SESSION_ID=${session.threadId}`), 'the marker reaches the server through the SDK and the CLI');

    await session.stop();
    await gone(server);
    await gone(helper);
    await gone(cli);
    const warned = warnings(lines);
    assert.equal(warned.length, 1);
    assert.match(warned[0]!, /leftover/);
    assert.match(warned[0]!, /\bcount=1\b/);
    assert.match(warned[0]!, /createServer/);
    assert.ok(warned[0]!.includes(String(server)));
    for (const secret of [SECRET, 'APP_SECRET', 'FAKE_MODE', 'SYMPHONY_SESSION_ID', 'PATH=']) assert.ok(!warned[0]!.includes(secret), `${secret} must not be logged`);

    await session.stop();
    assert.equal(warnings(lines).length, 1, 'a second stop logs nothing more');
  });

  it('parallel sessions and an unmarked process in the same working directory survive', async () => {
    const cwd = tempDir();
    const one = fakeSession('turn', { cwd });
    const two = fakeSession('turn', { cwd });
    const [first, second] = [await one.start(), await two.start()];
    await first.runTurn('go');
    await second.runTurn('go');
    const own = await one.pid('server');
    const other = await two.pid('server');
    const unmarked = await startOrphan({ PATH: process.env.PATH }, cwd);
    assert.notEqual(first.threadId, second.threadId);

    await first.stop();
    await gone(own);
    assert.ok(alive(other), 'server of the parallel session');
    assert.ok(alive(await two.pid('cli')), 'CLI of the parallel session');
    assert.ok(alive(unmarked), 'process without a session marker');
    await second.stop();
    await gone(other);
    assert.ok(alive(unmarked));
  });

  it('a value that only starts with the session id is another session', async () => {
    const fake = fakeSession('turn');
    const session = await fake.start();
    const near = await startOrphan({ PATH: process.env.PATH, SYMPHONY_SESSION_ID: `${session.threadId}x` });
    const renamed = await startOrphan({ PATH: process.env.PATH, OLD_SYMPHONY_SESSION_ID: session.threadId });
    await session.stop();
    assert.ok(alive(near));
    assert.ok(alive(renamed));
  });

  it('cancellation: the server ends when an aborted session stops', async () => {
    const abort = new AbortController();
    const fake = fakeSession('busy', { signal: abort.signal });
    const session = await fake.start();
    const { turn, server } = await busyServer(session, fake);
    abort.abort('orchestrator shutting down');
    assert.equal((await turn).ok, false);
    await session.stop();
    await gone(server);
  });

  it('turn timeout: the server ends when the timed out session stops', async () => {
    const fake = fakeSession('busy', { claude: { turn_timeout_ms: 1_500 } });
    const session = await fake.start();
    const { turn, server } = await busyServer(session, fake);
    const result = await turn;
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, 'turn_timeout');
    await session.stop();
    await gone(server);
  });

  it('CLI already dead: stop() still ends what it left behind', async () => {
    const { lines, logger } = capture();
    const fake = fakeSession('exit', { logger });
    const session = await fake.start();
    assert.equal((await session.runTurn('go')).ok, false);
    const server = await fake.pid('server');
    await gone(await fake.pid('cli'));
    assert.ok(alive(server));
    await session.stop();
    await gone(server);
    assert.equal(warnings(lines).filter((line) => line.includes('leftover')).length, 1);
  });

  it('failed start: the CLI dies during initialize', async () => {
    const fake = fakeSession('fail-start');
    await assert.rejects(fake.start());
    await gone(await fake.pid('server'));
  });

  it('failed start: the CLI does not finish starting in time', async () => {
    const fake = fakeSession('silent-start', { claude: { read_timeout_ms: 4_000 } });
    await assert.rejects(fake.start(), { code: 'response_timeout' });
    await gone(await fake.pid('server'));
    await gone(await fake.pid('cli'));
  });

  it('no leftovers: a session that started nothing logs no warning', async () => {
    const { lines, logger } = capture();
    const session = await fakeSession('turn', { logger }).start();
    await session.stop();
    assert.deepEqual(warnings(lines), []);
  });

  it('many long leftovers: one warning with the full count, command lines bounded in number and length', async () => {
    const { lines, logger } = capture();
    const fake = fakeSession('turn', { logger });
    const session = await fake.start();
    const env = { PATH: process.env.PATH, SYMPHONY_SESSION_ID: session.threadId, APP_SECRET: SECRET };
    const servers: number[] = [];
    for (let index = 0; index < 13; index++) servers.push(await startOrphan(env, tempDir(), ['z'.repeat(3_000)]));
    await session.stop();
    for (const server of servers) await gone(server);
    const warned = warnings(lines);
    assert.equal(warned.length, 1);
    assert.match(warned[0]!, /\bcount=13\b/);
    assert.match(warned[0]!, /and 3 more/);
    assert.doesNotMatch(warned[0]!, /z{201}/);
    assert.ok(warned[0]!.length < 4_000, `log line of ${warned[0]!.length} characters`);
    assert.ok(!warned[0]!.includes(SECRET));
  });
});

describe('#708 stop() on a hostile /proc', { skip }, () => {
  const fail = (code: string) => Object.assign(new Error(code), { code });

  it('resolves and logs nothing when /proc cannot be listed', async () => {
    const { lines, logger } = capture();
    const session = await fakeSession('turn', { logger }).start();
    const readdir = fs.readdirSync;
    let asked = 0;
    mock.method(fs, 'readdirSync', (...args: Parameters<typeof fs.readdirSync>) => {
      if (args[0] !== '/proc') return readdir(...args);
      asked++;
      throw fail('EACCES');
    });
    await session.stop();
    assert.ok(asked > 0, 'the scan was attempted');
    assert.deepEqual(warnings(lines), []);
  });

  it('resolves when entries are unreadable or vanish, and still ends the others', async () => {
    const fake = fakeSession('turn');
    const session = await fake.start();
    await session.runTurn('go');
    const server = await fake.pid('server');
    const env = { PATH: process.env.PATH, SYMPHONY_SESSION_ID: session.threadId };
    const unreadable = await startOrphan(env);
    const vanishing = await startOrphan(env);

    const read = fs.readFileSync;
    mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      const file = String(args[0]);
      if (file === `/proc/${unreadable}/environ`) throw fail('EACCES');
      if (file === `/proc/${vanishing}/cmdline` || file === `/proc/${vanishing}/stat`) throw fail('ENOENT');
      return read(...args);
    });
    const kill = process.kill.bind(process);
    mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
      if (pid === vanishing) throw fail('ESRCH');
      return kill(pid, signal);
    });

    await session.stop();
    mock.restoreAll();
    await gone(server);
    assert.ok(alive(unreadable), 'left alone, not an error');
  });
});

/**
 * Loaded into the real entry points with --import: one session counts as still open, nothing talks to the network,
 * the orderly shutdown stays busy (as while agents are still stopping) unless ORDERLY is set, and two signals raise
 * the two unexpected errors.
 */
const preload = () => `
import { trackSession } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/agent/spawn.ts')).href)};
import { Orchestrator } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/orchestrator/orchestrator.ts')).href)};
import { WatchdogPoller } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'src/watchdog/poller.ts')).href)};
trackSession(process.env.OPEN_SESSION);
Orchestrator.prototype.start = async function () {};
WatchdogPoller.prototype.tick = async function () {};
if (!process.env.ORDERLY) {
  Orchestrator.prototype.shutdown = () => new Promise(() => {});
  WatchdogPoller.prototype.stop = () => new Promise(() => {});
  setInterval(() => {}, 1000);
}
process.on('SIGUSR2', () => setImmediate(() => { throw new Error('boom-uncaught'); }));
process.on('SIGHUP', () => void Promise.reject(new Error('boom-rejection')));
`;

interface Entry {
  name: string;
  script: string;
  ready: string;
  stopping: string;
}

const ENTRIES: Entry[] = [
  { name: 'orchestrator', script: 'src/cli.ts', ready: 'symphony started', stopping: 'shutdown requested' },
  { name: 'watchdog', script: 'src/watchdog/cli.ts', ready: 'watchdog started', stopping: 'watchdog stopping' },
];

/** The real entry point with one open session that has an orphaned server. */
async function runEntry(entry: Entry, options: { args?: string[]; orderly?: boolean } = {}) {
  const dir = tempDir();
  const session = `exit-path-${process.pid}-${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(path.join(dir, 'preload.mjs'), preload());
  fs.writeFileSync(
    path.join(dir, 'WORKFLOW.md'),
    `---\ntracker:\n  kind: github_project\n  provider:\n    project_number: 1\n    repositories: acme/app\n    token: fake\nclaude:\n  model: opus\nworkspace:\n  root: ${path.join(dir, 'ws')}\nbrain:\n  path: ${path.join(dir, 'brain')}\n---\nHi`,
  );
  const server = await startOrphan({ PATH: process.env.PATH, SYMPHONY_SESSION_ID: session });
  const child = spawn(process.execPath, ['--import', path.join(dir, 'preload.mjs'), path.join(ROOT, entry.script), path.join(dir, 'WORKFLOW.md'), ...(options.args ?? [])], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, XDG_STATE_HOME: dir, OPEN_SESSION: session, ...(options.orderly ? { ORDERLY: '1' } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout!.on('data', (chunk) => (output += chunk));
  child.stderr!.on('data', (chunk) => (output += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  const logged = async (text: string) => {
    await until(() => output.includes(text) || child.exitCode !== null, 20_000, `"${text}" from the ${entry.name}`);
    assert.ok(output.includes(text), output);
    // The signal handlers are registered right after the log line.
    await new Promise((resolve) => setTimeout(resolve, 300));
  };
  return { server, child, exited, logged, output: () => output };
}

describe('#708 exit paths of the real entry points', { skip }, () => {
  for (const entry of ENTRIES) {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      it(`${entry.name}: a second ${signal} ends the processes of open sessions`, async () => {
        const run = await runEntry(entry);
        await run.logged(entry.ready);
        run.child.kill(signal);
        await run.logged(entry.stopping);
        assert.ok(alive(run.server), 'the first signal only asks for an orderly stop');
        run.child.kill(signal);
        const end = await run.exited;
        await until(() => !alive(run.server), 5_000, `the session server to end; the ${entry.name} ended with ${JSON.stringify(end)} and left it running`);
        assert.match(run.output(), /1 leftover process/);
      });
    }

    for (const [kind, signal] of [['uncaughtException', 'SIGUSR2'], ['unhandledRejection', 'SIGHUP']] as const) {
      it(`${entry.name}: ${kind} ends the processes of open sessions`, async () => {
        const run = await runEntry(entry);
        await run.logged(entry.ready);
        run.child.kill(signal);
        assert.equal((await run.exited).code, 1, run.output());
        await gone(run.server);
        assert.match(run.output(), /1 leftover process/);
      });
    }
  }

  it('orchestrator: an orderly stop that ends the process takes the leftovers with it', async () => {
    const run = await runEntry(ENTRIES[0]!, { orderly: true });
    await run.logged(ENTRIES[0]!.ready);
    run.child.kill('SIGTERM');
    assert.equal((await run.exited).code, 0, run.output());
    await gone(run.server);
  });

  for (const entry of ENTRIES) {
    it(`${entry.name}: the other signal counts as the second one and ends with 130`, async () => {
      const run = await runEntry(entry);
      await run.logged(entry.ready);
      run.child.kill('SIGINT');
      await run.logged(entry.stopping);
      run.child.kill('SIGTERM');
      assert.deepEqual(await run.exited, { code: 130, signal: null }, run.output());
      await gone(run.server);
    });
  }

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    it(`watchdog: a single ${signal} still stops in order and takes the leftovers with it`, async () => {
      const run = await runEntry(ENTRIES[1]!, { orderly: true });
      await run.logged(ENTRIES[1]!.ready);
      run.child.kill(signal);
      assert.deepEqual(await run.exited, { code: 0, signal: null }, run.output());
      await gone(run.server);
    });
  }

  it('watchdog: a normal process end (--once) takes the leftovers with it', async () => {
    const run = await runEntry(ENTRIES[1]!, { args: ['--once'], orderly: true });
    assert.equal((await run.exited).code, 0, run.output());
    await gone(run.server);
  });
});

describe('#708 documentation', () => {
  const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

  it('docs/agent-claude.md describes the cleanup and its limit', () => {
    const docs = read('docs/agent-claude.md');
    const section = docs.slice(docs.indexOf('### Leftover processes'), docs.indexOf('## Events and accounting'));
    assert.match(section, /SYMPHONY_SESSION_ID/);
    assert.match(section, /\/proc\/<pid>\/environ/);
    assert.match(section, /clears[^.]*environment[\s\S]*not found/);
  });

  // Searched in the whole file: a release moves the entry out of "Unreleased".
  it('CHANGELOG.md has an entry for #708', () => {
    assert.ok(read('CHANGELOG.md').split('\n').some((line) => /^\s*- /.test(line) && /#708\b/.test(line)));
  });
});
