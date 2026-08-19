/**
 * WebSocket wire protocol.
 *
 * The dashboard never polls. It opens one socket, receives a `snapshot` on
 * connect, and then applies deltas. Under a 500-event storm the server would
 * otherwise emit thousands of tiny frames a second, so updates are COALESCED
 * server-side into a fixed-rate `tick` (see server/src/broadcast.ts): dirty
 * incidents are deduplicated by id and flushed on a timer. That keeps the
 * socket quiet enough for the browser to stay smooth while the pipeline is
 * being hammered - which matters, because the whole point of the demo is
 * hammering it.
 */

import type { CooldownMatrix, StormConfig, StormTrigger } from './types.js';
import type { FirehoseEntry, IncidentDto, Notification, StatsDto } from './types.js';

/** JSON-safe view of an in-progress storm. */
export interface StormDto {
  service: string;
  incidentId: string;
  trigger: StormTrigger;
  startedAt: number;
}

/** Everything the dashboard needs to render from cold. Sent once, on connect. */
export interface SnapshotPayload {
  incidents: IncidentDto[];
  stats: StatsDto;
  notifications: Notification[];
  firehose: FirehoseEntry[];
  firehoseTotal: number;
  storms: StormDto[];
  cooldownMatrix: CooldownMatrix;
  stormConfig: StormConfig;
  serverTime: number;
}

/** One coalesced batch of changes. */
export interface TickPayload {
  incidents: IncidentDto[];
  notifications: Notification[];
  firehose: FirehoseEntry[];
  firehoseTotal: number;
  stats: StatsDto;
  storms: StormDto[];
  serverTime: number;
}

export type ServerMessage =
  | { type: 'snapshot'; payload: SnapshotPayload }
  | { type: 'tick'; payload: TickPayload }
  | { type: 'config'; cooldownMatrix: CooldownMatrix; stormConfig: StormConfig }
  /** Sent when the demo is reset, so clients drop all local state. */
  | { type: 'reset' };

/** The dashboard is read-only over the socket; it mutates via HTTP. */
export type ClientMessage = { type: 'ping' };

/** Milliseconds between coalesced broadcasts. */
export const BROADCAST_INTERVAL_MS = 100;
