/**
 * THE COOLDOWN MATRIX, LIVE-EDITABLE
 * The headline feature made visible. Judges can change any cell and watch the
 * next digest arrive on the new schedule without a restart.
 *
 * The tier-0 column is rendered as a locked "INSTANT" cell rather than an
 * input, because it is not editable server-side either: a never-seen
 * fingerprint always fires. Showing the lock is a better explanation of the
 * safety guarantee than a paragraph about it.
 */

import { useEffect, useState } from 'react';
import { SEVERITIES, type CooldownMatrix, type Severity } from '@afr/shared';
import { api } from '../useLiveState.js';
import { Panel, SEVERITY_COLOR, formatDuration } from './primitives.js';

/** Accepts "30s", "2m", "1h", or a bare number of seconds. */
function parseDuration(input: string): number | null {
  const match = input.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/);
  if (!match) return null;
  const value = Number(match[1]);
  switch (match[2]) {
    case 'ms':
      return value;
    case 'm':
      return value * 60_000;
    case 'h':
      return value * 3_600_000;
    default:
      return value * 1_000;
  }
}

function Cell({
  severity,
  tier,
  value,
  onCommit,
}: {
  severity: Severity;
  tier: number;
  value: number;
  onCommit: (ms: number) => void;
}) {
  const [draft, setDraft] = useState(formatDuration(value));
  const [invalid, setInvalid] = useState(false);

  // Re-sync when the server pushes a change (e.g. another client, or a reset).
  useEffect(() => {
    setDraft(formatDuration(value));
    setInvalid(false);
  }, [value]);

  if (tier === 0) {
    return (
      <td className="px-1.5 py-1">
        <div
          className="cursor-not-allowed rounded border border-accent/40 bg-accent/10 px-1.5 py-1 text-center text-[10.5px] font-bold uppercase tracking-wider text-accent"
          title="Locked: a never-before-seen fingerprint always fires immediately. Not editable."
        >
          instant
        </div>
      </td>
    );
  }

  const commit = () => {
    const ms = parseDuration(draft);
    if (ms === null || ms <= 0) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onCommit(ms);
  };

  return (
    <td className="px-1.5 py-1">
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') {
            setDraft(formatDuration(value));
            setInvalid(false);
            e.currentTarget.blur();
          }
        }}
        aria-label={`${severity} tier ${tier} cooldown`}
        className={`w-full rounded border bg-ink-850 px-1.5 py-1 text-center font-mono text-[11px] outline-none focus:border-accent ${
          invalid ? 'border-sev-critical text-sev-critical' : 'border-ink-700 text-ink-100'
        }`}
      />
    </td>
  );
}

export function CooldownMatrixPanel({ matrix }: { matrix: CooldownMatrix | null }) {
  if (!matrix) {
    return (
      <Panel title="Cooldown Matrix">
        <div className="p-4 text-[12px] text-ink-400">connecting…</div>
      </Panel>
    );
  }

  const commit = (severity: Severity, tier: number, ms: number) => {
    const row = [...matrix[severity]];
    row[tier] = ms;
    void api.updateCooldown({ [severity]: row });
  };

  return (
    <Panel
      title="Cooldown Matrix"
      subtitle="severity × escalation tier — editable, live"
      right={
        <button
          type="button"
          onClick={() => void api.resetCooldown()}
          className="rounded border border-ink-700 px-2 py-0.5 text-[10px] uppercase tracking-wider text-ink-400 hover:border-ink-600 hover:text-ink-100"
        >
          Reset
        </button>
      }
    >
      <div className="p-2">
        <table className="w-full border-collapse">
          <thead>
            <tr className="text-[9.5px] uppercase tracking-wider text-ink-400">
              <th className="px-1.5 py-1 text-left font-medium">severity</th>
              <th className="px-1.5 py-1 font-medium">tier 0</th>
              <th className="px-1.5 py-1 font-medium">tier 1</th>
              <th className="px-1.5 py-1 font-medium">tier 2</th>
              <th className="px-1.5 py-1 font-medium">tier 3+</th>
            </tr>
          </thead>
          <tbody>
            {SEVERITIES.map((severity) => (
              <tr key={severity}>
                <td className="px-1.5 py-1">
                  <span className="flex items-center gap-1.5">
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ backgroundColor: SEVERITY_COLOR[severity] }}
                    />
                    <span className="text-[11px] text-ink-300">{severity}</span>
                  </span>
                </td>
                {[0, 1, 2, 3].map((tier) => (
                  <Cell
                    key={tier}
                    severity={severity}
                    tier={tier}
                    value={matrix[severity][tier as 0 | 1 | 2 | 3]}
                    onCommit={(ms) => commit(severity, tier, ms)}
                  />
                ))}
              </tr>
            ))}
          </tbody>
        </table>

        <p className="mt-2 border-t border-ink-800 pt-2 text-[10.5px] leading-relaxed text-ink-400">
          <span className="font-semibold text-accent">Tier 0 is locked.</span> A fingerprint never
          seen before always fires immediately, at every severity — storm mode does not override it.
          Tier = notifications already sent for that incident.
        </p>
      </div>
    </Panel>
  );
}
