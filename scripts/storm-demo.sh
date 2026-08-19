#!/usr/bin/env bash
# Phase 2 verification: storm collapse + the planted critical getting through.
set -euo pipefail
BASE="${BASE:-http://localhost:4000}"
say() { printf '\n\033[1;36m== %s\033[0m\n' "$1"; }

curl -s -X POST "$BASE/admin/reset" > /dev/null

say "baseline: 3 low-severity chatter fingerprints"
python3 -c '
import json
evts=[]
msgs=["CPU spike 91% on node","Retryable timeout calling inventory-svc after 250ms","GET /favicon.ico returned 404"]
for i in range(30):
    evts.append({"service":"checkout-api","instance":f"pod-{i%40}","severity":"warn","message":msgs[i%3]+f" (sample {i})"})
print(json.dumps(evts))' | curl -s -X POST "$BASE/ingest/batch" -H 'content-type: application/json' --data-binary @- ; echo

say "THE STORM: one DB failure across all 40 pods, 500 events"
python3 -c '
import json
print(json.dumps([{"service":"checkout-api","instance":f"pod-{i%40}","severity":"error",
  "message":f"Connection timeout to db-primary after {3000+i}ms (attempt {i})"} for i in range(500)]))' \
  | curl -s -X POST "$BASE/ingest/batch" -H 'content-type: application/json' --data-binary @- ; echo

say "storm state"
curl -s "$BASE/storms"; echo

say "THE PLANTED CRITICAL: novel error, exactly once, mid-storm"
curl -s -X POST "$BASE/ingest" -H 'content-type: application/json' -d '{
  "service": "checkout-api",
  "instance": "pod-11",
  "severity": "error",
  "message": "Payment capture rejected: settlement account frozen by processor"
}'; echo

say "incidents"
curl -s "$BASE/incidents" | python3 -c "
import json,sys
for i in json.load(sys.stdin):
    tag = 'STORM ' if i['isStorm'] else ('muted ' if i['muted'] else '      ')
    print('  %s[%-8s] %5d ev /%3d inst / tier %d / %4d suppressed  %s' % (
        tag, i['severity'], i['eventCount'], i['affectedInstanceCount'],
        i['tier'], i['suppressedCount'], i['title'][:60]))"

say "WHAT ACTUALLY PAGED A HUMAN"
curl -s "$BASE/notifications" | python3 -c "
import json,sys
for n in json.load(sys.stdin):
    print('  [%-14s] %s' % (n['kind'], n['title'][:58]))
    print('%18s %s' % ('', n['text'][:80]))"

say "THE HEADLINE NUMBER"
curl -s "$BASE/stats" | python3 -c "
import json,sys
s=json.load(sys.stdin)
print('  %d events in -> %d notifications out' % (s['eventsIngested'], s['notificationsSent']))
print('  noise reduction: %.2f%%' % (s['noiseReductionRatio']*100))"
