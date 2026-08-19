/**
 * PHASE 4 - THE DEMO HARNESS
 * ============================================================================
 * Synthetic traffic that tells the story in about 40 seconds:
 *
 *   1. BASELINE   - the kind of low-value chatter every real service emits.
 *                   High volume, many fingerprints, nothing actionable.
 *   2. STORM      - one DB connection failure erupting across all 40 pods at
 *                   once. This is the 500-notifications-to-1 moment.
 *   3. CRITICAL   - a novel, never-before-seen error, fired EXACTLY ONCE, in
 *                   the middle of the storm. It must page immediately, because
 *                   it is a new fingerprint. This is the point of the project.
 *
 * Scenarios are driven by UI buttons rather than a timer, so the demo cannot
 * get out of sync with whoever is narrating it. Each one streams its events
 * over a short window (rather than dumping them instantly) so the dashboard
 * visibly moves while it runs.
 */

import type { IngestEvent, Severity } from '@afr/shared';
import type { AlertPipeline } from '../pipeline/pipeline.js';

const FLEET_SIZE = 40;
const instance = (i: number) => `pod-${(i % FLEET_SIZE).toString(16).padStart(4, '0')}`;
const pick = <T,>(items: readonly T[], i: number): T => items[i % items.length]!;

/**
 * Baseline chatter. Every template here is something a real on-call engineer
 * has learned to ignore - which is exactly why it should not page anyone.
 *
 * SPREAD ACROSS THREE SERVICES ON PURPOSE. Storm trigger 2 fires when more than
 * 5 distinct fingerprints go active in ONE service, and six templates piled
 * onto checkout-api would trip a storm before the demo's real storm arrives -
 * stealing the moment and muting the baseline behind an aggregate. Two
 * templates per service keeps every service under the threshold, so the only
 * thing that escalates is the DB failure, via the event-rate trigger. It is
 * also simply more realistic: background noise comes from the whole fleet.
 */
const BASELINE_TEMPLATES: Array<{
  service: string;
  severity: Severity;
  render: (i: number) => string;
}> = [
  {
    service: 'checkout-api',
    severity: 'warn',
    render: (i) => `CPU utilisation ${85 + (i % 14)}% on worker thread ${i % 8}`,
  },
  {
    service: 'checkout-api',
    severity: 'info',
    render: (i) => `GET /assets/img-${i % 300}.png returned 404`,
  },
  {
    service: 'search-api',
    severity: 'warn',
    render: (i) =>
      `Retryable timeout calling inventory-svc after ${200 + (i % 9) * 50}ms (attempt ${i % 5})`,
  },
  {
    service: 'search-api',
    severity: 'info',
    render: (i) => `Cache miss for key "session:${(i * 7919).toString(16)}" on shard ${i % 6}`,
  },
  {
    service: 'orders-worker',
    severity: 'warn',
    render: (i) => `Slow query detected: SELECT ... FROM orders took ${900 + (i % 700)}ms`,
  },
  {
    service: 'orders-worker',
    severity: 'error',
    render: (i) => `Upstream shipping-quotes returned 503, falling back to cache (attempt ${i % 4})`,
  },
];

/**
 * The storm: ONE underlying failure, cosmetically different every time.
 * Varying the timeout and attempt number proves the fingerprinter is doing the
 * work - these are 500 distinct strings that collapse to a single template.
 */
const stormMessage = (i: number) =>
  `Connection timeout to db-primary after ${2800 + (i % 40) * 37}ms (attempt ${i + 1})`;

const STORM_STACK = [
  'Error: connect ETIMEDOUT 10.4.19.22:5432',
  '    at Connection._handleTimeout (/srv/app/node_modules/pg/lib/connection.js:412:17)',
  '    at Pool.connect (/srv/app/db/pool.js:88:12)',
  '    at checkoutHandler (/srv/app/routes/checkout.js:143:28)',
  '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
].join('\n');

/**
 * The planted incident. Deliberately NOT a variation of anything above: a new
 * template, a new stack, a business-critical failure that a naive rate-limiter
 * would have dropped on the floor because the service was already noisy.
 */
