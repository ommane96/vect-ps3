/**
 * THE PIPELINE
 * ============================================================================
 * Wires the five stages into one call. Every event takes exactly this path:
 *
 *   ingest()
 *     |
 *     1. fingerprint      (pipeline/fingerprint.ts)  -> which problem is this?
 *     2. group            (store/incidentStore.ts)   -> fold into an incident
 *     3. storm check      (pipeline/storm.ts)        -> is the whole service down?
 *     4. cooldown         (pipeline/cooldown.ts)     -> may we speak?
 *     5. sink             (notify/sink.ts)           -> say it
 *
 * The ordering of 3 and 4 matters: storm mode is evaluated FIRST, because it can
 * mute an incident before the cooldown matrix ever gets a say. The one thing it
 * cannot mute is a first-ever notification - that check lives in step 4 and is
 * deliberately unreachable from storm logic.
 */

import { randomUUID } from 'node:crypto';
import {
  DEFAULT_STORM_CONFIG,
  type IngestEvent,
  type Notification,
  type StormConfig,
} from '@afr/shared';
import { IncidentStore, type Incident, type IngestOutcome } from '../store/incidentStore.js';
import {
  CooldownConfig,
  applyNotification,
  applySuppression,
  decideOnEvent,
  decideOnFlush,
  renderDigestText,
  repriceOnEscalation,
} from './cooldown.js';
import { StormDetector, type StormEvent } from './storm.js';
import { FirehoseRecorder, MockSink, type NotificationSink } from '../notify/sink.js';

export interface PipelineEvents {
  onNotification?: (notification: Notification) => void;
  onIncidentChanged?: (incident: Incident) => void;
  onEventIngested?: (outcome: IngestOutcome) => void;
  onStorm?: (event: StormEvent) => void;
}

export interface PipelineResult extends IngestOutcome {
  /** The notification this event caused, if any. */
  notification?: Notification;
  /** True when the event was counted into a cooldown or storm instead of firing. */
  suppressed: boolean;
}

export class AlertPipeline {
  readonly store: IncidentStore;
  readonly cooldown: CooldownConfig;
  readonly storms: StormDetector;
  readonly mockSink: MockSink;
  readonly firehose: FirehoseRecorder;

