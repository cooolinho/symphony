import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { tail } from '../util/text.ts';

export type HookName = 'after_create' | 'before_run' | 'after_run' | 'before_remove';

export interface HookResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** Combined stdout/stderr, truncated to the last OUTPUT_LIMIT characters. */
  output: string;
  durationMs: number;
  error: string | null;
  /** How much of {@link ProcessOptions.lockExtensionMs} the lock report used; absent without one. */
  lockWaitMs?: number;
}

const OUTPUT_LIMIT = 16_000;
const KILL_GRACE_MS = 2_000;

export interface ProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Aborting kills the process group like a timeout does; the result then has error "aborted". */
  signal?: AbortSignal;
  /**
   * Above 0: the process gets a pipe as descriptor 3 (`SYMPHONY_CHECK_LOCK_FD`). The first line `locked` on it starts
   * `timeoutMs` anew, so time spent waiting for a lock does not shorten the run; the whole run still ends after
   * `timeoutMs + lockExtensionMs`.
   */
  lockExtensionMs?: number;
}

/**
 * Runs a hook script with `bash -lc` in the workspace directory, in its own process group so a
 * timeout kills everything the script started.
 */
export function runShellScript(script: string, options: ProcessOptions): Promise<HookResult> {
  return runProcess('bash', ['-lc', script], options);
}

/** Runs a command in its own process group; a timeout or abort kills everything it started. Never rejects. */
export function runProcess(file: string, args: string[], options: ProcessOptions): Promise<HookResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const append = (chunk: Buffer | string) => {
      output = tail(output + chunk.toString(), OUTPUT_LIMIT);
    };

    const extensionMs = options.lockExtensionMs ?? 0;
    let lockWaitMs: number | undefined;

    const child = spawn(file, args, {
      cwd: options.cwd,
      env: extensionMs > 0 ? { ...options.env, SYMPHONY_CHECK_LOCK_FD: '3' } : options.env,
      stdio: extensionMs > 0 ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const lockPipe = extensionMs > 0 ? (child.stdio[3] as Readable | null | undefined) : null;

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // Already gone.
      }
    };
    const terminate = () => {
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS).unref();
    };
    const expire = () => {
      timedOut = true;
      terminate();
    };
    let timer = setTimeout(expire, options.timeoutMs);
    let reported = '';
    lockPipe?.on('data', (chunk: Buffer) => {
      if (lockWaitMs !== undefined || timedOut || aborted) return;
      reported = (reported + chunk.toString()).slice(-64);
      if (!/(^|\n)locked\n/.test(reported)) return;
      const elapsed = Date.now() - started;
      lockWaitMs = Math.min(elapsed, extensionMs);
      clearTimeout(timer);
      timer = setTimeout(expire, Math.max(0, options.timeoutMs + lockWaitMs - elapsed));
    });
    lockPipe?.on('error', () => undefined);
    // A background job that inherited the descriptor must not hold 'close' back; a moment for what is still unread.
    if (lockPipe) child.on('exit', () => setTimeout(() => lockPipe.destroy(), 100).unref());
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (result: Omit<HookResult, 'output' | 'durationMs' | 'timedOut' | 'lockWaitMs'>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      if (aborted && !timedOut) result = { ...result, ok: false, error: 'aborted' };
      resolve({ ...result, timedOut, output, durationMs: Date.now() - started, ...(lockWaitMs !== undefined ? { lockWaitMs } : {}) });
    };
    child.on('error', (error) => finish({ ok: false, exitCode: null, signal: null, error: error.message }));
    // 'close' waits for the output pipes too, so background jobs must redirect their output.
    child.on('close', (code, signal) => finish({ ok: code === 0 && !timedOut, exitCode: code, signal, error: null }));
  });
}
