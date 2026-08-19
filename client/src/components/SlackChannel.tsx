/**
 * PANEL 3 - MOCK SLACK CHANNEL
 * The comparison that sells the whole thing:
 *
 *   WITH FILTER    - a handful of threaded messages. Digests are replies, so a
 *                    500-event burst is visibly ONE thread with a reply count.
 *   WITHOUT FILTER - the raw firehose, one message per event, autoscrolling
 *                    faster than anyone can read.
 *
 * Both panes are driven from the same live socket, so the toggle is a real
 * side-by-side of the same traffic, not a canned recording.
 */

import { useEffect, useMemo, useRef } from 'react';
import type { FirehoseEntry, Notification } from '@afr/shared';
import { Panel, SEVERITY_COLOR, SeverityDot, clockTime, compact } from './primitives.js';

const KIND_LABEL: Record<Notification['kind'], string> = {
  new: 'NEW',
  digest: 'DIGEST',
  storm: 'STORM',
  'storm-resolved': 'RESOLVED',
};

interface Thread {
  key: string;
  parent: Notification;
  replies: Notification[];
}

/** Rebuild threads client-side: parent = first notification per incident. */
function buildThreads(notifications: Notification[]): Thread[] {
  const threads = new Map<string, Thread>();
  for (const notification of notifications) {
    const existing = threads.get(notification.threadKey);
    if (!existing) {
      threads.set(notification.threadKey, {
        key: notification.threadKey,
        parent: notification,
        replies: [],
      });
    } else {
      existing.replies.push(notification);
    }
  }
  return [...threads.values()].sort((a, b) => {
    const aLast = a.replies.at(-1)?.timestamp ?? a.parent.timestamp;
    const bLast = b.replies.at(-1)?.timestamp ?? b.parent.timestamp;
    return aLast - bLast;
  });
}

function ThreadView({ thread }: { thread: Thread }) {
  const { parent, replies } = thread;
  const color = SEVERITY_COLOR[parent.severity];
  /**
   * THE DEMO MOMENT: a never-before-seen fingerprint that fired while the
   * service was in storm mode. Everything around it was being muted; this got
   * through because tier 0 is unconditional. Highlighted permanently (not on a
   * timer) so it stays findable while the demo is being narrated.
   */
  const flash = parent.isFirstEver && parent.duringStorm;

  return (
    <div
      className={`border-b border-ink-800 px-3 py-2 ${flash ? 'flash-critical' : ''}`}
      style={{ borderLeft: `2px solid ${color}` }}
    >
      <div className="flex items-baseline gap-2">
        <SeverityDot severity={parent.severity} />
        <span
          className="rounded px-1 py-px text-[9.5px] font-bold uppercase tracking-wider"
          style={{ backgroundColor: color, color: 'var(--color-ink-950)' }}
        >
          {KIND_LABEL[parent.kind]}
        </span>
        <span className="font-mono text-[10.5px] text-ink-400">{parent.service}</span>
        <span className="ml-auto font-mono text-[10.5px] text-ink-400">
          {clockTime(parent.timestamp)}
        </span>
      </div>

      <div className="mt-1 text-[12.5px] leading-snug text-ink-100">{parent.title}</div>
      <div className="mt-0.5 text-[11.5px] leading-snug text-ink-300">{parent.text}</div>

      {flash && (
        <div className="mt-1.5 rounded border border-sev-critical/60 bg-sev-critical/15 px-2 py-1 text-[11px] font-semibold text-sev-critical">
          ⚠ NEVER-SEEN FINGERPRINT, DELIVERED MID-STORM — no cooldown, no mute
        </div>
      )}

      {replies.length > 0 && (
        <div className="mt-1.5 border-l-2 border-ink-700 pl-2.5">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-ink-400">
            {replies.length} {replies.length === 1 ? 'reply' : 'replies'} in thread
          </div>
          {replies.map((reply) => (
            <div key={reply.id} className="mb-1 last:mb-0">
              <div className="flex items-baseline gap-1.5">
                <span className="font-mono text-[9.5px] uppercase tracking-wider text-ink-400">
                  {KIND_LABEL[reply.kind]}
                </span>
                <span className="font-mono text-[10px] text-ink-400">
                  {clockTime(reply.timestamp)}
                </span>
              </div>
              <div className="text-[11.5px] leading-snug text-ink-300">{reply.text}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function FirehoseView({ entries, total }: { entries: FirehoseEntry[]; total: number }) {
  const bottom = useRef<HTMLDivElement>(null);

  // Autoscroll. The uncontrollable scroll IS the point of this pane.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' });
  }, [entries]);

  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 border-b border-sev-error/40 bg-sev-error/10 px-3 py-1.5 text-[11px] text-sev-error">
        <span className="font-bold">{compact(total)}</span> messages — one per event, no grouping,
        no cooldown
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {entries.map((entry) => (
          <div
            key={entry.id}
            className="flex min-w-0 gap-2 border-b border-ink-800/60 px-3 py-1 font-mono text-[10.5px]"
          >
            <span className="shrink-0 text-ink-400">{clockTime(entry.timestamp)}</span>
            <span
              className="w-12 shrink-0 uppercase"
              style={{ color: SEVERITY_COLOR[entry.severity] }}
            >
              {entry.severity.slice(0, 4)}
            </span>
            <span className="w-16 shrink-0 truncate text-ink-400">{entry.instance}</span>
            <span className="min-w-0 flex-1 truncate text-ink-300">{entry.message}</span>
          </div>
        ))}
        <div ref={bottom} />
      </div>
    </div>
  );
}

export function SlackChannel({
  notifications,
  firehose,
  firehoseTotal,
  filtered,
  onToggle,
}: {
  notifications: Notification[];
  firehose: FirehoseEntry[];
  firehoseTotal: number;
  filtered: boolean;
  onToggle: (filtered: boolean) => void;
}) {
  const threads = useMemo(() => buildThreads(notifications), [notifications]);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (filtered) bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' });
  }, [threads.length, filtered]);

  return (
    <Panel
      title="#alerts"
      subtitle={filtered ? `${notifications.length} messages` : `${compact(firehoseTotal)} messages`}
      right={
        <div className="flex rounded border border-ink-700 p-px text-[10px] font-semibold uppercase tracking-wider">
          <button
            type="button"
            onClick={() => onToggle(true)}
            className={`rounded-sm px-2 py-0.5 ${
              filtered ? 'bg-accent text-ink-950' : 'text-ink-400 hover:text-ink-100'
            }`}
          >
            With filter
          </button>
          <button
            type="button"
            onClick={() => onToggle(false)}
            className={`rounded-sm px-2 py-0.5 ${
              !filtered ? 'bg-sev-error text-ink-950' : 'text-ink-400 hover:text-ink-100'
            }`}
          >
            Without
          </button>
        </div>
      }
    >
      {filtered ? (
        <div className="h-full overflow-y-auto">
          {threads.length === 0 ? (
            <div className="p-6 text-center text-[12px] text-ink-400">
              No notifications yet.
            </div>
          ) : (
            threads.map((thread) => <ThreadView key={thread.key} thread={thread} />)
          )}
          <div ref={bottom} />
        </div>
      ) : (
        <FirehoseView entries={firehose} total={firehoseTotal} />
      )}
    </Panel>
  );
}
