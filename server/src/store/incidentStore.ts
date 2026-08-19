/**
 * STAGE 2 - INCIDENT GROUPING (in-memory store)
 * ============================================================================
 * One fingerprint == one Incident, for as long as that incident stays alive.
 *
 *   - A brand-new fingerprint creates an Incident.
 *   - An event whose fingerprint already has a live Incident does NOT create a
 *     second one; it increments counters, widens the affected-instance set,
 *     and bumps the current sparkline bucket.
 *   - An incident with no events for AUTO_RESOLVE_MS (2 minutes) is resolved by
 *     a background sweep. A later event with the same fingerprint starts a
 *     *fresh* incident - which is intentional: after two minutes of quiet, a
 *     recurrence is news again.
 *
 * Storage is deliberately in-memory only (Map + fixed-size ring buffers), so
 * nothing has to be installed or running for the demo.
 */

import { randomUUID } from 'node:crypto';
import {
  AUTO_RESOLVE_MS,
  DEFAULT_STORM_CONFIG,
  SEVERITY_RANK,
  SPARKLINE_BUCKETS,
  SPARKLINE_BUCKET_MS,
  type IncidentDto,
  type IncidentState,
  type Severity,
  type StoredEvent,
  type StormTrigger,
} from '@afr/shared';
import { fingerprintEvent } from '../pipeline/fingerprint.js';

/** How many raw events we keep per incident for the "expand" view. */
const RAW_EVENT_BUFFER = 25;

/**
 * Server-side incident. Holds non-serializable structures (Set, ring buffers);
 * `toDto()` flattens it for the wire.
 */
export interface Incident {
  id: string;
  fingerprint: string;
  service: string;
  severity: Severity;
  title: string;
  template: string;
  firstSeen: number;
  lastSeen: number;
  eventCount: number;
  affectedInstances: Set<string>;
  state: IncidentState;
  notificationsSent: number;
  suppressedCount: number;
  /** Ring buffer of events-per-5s-bucket. */
  sparkline: SparklineBuffer;
  /** Ring buffer of the most recent raw events. */
  recentEvents: StoredEvent[];

  // --- stage 3: cooldown state, mutated by pipeline/cooldown.ts ---
  /** Notifications already fired == the escalation tier for the matrix lookup. */
  tier: number;
  lastNotifiedAt: number;
  cooldownMs: number;
  /** Epoch ms at which this incident may notify again. */
  nextEligibleAt: number;
  /** Events suppressed since the last notification, awaiting a digest. */
  pendingCount: number;
  pendingInstances: Set<string>;

  // --- stage 4: storm state, mutated by pipeline/storm.ts ---
  /** Rolling 10s event counter used by the storm rate trigger. */
  rate: RateWindow;
  isStorm: boolean;
  muted: boolean;
  stormParentId?: string;
  /** Storm incidents only: the children they are speaking for. */
  childIncidentIds?: Set<string>;
  stormTrigger?: StormTrigger;
}

/**
 * Rolling event counter over a short window, in 1-second buckets.
 *
 * Same ring-buffer trick as the sparkline, at a finer resolution: storm
 * detection asks "how many events in the last 10 seconds?" on every single
 * ingest, so that question has to be O(1) and allocation-free. Storing
 * timestamps and filtering would make the storm path the slowest part of the
 * hot loop, exactly when the system is under the most load.
 */
export class RateWindow {
  private readonly counts: number[];
  private head = 0;
  private headBucket: number;

  constructor(now: number, private readonly windowMs: number, private readonly bucketMs = 1_000) {
    this.counts = new Array<number>(Math.max(1, Math.ceil(windowMs / bucketMs))).fill(0);
    this.headBucket = Math.floor(now / bucketMs);
  }

  private advanceTo(now: number): void {
    const bucket = Math.floor(now / this.bucketMs);
    if (bucket <= this.headBucket) return;
    const elapsed = Math.min(bucket - this.headBucket, this.counts.length);
    for (let i = 0; i < elapsed; i++) {
      this.head = (this.head + 1) % this.counts.length;
      this.counts[this.head] = 0;
    }
    this.headBucket = bucket;
  }

  record(now: number): void {
    this.advanceTo(now);
    this.counts[this.head] = (this.counts[this.head] ?? 0) + 1;
  }

  /** Events seen within the trailing window ending at `now`. */
  count(now: number): number {
    this.advanceTo(now);
    let total = 0;
    for (const c of this.counts) total += c;
    return total;
  }
}

/**
 * Fixed-width ring buffer of event counts, one slot per SPARKLINE_BUCKET_MS.
 *
 * Rather than storing a timestamp per event and re-bucketing on every read, we
 * keep 60 counters and advance the write head as wall-clock time crosses bucket
 * boundaries, zeroing the slots we skip over. That makes ingest O(1) and keeps
 * memory per incident constant no matter how many events land on it - which is
 * what lets a 500-event/second storm stay cheap.
 */
