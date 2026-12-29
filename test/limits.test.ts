import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { effectiveAgentLimits, heldForOtherRoles, limitsJson, NO_LIMIT_OVERRIDE } from '../src/orchestrator/limits.ts';

/** The formula before #710: every unused reservation of the other roles is held, whatever the limit. */
function heldBefore(role: string, reserved: ReadonlyMap<string, number>, running: ReadonlyMap<string, number>) {
  const unused = [...reserved].filter(([name, count]) => name !== role && count > (running.get(name) ?? 0));
  return { slots: unused.reduce((sum, [name, count]) => sum + count - (running.get(name) ?? 0), 0), roles: unused.map(([name]) => name) };
}

describe('heldForOtherRoles', () => {
  const reserved = new Map([['developer', 1], ['reviewer', 1]]);
  const roles = ['developer', 'reviewer', 'test-engineer'];

  it('holds the same slots as before from 3 slots on with the shipped reservations, whatever runs', () => {
    for (let max = 3; max <= 6; max++) {
      for (let developers = 0; developers <= max; developers++) {
        for (let reviewers = 0; developers + reviewers <= max; reviewers++) {
          for (let testers = 0; developers + reviewers + testers <= max; testers++) {
            const running = new Map([['developer', developers], ['reviewer', reviewers], ['test-engineer', testers]]);
            for (const role of roles) {
              assert.deepEqual(
                heldForOtherRoles(role, { maxConcurrentAgents: max, reservedSlotsByRole: reserved }, running),
                heldBefore(role, reserved, running),
                `${role} at ${max} slots, ${developers}/${reviewers}/${testers} running`,
              );
            }
          }
        }
      }
    }
  });

  it('holds at most one of 2 slots', () => {
    const limits = { maxConcurrentAgents: 2, reservedSlotsByRole: reserved };
    assert.deepEqual(heldForOtherRoles('test-engineer', limits, new Map()), { slots: 1, roles: ['developer', 'reviewer'] });
  });
});
