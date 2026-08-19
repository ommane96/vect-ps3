/**
 * PANEL 1 - NOISE REDUCTION RATIO
 * The headline. One huge number, the raw counts behind it, and a live chart
 * where the two rates visibly diverge: events climbing, notifications flat.
 */

import type { StatsDto } from '@afr/shared';
import type { RatePoint } from '../useLiveState.js';
import { Panel, compact } from './primitives.js';

/**
 * Two-series area chart of ingest rate vs notification rate.
 *
 * The series are scaled INDEPENDENTLY, which is unusual and deliberate: on a
 * shared axis the notification line would sit flat on zero and show nothing.
 * The chart is making a qualitative point - "one of these is a wall, the other
 * is a handful of ticks" - so each series gets its own vertical scale and the
 * absolute numbers are read from the counters above.
 */
function DivergenceChart({ history }: { history: RatePoint[] }) {
  const width = 560;
  const height = 92;
  if (history.length < 2) {
    return (
      <div
        className="flex items-center justify-center text-[11px] text-ink-400"
        style={{ height }}
      >
        waiting for traffic…
      </div>
    );
  }

  const points = history.slice(-240);
  const step = width / Math.max(1, points.length - 1);
  const maxEvents = Math.max(1, ...points.map((p) => p.events));
  const maxNotifications = Math.max(1, ...points.map((p) => p.notifications));

  const path = (pick: (p: RatePoint) => number, max: number) =>
    points
      .map((p, i) => `${(i * step).toFixed(1)},${(height - (pick(p) / max) * height).toFixed(1)}`)
      .join(' ');

  const eventPath = path((p) => p.events, maxEvents);
  const notifyPath = path((p) => p.notifications, maxNotifications);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full" style={{ height }} aria-hidden>
      <polyline
        points={`0,${height} ${eventPath} ${width},${height}`}
        fill="var(--color-sev-error)"
        opacity="0.13"
        stroke="none"
      />
      <polyline points={eventPath} fill="none" stroke="var(--color-sev-error)" strokeWidth="1.5" />
      <polyline points={notifyPath} fill="none" stroke="var(--color-accent)" strokeWidth="1.75" />
    </svg>
  );
}

export function NoiseReduction({
  stats,
  history,
  firehoseTotal,
}: {
  stats: StatsDto;
  history: RatePoint[];
  firehoseTotal: number;
}) {
  const percent = stats.eventsIngested === 0 ? 0 : stats.noiseReductionRatio * 100;
  // How many pages the naive integration would have sent: one per event.
  const saved = Math.max(0, firehoseTotal - stats.notificationsSent);

  return (
    <Panel
      title="Noise Reduction"
      subtitle="events in vs notifications out"
      right={
        <div className="flex items-center gap-3 text-[10px] uppercase tracking-wider">
          <span className="flex items-center gap-1.5 text-ink-400">
            <span className="h-0.5 w-3 bg-sev-error" /> events
          </span>
          <span className="flex items-center gap-1.5 text-ink-400">
            <span className="h-0.5 w-3 bg-accent" /> notifications
          </span>
        </div>
      }
    >
      <div className="flex h-full flex-col gap-3 p-3">
        <div className="flex items-end gap-5">
          <div className="leading-none">
            <div
              className="font-mono text-6xl font-bold tabular-nums tracking-tight"
              style={{ color: percent > 90 ? 'var(--color-accent)' : 'var(--color-ink-100)' }}
            >
              {percent.toFixed(2)}
              <span className="text-3xl text-ink-400">%</span>
            </div>
            <div className="mt-1.5 text-[11px] uppercase tracking-[0.18em] text-ink-400">
              noise reduction ratio
            </div>
          </div>

          <div className="mb-1 flex-1 text-sm">
            <div className="font-mono text-ink-100">
              <span className="text-sev-error">{compact(stats.eventsIngested)}</span>
              <span className="text-ink-400"> events in </span>
              <span className="text-ink-400">→ </span>
              <span className="text-accent">{compact(stats.notificationsSent)}</span>
              <span className="text-ink-400"> notifications out</span>
            </div>
            <div className="mt-1 text-[11px] text-ink-400">
              {compact(saved)} pages suppressed · {compact(stats.incidentsOpen)} open ·{' '}
              {compact(stats.incidentsTotal)} total incidents
            </div>
          </div>
        </div>

        <div className="min-h-0 flex-1">
          <DivergenceChart history={history} />
        </div>
      </div>
    </Panel>
  );
}