export class SparklineBuffer {
  private readonly counts = new Array<number>(SPARKLINE_BUCKETS).fill(0);
  private head = 0;
  private headBucket: number;

  constructor(now: number) {
    this.headBucket = Math.floor(now / SPARKLINE_BUCKET_MS);
  }

  /** Advance the write head to `now`, zeroing any buckets that elapsed silently. */
  private advanceTo(now: number): void {
    const bucket = Math.floor(now / SPARKLINE_BUCKET_MS);
    if (bucket <= this.headBucket) return;

    const elapsed = Math.min(bucket - this.headBucket, SPARKLINE_BUCKETS);
    for (let i = 0; i < elapsed; i++) {
      this.head = (this.head + 1) % SPARKLINE_BUCKETS;
      this.counts[this.head] = 0;
    }
    this.headBucket = bucket;
  }

  record(now: number, amount = 1): void {
    this.advanceTo(now);
    this.counts[this.head] = (this.counts[this.head] ?? 0) + amount;
  }

  /** Oldest-first snapshot, always SPARKLINE_BUCKETS long. */
  snapshot(now: number): number[] {
    this.advanceTo(now);
    const out = new Array<number>(SPARKLINE_BUCKETS);
    for (let i = 0; i < SPARKLINE_BUCKETS; i++) {
      // head holds the newest bucket, so walk backwards from head+1.
      out[i] = this.counts[(this.head + 1 + i) % SPARKLINE_BUCKETS] ?? 0;
    }
    return out;
  }
}

export interface IngestOutcome {
  event: StoredEvent;
  incident: Incident;
  /** True when this event opened a new incident (a never-before-seen problem). */
  isNewIncident: boolean;
  /** True when this event raised the incident's severity. Triggers a reprice. */
  severityEscalated: boolean;
}

export class IncidentStore {
  /** Live incidents, keyed by fingerprint. Resolved ones are removed from here. */
  private readonly byFingerprint = new Map<string, Incident>();
  /** Every incident ever created, keyed by id, including resolved ones. */
  private readonly byId = new Map<string, Incident>();

  private eventsIngested = 0;
  private notificationsSent = 0;
  private readonly startedAt = Date.now();

  /**
   * Fingerprint an event and fold it into the matching incident.
   * This is the only mutation path; everything else reads.
   */
  ingest(input: {
    service: string;
    instance: string;
    severity: Severity;
    message: string;
    stack?: string;
    metadata?: Record<string, unknown>;
    timestamp?: number;
  }): IngestOutcome {
    const now = input.timestamp ?? Date.now();
    const { fingerprint, template } = fingerprintEvent({
      service: input.service,
      message: input.message,
      stack: input.stack,
    });

    const event: StoredEvent = {
      id: randomUUID(),
      fingerprint,
      service: input.service,
      instance: input.instance,
      severity: input.severity,
      message: input.message,
      stack: input.stack,
      metadata: input.metadata,
      timestamp: now,
    };
    this.eventsIngested++;

    let incident = this.byFingerprint.get(fingerprint);
    let isNewIncident = false;

    if (!incident) {
      isNewIncident = true;
      // The normalized template makes a better title than the raw message:
      // it is what every event in the group actually has in common.
      incident = this.createIncident({
        fingerprint,
        service: input.service,
        severity: input.severity,
        title: template,
        template,
        now,
      });
    }

    incident.eventCount++;
    incident.lastSeen = Math.max(incident.lastSeen, now);
    incident.affectedInstances.add(input.instance);
    incident.sparkline.record(now);
    incident.rate.record(now);

    // An incident's severity only ever escalates. If the same fingerprint
    // arrives once as `warn` and once as `critical`, the incident is critical.
    let severityEscalated = false;
    if (SEVERITY_RANK[input.severity] > SEVERITY_RANK[incident.severity]) {
      incident.severity = input.severity;
      severityEscalated = true;
    }

    // Newest-first ring buffer of raw events for the expandable UI row.
    incident.recentEvents.unshift(event);
    if (incident.recentEvents.length > RAW_EVENT_BUFFER) {
      incident.recentEvents.length = RAW_EVENT_BUFFER;
    }

    return { event, incident, isNewIncident, severityEscalated };
  }

