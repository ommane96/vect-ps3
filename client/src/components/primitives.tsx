/** Small shared pieces: severity colours, sparklines, countdowns, panel chrome. */

import { useEffect, useState } from 'react';
import type { Severity } from '@afr/shared';

export const SEVERITY_COLOR: Record<Severity, string> = {
  critical: 'var(--color-sev-critical)',
  error: 'var(--color-sev-error)',
  warn: 'var(--color-sev-warn)',
  info: 'var(--color-sev-info)',
};

export function SeverityDot({ severity, pulse = false }: { severity: Severity; pulse?: boolean }) {
  return (
    <span
      className={`relative inline-block h-2 w-2 shrink-0 rounded-full ${pulse ? 'pulse-ring' : ''}`}
      style={{ backgroundColor: SEVERITY_COLOR[severity], color: SEVERITY_COLOR[severity] }}
      title={severity}
    />
  );
}

export function Panel({
  title,
  subtitle,
  right,
  children,
  className = '',
}: {
  title: string;
  subtitle?: string;
  right?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section
      // min-w-0 matters: as a grid/flex item this section would otherwise take
      // its min-content width from the widest log line and scroll the whole
      // page sideways mid-demo.
      className={`flex min-h-0 min-w-0 flex-col rounded-lg border border-ink-700 bg-ink-900 ${className}`}
    >
      <header className="flex shrink-0 items-baseline justify-between gap-3 border-b border-ink-700 px-3 py-2">
        <div className="flex items-baseline gap-2">
          <h2 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-300">
            {title}
          </h2>
          {subtitle && <span className="text-[11px] text-ink-400">{subtitle}</span>}
        </div>
        {right}
      </header>
      <div className="min-h-0 min-w-0 flex-1">{children}</div>
    </section>
  );
}

/**
 * Sparkline of events-per-5s-bucket. Deliberately a bare SVG polyline rather
 * than a chart library: 60 points, no axes, no tooltip - it exists to show
 * shape at a glance in a 20px-tall row.
 */
export function Sparkline({
  data,
  color,
  width = 96,
  height = 20,
}: {
  data: number[];
  color: string;
  width?: number;
  height?: number;
}) {
  const max = Math.max(1, ...data);
  const step = data.length > 1 ? width / (data.length - 1) : width;
  const points = data
    .map((value, index) => `${(index * step).toFixed(1)},${(height - (value / max) * height).toFixed(1)}`)
    .join(' ');

  return (
    <svg width={width} height={height} className="shrink-0 overflow-visible" aria-hidden>
      <polyline points={points} fill="none" stroke={color} strokeWidth="1.25" opacity="0.95" />
      <polyline
        points={`0,${height} ${points} ${width},${height}`}
        fill={color}
        opacity="0.12"
        stroke="none"
      />
    </svg>
  );
}

/** Format a millisecond duration the way an on-call engineer reads it. */
export function formatDuration(ms: number): string {
  if (ms <= 0) return '0s';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

/**
 * Live countdown to `until`. Ticks locally at 4Hz rather than waiting for the
 * next server frame, so the number moves smoothly; `skewMs` keeps it aligned
 * with the server's clock.
 */
export function Countdown({ until, skewMs }: { until: number; skewMs: number }) {
  const [, force] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => force((n) => n + 1), 250);
    return () => clearInterval(timer);
  }, []);

  const remaining = until - (Date.now() + skewMs);
  if (remaining <= 0) return <span className="text-accent">eligible</span>;
  return <span className="text-ink-300">{formatDuration(remaining)}</span>;
}

export function clockTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('en-GB', { hour12: false });
}

export function compact(n: number): string {
  return n.toLocaleString('en-US');
}
