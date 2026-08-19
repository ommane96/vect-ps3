/**
 * STAGE 4 - STORM DETECTION
 * ============================================================================
 * The cooldown matrix handles ONE incident being noisy. Storm mode handles a
 * whole SERVICE falling over, which looks different: either one fingerprint
 * erupting everywhere at once, or a dozen unrelated fingerprints lighting up
 * together because the thing underneath them died.
 *
 * Two triggers, both evaluated on every ingest:
 *
 *   1. EVENT RATE       - one fingerprint exceeds 50 events in 10 seconds.
 *                         "the same failure, everywhere, right now"
 *   2. FINGERPRINT SPREAD - more than 5 distinct fingerprints in one service are
 *                         simultaneously active within the same 10 seconds.
 *                         "everything in this service is broken at once"
 *
 * When either trips, the service escalates to a single aggregate incident
 * titled "Service Degradation: <service>". Its children are MUTED: their events
 * still count, still update their own sparklines and counters, and still show in
 * the incident feed - but they stop producing notifications, and their volume
 * rolls up into the aggregate. That is the 500-notifications-to-1 step.
 *
 * WHAT STORM MODE MAY NOT DO
 * --------------------------
 * It may not suppress a first-ever notification. A fingerprint nobody has seen
 * before fires immediately even in the middle of a storm - see the safety
 * guarantee in cooldown.ts. This is not an edge case, it is the whole demo: the
 * one alert that actually matters arrives DURING the noise, and gets through.
 * Storm mode only silences repeat digests of fingerprints already reported.
 *
 * EXIT
 * ----
 * A storm ends once neither trigger has fired for `exitAfterMs` (30s). Children
 * are unmuted and resume their normal cooldown schedule, and the aggregate
 * incident is left to auto-resolve like any other.
 */

import {
  DEFAULT_STORM_CONFIG,
  type StormConfig,
  type StormTrigger,
} from '@afr/shared';
import type { Incident, IncidentStore } from '../store/incidentStore.js';

/** Fingerprint key used for a service's aggregate incident. */
export const stormFingerprint = (service: string) => `storm:${service}`;

export interface ActiveStorm {
  service: string;
  incidentId: string;
  trigger: StormTrigger;
  startedAt: number;
  /** Last time a trigger condition was observed; drives the exit timer. */
  lastTriggeredAt: number;
}

export type StormEvent =
  | { type: 'storm-started'; storm: ActiveStorm; incident: Incident; mutedChildren: Incident[] }
  | { type: 'storm-ended'; storm: ActiveStorm; incident: Incident; unmutedChildren: Incident[] };

export class StormDetector {
  private readonly storms = new Map<string, ActiveStorm>();

  constructor(
    private readonly store: IncidentStore,
    private config: StormConfig = DEFAULT_STORM_CONFIG,
  ) {}

  setConfig(config: StormConfig): void {
    this.config = config;
  }

  getConfig(): StormConfig {
    return this.config;
  }

  isStorming(service: string): boolean {
    return this.storms.has(service);
  }

  getStorm(service: string): ActiveStorm | undefined {
    return this.storms.get(service);
  }

  activeStorms(): ActiveStorm[] {
    return [...this.storms.values()];
  }

  /**
   * Evaluate both triggers for the service that just received an event.
   *
   * `incident` is the child the event landed on; its own RateWindow answers
   * trigger 1 in O(1). Trigger 2 walks the service's live incidents, which is
   * bounded by the number of distinct fingerprints - small by construction,
   * because fingerprinting is what keeps that number small.
   */
  private detectTrigger(incident: Incident, now: number): StormTrigger | null {
    // Trigger 1: this one fingerprint is erupting.
    if (!incident.isStorm && incident.rate.count(now) > this.config.eventsPerFingerprint) {
      return 'event-rate';
    }

    // Trigger 2: too many distinct fingerprints hot at the same time.
    let active = 0;
    for (const candidate of this.store.liveInService(incident.service)) {
      if (candidate.isStorm) continue;
      if (now - candidate.lastSeen <= this.config.windowMs) active++;
    }
    if (active > this.config.distinctFingerprints) return 'fingerprint-spread';

    return null;
  }

