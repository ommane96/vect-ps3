# Alert Fatigue Reducer

A middleware layer that sits between an application's monitoring output and its
notification channels, and collapses thousands of redundant alerts into a
handful of meaningful incidents.

**Measured on the bundled demo: 681 events in → 9 notifications out. 98.7% noise reduction — and the one alert that actually mattered still paged instantly.**

(That settles to 11 notifications / 98.4% about 45 seconds later, once the storm posts its rolled-up digest and its resolution into the same thread.)

---

## Quick start

Everything runs offline. No database, no Redis, no Docker, no API keys.

```bash
npm install
```

```bash
npm run dev
```

That starts the API, the WebSocket server and the dashboard together. Open
**http://localhost:5173**, then click **Full demo**.

```bash
npm test
```

107 tests, ~0.5s.

---

## The problem

A single database failure in a 40-pod service does not produce one alert. It
produces 500 — one per pod per retry, each with a slightly different timeout
value and attempt counter, so naive deduplication sees 500 unique strings. The
on-call engineer mutes the channel. The next alert, the one that actually
matters, arrives into a muted channel.

Rate limiting alone does not fix this: it silences the important alert along
with everything else. The filter has to be able to tell *novel* from *repeat*.

## The pipeline

```
POST /ingest
     │
     ▼
┌─────────────────┐  Normalize the message into a template, sign the stack
│ 1 FINGERPRINT   │  trace, hash service+template+stack.
│                 │  `instance` is deliberately EXCLUDED → 40 pods, 1 fingerprint.
└────────┬────────┘  server/src/pipeline/fingerprint.ts
         ▼
┌─────────────────┐  fingerprint → Incident. Repeats increment counters and the
│ 2 GROUP         │  sparkline; they do not create new incidents.
│                 │  Auto-resolves after 2 minutes of silence.
└────────┬────────┘  server/src/store/incidentStore.ts
         ▼
┌─────────────────┐  >50 events/10s from one fingerprint, OR >5 distinct
│ 3 STORM CHECK   │  fingerprints active at once in one service
│                 │  → one aggregate "Service Degradation" incident, children muted.
└────────┬────────┘  server/src/pipeline/storm.ts
         ▼
┌─────────────────┐  severity × escalation tier → may we speak?
│ 4 COOLDOWN      │  Suppressed events are COUNTED, then reported as one digest.
│                 │  Tier 0 is always instant. ← the safety guarantee
└────────┬────────┘  server/src/pipeline/cooldown.ts
         ▼
┌─────────────────┐  MockSink → the dashboard's Slack panel (demo default)
│ 5 SINK          │  WebhookSink → a real Slack/Discord URL (stubbed, off by default)
└─────────────────┘  server/src/notify/sink.ts
```

Every stage is a separate, independently unit-tested module. `AlertPipeline`
([server/src/pipeline/pipeline.ts](server/src/pipeline/pipeline.ts)) is the only
thing that knows the order.

---

## 1. Fingerprinting — how grouping actually works

Two events are the same problem if they normalize to the same template.

```
"Connection timeout to db-primary after 3000ms (attempt 47)"
"Connection timeout to db-primary after 5000ms (attempt 12)"
          ↓ both normalize to
"Connection timeout to db-primary after <NUM>ms (attempt <NUM>)"
          ↓
                    same fingerprint

"Connection refused by db-primary"   →   different fingerprint
```

Normalization replaces value-like tokens with placeholders, in a **deliberately
ordered** pass — most structured first, greedy last:

| # | Rule | Example → |
|---|------|-----------|
| 1 | Quoted literals | `key "user_5521"` → `key <STR>` |
| 2 | ISO timestamps, dates, clocks | `2026-08-19T22:56:04Z` → `<TS>` |
| 3 | UUIDs | `3f2504e0-4f89-…` → `<UUID>` |
| 4 | IPs (with optional port) | `10.0.14.221:5432` → `<IP>` |
| 5 | Hex addresses | `0x7ffee3b0` → `<HEX>` |
| 6 | Ports on a hostname | `db-primary:5432` → `db-primary:<PORT>` |
| 7 | Numbers with units | `3000ms` → `<NUM>ms` |
| 8 | Bare numbers | `attempt 47` → `attempt <NUM>` |

Order is load-bearing. If the bare-number rule ran first it would shred IPs,
UUIDs and timestamps into `<NUM>.<NUM>.<NUM>` soup, and unrelated values would
collide. There are tests asserting exactly this.

