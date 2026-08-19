/**
 * STAGE 3 - THE COOLDOWN MATRIX
 * ============================================================================
 * This is the part that actually turns volume into quiet. Fingerprinting says
 * "these 500 events are one problem"; the cooldown matrix says "and you only
 * need to hear about it 3 times, not 500."
 *
 * The matrix is a 2D lookup: SEVERITY x ESCALATION TIER.
 *
 *   tier = how many notifications this incident has ALREADY fired.
 *
 *   tier 0 -> instant, for every severity      (never notified: this is news)
 *   tier 1 -> critical 30s | error 2m  | warn 5m  | info 15m
 *   tier 2 -> critical 2m  | error 10m | warn 30m | info 1h
 *   tier 3+-> critical 5m  | error 30m | warn 2h  | info 6h
 *
 * Two axes, two intuitions, and they compose:
 *   - Severity axis: the worse it is, the more often you are willing to be told.
 *   - Tier axis: the more you have already been told, the less a repeat is worth.
 *     An incident that has paged you three times is a known problem; the fourth
 *     page adds nothing that the dashboard is not already showing.
 *
 * THE SAFETY GUARANTEE
 * --------------------
 * Tier 0 is hard-coded to 0ms at every severity, and nothing in this system may
 * override it - not a cooldown, not storm mode. A fingerprint that has never
 * been seen before ALWAYS fires immediately. That is what makes this a filter
 * and not a gamble: the failure mode we refuse to have is swallowing a novel
 * critical error because the service happened to be noisy at the time.
 *
 * SUPPRESSED, NOT DROPPED
 * -----------------------
 * Events arriving inside a cooldown window are counted, not discarded. When the
 * window expires, if anything accumulated, ONE digest fires:
 *
 *     "47 more occurrences across 12 instances."
 *
 * So the information still reaches the human - it just arrives as one line
 * instead of forty-seven pages.
 */

import {
  DEFAULT_COOLDOWN_MATRIX,
  MAX_TIER,
  type CooldownMatrix,
  type Severity,
} from '@afr/shared';
import type { Incident } from '../store/incidentStore.js';

/**
 * Look up the quiet period that applies after an incident's `tier`th
 * notification. Tiers past MAX_TIER clamp to the last column, which is what
 * makes the table's "3+" row work.
 */
export function cooldownFor(
  matrix: CooldownMatrix,
  severity: Severity,
  tier: number,
): number {
  const row = matrix[severity];
  const index = Math.max(0, Math.min(tier, MAX_TIER));
  return row[index as 0 | 1 | 2 | 3];
}

export type CooldownDecision =
  /** Fire now. `kind` distinguishes the first-ever alert from a rolled-up digest. */
  | { action: 'notify'; kind: 'new' | 'digest'; occurrences: number; instances: number }
  /** Stay quiet. The caller should schedule a flush at `flushAt`. */
  | { action: 'suppress'; flushAt: number };

/**
 * Decide what to do about an incident that just received an event.
 *
 * Pure: it reads incident state and the matrix, and returns an intent. All
 * mutation happens in `applyNotification` / `applySuppression`, which keeps the
 * policy trivially unit-testable without timers or a running server.
 */
export function decideOnEvent(
  incident: Incident,
  now: number,
  matrix: CooldownMatrix = DEFAULT_COOLDOWN_MATRIX,
): CooldownDecision {
  // Tier 0 - never notified. Fires unconditionally. See THE SAFETY GUARANTEE.
  if (incident.tier === 0) {
    return { action: 'notify', kind: 'new', occurrences: 0, instances: 0 };
  }

  // Outside the cooldown window: fire, rolling up anything that accumulated.
  if (now >= incident.nextEligibleAt) {
    return {
      action: 'notify',
      kind: 'digest',
      occurrences: incident.pendingCount,
      instances: incident.pendingInstances.size,
    };
  }

  // Inside the window: count it and come back when the window closes.
  return { action: 'suppress', flushAt: incident.nextEligibleAt };
}

/**
 * Decide whether a cooldown window that has just expired owes a digest.
 * Called by the flush timer, so a digest still lands when traffic has stopped -
 * without it, an incident that goes quiet mid-cooldown would silently lose its
 * tail of suppressed events.
 */