  private readonly sinks: NotificationSink[];
  /** Pending digest flush timers, keyed by incident id. */
  private readonly flushTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly hooks: PipelineEvents = {},
    options: { extraSinks?: NotificationSink[]; stormConfig?: StormConfig } = {},
  ) {
    this.store = new IncidentStore();
    this.cooldown = new CooldownConfig();
    this.storms = new StormDetector(this.store, options.stormConfig ?? DEFAULT_STORM_CONFIG);
    this.mockSink = new MockSink();
    this.firehose = new FirehoseRecorder();
    this.sinks = [this.mockSink, ...(options.extraSinks ?? [])];
  }

  // -------------------------------------------------------------------------
  // Main path
  // -------------------------------------------------------------------------

  ingest(input: IngestEvent): PipelineResult {
    const now = input.timestamp ?? Date.now();

    // Stages 1 + 2: fingerprint and group.
    const outcome = this.store.ingest(input);
    const incident = outcome.incident;

    // The unfiltered comparison feed sees everything, always. This is the
    // "Without filter" side of the dashboard toggle.
    this.firehose.record(outcome.event);
    this.hooks.onEventIngested?.(outcome);

    // A recurrence after auto-resolve re-opens the incident.
    if (incident.state === 'resolved') incident.state = 'open';

    // Stage 3: storm detection. May mute this incident (and its siblings).
    const stormEvent = this.storms.onEvent(incident, now);
    if (stormEvent) this.onStormTransition(stormEvent, now);

    // A child that appeared after the storm started still needs adopting.
    const storm = this.storms.getStorm(incident.service);
    if (storm && !incident.isStorm && !incident.muted) {
      const aggregate = this.store.getById(storm.incidentId);
      if (aggregate) this.storms.adoptChildren(aggregate, now);
    }

    // Stage 4: cooldown.
    const result = this.decideAndDeliver(incident, input.instance, now, outcome);

    // Escalation can shorten an open cooldown window (warn -> critical).
    if (!result.notification && outcome.severityEscalated) {
      const eligibleNow = repriceOnEscalation(incident, now, this.cooldown.get());
      if (eligibleNow) this.flush(incident.id, now);
      else this.scheduleFlush(incident, now);
    }

    this.hooks.onIncidentChanged?.(incident);
    return result;
  }

  /**
   * Stage 4 + 5 for a single event. Split out because the storm path and the
   * normal path converge here, and because it keeps `ingest` readable.
   */
  private decideAndDeliver(
    incident: Incident,
    instance: string,
    now: number,
    outcome: IngestOutcome,
  ): PipelineResult {
    const decision = decideOnEvent(incident, now, this.cooldown.get());

    // THE SAFETY GUARANTEE, made structural: a first-ever notification (tier 0)
    // is decided before any mute is consulted, so no amount of storm or
    // cooldown state can swallow a brand-new fingerprint.
    const isFirstEver = decision.action === 'notify' && decision.kind === 'new';

    if (!isFirstEver && incident.muted) {
      // Muted by storm mode: count it here, and roll it up into the aggregate
      // so the "Service Degradation" incident carries the real volume.
      applySuppression(incident, instance);
      const storm = this.storms.getStorm(incident.service);
      const aggregate = storm ? this.store.getById(storm.incidentId) : undefined;
      if (aggregate) {
        this.storms.rollUp(aggregate, instance, now);
        // The aggregate digests on its own cooldown, so the storm thread keeps
        // reporting volume instead of going quiet after its opening message.
        this.scheduleFlush(aggregate, now);
        this.hooks.onIncidentChanged?.(aggregate);
      }
      return { ...outcome, suppressed: true };
    }

    if (decision.action === 'suppress') {
      applySuppression(incident, instance);
      this.scheduleFlush(incident, now);
      return { ...outcome, suppressed: true };
    }

    const notification = this.fire(incident, now, {
      kind: decision.kind,
      occurrences: decision.occurrences,
      instances: decision.instances,
    });
    return { ...outcome, notification, suppressed: false };
  }

  // -------------------------------------------------------------------------
  // Digest flushing
  // -------------------------------------------------------------------------

  /**
   * Arrange for a digest to fire when the current cooldown window closes.
   *
   * Without this timer, a burst that stops mid-cooldown would never report its
   * tail: the digest only rides on a later event, and there is no later event.
   * One timer per incident, replaced rather than stacked.
   */
  private scheduleFlush(incident: Incident, now: number): void {
    if (this.flushTimers.has(incident.id)) return;
    const delay = Math.max(0, incident.nextEligibleAt - now);
    const timer = setTimeout(() => {
      this.flushTimers.delete(incident.id);
      this.flush(incident.id, Date.now());
    }, delay);
    timer.unref?.();
    this.flushTimers.set(incident.id, timer);
  }

  /** Fire the digest owed by an expired cooldown window, if any. */
  flush(incidentId: string, now = Date.now()): Notification | undefined {
    const timer = this.flushTimers.get(incidentId);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(incidentId);
    }

    const incident = this.store.getById(incidentId);
    if (!incident) return undefined;
    // A muted child stays silent; its volume is the storm's to report.
    if (incident.muted) return undefined;

    const decision = decideOnFlush(incident, now);
    if (!decision || decision.action !== 'notify') return undefined;

    const notification = this.fire(incident, now, {
      kind: 'digest',
      occurrences: decision.occurrences,
      instances: decision.instances,
    });
    this.hooks.onIncidentChanged?.(incident);
    return notification;
  }

  // -------------------------------------------------------------------------
  // Storm transitions
  // -------------------------------------------------------------------------

  private onStormTransition(event: StormEvent, now: number): void {
    this.hooks.onStorm?.(event);

    if (event.type === 'storm-started') {
      const reason =
        event.storm.trigger === 'event-rate'
          ? 'one fingerprint erupting across the fleet'
          : 'multiple fingerprints failing simultaneously';
      this.fire(event.incident, now, {
        kind: 'storm',
        text: `Storm detected (${reason}). Muting ${event.mutedChildren.length} child incident${
          event.mutedChildren.length === 1 ? '' : 's'
        }; further updates will be summarised here.`,
      });
      for (const child of event.mutedChildren) this.hooks.onIncidentChanged?.(child);
      return;
    }

    this.fire(event.incident, now, {
      kind: 'storm-resolved',
      text: `Storm over. ${event.incident.eventCount.toLocaleString()} events across ${event.incident.affectedInstances.size} instances were folded into this incident. ${event.unmutedChildren.length} child incident${
        event.unmutedChildren.length === 1 ? '' : 's'
      } unmuted.`,
    });
    for (const child of event.unmutedChildren) this.hooks.onIncidentChanged?.(child);
  }

  // -------------------------------------------------------------------------
  // Delivery
  // -------------------------------------------------------------------------

  /** Build, record and deliver one notification. The only place sinks are called. */
  private fire(
    incident: Incident,
    now: number,
    spec: {
      kind: Notification['kind'];
      occurrences?: number;
      instances?: number;
      text?: string;
    },
  ): Notification {
    const isFirstEver = spec.kind === 'new';
    const tierAtSend = incident.tier;
    // Fired while the service was storming? A first-ever alert that survives
    // that is the safety guarantee doing its job, and the UI highlights it.
    const duringStorm = this.storms.isStorming(incident.service);

    const text =
      spec.text ??
      (spec.kind === 'digest'
        ? renderDigestText(spec.occurrences ?? 0, spec.instances ?? 0)
        : `First occurrence on ${incident.service} (${incident.affectedInstances.size} instance${
            incident.affectedInstances.size === 1 ? '' : 's'
          }).`);

    const notification: Notification = {
      id: randomUUID(),
      kind: spec.kind,
      incidentId: incident.id,
      // Threading key is the incident, so every digest lands under the original.
      threadKey: incident.id,
      fingerprint: incident.fingerprint,
      service: incident.service,
      severity: incident.severity,
      title: incident.title,
      text,
      timestamp: now,
      tier: tierAtSend,
      eventCount: incident.eventCount,
      instanceCount: incident.affectedInstances.size,
      ...(spec.kind === 'digest'
        ? { digest: { occurrences: spec.occurrences ?? 0, instances: spec.instances ?? 0 } }
        : {}),
      isFirstEver,
      duringStorm,
    };

    // `storm-resolved` closes a thread rather than opening a cooldown window.
    if (spec.kind !== 'storm-resolved') {
      applyNotification(incident, now, this.cooldown.get());
    }
    this.store.recordNotification(incident);

    for (const sink of this.sinks) {
      void sink.deliver(notification);
    }
    this.hooks.onNotification?.(notification);
    return notification;
  }

  // -------------------------------------------------------------------------
  // Periodic maintenance
  // -------------------------------------------------------------------------

  /** Auto-resolve quiet incidents and end storms whose triggers have gone cold. */
  sweep(now = Date.now()): void {
    for (const event of this.storms.sweep(now)) this.onStormTransition(event, now);
    for (const incident of this.store.sweep(now)) this.hooks.onIncidentChanged?.(incident);
  }

  reset(): void {
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
    this.store.reset();
    this.storms.reset();
    this.mockSink.reset();
    this.firehose.reset();
    this.cooldown.reset();
  }

  shutdown(): void {
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
  }
}