**Stack traces** contribute the top 5 frames as `fn@file`, with line numbers
stripped — line numbers churn on every unrelated edit, which would fragment one
recurring crash into a new incident on every deploy.

**`instance` is excluded from the hash.** That exclusion is the entire product:
the same crash across 40 pods must fold into one incident. Blast radius is
tracked separately as `affectedInstances`.

Try it live:

```bash
curl -s -X POST localhost:4000/debug/fingerprint -H 'content-type: application/json' -d '{"service":"checkout-api","message":"Connection timeout to db-primary after 3000ms (attempt 47)"}'
```

---

## 2. The cooldown matrix

A 2D lookup: **severity × escalation tier**, where tier = how many notifications
this incident has already fired.

| Tier | critical | error | warn | info |
|------|----------|-------|------|------|
| **0** (never seen) | **instant** | **instant** | **instant** | **instant** |
| 1 | 30s | 2m | 5m | 15m |
| 2 | 2m | 10m | 30m | 1h |
| 3+ | 5m | 30m | 2h | 6h |

Two axes, two intuitions, and they compose:

- **Severity** — the worse it is, the more often you are willing to be told.
- **Tier** — the more you have already been told, the less a repeat is worth. An
  incident that has paged three times is a known problem; the fourth page adds
  nothing the dashboard is not already showing.

The matrix is **editable live in the dashboard**. Change a cell and the next
digest arrives on the new schedule — no restart.

### Suppressed, not dropped

Events inside a cooldown window are counted, not discarded. When the window
expires, if anything accumulated, **exactly one** digest fires:

> `450 more occurrences across 40 instances.`

The information still reaches the human; it arrives as one line instead of 450
pages. Digests are delivered as **threaded replies** under the original alert,
so a burst is visibly one thread.

A digest also fires on a timer, not only on the next event — otherwise a burst
that stops mid-cooldown would silently lose its tail.

---

## 🔒 The safety guarantee

> **A fingerprint never seen before always fires immediately, at every severity.
> Nothing overrides this — not a cooldown, not storm mode.**

This is what makes the system a filter rather than a gamble. The failure mode we
refuse to have is swallowing a novel critical error because the service happened
to be noisy at the time.

It is enforced structurally, not by convention:

- Tier 0 is hard-coded to `0ms` for every severity.
- `PUT /config/cooldown` **silently pins tier 0 back to 0** whatever you submit.
  The guarantee is not user-editable, and the dashboard renders that column as a
  locked `INSTANT` cell rather than an input.
- In `decideAndDeliver`, the first-ever check is evaluated *before* any mute is
  consulted, so storm logic cannot reach it.

Tests that hold the line:

- `fires immediately at EVERY severity`
- `THE DEMO MOMENT: a novel critical error during a storm → fires immediately even while the service is muted by a storm`
- `REFUSES to make tier 0 non-instant — the guarantee is not editable`

**Scope, stated honestly:** the guarantee covers the *first* notification for a
fingerprint. Its repeats are subject to cooldowns and storm muting like anything
else. After an incident auto-resolves (2 minutes of silence), a recurrence is a
fresh incident and the guarantee re-arms.

---

## 3. Storm detection

The cooldown matrix handles one noisy incident. Storm mode handles a whole
service falling over, which looks different.

| Trigger | Condition | Means |
|---------|-----------|-------|
| `event-rate` | >50 events in 10s from one fingerprint | the same failure, everywhere, right now |
| `fingerprint-spread` | >5 distinct fingerprints active together in one service | everything in this service is broken at once |

On trip, the service escalates to a single **"Service Degradation"** incident.
Children are muted: their counters and sparklines keep updating and they stay
visible in the feed, but they stop notifying and their volume rolls up into the
aggregate — which then digests on its own schedule rather than going silent.

The storm ends after 30s with no trigger; children are unmuted and the aggregate
reports the total it stood in for.

---

## Dashboard

Three panels, driven entirely over one WebSocket. Nothing polls; nothing needs a
refresh.

1. **Noise Reduction Ratio** — the headline number, the raw counts, and a live
   chart where the two rates visibly diverge.
2. **Incident feed** — severity dot, title, event/instance counts, sparkline,
   and a ticking cooldown countdown. Expand a row to see the raw events folded
   into it and the template they matched.
3. **Mock Slack channel** — with a **"With filter" / "Without"** toggle. Both
   sides are the same live traffic: one is a handful of threads, the other is
   the raw firehose scrolling faster than anyone can read.

