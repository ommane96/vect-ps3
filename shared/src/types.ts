/**
 * Shared wire types for the Alert Fatigue Reducer.
 *
 * Everything crossing the HTTP or WebSocket boundary is defined here so the
 * server and dashboard can never disagree about a shape. Server-internal types
 * that hold non-serializable structures (Set, ring buffers) live in the server
 * package; each has a `*Dto` counterpart here that is plain JSON.
 */

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

export const SEVERITIES = ['critical', 'error', 'warn', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Ranking used when an incident's severity is raised by a later event. */
export const SEVERITY_RANK: Record<Severity, number> = {
  critical: 3,
  error: 2,
  warn: 1,
  info: 0,
};

/** The payload accepted by `POST /ingest`. */
export interface IngestEvent {
  service: string;
  instance: string;
  severity: Severity;
  message: string;
  /** Optional raw stack trace; used to sharpen the fingerprint. */
  stack?: string;
  metadata?: Record<string, unknown>;
  /** Epoch ms. Defaults to server receive time when omitted. */
  timestamp?: number;
}

/** An ingested event after the server has stamped and fingerprinted it. */
export interface StoredEvent {
  id: string;
  fingerprint: string;
  service: string;
  instance: string;
  severity: Severity;
  message: string;
  stack?: string;
  metadata?: Record<string, unknown>;
  timestamp: number;
}

/** What `POST /ingest` returns — enough for a curl-driven sanity check. */
export interface IngestResult {
  accepted: true;
  eventId: string;
  fingerprint: string;
  incidentId: string;
  /** True when this event created the incident rather than joining one. */
  isNewIncident: boolean;
  eventCount: number;
  /** True when this event caused a notification to be delivered. */
  notified: boolean;
  /** True when the event was counted into a cooldown or storm instead of firing. */
  suppressed: boolean;
}

// ---------------------------------------------------------------------------
// Incidents
// ---------------------------------------------------------------------------

export type IncidentState = 'open' | 'cooling' | 'resolved';

/** Number of 5-second buckets retained in an incident sparkline (= 5 minutes). */
export const SPARKLINE_BUCKETS = 60;
/** Width of one sparkline bucket, in milliseconds. */
export const SPARKLINE_BUCKET_MS = 5_000;
/** Silence after which an open incident auto-resolves. */
export const AUTO_RESOLVE_MS = 120_000;

/** JSON-safe incident, as sent to the dashboard. */
export interface IncidentDto {
  id: string;
  fingerprint: string;
  service: string;
  severity: Severity;
  title: string;
  /** The normalized message template the fingerprint was derived from. */
  template: string;
  firstSeen: number;
  lastSeen: number;
  eventCount: number;
  affectedInstances: string[];
  affectedInstanceCount: number;
  state: IncidentState;
  notificationsSent: number;
  suppressedCount: number;
  /** Events per 5s bucket, oldest first, always SPARKLINE_BUCKETS long. */
  sparkline: number[];
  /** Most recent raw events folded into this incident (newest first). */
  recentEvents: StoredEvent[];

  // --- cooldown state (stage 3) ---
  /** Escalation tier == notifications already fired. Drives the matrix lookup. */
  tier: number;
  /** Length of the cooldown window currently in force, in ms. */
  cooldownMs: number;
  /** Epoch ms at which this incident may notify again. Past == eligible now. */
  nextEligibleAt: number;
  /** Events accumulated since the last notification, awaiting a digest. */
  pendingCount: number;
  /** Distinct instances among those pending events. */
  pendingInstanceCount: number;

  // --- storm state (stage 4) ---
  /** True when this is the aggregate "Service Degradation" incident. */
  isStorm: boolean;
  /** Set on children while their service is in storm mode. */
  muted: boolean;
  /** Id of the storm incident that swallowed this one, when muted. */
  stormParentId?: string;
  /** For a storm incident: how many child incidents it is speaking for. */
  childIncidentCount?: number;
  /** For a storm incident: why it tripped. */
  stormTrigger?: StormTrigger;
}

// ---------------------------------------------------------------------------
// Global stats
// ---------------------------------------------------------------------------

export interface StatsDto {
  eventsIngested: number;
  notificationsSent: number;
  /** (ingested - notified) / ingested, 0 when nothing has been ingested. */
  noiseReductionRatio: number;
  incidentsOpen: number;
  incidentsTotal: number;
  uptimeMs: number;
}

// ---------------------------------------------------------------------------
// STAGE 3 - Cooldown matrix
// ---------------------------------------------------------------------------

/**
 * Escalation tier == how many notifications this incident has ALREADY fired.
 * Tier 0 is a fingerprint that has never notified: it always fires instantly.
 * Tier 3 is terminal - a very chatty incident stays at the tier-3 interval.
 */
export const MAX_TIER = 3;
export type EscalationTier = 0 | 1 | 2 | 3;

/**
 * severity x tier -> how long to wait before this incident may notify again,
 * in milliseconds. Index into the tuple with the tier.
 *
 * Read a row as: "after the Nth notification, stay quiet for this long."
 * Tier 0 is always 0 - the safety guarantee, see COOLDOWN_SAFETY_NOTE.
 */
export type CooldownMatrix = Record<Severity, [number, number, number, number]>;

export const DEFAULT_COOLDOWN_MATRIX: CooldownMatrix = {
  //          tier0     tier1      tier2       tier3+
  critical: [0, 30_000, 120_000, 300_000], //  instant / 30s / 2m  / 5m
  error: [0, 120_000, 600_000, 1_800_000], //  instant / 2m  / 10m / 30m
  warn: [0, 300_000, 1_800_000, 7_200_000], // instant / 5m  / 30m / 2h
  info: [0, 900_000, 3_600_000, 21_600_000], // instant / 15m / 1h  / 6h
};

export const COOLDOWN_SAFETY_NOTE =
  'A fingerprint never seen before always fires immediately, at every severity. ' +
  'Storm mode does not override this.';

// ---------------------------------------------------------------------------
// STAGE 4 - Storm detection
// ---------------------------------------------------------------------------

export interface StormConfig {
  /** Events from ONE fingerprint within stormWindowMs that trip a storm. */
  eventsPerFingerprint: number;
  /** Rolling window for both storm triggers. */
  windowMs: number;
  /** Distinct simultaneously-active fingerprints in one service that trip a storm. */
  distinctFingerprints: number;
  /** How long the service must be calm before the storm is declared over. */
  exitAfterMs: number;
}

export const DEFAULT_STORM_CONFIG: StormConfig = {
  eventsPerFingerprint: 50,
  windowMs: 10_000,
  distinctFingerprints: 5,
  exitAfterMs: 30_000,
};

/** Why a storm was declared - shown on the aggregate incident in the UI. */
export type StormTrigger = 'event-rate' | 'fingerprint-spread';

// ---------------------------------------------------------------------------
// STAGE 5 - Notifications
// ---------------------------------------------------------------------------

export type NotificationKind =
  /** First-ever notification for a fingerprint. Never suppressed. */
  | 'new'
  /** One rolled-up message covering everything suppressed during a cooldown. */
  | 'digest'
  /** The aggregate "Service Degradation" alert that replaces a storm's children. */
  | 'storm'
  /** Storm over; children unmuted. */
  | 'storm-resolved';

export interface Notification {
  id: string;
  kind: NotificationKind;
  incidentId: string;
  /** Threading key for the mock Slack panel: replies hang off the first message. */
  threadKey: string;
  fingerprint: string;
  service: string;
  severity: Severity;
  title: string;
  /** Rendered one-line body, e.g. "47 more occurrences across 12 instances." */
  text: string;
  timestamp: number;
  /** Tier this notification fired AT (0 for the first). */
  tier: number;
  /** Total events on the incident at send time. */
  eventCount: number;
  instanceCount: number;
  /** Populated for kind === 'digest'. */
  digest?: { occurrences: number; instances: number };
  /** True for the planted-critical moment: brand-new fingerprint. Drives the UI flash. */
  isFirstEver: boolean;
  /**
   * True when this fired while the service was in storm mode. Combined with
   * `isFirstEver` this is THE demo moment: a novel problem that got through
   * while everything around it was being muted.
   */
  duringStorm: boolean;
}

/** One raw event as shown in the unfiltered "without filter" firehose. */
export interface FirehoseEntry {
  id: string;
  service: string;
  instance: string;
  severity: Severity;
  message: string;
  timestamp: number;
}
