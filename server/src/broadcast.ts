/**
 * WEBSOCKET BROADCAST LAYER
 * ============================================================================
 * One socket per dashboard. On connect a client gets a full `snapshot`; after
 * that it receives coalesced `tick` batches.
 *
 * WHY COALESCE
 * ------------
 * The demo deliberately fires 500+ events in a burst. Emitting one frame per
 * event would mean 500 frames plus 500 incident updates plus 500 stats updates,
 * and the browser would spend the entire demo in JSON.parse instead of
 * animating. So the broadcaster keeps a dirty set (incidents deduplicated by
 * id, notifications and firehose entries queued) and flushes every 100ms.
 *
 * The result: ingest stays O(1) per event and the socket carries at most 10
 * frames a second no matter how hard the pipeline is driven.
 */

import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';
import type { Server } from 'node:http';
import {
  BROADCAST_INTERVAL_MS,
  type FirehoseEntry,
  type Notification,
  type ServerMessage,
  type SnapshotPayload,
  type StormDto,
  type TickPayload,
} from '@afr/shared';
import { toDto, type Incident } from './store/incidentStore.js';
import type { AlertPipeline } from './pipeline/pipeline.js';

export class Broadcaster {
  private readonly wss: WebSocketServer;

  /** Incidents changed since the last flush, deduplicated by id. */
  private readonly dirtyIncidents = new Map<string, Incident>();
  private readonly queuedNotifications: Notification[] = [];
  private readonly queuedFirehose: FirehoseEntry[] = [];
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    server: Server,
    private readonly pipeline: AlertPipeline,
  ) {
    this.wss = new WebSocketServer({ server, path: '/ws' });

    this.wss.on('connection', (socket) => {
      this.sendTo(socket, { type: 'snapshot', payload: this.snapshot() });
    });

    this.timer = setInterval(() => this.flush(), BROADCAST_INTERVAL_MS);
    this.timer.unref?.();
  }

  // -------------------------------------------------------------------------
  // Collection - called from the pipeline hooks
  // -------------------------------------------------------------------------

  markIncident(incident: Incident): void {
    this.dirtyIncidents.set(incident.id, incident);
  }

  queueNotification(notification: Notification): void {
    this.queuedNotifications.push(notification);
  }

  queueFirehose(entry: FirehoseEntry): void {
    this.queuedFirehose.push(entry);
    // The unfiltered pane only ever shows the tail; drop the excess here rather
    // than shipping thousands of entries the client would immediately discard.
    if (this.queuedFirehose.length > 300) this.queuedFirehose.shift();
  }

  // -------------------------------------------------------------------------
  // Emission
  // -------------------------------------------------------------------------

  private storms(): StormDto[] {
    return this.pipeline.storms.activeStorms().map((storm) => ({
      service: storm.service,
      incidentId: storm.incidentId,
      trigger: storm.trigger,
      startedAt: storm.startedAt,
    }));
  }

  private snapshot(): SnapshotPayload {
    const now = Date.now();
    return {
      incidents: this.pipeline.store.list().map((incident) => toDto(incident, now)),
      stats: this.pipeline.store.stats(now),
      notifications: this.pipeline.mockSink.listNotifications(),
      firehose: this.pipeline.firehose.list(),
      firehoseTotal: this.pipeline.firehose.totalCount(),
      storms: this.storms(),
      cooldownMatrix: this.pipeline.cooldown.get(),
      stormConfig: this.pipeline.storms.getConfig(),
      serverTime: now,
    };
  }

  /** Emit one coalesced batch, if anything changed. */
  private flush(): void {
    if (this.wss.clients.size === 0) {
      this.clearQueues();
      return;
    }

    const now = Date.now();

    // A tick goes out every interval even when nothing changed: it carries
    // `serverTime`, which is what keeps the cooldown countdowns in the UI
    // honest instead of drifting against the client's own clock. When idle the
    // arrays are simply empty, so the frame costs almost nothing.
    const payload: TickPayload = {
      incidents: [...this.dirtyIncidents.values()].map((incident) => toDto(incident, now)),
      notifications: [...this.queuedNotifications],
      firehose: [...this.queuedFirehose],
      firehoseTotal: this.pipeline.firehose.totalCount(),
      stats: this.pipeline.store.stats(now),
      storms: this.storms(),
      serverTime: now,
    };
    this.clearQueues();
    this.broadcast({ type: 'tick', payload });
  }

  private clearQueues(): void {
    this.dirtyIncidents.clear();
    this.queuedNotifications.length = 0;
    this.queuedFirehose.length = 0;
  }

  /** Push the current config to every client (after a live matrix edit). */
  broadcastConfig(): void {
    this.broadcast({
      type: 'config',
      cooldownMatrix: this.pipeline.cooldown.get(),
      stormConfig: this.pipeline.storms.getConfig(),
    });
  }

  /** Tell clients to drop local state, then reseed them. */
  broadcastReset(): void {
    this.clearQueues();
    this.broadcast({ type: 'reset' });
    this.broadcast({ type: 'snapshot', payload: this.snapshot() });
  }

  private broadcast(message: ServerMessage): void {
    const data = JSON.stringify(message);
    for (const client of this.wss.clients) {
      if (client.readyState === client.OPEN) client.send(data);
    }
  }

  private sendTo(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  }

  clientCount(): number {
    return this.wss.clients.size;
  }

  close(): void {
    clearInterval(this.timer);
    this.wss.close();
  }
}