Under load the server **coalesces** updates into 100ms batches (dirty incidents
deduplicated by id) so a 500-event burst costs ~10 frames a second instead of
1500 — the browser stays smooth while the pipeline is being hammered.

---

## 60-second demo script

> **0:00 — Frame the problem.**
> "This sits between your monitoring and your Slack. Here's a service under load."
> Click **Without** on the #alerts panel. Click **Full demo**.

> **0:10 — Let the firehose run.**
> Messages pour past unreadably. "This is what your channel looks like today.
> 500-plus pages. Nobody reads this. Everybody mutes it."

> **0:25 — Flip the toggle.**
> Click **With filter**. Same traffic, now nine threads.
> "Same events. One thread per real problem. The DB failure across 40 pods is
> *one* incident — expand it and you can see all 500 raw events folded inside."

> **0:35 — The headline.**
> Point at the big number: **~98.7%**. "681 events in, 9 notifications out."
> Point at the storm row: 450 suppressed, 40 instances, one thread with a
> `450 more occurrences across 40 instances` reply.

> **0:45 — The money shot.**
> Scroll to the red-flashing message:
> **"Payment capture rejected: settlement account frozen"** — tagged
> **NEVER-SEEN FINGERPRINT, DELIVERED MID-STORM**.
> "That fired once, in the middle of the storm, while everything around it was
> being muted. It got through *because* it was a new fingerprint. That's the
> guarantee: we never swallow something we haven't seen before."

> **0:55 — The lever.**
> Point at the cooldown matrix. "Severity across, escalation tier down. Editable
> live — change a cell and the next digest moves. Except tier zero: that column
> is locked, in the UI *and* on the server. You cannot configure away the safety
> guarantee."

**If you have 15 more seconds:** click **Plant critical** twice. The first fires
instantly; the second is silent. Novel is loud, repeat is quiet — the whole
thesis in two clicks.

---

## API

| Method | Path | Purpose |
|--------|------|---------|
| `POST` | `/ingest` | One event through the pipeline |
| `POST` | `/ingest/batch` | Array of events, one round trip |
| `GET` | `/incidents`, `/incidents/:id` | Incident state |
| `GET` | `/stats` | The headline counters |
| `GET` | `/notifications`, `/notifications/threads` | What actually paged a human |
| `GET` | `/firehose` | The unfiltered comparison feed |
| `GET`/`PUT` | `/config/cooldown` | The matrix (tier 0 pinned to 0) |
| `GET`/`PUT` | `/config/storm` | Storm thresholds |
| `POST` | `/debug/fingerprint` | Normalize a message without ingesting it |
| `POST` | `/demo/:name` | `baseline` · `storm` · `critical` · `full` |
| `POST` | `/admin/reset` | Clear all state |
| `WS` | `/ws` | Snapshot + coalesced ticks |

```bash
curl -X POST localhost:4000/ingest -H 'content-type: application/json' -d '{
  "service": "checkout-api",
  "instance": "pod-7f3a",
  "severity": "critical",
  "message": "Connection timeout to db-primary after 3000ms (attempt 47)",
  "metadata": { "region": "us-east-1" }
}'
```

Two verification scripts are included: [`scripts/smoke.sh`](scripts/smoke.sh)
(fingerprinting and grouping) and [`scripts/storm-demo.sh`](scripts/storm-demo.sh)
(storm collapse plus the planted critical). Run either against a live server.

`npm run demo` drives the same scenarios from the terminal, for when there is no
projector.

---

## Layout

```
shared/      wire types shared by server and dashboard
server/
  src/pipeline/   fingerprint · cooldown · storm · pipeline
  src/store/      in-memory incident store, ring buffers
  src/notify/     NotificationSink, MockSink, WebhookSink
  src/demo/       synthetic traffic scenarios
  src/broadcast.ts  WebSocket coalescing
  test/           107 tests
client/      React + Vite + Tailwind dashboard
```

Storage is in-memory only: `Map`s plus fixed-size ring buffers. Sparklines and
storm rate windows are O(1) per event with constant memory per incident, so a
500 event/second storm stays cheap.

---

## Scope

Built as a hackathon prototype, so a few deliberate omissions: no auth, no
persistence, single process, and `WebhookSink` is stubbed and off unless
`WEBHOOK_URL` is set — nothing on the demo path makes a network call.
