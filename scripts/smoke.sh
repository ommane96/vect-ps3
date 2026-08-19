#!/usr/bin/env bash
# Phase 1 curl verification. Start the server first:  npm run dev
# Then:  ./scripts/smoke.sh
set -euo pipefail
BASE="${BASE:-http://localhost:4000}"

say() { printf '\n\033[1;36m== %s\033[0m\n' "$1"; }

say "health"
curl -s "$BASE/health"; echo

say "reset"
curl -s -X POST "$BASE/admin/reset"; echo

say "ingest the spec event (critical, pod-7f3a)"
curl -s -X POST "$BASE/ingest" -H 'content-type: application/json' -d '{
  "service": "checkout-api",
  "instance": "pod-7f3a",
  "severity": "critical",
  "message": "Connection timeout to db-primary after 3000ms (attempt 47)",
  "metadata": { "region": "us-east-1" }
}'; echo

say "same problem, different pod + different numbers -> SAME incidentId, isNewIncident=false"
curl -s -X POST "$BASE/ingest" -H 'content-type: application/json' -d '{
  "service": "checkout-api",
  "instance": "pod-9c21",
  "severity": "critical",
  "message": "Connection timeout to db-primary after 5000ms (attempt 12)"
}'; echo

say "a genuinely different error -> NEW incident"
curl -s -X POST "$BASE/ingest" -H 'content-type: application/json' -d '{
  "service": "checkout-api",
  "instance": "pod-7f3a",
  "severity": "error",
  "message": "Connection refused by db-primary"
}'; echo

say "200 events across 40 pods in one batch"
python3 - <<'PY' | curl -s -X POST "$BASE/ingest/batch" -H 'content-type: application/json' --data-binary @- > /dev/null
import json
print(json.dumps([{
  "service": "checkout-api",
  "instance": f"pod-{i % 40}",
  "severity": "error",
  "message": f"Connection timeout to db-primary after {3000 + i}ms (attempt {i})",
} for i in range(200)]))
PY
echo "sent"

say "incidents (expect 2: one with 202 events / 40 instances, one with 1)"
curl -s "$BASE/incidents" | python3 -c "
import json,sys
for i in json.load(sys.stdin):
    print('  [%-8s] %5d events / %3d instances  %s' % (i['severity'], i['eventCount'], i['affectedInstanceCount'], i['title']))
"

say "stats"
curl -s "$BASE/stats"; echo

say "fingerprint debug - two messages, one template"
curl -s -X POST "$BASE/debug/fingerprint" -H 'content-type: application/json' \
  -d '{"service":"checkout-api","message":"Connection timeout to db-primary after 3000ms (attempt 47)"}'; echo
curl -s -X POST "$BASE/debug/fingerprint" -H 'content-type: application/json' \
  -d '{"service":"checkout-api","message":"Connection timeout to db-primary after 5000ms (attempt 12)"}'; echo
