import fs from 'node:fs';
import path from 'node:path';
import { oneLine, truncate } from '../util/text.ts';

/**
 * Environment variable that marks every process of one agent session. Each Bash call of the agent runs in its own
 * process session and an orphaned child hangs on PID 1, so neither a process group nor the parent chain finds them;
 * the environment is inherited by all of them.
 */
export const SESSION_MARKER = 'SYMPHONY_SESSION_ID';

/** Re-scans after a kill: a process may have forked between the scan and its death. Bounds a fork loop. */
const MAX_ROUNDS = 10;
const LOGGED_PROCESSES = 10;
const LOGGED_COMMAND_LENGTH = 200;

export interface KilledProcess {
  pid: number;
  /** Process group at the time of the kill; null when it could not be read. */
  pgid: number | null;
  /** Command line only, never the environment. */
  command: string;
}

function read(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function processGroupOf(stat: string | null): number | null {
  // "pid (comm) state ppid pgrp ...": comm may contain spaces and parentheses, so count from the last ")".
  const pgid = Number(stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
  return Number.isInteger(pgid) ? pgid : null;
}

/**
 * SIGKILLs every process whose environment carries the marker of one of `sessionIds` and returns what it killed.
 * Synchronous by design (process exit paths) and never throws: without a readable /proc it does nothing, and processes
 * that vanish or belong to another user are skipped. A process that cleared its environment is not found.
 */
export function killSessionProcesses(sessionIds: Iterable<string>, procRoot = '/proc'): KilledProcess[] {
  const markers = new Set([...sessionIds].map((id) => `${SESSION_MARKER}=${id}`));
  const killed = new Map<number, KilledProcess>();
  if (markers.size === 0) return [];

  for (let round = 0; round < MAX_ROUNDS; round++) {
    let names: string[];
    try {
      names = fs.readdirSync(procRoot);
    } catch {
      break;
    }
    let found = false;
    for (const name of names) {
      const pid = Number(name);
      // PID 1 is the container's init; our own process is never a leftover.
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || killed.has(pid)) continue;
      const dir = path.join(procRoot, name);
      if (!read(path.join(dir, 'environ'))?.split('\0').some((entry) => markers.has(entry))) continue;
      // Read before the kill: a dead process has no command line.
      const command = oneLine((read(path.join(dir, 'cmdline')) ?? '').replaceAll('\0', ' '));
      const pgid = processGroupOf(read(path.join(dir, 'stat')));
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        continue;
      }
      killed.set(pid, { pid, pgid, command });
      found = true;
    }
    if (!found) break;
  }
  return [...killed.values()];
}

/** The command lines for a log line, bounded in number and length. */
export function describeProcesses(processes: KilledProcess[]): string[] {
  const lines = processes.slice(0, LOGGED_PROCESSES).map((entry) => `${entry.pid}: ${truncate(entry.command, LOGGED_COMMAND_LENGTH)}`);
  if (processes.length > LOGGED_PROCESSES) lines.push(`and ${processes.length - LOGGED_PROCESSES} more`);
  return lines;
}