  /**
   * Called once per ingested event, after the store has folded it in.
   * Returns any storm transition so the caller can notify on it.
   */
  onEvent(incident: Incident, now: number): StormEvent | null {
    const trigger = this.detectTrigger(incident, now);
    const existing = this.storms.get(incident.service);

    if (existing) {
      // Already storming: just keep the exit timer pushed out.
      if (trigger) existing.lastTriggeredAt = now;
      return null;
    }

    if (!trigger) return null;
    return this.start(incident.service, trigger, now);
  }

  /** Escalate a service into storm mode and mute its live children. */
  start(service: string, trigger: StormTrigger, now: number): StormEvent {
    const aggregate = this.store.createIncident({
      fingerprint: stormFingerprint(service),
      service,
      // A storm is by definition the worst thing happening in the service.
      severity: 'critical',
      title: `Service Degradation: ${service}`,
      template: `Service Degradation: ${service}`,
      now,
      isStorm: true,
      stormTrigger: trigger,
    });

    const storm: ActiveStorm = {
      service,
      incidentId: aggregate.id,
      trigger,
      startedAt: now,
      lastTriggeredAt: now,
    };
    this.storms.set(service, storm);

    const mutedChildren = this.adoptChildren(aggregate, now);
    return { type: 'storm-started', storm, incident: aggregate, mutedChildren };
  }

  /**
   * Mute every live non-storm incident in the service and attach it to the
   * aggregate. Called at storm start and again as new children appear.
   */
  adoptChildren(aggregate: Incident, now: number): Incident[] {
    const adopted: Incident[] = [];
    for (const child of this.store.liveInService(aggregate.service)) {
      if (child.isStorm || child.muted) continue;
      child.muted = true;
      child.stormParentId = aggregate.id;
      aggregate.childIncidentIds?.add(child.id);
      // The aggregate inherits the blast radius of everything it speaks for.
      for (const instance of child.affectedInstances) aggregate.affectedInstances.add(instance);
      adopted.push(child);
    }
    aggregate.lastSeen = Math.max(aggregate.lastSeen, now);
    return adopted;
  }

  /**
   * Roll a muted child's event up into the aggregate so the storm incident's
   * counters reflect the true volume it is standing in for.
   *
   * The pending counters matter as much as the totals: they are what lets the
   * aggregate fire its own periodic digest ("450 more occurrences across 40
   * instances") on its own cooldown schedule. Without them the storm would
   * announce itself once and then go silent while swallowing thousands of
   * events - which is suppression, not summarisation.
   */
  rollUp(aggregate: Incident, instance: string, now: number): void {
    aggregate.eventCount++;
    aggregate.suppressedCount++;
    aggregate.pendingCount++;
    aggregate.pendingInstances.add(instance);
    aggregate.lastSeen = Math.max(aggregate.lastSeen, now);
    aggregate.affectedInstances.add(instance);
    aggregate.sparkline.record(now);
    aggregate.rate.record(now);
  }

  /**
   * End any storm whose triggers have been quiet for `exitAfterMs`.
   * Called from the same periodic sweep that auto-resolves incidents.
   */
  sweep(now: number): StormEvent[] {
    const events: StormEvent[] = [];
    for (const [service, storm] of this.storms) {
      if (now - storm.lastTriggeredAt < this.config.exitAfterMs) continue;

      const aggregate = this.store.getById(storm.incidentId);
      this.storms.delete(service);

      const unmutedChildren: Incident[] = [];
      for (const child of this.store.liveInService(service)) {
        if (child.isStorm || !child.muted) continue;
        child.muted = false;
        delete child.stormParentId;
        unmutedChildren.push(child);
      }

      if (aggregate) {
        events.push({ type: 'storm-ended', storm, incident: aggregate, unmutedChildren });
      }
    }
    return events;
  }

  reset(): void {
    this.storms.clear();
  }
}
