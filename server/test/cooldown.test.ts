import { describe, expect, it } from 'vitest';
import { DEFAULT_COOLDOWN_MATRIX, SEVERITIES, type Severity } from '@afr/shared';
import {
  CooldownConfig,
  applyNotification,
  applySuppression,
  cooldownFor,
  decideOnEvent,
  decideOnFlush,
  renderDigestText,
  repriceOnEscalation,
} from '../src/pipeline/cooldown.js';
import { IncidentStore, type Incident } from '../src/store/incidentStore.js';

const T0 = 1_800_000_000_000;

/** A fresh incident at tier 0, without going through the whole pipeline. */
function incidentAt(severity: Severity = 'error'): Incident {
  const store = new IncidentStore();
  return store.createIncident({
    fingerprint: 'fp',
    service: 'checkout-api',
    severity,
    title: 't',
    template: 't',
    now: T0,
  });
}

describe('the matrix itself', () => {
  it('matches the spec table', () => {
    const m = DEFAULT_COOLDOWN_MATRIX;
    expect(m.critical).toEqual([0, 30_000, 120_000, 300_000]); // instant/30s/2m/5m
    expect(m.error).toEqual([0, 120_000, 600_000, 1_800_000]); // instant/2m/10m/30m
    expect(m.warn).toEqual([0, 300_000, 1_800_000, 7_200_000]); // instant/5m/30m/2h
    expect(m.info).toEqual([0, 900_000, 3_600_000, 21_600_000]); // instant/15m/1h/6h
  });

  it('is instant at tier 0 for EVERY severity - the safety guarantee', () => {
    for (const severity of SEVERITIES) {
      expect(cooldownFor(DEFAULT_COOLDOWN_MATRIX, severity, 0)).toBe(0);
    }
  });

  it('clamps tier 4+ onto the tier-3 column', () => {
    for (const severity of SEVERITIES) {
      const tier3 = cooldownFor(DEFAULT_COOLDOWN_MATRIX, severity, 3);
      expect(cooldownFor(DEFAULT_COOLDOWN_MATRIX, severity, 4)).toBe(tier3);
      expect(cooldownFor(DEFAULT_COOLDOWN_MATRIX, severity, 99)).toBe(tier3);
    }
  });

  it('gets quieter as the tier rises, at every severity', () => {
    for (const severity of SEVERITIES) {
      const row = DEFAULT_COOLDOWN_MATRIX[severity];
      expect(row[0]).toBeLessThan(row[1]);
      expect(row[1]).toBeLessThan(row[2]);
      expect(row[2]).toBeLessThan(row[3]);
    }
  });

  it('is noisier for worse severities, at every tier', () => {
    for (const tier of [1, 2, 3] as const) {
      const { critical, error, warn, info } = DEFAULT_COOLDOWN_MATRIX;
      expect(critical[tier]).toBeLessThan(error[tier]);
      expect(error[tier]).toBeLessThan(warn[tier]);
      expect(warn[tier]).toBeLessThan(info[tier]);
    }
  });
});

describe('decideOnEvent', () => {
  it('fires instantly for a never-seen fingerprint, at every severity', () => {
    for (const severity of SEVERITIES) {
      const incident = incidentAt(severity);
      const decision = decideOnEvent(incident, T0);
      expect(decision).toMatchObject({ action: 'notify', kind: 'new' });
    }
  });

  it('suppresses inside the cooldown window', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0); // tier 0 -> 1, 30s window
    expect(incident.tier).toBe(1);
    expect(incident.nextEligibleAt).toBe(T0 + 30_000);

    const decision = decideOnEvent(incident, T0 + 29_999);
    expect(decision).toEqual({ action: 'suppress', flushAt: T0 + 30_000 });
  });

  it('fires a digest the instant the window expires', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0);
    applySuppression(incident, 'pod-a');
    applySuppression(incident, 'pod-b');

    expect(decideOnEvent(incident, T0 + 30_000)).toEqual({
      action: 'notify',
      kind: 'digest',
      occurrences: 2,
      instances: 2,
    });
  });
});

describe('the escalation ladder', () => {
  it('walks critical through 30s -> 2m -> 5m -> 5m', () => {
    const incident = incidentAt('critical');
    const windows: number[] = [];
    let now = T0;
    for (let i = 0; i < 5; i++) {
      applyNotification(incident, now, DEFAULT_COOLDOWN_MATRIX);
      windows.push(incident.cooldownMs);
      now = incident.nextEligibleAt;
    }
    expect(windows).toEqual([30_000, 120_000, 300_000, 300_000, 300_000]);
  });

  it('walks info through 15m -> 1h -> 6h', () => {
    const incident = incidentAt('info');
    const windows: number[] = [];
    let now = T0;
    for (let i = 0; i < 3; i++) {
      applyNotification(incident, now, DEFAULT_COOLDOWN_MATRIX);
      windows.push(incident.cooldownMs);
      now = incident.nextEligibleAt;
    }
    expect(windows).toEqual([900_000, 3_600_000, 21_600_000]);
  });
});

