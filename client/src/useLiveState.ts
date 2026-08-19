/**
 * The dashboard's single source of truth.
 *
 * One WebSocket, one reducer. The server sends a `snapshot` on connect and
 * coalesced `tick` batches after that; this hook merges them into the shape the
 * panels render from. Nothing here polls, and nothing requires a refresh.
 */

import { useEffect, useRef, useState } from 'react';
import type {
  CooldownMatrix,
  FirehoseEntry,
  IncidentDto,
  Notification,
  ServerMessage,
  StatsDto,
  StormConfig,
  StormDto,
} from '@afr/shared';

/** How many points of the rate chart we keep (100ms ticks -> ~30s of history). */
const RATE_HISTORY = 300;
/** Cap on rendered rows in each feed; the DOM is the bottleneck, not the data. */
const FIREHOSE_RENDER_CAP = 250;
const NOTIFICATION_RENDER_CAP = 120;

export interface RatePoint {
  t: number;
  /** Events ingested since the previous tick. */
  events: number;
  /** Notifications sent since the previous tick. */
  notifications: number;
}

export interface LiveState {
  connected: boolean;
  incidents: IncidentDto[];
  stats: StatsDto;
  notifications: Notification[];
  firehose: FirehoseEntry[];
  firehoseTotal: number;
  storms: StormDto[];
  cooldownMatrix: CooldownMatrix | null;
  stormConfig: StormConfig | null;
  rateHistory: RatePoint[];
  /** Offset between server and browser clocks, so countdowns do not drift. */
  clockSkewMs: number;
  /**
   * Incident id of the most recent never-seen fingerprint that fired DURING a
   * storm - the alert that survived the noise. Drives the incident-row highlight.
   */
  survivorIncidentId: string | null;
}

const EMPTY_STATS: StatsDto = {
  eventsIngested: 0,
  notificationsSent: 0,
  noiseReductionRatio: 0,
  incidentsOpen: 0,
  incidentsTotal: 0,
  uptimeMs: 0,
};

const initialState: LiveState = {
  connected: false,
  incidents: [],
  stats: EMPTY_STATS,
  notifications: [],
  firehose: [],
  firehoseTotal: 0,
  storms: [],
  cooldownMatrix: null,
  stormConfig: null,
  rateHistory: [],
  clockSkewMs: 0,
  survivorIncidentId: null,
};

/**
 * Merge a batch of changed incidents into the existing list.
 *
 * Incidents arrive as deltas keyed by id, so this is a map-merge rather than a
 * replace: an untouched incident keeps its object identity and its row does not
 * re-render. Sorted by last activity, with storms pinned to the top because
 * they are the thing the demo wants looked at.
 */
function mergeIncidents(existing: IncidentDto[], incoming: IncidentDto[]): IncidentDto[] {
  if (incoming.length === 0) return existing;

  const byId = new Map(existing.map((incident) => [incident.id, incident]));
  for (const incident of incoming) byId.set(incident.id, incident);

  return [...byId.values()].sort((a, b) => {
    if (a.isStorm !== b.isStorm) return a.isStorm ? -1 : 1;
    return b.lastSeen - a.lastSeen;
  });
}

export function useLiveState() {
  const [state, setState] = useState<LiveState>(initialState);
  /** Previous cumulative counters, for turning totals into per-tick rates. */
  const previousTotals = useRef<{ events: number; notifications: number } | null>(null);

  useEffect(() => {
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const connect = () => {
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(`${protocol}//${window.location.host}/ws`);

      socket.onopen = () => setState((s) => ({ ...s, connected: true }));

      socket.onclose = () => {
        setState((s) => ({ ...s, connected: false }));
        // The demo must survive a server restart without a page refresh.
        if (!closed) reconnectTimer = setTimeout(connect, 700);
      };

      socket.onmessage = (raw) => {
        const message = JSON.parse(raw.data as string) as ServerMessage;

        if (message.type === 'reset') {
          previousTotals.current = null;
          setState((s) => ({ ...initialState, connected: s.connected }));
          return;
        }

        if (message.type === 'config') {
          setState((s) => ({
            ...s,
            cooldownMatrix: message.cooldownMatrix,
            stormConfig: message.stormConfig,
          }));
          return;
        }

        if (message.type === 'snapshot') {
          const p = message.payload;
          previousTotals.current = {
            events: p.stats.eventsIngested,
            notifications: p.stats.notificationsSent,
          };
          setState((s) => ({
            ...s,
            connected: true,
            incidents: mergeIncidents([], p.incidents),
            stats: p.stats,
            notifications: p.notifications.slice(-NOTIFICATION_RENDER_CAP),
            firehose: p.firehose.slice(-FIREHOSE_RENDER_CAP),
            firehoseTotal: p.firehoseTotal,
            storms: p.storms,
            cooldownMatrix: p.cooldownMatrix,
            stormConfig: p.stormConfig,
            clockSkewMs: p.serverTime - Date.now(),
          }));
          return;
        }

        // message.type === 'tick'
        const p = message.payload;
        setState((s) => {
          const previous = previousTotals.current ?? {
            events: p.stats.eventsIngested,
            notifications: p.stats.notificationsSent,
          };
          const point: RatePoint = {
            t: p.serverTime,
            events: Math.max(0, p.stats.eventsIngested - previous.events),
            notifications: Math.max(0, p.stats.notificationsSent - previous.notifications),
          };
          previousTotals.current = {
            events: p.stats.eventsIngested,
            notifications: p.stats.notificationsSent,
          };

          const survivor = p.notifications.filter((n) => n.isFirstEver && n.duringStorm).at(-1);

          return {
            ...s,
            incidents: mergeIncidents(s.incidents, p.incidents),
            stats: p.stats,
            notifications:
              p.notifications.length === 0
                ? s.notifications
                : [...s.notifications, ...p.notifications].slice(-NOTIFICATION_RENDER_CAP),
            firehose:
              p.firehose.length === 0
                ? s.firehose
                : [...s.firehose, ...p.firehose].slice(-FIREHOSE_RENDER_CAP),
            firehoseTotal: p.firehoseTotal,
            storms: p.storms,
            rateHistory: [...s.rateHistory, point].slice(-RATE_HISTORY),
            clockSkewMs: p.serverTime - Date.now(),
            survivorIncidentId: survivor ? survivor.incidentId : s.survivorIncidentId,
          };
        });
      };
    };

    connect();
    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, []);

  return state;
}

// ---------------------------------------------------------------------------
// HTTP helpers - the socket is read-only; mutations go over REST.
// ---------------------------------------------------------------------------

export const api = {
  async updateCooldown(patch: Partial<Record<string, number[]>>): Promise<void> {
    await fetch('/api/config/cooldown', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
  },
  async resetCooldown(): Promise<void> {
    await fetch('/api/config/cooldown/reset', { method: 'POST' });
  },
  async reset(): Promise<void> {
    await fetch('/api/admin/reset', { method: 'POST' });
  },
  async scenario(name: string): Promise<Response> {
    return fetch(`/api/demo/${name}`, { method: 'POST' });
  },
};
