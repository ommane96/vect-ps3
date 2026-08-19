/**
 * Dashboard shell. Three panels plus the live cooldown matrix and the scenario
 * controls, on a fixed full-height grid so nothing reflows mid-demo.
 */

import { useState } from 'react';
import { useLiveState, api } from './useLiveState.js';
import { NoiseReduction } from './components/NoiseReduction.js';
import { IncidentFeed } from './components/IncidentFeed.js';
import { SlackChannel } from './components/SlackChannel.js';
import { CooldownMatrixPanel } from './components/CooldownMatrixPanel.js';
import { compact } from './components/primitives.js';

/** The demo buttons. `name` maps to POST /api/demo/:name on the server. */
const SCENARIOS: Array<{ name: string; label: string; hint: string; tone: string }> = [
  {
    name: 'baseline',
    label: 'Baseline noise',
    hint: 'Transient CPU spikes, retryable timeouts and 404s across 40 instances.',
    tone: 'border-ink-600 text-ink-100 hover:border-ink-400',
  },
  {
    name: 'storm',
    label: 'Duplicate storm',
    hint: 'One DB connection failure erupting across every instance at once.',
    tone: 'border-sev-error/60 text-sev-error hover:border-sev-error',
  },
  {
    name: 'critical',
    label: 'Plant critical',
    hint: 'A novel, never-before-seen error, exactly once. It must get through.',
    tone: 'border-sev-critical/60 text-sev-critical hover:border-sev-critical',
  },
  {
    name: 'full',
    label: 'Full demo',
    hint: 'Baseline, then the storm, with the planted critical fired mid-storm.',
    tone: 'border-accent/60 text-accent hover:border-accent',
  },
];

function ScenarioBar({ running }: { running: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);

  const fire = async (name: string) => {
    setBusy(name);
    try {
      await api.scenario(name);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {SCENARIOS.map((scenario) => (
        <button
          key={scenario.name}
          type="button"
          title={scenario.hint}
          disabled={busy !== null}
          onClick={() => void fire(scenario.name)}
          className={`rounded border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-40 ${scenario.tone}`}
        >
          {busy === scenario.name ? '…' : scenario.label}
        </button>
      ))}
      <button
        type="button"
        onClick={() => void api.reset()}
        className="rounded border border-ink-700 px-2.5 py-1 text-[11px] text-ink-400 hover:border-ink-600 hover:text-ink-100"
      >
        Reset
      </button>
      {running && (
        <span className="ml-1 flex items-center gap-1.5 text-[10.5px] uppercase tracking-wider text-sev-error">
          <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sev-error" />
          storm active
        </span>
      )}
    </div>
  );
}

export function App() {
  const state = useLiveState();
  const [filtered, setFiltered] = useState(true);

  return (
    <div className="flex h-full flex-col gap-2 overflow-x-hidden p-2">
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-lg border border-ink-700 bg-ink-900 px-3 py-2">
        <div className="flex items-baseline gap-3">
          <h1 className="text-[13px] font-semibold tracking-tight text-ink-100">
            Alert Fatigue Reducer
          </h1>
          <span className="font-mono text-[10.5px] text-ink-400">
            ingest → fingerprint → group → storm → cooldown → sink
          </span>
        </div>

        <ScenarioBar running={state.storms.length > 0} />

        <div className="flex items-center gap-2 font-mono text-[10.5px]">
          <span
            className={`h-1.5 w-1.5 rounded-full ${state.connected ? 'bg-accent' : 'bg-sev-critical'}`}
          />
          <span className="text-ink-400">
            {state.connected ? 'live' : 'reconnecting…'} · {compact(state.stats.eventsIngested)} ev
          </span>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 gap-2 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
        <div className="grid min-h-0 min-w-0 grid-rows-[auto_minmax(0,1fr)] gap-2">
          <NoiseReduction
            stats={state.stats}
            history={state.rateHistory}
            firehoseTotal={state.firehoseTotal}
          />
          <IncidentFeed
            incidents={state.incidents}
            skewMs={state.clockSkewMs}
            survivorIncidentId={state.survivorIncidentId}
          />
        </div>

        <div className="grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-2">
          <SlackChannel
            notifications={state.notifications}
            firehose={state.firehose}
            firehoseTotal={state.firehoseTotal}
            filtered={filtered}
            onToggle={setFiltered}
          />
          <CooldownMatrixPanel matrix={state.cooldownMatrix} />
        </div>
      </div>
    </div>
  );
}
