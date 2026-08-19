/**
 * Server entry point: HTTP API + WebSocket broadcast over one port.
 */

import { AUTO_RESOLVE_MS } from '@afr/shared';
import { createApp } from './app.js';
import { AlertPipeline } from './pipeline/pipeline.js';
import { WebhookSink } from './notify/sink.js';
import { Broadcaster } from './broadcast.js';

const PORT = Number(process.env.PORT ?? 4000);
/** How often the auto-resolve / storm-exit sweep runs. */
const SWEEP_INTERVAL_MS = 5_000;

/**
 * The webhook sink is only constructed when a URL is configured, so the demo
 * path never makes a network call. Unset by default, on purpose.
 */
const webhookUrl = process.env.WEBHOOK_URL;
const extraSinks = webhookUrl ? [new WebhookSink(webhookUrl)] : [];
if (webhookUrl) console.log('[sink] webhook enabled ->', webhookUrl);

/**
 * `broadcaster` is assigned immediately after the pipeline is built, but the
 * pipeline's hooks close over it, so it has to be declared first. The hooks
 * only fire once events are ingested, which cannot happen before listen().
 */
let broadcaster: Broadcaster | undefined;

const pipeline = new AlertPipeline(
  {
    onNotification: (n) => {
      broadcaster?.queueNotification(n);
      console.log(`[notify:${n.kind}] ${n.service} :: ${n.title} -- ${n.text}`);
    },
    onIncidentChanged: (incident) => broadcaster?.markIncident(incident),
    onEventIngested: (outcome) => {
      broadcaster?.queueFirehose({
        id: outcome.event.id,
        service: outcome.event.service,
        instance: outcome.event.instance,
        severity: outcome.event.severity,
        message: outcome.event.message,
        timestamp: outcome.event.timestamp,
      });
    },
    onStorm: (event) => {
      broadcaster?.markIncident(event.incident);
      console.log(
        event.type === 'storm-started'
          ? `[storm] ${event.storm.service} escalated (${event.storm.trigger}), muting ${event.mutedChildren.length} children`
          : `[storm] ${event.storm.service} cleared, unmuting ${event.unmutedChildren.length} children`,
      );
    },
  },
  { extraSinks },
);

const app = createApp({
  pipeline,
  onConfigChanged: () => broadcaster?.broadcastConfig(),
  onReset: () => broadcaster?.broadcastReset(),
});

const sweep = setInterval(() => pipeline.sweep(), SWEEP_INTERVAL_MS);
sweep.unref?.();

const server = app.listen(PORT, () => {
  console.log(`alert-fatigue-reducer api  http://localhost:${PORT}`);
  console.log(`websocket                  ws://localhost:${PORT}/ws`);
  console.log(`auto-resolve after ${AUTO_RESOLVE_MS / 1000}s of silence`);
});

broadcaster = new Broadcaster(server, pipeline);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    clearInterval(sweep);
    pipeline.shutdown();
    broadcaster?.close();
    server.close(() => process.exit(0));
  });
}
