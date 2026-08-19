/**
 * `npm run demo` - drive the full scenario against a already-running server.
 *
 * The UI buttons are the primary demo path; this exists so the story can also
 * be told from a terminal, and so the harness is testable without a browser.
 */

import { SCENARIO_NAMES, type ScenarioName } from './scenarios.js';

const BASE = process.env.DEMO_BASE ?? 'http://localhost:4000';
const requested = (process.argv[2] ?? 'full') as ScenarioName;

if (!SCENARIO_NAMES.includes(requested)) {
  console.error(`unknown scenario '${requested}'. try: ${SCENARIO_NAMES.join(' | ')}`);
  process.exit(1);
}

const get = async (path: string) => (await fetch(`${BASE}${path}`)).json() as Promise<any>;

async function main(): Promise<void> {
  try {
    await fetch(`${BASE}/health`);
  } catch {
    console.error(`cannot reach the server at ${BASE}. Start it with: npm run dev`);
    process.exit(1);
  }

  console.log(`\n  running scenario: ${requested}\n`);
  const started = await fetch(`${BASE}/demo/${requested}`, { method: 'POST' });
  if (!started.ok) {
    console.error('  failed to start:', await started.text());
    process.exit(1);
  }

  // Poll the stats while it streams, so the terminal shows the divergence too.
  let done = false;
  while (!done) {
    await new Promise((r) => setTimeout(r, 1000));
    const [stats, demo] = await Promise.all([get('/stats'), get('/demo')]);
    const ratio = (stats.noiseReductionRatio * 100).toFixed(2);
    process.stdout.write(
      `\r  ${String(stats.eventsIngested).padStart(6)} events in  ->  ${String(stats.notificationsSent).padStart(3)} notifications out   (${ratio}% reduction)   `,
    );
    done = demo.running === null;
  }

  const [stats, incidents, notifications] = await Promise.all([
    get('/stats'),
    get('/incidents'),
    get('/notifications'),
  ]);

  console.log('\n\n  incidents');
  for (const incident of incidents) {
    const tag = incident.isStorm ? 'STORM' : incident.muted ? 'muted' : '     ';
    console.log(
      `    ${tag} [${incident.severity.padEnd(8)}] ${String(incident.eventCount).padStart(5)} ev / ${String(incident.affectedInstanceCount).padStart(3)} inst  ${incident.title.slice(0, 62)}`,
    );
  }

  console.log('\n  what actually paged a human');
  for (const n of notifications) {
    console.log(`    [${n.kind.padEnd(14)}] ${n.title.slice(0, 60)}`);
    console.log(`     ${' '.repeat(15)} ${n.text.slice(0, 78)}`);
  }

  const firstEver = notifications.filter((n: any) => n.isFirstEver);
  console.log(
    `\n  ${stats.eventsIngested} events in -> ${stats.notificationsSent} notifications out (${(stats.noiseReductionRatio * 100).toFixed(2)}% reduction)`,
  );
  console.log(`  ${firstEver.length} never-before-seen fingerprints, all delivered immediately\n`);
}

void main();