  /**
   * Allocate a blank incident. Shared by the normal ingest path and by storm
   * aggregation, so a "Service Degradation" incident is a first-class incident
   * with the same counters, sparkline and cooldown state as any other.
   */
  createIncident(args: {
    fingerprint: string;
    service: string;
    severity: Severity;
    title: string;
    template: string;
    now: number;
    isStorm?: boolean;
    stormTrigger?: StormTrigger;
  }): Incident {
    const incident: Incident = {
      id: randomUUID(),
      fingerprint: args.fingerprint,
      service: args.service,
      severity: args.severity,
      title: args.title,
      template: args.template,
      firstSeen: args.now,
      lastSeen: args.now,
      eventCount: 0,
      affectedInstances: new Set<string>(),
      state: 'open',
      notificationsSent: 0,
      suppressedCount: 0,
      sparkline: new SparklineBuffer(args.now),
      recentEvents: [],

      tier: 0,
      lastNotifiedAt: 0,
      cooldownMs: 0,
      nextEligibleAt: 0,
      pendingCount: 0,
      pendingInstances: new Set<string>(),

      rate: new RateWindow(args.now, DEFAULT_STORM_CONFIG.windowMs),
      isStorm: args.isStorm ?? false,
      muted: false,
      ...(args.isStorm ? { childIncidentIds: new Set<string>() } : {}),
      ...(args.stormTrigger ? { stormTrigger: args.stormTrigger } : {}),
    };

    this.byFingerprint.set(incident.fingerprint, incident);
    this.byId.set(incident.id, incident);
    return incident;
  }

  /**
   * Resolve incidents that have been silent for AUTO_RESOLVE_MS.
   * Returns the incidents that changed, so the caller can broadcast them.
   */
  sweep(now = Date.now()): Incident[] {
    const resolved: Incident[] = [];
    for (const [fingerprint, incident] of this.byFingerprint) {
      if (now - incident.lastSeen < AUTO_RESOLVE_MS) continue;
      incident.state = 'resolved';
      // Drop it from the live index so a recurrence opens a fresh incident.
      this.byFingerprint.delete(fingerprint);
      resolved.push(incident);
    }
    return resolved;
  }

  /** Called by the notification stage once it exists (Phase 2). */
  recordNotification(incident: Incident): void {
    incident.notificationsSent++;
    this.notificationsSent++;
  }

  getByFingerprint(fingerprint: string): Incident | undefined {
    return this.byFingerprint.get(fingerprint);
  }

  getById(id: string): Incident | undefined {
    return this.byId.get(id);
  }

  /** All incidents ever seen, newest activity first. */
  list(): Incident[] {
    return [...this.byId.values()].sort((a, b) => b.lastSeen - a.lastSeen);
  }

  liveCount(): number {
    return this.byFingerprint.size;
  }

  /** Live (unresolved) incidents belonging to one service. Used by storm detection. */
  liveInService(service: string): Incident[] {
    const out: Incident[] = [];
    for (const incident of this.byFingerprint.values()) {
      if (incident.service === service) out.push(incident);
    }
    return out;
  }

  /** Every live incident. */
  live(): Incident[] {
    return [...this.byFingerprint.values()];
  }

  stats(now = Date.now()) {
    return {
      eventsIngested: this.eventsIngested,
      notificationsSent: this.notificationsSent,
      noiseReductionRatio:
        this.eventsIngested === 0
          ? 0
          : (this.eventsIngested - this.notificationsSent) / this.eventsIngested,
      incidentsOpen: this.byFingerprint.size,
      incidentsTotal: this.byId.size,
      uptimeMs: now - this.startedAt,
    };
  }

  /** Test / demo helper: wipe everything. */
  reset(): void {
    this.byFingerprint.clear();
    this.byId.clear();
    this.eventsIngested = 0;
    this.notificationsSent = 0;
  }
}

export function toDto(incident: Incident, now = Date.now()): IncidentDto {
  return {
    id: incident.id,
    fingerprint: incident.fingerprint,
    service: incident.service,
    severity: incident.severity,
    title: incident.title,
    template: incident.template,
    firstSeen: incident.firstSeen,
    lastSeen: incident.lastSeen,
    eventCount: incident.eventCount,
    affectedInstances: [...incident.affectedInstances],
    affectedInstanceCount: incident.affectedInstances.size,
    state: incident.state,
    notificationsSent: incident.notificationsSent,
    suppressedCount: incident.suppressedCount,
    sparkline: incident.sparkline.snapshot(now),
    recentEvents: incident.recentEvents,

    tier: incident.tier,
    cooldownMs: incident.cooldownMs,
    nextEligibleAt: incident.nextEligibleAt,
    pendingCount: incident.pendingCount,
    pendingInstanceCount: incident.pendingInstances.size,

    isStorm: incident.isStorm,
    muted: incident.muted,
    ...(incident.stormParentId ? { stormParentId: incident.stormParentId } : {}),
    ...(incident.childIncidentIds ? { childIncidentCount: incident.childIncidentIds.size } : {}),
    ...(incident.stormTrigger ? { stormTrigger: incident.stormTrigger } : {}),
  };
}
