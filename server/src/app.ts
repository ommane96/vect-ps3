/**
 * HTTP surface. Phase 2 moves ingest onto the full pipeline (fingerprint ->
 * group -> storm -> cooldown -> sink) and exposes the cooldown matrix as live
 * editable config, so a judge can change the table and watch behaviour shift.
 * The WebSocket broadcast layer wraps this app in Phase 3.
 */

import express, { type Express } from 'express';
import type { IngestResult, StatsDto } from '@afr/shared';
import { toDto } from './store/incidentStore.js';
import { validateIngestEvent } from './validate.js';
import { fingerprintEvent } from './pipeline/fingerprint.js';
import type { AlertPipeline } from './pipeline/pipeline.js';
import { SCENARIO_NAMES, scenarios, type ScenarioName } from './demo/scenarios.js';

export interface AppDeps {
  pipeline: AlertPipeline;
  /** Called after a live config edit so the change can be pushed over the socket. */
  onConfigChanged?: () => void;
  /** Called after a demo reset so clients can drop local state. */
  onReset?: () => void;
}

export function createApp({ pipeline, onConfigChanged, onReset }: AppDeps): Express {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  const store = pipeline.store;

  app.get('/health', (_req, res) => {
    res.json({ ok: true, uptimeMs: store.stats().uptimeMs });
  });

  /** The pipeline entry point: one event in, an incident decision out. */
  app.post('/ingest', (req, res) => {
    const parsed = validateIngestEvent(req.body);
    if (!parsed.ok) {
      res.status(400).json({ accepted: false, errors: parsed.errors });
      return;
    }

    const outcome = pipeline.ingest(parsed.value);
    const result: IngestResult = {
      accepted: true,
      eventId: outcome.event.id,
      fingerprint: outcome.incident.fingerprint,
      incidentId: outcome.incident.id,
      isNewIncident: outcome.isNewIncident,
      eventCount: outcome.incident.eventCount,
      notified: Boolean(outcome.notification),
      suppressed: outcome.suppressed,
    };
    res.status(202).json(result);
  });

  /** Batch ingest - the demo harness fires thousands of events; one round trip. */
  app.post('/ingest/batch', (req, res) => {
    const body = req.body;
    if (!Array.isArray(body)) {
      res.status(400).json({ accepted: false, errors: ['body must be an array of events'] });
      return;
    }

    let accepted = 0;
    let notified = 0;
    const errors: Array<{ index: number; errors: string[] }> = [];

    body.forEach((raw, index) => {
      const parsed = validateIngestEvent(raw);
      if (!parsed.ok) {
        errors.push({ index, errors: parsed.errors });
        return;
      }
      const outcome = pipeline.ingest(parsed.value);
      accepted++;
      if (outcome.notification) notified++;
    });

    res.status(202).json({ accepted, notified, rejected: errors.length, errors });
  });

  app.get('/incidents', (_req, res) => {
    const now = Date.now();
    res.json(store.list().map((incident) => toDto(incident, now)));
  });

  app.get('/incidents/:id', (req, res) => {
    const incident = store.getById(req.params.id);
    if (!incident) {
      res.status(404).json({ error: 'incident not found' });
      return;
    }
    res.json(toDto(incident));
  });

  app.get('/stats', (_req, res) => {
    const stats: StatsDto = store.stats();
    res.json(stats);
  });

  // -------------------------------------------------------------------------
  // Notification sink views (the mock Slack panel and its unfiltered twin)
  // -------------------------------------------------------------------------

  app.get('/notifications', (_req, res) => {
    res.json(pipeline.mockSink.listNotifications());
  });

  /** Threaded view: one parent per incident, digests as replies. */
  app.get('/notifications/threads', (_req, res) => {
    res.json(pipeline.mockSink.listThreads());
  });

  /** The "Without filter" comparison feed: every raw event, unfiltered. */
  app.get('/firehose', (_req, res) => {
    res.json({
      total: pipeline.firehose.totalCount(),
      entries: pipeline.firehose.list(),
    });
  });

  // -------------------------------------------------------------------------
  // Live config - judges edit these and watch the behaviour change
  // -------------------------------------------------------------------------

  app.get('/config/cooldown', (_req, res) => {
    res.json(pipeline.cooldown.get());
  });

  /**
   * Patch the matrix. Tier 0 is silently pinned to 0 whatever is submitted:
   * the safety guarantee is not editable, and that refusal is part of the pitch.
   */
  app.put('/config/cooldown', (req, res) => {
    const body = req.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      res.status(400).json({ error: 'body must be an object of severity -> [t0,t1,t2,t3]' });
      return;
    }
    const updated = pipeline.cooldown.update(body);
    onConfigChanged?.();
    res.json(updated);
  });

  app.post('/config/cooldown/reset', (_req, res) => {
    const reset = pipeline.cooldown.reset();
    onConfigChanged?.();
    res.json(reset);
  });

  app.get('/config/storm', (_req, res) => {
    res.json(pipeline.storms.getConfig());
  });

  app.put('/config/storm', (req, res) => {
    const b = req.body as Record<string, unknown>;
    const current = pipeline.storms.getConfig();
    const num = (key: keyof typeof current) =>
      typeof b?.[key] === 'number' && Number.isFinite(b[key]) && (b[key] as number) > 0
        ? (b[key] as number)
        : current[key];

    pipeline.storms.setConfig({
      eventsPerFingerprint: num('eventsPerFingerprint'),
      windowMs: num('windowMs'),
      distinctFingerprints: num('distinctFingerprints'),
      exitAfterMs: num('exitAfterMs'),
    });
    onConfigChanged?.();
    res.json(pipeline.storms.getConfig());
  });

  app.get('/storms', (_req, res) => {
    res.json(pipeline.storms.activeStorms());
  });

  // -------------------------------------------------------------------------
  // Demo / debug helpers
  // -------------------------------------------------------------------------

  /**
   * Show what the fingerprinter WOULD do to a message without ingesting it.
   * Genuinely useful when a judge asks "how does grouping work?" - curl two
   * messages and show the identical template live.
   */
  app.post('/debug/fingerprint', (req, res) => {
    const b = req.body as { service?: string; message?: string; stack?: string };
    if (typeof b?.message !== 'string') {
      res.status(400).json({ error: 'message is required' });
      return;
    }
    res.json(
      fingerprintEvent({
        service: b.service ?? 'debug',
        message: b.message,
        stack: b.stack,
      }),
    );
  });

  // -------------------------------------------------------------------------
  // Demo scenarios - the UI buttons, so the demo is never on a timer
  // -------------------------------------------------------------------------

  /** Only one scenario may run at a time; a second click is rejected, not queued. */
  let running: ScenarioName | null = null;

  app.get('/demo', (_req, res) => {
    res.json({ scenarios: SCENARIO_NAMES, running });
  });

  app.post('/demo/:name', (req, res) => {
    const name = req.params.name as ScenarioName;
    if (!SCENARIO_NAMES.includes(name)) {
      res.status(404).json({ error: `unknown scenario: ${req.params.name}`, scenarios: SCENARIO_NAMES });
      return;
    }
    if (running) {
      res.status(409).json({ error: `scenario '${running}' is already running` });
      return;
    }

    running = name;
    // Respond immediately: the scenario streams for several seconds and the
    // dashboard watches it over the socket, so the caller must not block.
    res.status(202).json({ started: name });

    void scenarios[name](pipeline)
      .then((report) => console.log(`[demo] ${report.scenario}: ${report.eventsSent} events in ${report.durationMs}ms`))
      .catch((error) => console.error(`[demo] ${name} failed:`, error))
      .finally(() => {
        running = null;
      });
  });

  app.post('/admin/reset', (_req, res) => {
    pipeline.reset();
    onReset?.();
    res.json({ ok: true });
  });

  return app;
}
