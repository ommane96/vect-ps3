/**
 * End-to-end pipeline behaviour: fingerprint -> group -> storm -> cooldown -> sink.
 *
 * These use fake timers so digest flushes and storm exits can be driven
 * deterministically rather than waited on.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_STORM_CONFIG, type Notification, type Severity } from '@afr/shared';
import { AlertPipeline } from '../src/pipeline/pipeline.js';

/**
 * Genuinely different failures. NOT "failure number 1/2/3" - those normalize to
 * one template and fold into a single fingerprint, which is the fingerprinter
 * working correctly and would test nothing here.
 */
const DISTINCT_FAILURES = [
  'Connection timeout to db-primary after 3000ms',
  'Redis eviction backlog exceeded soft limit',
  'TLS handshake failed with upstream payments gateway',
  'Kafka consumer group rebalance stalled',
  'Disk write latency above threshold on volume vol-a',
  'Feature flag service returned malformed payload',
  'Session cache deserialization error',
  'Outbound webhook queue depth critical',
];

const T0 = 1_800_000_000_000;

let pipeline: AlertPipeline;
let notifications: Notification[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  notifications = [];
  pipeline = new AlertPipeline({ onNotification: (n) => notifications.push(n) });
});

afterEach(() => {
  pipeline.shutdown();
  vi.useRealTimers();
});

const send = (over: Partial<Parameters<AlertPipeline['ingest']>[0]> = {}) =>
  pipeline.ingest({
    service: 'checkout-api',
    instance: 'pod-7f3a',
    severity: 'error' as Severity,
    message: 'Connection timeout to db-primary after 3000ms (attempt 47)',
    ...over,
  });

/**
 * Swap in a pipeline whose storm thresholds are unreachable, to test the
 * cooldown matrix in isolation. Without this a 200-event burst trips storm
 * mode, which is correct behaviour but a different code path.
 */
const withoutStormDetection = () => {
  pipeline.shutdown();
  notifications = [];
  pipeline = new AlertPipeline(
    { onNotification: (n) => notifications.push(n) },
    {
      stormConfig: {
        ...DEFAULT_STORM_CONFIG,
        eventsPerFingerprint: Number.MAX_SAFE_INTEGER,
        distinctFingerprints: Number.MAX_SAFE_INTEGER,
      },
    },
  );
};

/** Advance both the fake clock and the system time the pipeline reads. */
const advance = (ms: number) => {
  vi.setSystemTime(Date.now() + ms);
  vi.advanceTimersByTime(ms);
};

describe('first event always notifies', () => {
  it('fires immediately for a brand-new fingerprint', () => {
    const result = send();
    expect(result.notification).toBeDefined();
    expect(result.notification!.kind).toBe('new');
    expect(result.notification!.isFirstEver).toBe(true);
    expect(result.suppressed).toBe(false);
  });

  it('fires immediately at EVERY severity', () => {
    for (const severity of ['critical', 'error', 'warn', 'info'] as Severity[]) {
      const result = send({ severity, message: `novel failure in ${severity} mode` });
      expect(result.notification?.kind).toBe('new');
    }
    expect(notifications).toHaveLength(4);
  });
});

describe('repeat suppression', () => {
  it('collapses a burst into one notification plus one digest', () => {
    withoutStormDetection();
    send({ severity: 'critical' }); // tier 0 -> fires, opens a 30s window
    // Same template as the default message, so these fold into that incident.
    for (let i = 0; i < 200; i++) {
      send({
        severity: 'critical',
        instance: `pod-${i % 12}`,
        message: `Connection timeout to db-primary after ${i}ms (attempt ${i})`,
      });
    }

    expect(pipeline.store.list()).toHaveLength(1); // one fingerprint, not two
    expect(notifications).toHaveLength(1); // still just the original
    const incident = pipeline.store.list()[0]!;
    expect(incident.eventCount).toBe(201);
    expect(incident.pendingCount).toBe(200);

    advance(30_000); // window closes; the flush timer fires the digest
    expect(notifications).toHaveLength(2);
    expect(notifications[1]!.kind).toBe('digest');
    expect(notifications[1]!.text).toBe('200 more occurrences across 12 instances.');
  });

  it('fires the digest even when traffic stops mid-cooldown', () => {
    send({ severity: 'critical' });
    send({ severity: 'critical', instance: 'pod-b' });
    // No further events at all - the timer must still deliver the tail.
    advance(31_000);
    expect(notifications.map((n) => n.kind)).toEqual(['new', 'digest']);
    expect(notifications[1]!.digest).toEqual({ occurrences: 1, instances: 1 });
  });

  it('stays quiet when a window expires with nothing suppressed', () => {
    send({ severity: 'critical' });
    advance(120_000);
    expect(notifications).toHaveLength(1);
  });

  it('threads digests under the original alert in the mock sink', () => {
    send({ severity: 'critical' });
    for (let i = 0; i < 5; i++) send({ severity: 'critical', instance: `pod-${i}` });
    advance(30_000);

    const threads = pipeline.mockSink.listThreads();
    expect(threads).toHaveLength(1);
    expect(threads[0]!.parent.kind).toBe('new');
    expect(threads[0]!.replies).toHaveLength(1);
    expect(threads[0]!.replies[0]!.kind).toBe('digest');
  });

  it('escalates through the tiers as the incident keeps repeating', () => {
    send({ severity: 'critical' });
    for (const window of [30_000, 120_000, 300_000]) {
      send({ severity: 'critical', instance: 'pod-x' });
      advance(window);
    }
    expect(notifications.map((n) => n.kind)).toEqual(['new', 'digest', 'digest', 'digest']);
    expect(notifications.map((n) => n.tier)).toEqual([0, 1, 2, 3]);
  });
});

