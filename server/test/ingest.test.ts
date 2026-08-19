/**
 * Endpoint-level tests. These use a real listening server so they exercise the
 * same path the curl checks in the README do.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/app.js';
import { AlertPipeline } from '../src/pipeline/pipeline.js';

const pipeline = new AlertPipeline();
let server: Server;
let base: string;

beforeAll(async () => {
  const app = createApp({ pipeline });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  pipeline.shutdown();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => pipeline.reset());

/** `fetch().json()` is typed `unknown`; these tests assert on shapes, so cast once here. */
const json = async <T = any>(res: Response): Promise<T> => (await res.json()) as T;

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const get = async <T = any>(path: string): Promise<T> => json<T>(await fetch(`${base}${path}`));

const validEvent = {
  service: 'checkout-api',
  instance: 'pod-7f3a',
  severity: 'critical',
  message: 'Connection timeout to db-primary after 3000ms (attempt 47)',
  metadata: { region: 'us-east-1' },
};

describe('POST /ingest', () => {
  it('accepts the spec payload and reports a new incident', async () => {
    const res = await post('/ingest', validEvent);
    expect(res.status).toBe(202);
    const body = await json(res);
    expect(body.accepted).toBe(true);
    expect(body.isNewIncident).toBe(true);
    expect(body.eventCount).toBe(1);
    expect(body.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('folds a cosmetic variant into the same incident id', async () => {
    const first = await json(await post('/ingest', validEvent));
    const second = await json(
      await post('/ingest', {
        ...validEvent,
        instance: 'pod-other',
        message: 'Connection timeout to db-primary after 5000ms (attempt 12)',
      }),
    );

    expect(second.incidentId).toBe(first.incidentId);
    expect(second.isNewIncident).toBe(false);
    expect(second.eventCount).toBe(2);
  });

  it('rejects a missing service', async () => {
    const res = await post('/ingest', { ...validEvent, service: undefined });
    expect(res.status).toBe(400);
    expect((await json(res)).errors).toContain('service is required (non-empty string)');
  });

  it('rejects an unknown severity', async () => {
    const res = await post('/ingest', { ...validEvent, severity: 'fatal' });
    expect(res.status).toBe(400);
  });

  it('rejects a non-object body', async () => {
    const res = await post('/ingest', ['nope']);
    expect(res.status).toBe(400);
  });
});

describe('POST /ingest/batch', () => {
  it('folds a 200-event burst across 40 pods into one incident + a storm', async () => {
    const events = Array.from({ length: 200 }, (_, i) => ({
      ...validEvent,
      instance: `pod-${i % 40}`,
      message: `Connection timeout to db-primary after ${3000 + i}ms (attempt ${i})`,
    }));
    const res = await post('/ingest/batch', events);
    expect(res.status).toBe(202);
    expect((await json(res)).accepted).toBe(200);

    // 200 events of one fingerprint blow past the storm threshold (50 in 10s),
    // so the fleet-wide failure escalates to an aggregate incident alongside
    // the child it swallowed.
    const incidents = await get('/incidents');
    expect(incidents).toHaveLength(2);

    const child = incidents.find((i: any) => !i.isStorm);
    expect(child.eventCount).toBe(200);
    expect(child.affectedInstanceCount).toBe(40);
    expect(child.muted).toBe(true);

    const storm = incidents.find((i: any) => i.isStorm);
    expect(storm.title).toBe('Service Degradation: checkout-api');
    expect(storm.stormTrigger).toBe('event-rate');
  });

  it('sends only a couple of notifications for that 200-event burst', async () => {
    const events = Array.from({ length: 200 }, (_, i) => ({
      ...validEvent,
      instance: `pod-${i % 40}`,
      message: `Connection timeout to db-primary after ${3000 + i}ms (attempt ${i})`,
    }));
    await post('/ingest/batch', events);

    const stats = await get('/stats');
    expect(stats.eventsIngested).toBe(200);
    expect(stats.notificationsSent).toBeLessThanOrEqual(2);
    expect(stats.noiseReductionRatio).toBeGreaterThan(0.98);
  });

  it('reports per-index errors without dropping the valid events', async () => {
    const res = await post('/ingest/batch', [validEvent, { ...validEvent, severity: 'nope' }]);
    const body = await json(res);
    expect(body.accepted).toBe(1);
    expect(body.rejected).toBe(1);
    expect(body.errors[0].index).toBe(1);
  });
});

describe('GET /incidents and /stats', () => {
  it('returns an empty list and a zero ratio at rest', async () => {
    expect(await get('/incidents')).toEqual([]);
    const stats = await get('/stats');
    expect(stats).toMatchObject({ eventsIngested: 0, notificationsSent: 0, noiseReductionRatio: 0 });
  });

  it('exposes the counts the dashboard headline is built from', async () => {
    await post('/ingest', validEvent);
    await post('/ingest', { ...validEvent, message: 'Cache miss storm on shard 4' });
    const stats = await get('/stats');
    expect(stats.eventsIngested).toBe(2);
    expect(stats.incidentsOpen).toBe(2);
  });

  it('404s an unknown incident id', async () => {
    expect((await fetch(`${base}/incidents/does-not-exist`)).status).toBe(404);
  });
});

describe('POST /debug/fingerprint', () => {
  it('shows the template without ingesting anything', async () => {
    const body = await json(
      await post('/debug/fingerprint', { service: 'checkout-api', message: validEvent.message }),
    );
    expect(body.template).toBe('Connection timeout to db-primary after <NUM>ms (attempt <NUM>)');
    expect((await get('/stats')).eventsIngested).toBe(0);
  });
});
