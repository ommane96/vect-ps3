/**
 * STAGE 5 - NOTIFICATION SINKS
 * ============================================================================
 * Everything upstream decides WHETHER to notify. A sink decides WHERE it goes.
 * The pipeline knows only this interface, so swapping Slack for PagerDuty is a
 * constructor argument, not a refactor.
 */

import type { FirehoseEntry, Notification, StoredEvent } from '@afr/shared';

export interface NotificationSink {
  readonly name: string;
  deliver(notification: Notification): void | Promise<void>;
}

/** How many notifications the mock channel keeps in memory. */
const MOCK_CHANNEL_CAPACITY = 200;
/** How many raw events the unfiltered comparison feed keeps. */
const FIREHOSE_CAPACITY = 300;

/**
 * One thread in the mock Slack channel.
 *
 * Threading is the visual argument of the whole demo: a burst that would have
 * been 500 separate messages becomes ONE parent message with a couple of
 * threaded replies underneath it. Replies are keyed by incident id, so every
 * digest for an incident lands under the alert that opened it.
 */
export interface MockThread {
  threadKey: string;
  parent: Notification;
  replies: Notification[];
  lastActivity: number;
}

/**
 * The demo default. Renders into the dashboard's fake Slack panel instead of
 * hitting the network - which is also why the whole thing runs offline.
 */
export class MockSink implements NotificationSink {
  readonly name = 'mock';

  private readonly threads = new Map<string, MockThread>();
  /** Flat, newest-last log of everything delivered, for the "with filter" pane. */
  private readonly log: Notification[] = [];

  deliver(notification: Notification): void {
    this.log.push(notification);
    if (this.log.length > MOCK_CHANNEL_CAPACITY) this.log.shift();

    const existing = this.threads.get(notification.threadKey);
    if (!existing) {
      this.threads.set(notification.threadKey, {
        threadKey: notification.threadKey,
        parent: notification,
        replies: [],
        lastActivity: notification.timestamp,
      });
      return;
    }

    // Digests and storm-resolutions hang off the original alert as replies.
    existing.replies.push(notification);
    existing.lastActivity = notification.timestamp;
  }

  /** Threads, most recently active first. */
  listThreads(): MockThread[] {
    return [...this.threads.values()].sort((a, b) => b.lastActivity - a.lastActivity);
  }

  listNotifications(): Notification[] {
    return [...this.log];
  }

  count(): number {
    return this.log.length;
  }

  reset(): void {
    this.threads.clear();
    this.log.length = 0;
  }
}

/**
 * The "Without filter" side of the dashboard toggle: every raw event, unfiltered,
 * exactly as a naive integration would have paged. Capped at a few hundred
 * entries because the point is that it scrolls uncontrollably, not that we keep
 * all of it.
 */
export class FirehoseRecorder {
  private readonly entries: FirehoseEntry[] = [];
  private total = 0;

  record(event: StoredEvent): FirehoseEntry {
    const entry: FirehoseEntry = {
      id: event.id,
      service: event.service,
      instance: event.instance,
      severity: event.severity,
      message: event.message,
      timestamp: event.timestamp,
    };
    this.entries.push(entry);
    if (this.entries.length > FIREHOSE_CAPACITY) this.entries.shift();
    this.total++;
    return entry;
  }

  list(): FirehoseEntry[] {
    return [...this.entries];
  }

  /** Total events ever seen - i.e. how many notifications the naive path would send. */
  totalCount(): number {
    return this.total;
  }

  reset(): void {
    this.entries.length = 0;
    this.total = 0;
  }
}

/**
 * Real delivery to a Slack/Discord incoming webhook. STUBBED BY DEFAULT: it is
 * only constructed when a webhook URL is configured, so the demo never makes a
 * network call. Kept honest (it really does POST) so the pluggability claim is
 * not a lie, but it is off the demo path entirely.
 */
export class WebhookSink implements NotificationSink {
  readonly name = 'webhook';
  private failures = 0;

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async deliver(notification: Notification): Promise<void> {
    const payload = {
      // Slack and Discord both accept a bare `content`/`text` field.
      text: `[${notification.severity.toUpperCase()}] ${notification.service} - ${notification.title}\n${notification.text}`,
      content: `[${notification.severity.toUpperCase()}] ${notification.service} - ${notification.title}\n${notification.text}`,
    };

    try {
      await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (error) {
      // A dead webhook must never take the pipeline down with it: the filter's
      // job is to keep deciding correctly even when delivery is broken.
      this.failures++;
      console.error(`[webhook] delivery failed (${this.failures}):`, error);
    }
  }

  failureCount(): number {
    return this.failures;
  }
}
