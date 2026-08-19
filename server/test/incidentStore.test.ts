import { beforeEach, describe, expect, it } from 'vitest';
import { AUTO_RESOLVE_MS, SPARKLINE_BUCKETS, SPARKLINE_BUCKET_MS } from '@afr/shared';
import { IncidentStore, SparklineBuffer, toDto } from '../src/store/incidentStore.js';

const T0 = 1_800_000_000_000; // fixed epoch so tests never depend on wall clock

const event = (over: Partial<Parameters<IncidentStore['ingest']>[0]> = {}) => ({
  service: 'checkout-api',
  instance: 'pod-7f3a',
  severity: 'error' as const,
  message: 'Connection timeout to db-primary after 3000ms (attempt 47)',
  timestamp: T0,
  ...over,
});

describe('IncidentStore grouping', () => {
  let store: IncidentStore;
  beforeEach(() => {
    store = new IncidentStore();
  });

  it('creates an incident for a never-before-seen fingerprint', () => {
    const { incident, isNewIncident } = store.ingest(event());
    expect(isNewIncident).toBe(true);
    expect(incident.eventCount).toBe(1);
    expect(store.liveCount()).toBe(1);
  });

  it('folds a cosmetically different repeat into the same incident', () => {
    const first = store.ingest(event());
    const second = store.ingest(
      event({ message: 'Connection timeout to db-primary after 5000ms (attempt 12)' }),
    );
    expect(second.isNewIncident).toBe(false);
    expect(second.incident.id).toBe(first.incident.id);
    expect(second.incident.eventCount).toBe(2);
    expect(store.liveCount()).toBe(1);
  });

  it('folds the same crash across 40 pods into ONE incident with 40 instances', () => {
    for (let i = 0; i < 40; i++) {
      store.ingest(
        event({
          instance: `pod-${i}`,
          message: `Connection timeout to db-primary after ${3000 + i}ms (attempt ${i})`,
          timestamp: T0 + i,
        }),
      );
    }
    expect(store.liveCount()).toBe(1);
    const incident = store.list()[0]!;
    expect(incident.eventCount).toBe(40);
    expect(incident.affectedInstances.size).toBe(40);
  });

  it('keeps genuinely different errors as separate incidents', () => {
    store.ingest(event());
    store.ingest(event({ message: 'Connection refused by db-primary' }));
    expect(store.liveCount()).toBe(2);
  });

  it('escalates severity but never de-escalates it', () => {
    store.ingest(event({ severity: 'warn' }));
    store.ingest(event({ severity: 'critical' }));
    store.ingest(event({ severity: 'info' }));
    expect(store.list()[0]!.severity).toBe('critical');
  });

  it('tracks firstSeen and lastSeen across the group', () => {
    store.ingest(event({ timestamp: T0 }));
    store.ingest(event({ timestamp: T0 + 30_000 }));
    const incident = store.list()[0]!;
    expect(incident.firstSeen).toBe(T0);
    expect(incident.lastSeen).toBe(T0 + 30_000);
  });

  it('keeps a bounded buffer of raw events, newest first', () => {
    for (let i = 0; i < 60; i++) {
      store.ingest(event({ message: `Connection timeout to db-primary after ${i}ms`, timestamp: T0 + i }));
    }
    const incident = store.list()[0]!;
    expect(incident.eventCount).toBe(60);
    expect(incident.recentEvents.length).toBe(25);
    expect(incident.recentEvents[0]!.timestamp).toBe(T0 + 59);
  });
});

describe('auto-resolve', () => {
  let store: IncidentStore;
  beforeEach(() => {
    store = new IncidentStore();
  });

  it('leaves an incident open while it is still noisy', () => {
    store.ingest(event({ timestamp: T0 }));
    expect(store.sweep(T0 + AUTO_RESOLVE_MS - 1)).toHaveLength(0);
    expect(store.liveCount()).toBe(1);
  });

  it('resolves after 2 minutes of silence', () => {
    store.ingest(event({ timestamp: T0 }));
    const resolved = store.sweep(T0 + AUTO_RESOLVE_MS);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.state).toBe('resolved');
    expect(store.liveCount()).toBe(0);
  });

  it('opens a FRESH incident when the same fingerprint recurs after resolution', () => {
    const first = store.ingest(event({ timestamp: T0 }));
    store.sweep(T0 + AUTO_RESOLVE_MS);
    const second = store.ingest(event({ timestamp: T0 + AUTO_RESOLVE_MS + 1 }));
    expect(second.isNewIncident).toBe(true);
    expect(second.incident.id).not.toBe(first.incident.id);
    // Both remain queryable by id; only one is live.
    expect(store.list()).toHaveLength(2);
    expect(store.liveCount()).toBe(1);
  });
});

describe('SparklineBuffer', () => {
  it('counts events into the current 5s bucket', () => {
    const buf = new SparklineBuffer(T0);
    buf.record(T0);
    buf.record(T0 + 1000);
    const snap = buf.snapshot(T0 + 2000);
    expect(snap).toHaveLength(SPARKLINE_BUCKETS);
    expect(snap.at(-1)).toBe(2);
  });

  it('separates events that land in different buckets', () => {
    const buf = new SparklineBuffer(T0);
    buf.record(T0);
    buf.record(T0 + SPARKLINE_BUCKET_MS);
    const snap = buf.snapshot(T0 + SPARKLINE_BUCKET_MS);
    expect(snap.at(-1)).toBe(1);
    expect(snap.at(-2)).toBe(1);
  });

  it('zeroes buckets that elapsed with no events', () => {
    const buf = new SparklineBuffer(T0);
    buf.record(T0, 5);
    const snap = buf.snapshot(T0 + 3 * SPARKLINE_BUCKET_MS);
    expect(snap.at(-1)).toBe(0);
    expect(snap.at(-2)).toBe(0);
    expect(snap.at(-3)).toBe(0);
    expect(snap.at(-4)).toBe(5);
  });

  it('discards history older than the window instead of growing', () => {
    const buf = new SparklineBuffer(T0);
    buf.record(T0, 9);
    const snap = buf.snapshot(T0 + (SPARKLINE_BUCKETS + 5) * SPARKLINE_BUCKET_MS);
    expect(snap).toHaveLength(SPARKLINE_BUCKETS);
    expect(snap.every((v) => v === 0)).toBe(true);
  });
});

describe('stats', () => {
  it('reports a noise reduction ratio of 0 before anything is ingested', () => {
    expect(new IncidentStore().stats().noiseReductionRatio).toBe(0);
  });

  it('computes (ingested - notified) / ingested', () => {
    const store = new IncidentStore();
    for (let i = 0; i < 100; i++) {
      store.ingest(event({ message: `Connection timeout to db-primary after ${i}ms` }));
    }
    store.recordNotification(store.list()[0]!);
    const stats = store.stats();
    expect(stats.eventsIngested).toBe(100);
    expect(stats.notificationsSent).toBe(1);
    expect(stats.noiseReductionRatio).toBeCloseTo(0.99);
  });
});

describe('toDto', () => {
  it('produces a JSON-safe shape with instances as an array', () => {
    const store = new IncidentStore();
    store.ingest(event({ instance: 'pod-a' }));
    store.ingest(event({ instance: 'pod-b' }));
    const dto = toDto(store.list()[0]!, T0);
    expect(dto.affectedInstances).toEqual(['pod-a', 'pod-b']);
    expect(dto.affectedInstanceCount).toBe(2);
    expect(dto.sparkline).toHaveLength(SPARKLINE_BUCKETS);
    expect(JSON.parse(JSON.stringify(dto))).toEqual(dto);
  });
});