describe('suppressed, not dropped', () => {
  it('counts every suppressed event and its instance', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0);

    // 47 events across 12 distinct instances - the spec's digest line.
    for (let i = 0; i < 47; i++) applySuppression(incident, `pod-${i % 12}`);

    expect(incident.suppressedCount).toBe(47);
    expect(incident.pendingCount).toBe(47);
    expect(incident.pendingInstances.size).toBe(12);
    expect(incident.state).toBe('cooling');
  });

  it('renders the spec digest line', () => {
    expect(renderDigestText(47, 12)).toBe('47 more occurrences across 12 instances.');
  });

  it('singularises correctly', () => {
    expect(renderDigestText(1, 1)).toBe('1 more occurrence across 1 instance.');
  });

  it('emits exactly ONE digest for a whole window of suppression', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0);
    for (let i = 0; i < 500; i++) applySuppression(incident, `pod-${i % 40}`);

    const decision = decideOnFlush(incident, T0 + 30_000);
    expect(decision).toEqual({
      action: 'notify',
      kind: 'digest',
      occurrences: 500,
      instances: 40,
    });

    // Committing it clears the pending counters, so a second flush says nothing.
    applyNotification(incident, T0 + 30_000);
    expect(decideOnFlush(incident, T0 + 30_000)).toBeNull();
    expect(incident.pendingCount).toBe(0);
    expect(incident.pendingInstances.size).toBe(0);
  });

  it('keeps the cumulative suppressed total across windows', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0);
    for (let i = 0; i < 10; i++) applySuppression(incident, 'pod-a');
    applyNotification(incident, T0 + 30_000);
    for (let i = 0; i < 5; i++) applySuppression(incident, 'pod-a');

    expect(incident.suppressedCount).toBe(15); // lifetime
    expect(incident.pendingCount).toBe(5); // this window only
  });
});

describe('decideOnFlush', () => {
  it('says nothing while the window is still open', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0);
    applySuppression(incident, 'pod-a');
    expect(decideOnFlush(incident, T0 + 29_999)).toBeNull();
  });

  it('says nothing when the window expired with no suppressed events', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0);
    expect(decideOnFlush(incident, T0 + 60_000)).toBeNull();
  });
});

describe('severity escalation repricing', () => {
  it('shortens an open window when warn becomes critical', () => {
    const incident = incidentAt('warn');
    applyNotification(incident, T0); // warn tier 1 = 5m
    expect(incident.nextEligibleAt).toBe(T0 + 300_000);

    incident.severity = 'critical'; // the store escalates it
    const eligibleNow = repriceOnEscalation(incident, T0 + 10_000);

    // critical tier 1 = 30s, measured from the original notification.
    expect(incident.nextEligibleAt).toBe(T0 + 30_000);
    expect(eligibleNow).toBe(false); // 10s in, still 20s to wait
  });

  it('makes the incident eligible immediately when the shorter window already passed', () => {
    const incident = incidentAt('warn');
    applyNotification(incident, T0);
    incident.severity = 'critical';
    expect(repriceOnEscalation(incident, T0 + 45_000)).toBe(true);
  });

  it('never LENGTHENS a window', () => {
    const incident = incidentAt('critical');
    applyNotification(incident, T0);
    const before = incident.nextEligibleAt;
    incident.severity = 'info'; // pretend a de-escalation slipped through
    repriceOnEscalation(incident, T0 + 1_000);
    expect(incident.nextEligibleAt).toBe(before);
  });

  it('is a no-op at tier 0, which is instant anyway', () => {
    const incident = incidentAt('warn');
    expect(repriceOnEscalation(incident, T0)).toBe(false);
  });
});

describe('CooldownConfig - live editing', () => {
  it('applies an edit', () => {
    const config = new CooldownConfig();
    config.update({ critical: [0, 1_000, 2_000, 3_000] });
    expect(config.get().critical).toEqual([0, 1_000, 2_000, 3_000]);
  });

  it('REFUSES to make tier 0 non-instant - the guarantee is not editable', () => {
    const config = new CooldownConfig();
    config.update({ critical: [999_999, 1_000, 2_000, 3_000] });
    expect(config.get().critical[0]).toBe(0);
  });

  it('ignores negative and non-numeric values', () => {
    const config = new CooldownConfig();
    config.update({ error: [0, -5, Number.NaN, 3_000] as number[] });
    const row = config.get().error;
    expect(row[1]).toBe(DEFAULT_COOLDOWN_MATRIX.error[1]); // unchanged
    expect(row[2]).toBe(DEFAULT_COOLDOWN_MATRIX.error[2]); // unchanged
    expect(row[3]).toBe(3_000); // applied
  });

  it('does not mutate the exported default matrix', () => {
    const config = new CooldownConfig();
    config.update({ warn: [0, 1, 2, 3] });
    expect(DEFAULT_COOLDOWN_MATRIX.warn).toEqual([0, 300_000, 1_800_000, 7_200_000]);
  });

  it('resets to the defaults', () => {
    const config = new CooldownConfig();
    config.update({ warn: [0, 1, 2, 3] });
    expect(config.reset().warn).toEqual([0, 300_000, 1_800_000, 7_200_000]);
  });
});