const PLANTED_CRITICAL: IngestEvent = {
  service: 'checkout-api',
  instance: 'pod-000b',
  severity: 'error',
  message:
    'Payment capture rejected: settlement account frozen by processor (merchant_id "mch_88213")',
  stack: [
    'Error: SettlementAccountFrozen',
    '    at capturePayment (/srv/app/payments/capture.js:212:15)',
    '    at settleOrder (/srv/app/orders/settle.js:77:9)',
    '    at async processCheckout (/srv/app/routes/checkout.js:301:5)',
  ].join('\n'),
  metadata: { region: 'us-east-1', processor: 'stripe', impact: 'revenue' },
};

export interface ScenarioReport {
  scenario: string;
  eventsSent: number;
  durationMs: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Feed events into the pipeline in small timed chunks.
 *
 * Chunking matters for the demo: dumping 500 events synchronously would make
 * the counters jump in one frame, and the whole point is watching the firehose
 * climb while the notification count stays flat.
 */
async function stream(
  pipeline: AlertPipeline,
  events: IngestEvent[],
  overMs: number,
  chunkSize = 12,
): Promise<void> {
  const chunks = Math.max(1, Math.ceil(events.length / chunkSize));
  const delay = overMs / chunks;

  for (let i = 0; i < events.length; i += chunkSize) {
    for (const event of events.slice(i, i + chunkSize)) pipeline.ingest(event);
    if (delay > 0) await sleep(delay);
  }
}

/** Low-value background chatter across the fleet. */
export function buildBaseline(count = 180): IngestEvent[] {
  return Array.from({ length: count }, (_, i) => {
    const template = pick(BASELINE_TEMPLATES, i);
    return {
      service: template.service,
      instance: instance(i * 7),
      severity: template.severity,
      message: template.render(i),
      metadata: { region: 'us-east-1' },
    };
  });
}

/** One failure, everywhere, at once. */
export function buildStorm(count = 500): IngestEvent[] {
  return Array.from({ length: count }, (_, i) => ({
    service: 'checkout-api',
    instance: instance(i),
    severity: 'error' as Severity,
    message: stormMessage(i),
    stack: STORM_STACK,
    metadata: { region: 'us-east-1', db: 'db-primary' },
  }));
}

export function buildPlantedCritical(): IngestEvent {
  return { ...PLANTED_CRITICAL };
}

export const scenarios = {
  async baseline(pipeline: AlertPipeline): Promise<ScenarioReport> {
    const started = Date.now();
    const events = buildBaseline();
    await stream(pipeline, events, 6_000);
    return { scenario: 'baseline', eventsSent: events.length, durationMs: Date.now() - started };
  },

  async storm(pipeline: AlertPipeline): Promise<ScenarioReport> {
    const started = Date.now();
    const events = buildStorm();
    await stream(pipeline, events, 8_000, 20);
    return { scenario: 'storm', eventsSent: events.length, durationMs: Date.now() - started };
  },

  async critical(pipeline: AlertPipeline): Promise<ScenarioReport> {
    const started = Date.now();
    pipeline.ingest(buildPlantedCritical());
    return { scenario: 'critical', eventsSent: 1, durationMs: Date.now() - started };
  },

  /**
   * The full narrative, timed so the planted critical lands mid-storm while the
   * firehose is at its loudest.
   */
  async full(pipeline: AlertPipeline): Promise<ScenarioReport> {
    const started = Date.now();
    const baseline = buildBaseline();
    const storm = buildStorm();

    await stream(pipeline, baseline, 5_000);

    // Fire the storm without awaiting it, so the critical can be planted while
    // it is still pouring in.
    const storming = stream(pipeline, storm, 9_000, 20);
    await sleep(4_500);
    pipeline.ingest(buildPlantedCritical());
    await storming;

    return {
      scenario: 'full',
      eventsSent: baseline.length + storm.length + 1,
      durationMs: Date.now() - started,
    };
  },
} satisfies Record<string, (pipeline: AlertPipeline) => Promise<ScenarioReport>>;

export type ScenarioName = keyof typeof scenarios;
export const SCENARIO_NAMES = Object.keys(scenarios) as ScenarioName[];
