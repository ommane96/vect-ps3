/**
 * PANEL 2 - INCIDENT FEED
 * One row per incident: severity dot, title, counts, sparkline, cooldown state
 * with a ticking countdown. Expandable to reveal the raw events folded into it,
 * which is the fastest way to answer "what actually got grouped here?".
 */

import { useState } from 'react';
import type { IncidentDto } from '@afr/shared';
import {
  Countdown,
  Panel,
  SEVERITY_COLOR,
  SeverityDot,
  Sparkline,
  clockTime,
  compact,
  formatDuration,
} from './primitives.js';

function StateBadge({
  incident,
  skewMs,
  survivor,
}: {
  incident: IncidentDto;
  skewMs: number;
  survivor: boolean;
}) {
  // An incident that already paged and is now muted has NOT been swallowed -
  // only its repeats are. Saying "delivered" prevents the demo's key moment
  // from reading as if the alert that mattered was suppressed.
  if (survivor) {
    return (
      <span className="rounded bg-sev-critical px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-ink-950">
        delivered
      </span>
    );
  }
  if (incident.muted) {
    return (
      <span className="rounded bg-ink-700 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-ink-300">
        muted by storm
      </span>
    );
  }
  if (incident.state === 'resolved') {
    return (
      <span className="rounded bg-ink-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-ink-400">
        resolved
      </span>
    );
  }
  if (incident.cooldownMs > 0) {
    return (
      <span className="font-mono text-[11px]">
        <span className="text-ink-400">T{incident.tier} · </span>
        <Countdown until={incident.nextEligibleAt} skewMs={skewMs} />
      </span>
    );
  }
  return <span className="font-mono text-[11px] text-accent">open</span>;
}

function IncidentRow({
  incident,
  skewMs,
  survivor,
}: {
  incident: IncidentDto;
  skewMs: number;
  survivor: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const color = SEVERITY_COLOR[incident.severity];

  return (
    <div
      className={`border-b border-ink-800 ${incident.isStorm ? 'bg-sev-critical/8' : ''} ${
        survivor ? 'flash-critical' : ''
      }`}
      style={
        incident.isStorm || survivor ? { borderLeft: `2px solid ${color}` } : undefined
      }
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-ink-850"
      >
        <SeverityDot severity={incident.severity} pulse={incident.isStorm} />

        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            {incident.isStorm && (
              <span className="shrink-0 rounded bg-sev-critical px-1.5 py-px text-[10px] font-bold uppercase tracking-wider text-ink-950">
                storm
              </span>
            )}
            {survivor && (
              <span className="shrink-0 rounded bg-sev-critical px-1.5 py-px text-[10px] font-bold uppercase tracking-wider text-ink-950">
                got through
              </span>
            )}
            <span
              className={`truncate text-[13px] ${
                incident.isStorm || survivor ? 'font-semibold text-ink-100' : 'text-ink-100'
              }`}
              title={incident.title}
            >
              {incident.title}
            </span>
          </span>
          <span className="mt-0.5 flex items-center gap-2 font-mono text-[10.5px] text-ink-400">
            <span>{incident.service}</span>
            <span>·</span>
            <span className="text-ink-300">{compact(incident.eventCount)} ev</span>
            <span>·</span>
            <span>{incident.affectedInstanceCount} inst</span>
            {incident.suppressedCount > 0 && (
              <>
                <span>·</span>
                <span title="events counted but not paged">
                  {compact(incident.suppressedCount)} suppressed
                </span>
              </>
            )}
            {incident.isStorm && incident.childIncidentCount !== undefined && (
              <>
                <span>·</span>
                <span>{incident.childIncidentCount} children</span>
              </>
            )}
          </span>
        </span>

        <Sparkline data={incident.sparkline} color={color} />
        <span className="w-28 shrink-0 text-right">
          <StateBadge incident={incident} skewMs={skewMs} survivor={survivor} />
        </span>
      </button>

      {expanded && (
        <div className="border-t border-ink-800 bg-ink-950/60 px-3 py-2">
          <div className="mb-1.5 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10.5px] text-ink-400">
            <span>
              fingerprint <span className="text-ink-300">{incident.fingerprint}</span>
            </span>
            <span>
              notifications sent <span className="text-ink-300">{incident.notificationsSent}</span>
            </span>
            <span>
              tier <span className="text-ink-300">{incident.tier}</span>
            </span>
            <span>
              cooldown <span className="text-ink-300">{formatDuration(incident.cooldownMs)}</span>
            </span>
            {incident.pendingCount > 0 && (
              <span>
                pending digest{' '}
                <span className="text-ink-300">
                  {compact(incident.pendingCount)} / {incident.pendingInstanceCount} inst
                </span>
              </span>
            )}
          </div>

          <div className="mb-1.5 font-mono text-[10.5px] text-ink-400">
            template <span className="text-ink-300">{incident.template}</span>
          </div>

          <div className="mb-1 text-[10px] uppercase tracking-wider text-ink-400">
            raw events folded into this incident (most recent {incident.recentEvents.length})
          </div>
          <div className="max-h-40 overflow-y-auto rounded border border-ink-800">
            {incident.recentEvents.map((event) => (
              <div
                key={event.id}
                className="flex gap-2 border-b border-ink-800/70 px-2 py-1 font-mono text-[10.5px] last:border-b-0"
              >
                <span className="text-ink-400">{clockTime(event.timestamp)}</span>
                <span className="w-20 shrink-0 truncate text-ink-400">{event.instance}</span>
                <span className="min-w-0 flex-1 truncate text-ink-300">{event.message}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export function IncidentFeed({
  incidents,
  skewMs,
  survivorIncidentId,
}: {
  incidents: IncidentDto[];
  skewMs: number;
  survivorIncidentId: string | null;
}) {
  const open = incidents.filter((i) => i.state !== 'resolved').length;

  return (
    <Panel
      title="Incidents"
      subtitle={`${open} live · ${incidents.length} total`}
      className="min-h-0"
    >
      <div className="h-full overflow-y-auto">
        {incidents.length === 0 ? (
          <div className="p-6 text-center text-[12px] text-ink-400">
            No incidents yet. Fire a scenario to generate traffic.
          </div>
        ) : (
          incidents.map((incident) => (
            <IncidentRow
              key={incident.id}
              incident={incident}
              skewMs={skewMs}
              survivor={incident.id === survivorIncidentId}
            />
          ))
        )}
      </div>
    </Panel>
  );
}