export function decideOnFlush(
  incident: Incident,
  now: number,
): CooldownDecision | null {
  if (now < incident.nextEligibleAt) return null; // window still open
  if (incident.pendingCount === 0) return null; // nothing accumulated: stay quiet
  return {
    action: 'notify',
    kind: 'digest',
    occurrences: incident.pendingCount,
    instances: incident.pendingInstances.size,
  };
}

/** Record that an event was swallowed by the current cooldown window. */
export function applySuppression(incident: Incident, instance: string): void {
  incident.suppressedCount++;
  incident.pendingCount++;
  incident.pendingInstances.add(instance);
  incident.state = 'cooling';
}

/**
 * Commit a notification: bump the tier, open the next cooldown window, and
 * clear the pending digest counters.
 *
 * The new window is looked up at the POST-increment tier, so the table reads
 * naturally: after the 1st notification you are in the tier-1 row.
 */
export function applyNotification(
  incident: Incident,
  now: number,
  matrix: CooldownMatrix = DEFAULT_COOLDOWN_MATRIX,
): void {
  incident.tier++;
  incident.lastNotifiedAt = now;
  incident.cooldownMs = cooldownFor(matrix, incident.severity, incident.tier);
  incident.nextEligibleAt = now + incident.cooldownMs;
  incident.pendingCount = 0;
  incident.pendingInstances.clear();
  incident.state = incident.cooldownMs > 0 ? 'cooling' : 'open';
}

/**
 * Re-price an open cooldown window after the incident's severity escalated.
 *
 * A `warn` incident that turns out to be `critical` should not sit out the
 * remaining 5 minutes of a warn-tier window. We recompute the window against
 * the ORIGINAL notification time, so escalation can only ever shorten the wait,
 * never extend it. Returns true when the incident became eligible immediately.
 */
export function repriceOnEscalation(
  incident: Incident,
  now: number,
  matrix: CooldownMatrix = DEFAULT_COOLDOWN_MATRIX,
): boolean {
  if (incident.tier === 0) return false; // nothing fired yet; tier 0 is instant anyway

  const repriced = cooldownFor(matrix, incident.severity, incident.tier);
  const candidate = incident.lastNotifiedAt + repriced;
  if (candidate >= incident.nextEligibleAt) return false; // not shorter; leave it

  incident.cooldownMs = repriced;
  incident.nextEligibleAt = candidate;
  return now >= candidate;
}

/** Human-readable digest body. This is the line judges will read in the demo. */
export function renderDigestText(occurrences: number, instances: number): string {
  const o = `${occurrences.toLocaleString()} more occurrence${occurrences === 1 ? '' : 's'}`;
  const i = `${instances.toLocaleString()} instance${instances === 1 ? '' : 's'}`;
  return `${o} across ${i}.`;
}

/**
 * Runtime-editable copy of the matrix, so the dashboard can mutate it live and
 * judges can watch behaviour change without a restart.
 */
export class CooldownConfig {
  private matrix: CooldownMatrix;

  constructor(initial: CooldownMatrix = DEFAULT_COOLDOWN_MATRIX) {
    this.matrix = structuredClone(initial);
  }

  get(): CooldownMatrix {
    return this.matrix;
  }

  /**
   * Apply a partial update. Tier 0 is pinned to 0 no matter what is submitted -
   * the safety guarantee is not user-editable, by design.
   */
  update(patch: Partial<Record<Severity, number[]>>): CooldownMatrix {
    for (const [severity, row] of Object.entries(patch) as Array<[Severity, number[]]>) {
      const current = this.matrix[severity];
      if (!current) continue;
      for (let tier = 0; tier <= MAX_TIER; tier++) {
        const value = row[tier];
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue;
        current[tier as 0 | 1 | 2 | 3] = tier === 0 ? 0 : value;
      }
      current[0] = 0; // belt and braces
    }
    return this.matrix;
  }

  reset(): CooldownMatrix {
    this.matrix = structuredClone(DEFAULT_COOLDOWN_MATRIX);
    return this.matrix;
  }
}
