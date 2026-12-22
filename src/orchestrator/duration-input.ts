import { planCodeHold, type OpenIssue } from '../history/duration-forecast.ts';
import type { BlockerRef } from '../tracker/types.ts';
import { classify } from '../workflow/classify.ts';
import type { PlanItem } from './dispatch-plan.ts';

/** Blocker states that no longer hold an issue (GitHub: closed, merged, all sub-issues closed). */
const RESOLVED = new Set(['CLOSED', 'MERGED', 'SUB_ISSUES_CLOSED']);

export interface DurationInput {
  /** Running sessions; `forced` ones (Start now, extra slot) hold no slot. */
  running: ReadonlyArray<{ identifier: string; state: string; labels: readonly string[]; forced: boolean }>;
  /** The dispatch plan, in its order. */
  plan: readonly PlanItem[];
  /** Labels and blockers of a planned issue (board, else the kept meta); null when unknown. */
  issueOf: (item: PlanItem) => { labels: readonly string[]; blocked_by: readonly BlockerRef[] } | null;
  terminalStates: readonly string[];
}

/**
 * The open issues of the duration forecast, in dispatch order: running sessions first, then the plan. Issues that left
 * the active columns (`inactive`) are left out; paused, held and not dispatchable issues carry their reason.
 */
export function durationOpenIssues(input: DurationInput): OpenIssue[] {
  const out: OpenIssue[] = [];
  const seen = new Set<string>();
  const terminal = new Set(input.terminalStates.map((state) => state.trim().toLowerCase()));
  for (const entry of input.running) {
    if (seen.has(entry.identifier)) continue;
    seen.add(entry.identifier);
    const { complexity, type } = classify(entry.labels);
    out.push({ identifier: entry.identifier, state: entry.state, status: 'running', holdsSlot: !entry.forced, complexity, type, hold: null, notBefore: null, blockers: [] });
  }
  for (const item of input.plan) {
    if (item.reason.code === 'inactive' || seen.has(item.identifier)) continue;
    seen.add(item.identifier);
    const issue = input.issueOf(item);
    const { complexity, type } = classify(issue?.labels ?? []);
    let hold = planCodeHold(item.reason.code);
    let blockers: string[] = [];
    if (item.group === 'blocked' && item.reason.code === 'blocked') {
      const open = (issue?.blocked_by ?? []).filter(
        (blocker) => !RESOLVED.has(blocker.state ?? '') && !terminal.has((blocker.state ?? '').trim().toLowerCase()),
      );
      blockers = open.map((blocker) => blocker.identifier ?? '?');
      if (blockers.length === 0) hold = 'not_dispatchable';
    }
    const status: OpenIssue['status'] =
      item.group === 'blocked' ? 'blocked' : item.group === 'paused' ? 'paused' : item.kind === 'new' ? 'queued' : 'retrying';
    out.push({
      identifier: item.identifier,
      state: item.state,
      status,
      holdsSlot: false,
      complexity,
      type,
      hold,
      notBefore: item.group === 'waiting' ? item.dueAt : null,
      blockers,
    });
  }
  return out;
}