describe('the noise reduction ratio', () => {
  it('turns thousands of events into a handful of notifications', () => {
    send({ severity: 'critical' });
    for (let i = 0; i < 5_000; i++) {
      send({ severity: 'critical', instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    advance(30_000);

    const stats = pipeline.store.stats();
    expect(stats.eventsIngested).toBe(5_001);
    expect(stats.notificationsSent).toBeLessThan(10);
    expect(stats.noiseReductionRatio).toBeGreaterThan(0.99);
  });
});

describe('storm detection - trigger 1: one fingerprint erupting', () => {
  it('escalates to an aggregate incident past 50 events in 10s', () => {
    for (let i = 0; i < 60; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }

    const storm = pipeline.storms.getStorm('checkout-api');
    expect(storm).toBeDefined();
    expect(storm!.trigger).toBe('event-rate');

    const aggregate = pipeline.store.getById(storm!.incidentId)!;
    expect(aggregate.isStorm).toBe(true);
    expect(aggregate.title).toBe('Service Degradation: checkout-api');
    expect(aggregate.severity).toBe('critical');
  });

  it('mutes the child and rolls its volume into the aggregate', () => {
    for (let i = 0; i < 200; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }

    const child = pipeline.store.list().find((i) => !i.isStorm)!;
    expect(child.muted).toBe(true);
    expect(child.stormParentId).toBeDefined();

    const aggregate = pipeline.store.getById(child.stormParentId!)!;
    expect(aggregate.childIncidentIds!.has(child.id)).toBe(true);
    expect(aggregate.eventCount).toBeGreaterThan(100);
    expect(aggregate.affectedInstances.size).toBe(40);
  });

  it('turns 500 events into a small number of notifications', () => {
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    // One for the original error, one for the storm. Nothing else.
    expect(notifications).toHaveLength(2);
    expect(notifications.map((n) => n.kind)).toEqual(['new', 'storm']);
  });

  it('keeps a muted child silent even when its cooldown expires', () => {
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    const child = pipeline.store.list().find((i) => !i.isStorm)!;
    const before = notifications.length;

    advance(150_000); // long past every cooldown window

    // The aggregate may (and should) keep digesting. The CHILD must not: its
    // volume is the storm's to report, so it contributes zero notifications.
    const after = notifications.slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.some((n) => n.incidentId === child.id)).toBe(false);
    expect(child.notificationsSent).toBe(1); // just its original 'new'
  });
});

describe('storm detection - trigger 2: many fingerprints at once', () => {
  it('escalates when more than 5 distinct fingerprints are active together', () => {
    for (let i = 0; i < 7; i++) {
      send({ message: DISTINCT_FAILURES[i]!, instance: `pod-${i}` });
    }
    const storm = pipeline.storms.getStorm('checkout-api');
    expect(storm).toBeDefined();
    expect(storm!.trigger).toBe('fingerprint-spread');
  });

  it('does not escalate at exactly 5', () => {
    for (let i = 0; i < 5; i++) {
      send({ message: DISTINCT_FAILURES[i]!, instance: `pod-${i}` });
    }
    expect(pipeline.storms.isStorming('checkout-api')).toBe(false);
  });

  it('does not let one service drag another into a storm', () => {
    for (let i = 0; i < 60; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    expect(pipeline.storms.isStorming('checkout-api')).toBe(true);
    expect(pipeline.storms.isStorming('search-api')).toBe(false);
  });
});

describe('THE DEMO MOMENT: a novel critical error during a storm', () => {
  it('fires immediately even while the service is muted by a storm', () => {
    // 500-event duplicate storm across the fleet.
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    expect(pipeline.storms.isStorming('checkout-api')).toBe(true);
    const noiseCount = notifications.length;

    // The planted incident: never-before-seen, exactly once, mid-storm.
    const result = send({
      severity: 'error',
      instance: 'pod-11',
      message: 'Payment capture rejected: settlement account frozen by processor',
    });

    expect(result.notification).toBeDefined();
    expect(result.notification!.kind).toBe('new');
    expect(result.notification!.isFirstEver).toBe(true);
    expect(result.suppressed).toBe(false);
    expect(notifications).toHaveLength(noiseCount + 1);
    expect(notifications.at(-1)!.title).toContain('settlement account frozen');
  });

  it('gets through at every severity, not just critical', () => {
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    for (const severity of ['critical', 'error', 'warn', 'info'] as Severity[]) {
      const result = send({ severity, message: `brand new ${severity} problem never seen before` });
      expect(result.notification?.isFirstEver).toBe(true);
    }
  });

  it('but its SECOND occurrence is folded into the storm like everything else', () => {
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    send({ message: 'Payment capture rejected: settlement account frozen' });
    const after = notifications.length;

    send({ message: 'Payment capture rejected: settlement account frozen' });
    expect(notifications).toHaveLength(after); // silent
  });
});

describe('the storm aggregate keeps reporting volume', () => {
  it('digests the rolled-up volume on its own cooldown instead of going silent', () => {
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    expect(notifications.map((n) => n.kind)).toEqual(['new', 'storm']);

    const storm = pipeline.storms.getStorm('checkout-api')!;
    const aggregate = pipeline.store.getById(storm.incidentId)!;
    expect(aggregate.pendingCount).toBeGreaterThan(400);

    // Storm incidents are critical, so tier 1 is a 30s window.
    advance(30_000);

    const digests = notifications.filter((n) => n.kind === 'digest');
    expect(digests).toHaveLength(1);
    expect(digests[0]!.incidentId).toBe(aggregate.id);
    expect(digests[0]!.digest!.instances).toBe(40);
    expect(digests[0]!.digest!.occurrences).toBeGreaterThan(400);
  });

  it('threads that digest under the storm alert, not as a new message', () => {
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    advance(30_000);

    const storm = pipeline.storms.getStorm('checkout-api')!;
    const thread = pipeline.mockSink.listThreads().find((t) => t.threadKey === storm.incidentId)!;
    expect(thread.parent.kind).toBe('storm');
    expect(thread.replies.map((r) => r.kind)).toContain('digest');
  });
});

describe('storm exit', () => {
  it('unmutes children and announces the total once the service calms down', () => {
    for (let i = 0; i < 500; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }

    advance(35_000); // past exitAfterMs with no further events
    pipeline.sweep(Date.now());

    expect(pipeline.storms.isStorming('checkout-api')).toBe(false);
    const child = pipeline.store.list().find((i) => !i.isStorm)!;
    expect(child.muted).toBe(false);

    const resolved = notifications.filter((n) => n.kind === 'storm-resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.text).toContain('were folded into this incident');
  });

  it('stays in storm mode while the trigger keeps firing', () => {
    for (let i = 0; i < 60; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    for (let tick = 0; tick < 4; tick++) {
      advance(10_000);
      for (let i = 0; i < 60; i++) {
        send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
      }
      pipeline.sweep(Date.now());
    }
    expect(pipeline.storms.isStorming('checkout-api')).toBe(true);
  });
});

describe('the firehose (the "without filter" comparison)', () => {
  it('records every single event regardless of filtering', () => {
    for (let i = 0; i < 300; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    expect(pipeline.firehose.totalCount()).toBe(300);
    expect(pipeline.mockSink.count()).toBeLessThan(5);
  });

  it('caps its retained buffer so a storm cannot exhaust memory', () => {
    for (let i = 0; i < 1_000; i++) {
      send({ instance: `pod-${i % 40}`, message: `Connection timeout to db-primary after ${i}ms` });
    }
    expect(pipeline.firehose.list().length).toBeLessThanOrEqual(300);
    expect(pipeline.firehose.totalCount()).toBe(1_000);
  });
});

describe('live cooldown edits take effect immediately', () => {
  it('honours a shortened window without a restart', () => {
    pipeline.cooldown.update({ critical: [0, 1_000, 2_000, 3_000] });
    send({ severity: 'critical' });
    send({ severity: 'critical', instance: 'pod-b' });

    advance(1_000);
    expect(notifications.map((n) => n.kind)).toEqual(['new', 'digest']);
  });
});
