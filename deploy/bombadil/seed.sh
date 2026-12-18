#!/usr/bin/env bash
# Seeds fixture traces into the e2e project over OTLP (project e2e-proj, keys from LANGFUSE_INIT_*).
# Usage: seed.sh [count]   Env: ORIGIN (default http://127.0.0.1:3000)
set -euo pipefail
origin="${ORIGIN:-http://127.0.0.1:3000}"
count="${1:-5}"
now=$(date +%s)000000000
for i in $(seq 1 "$count"); do
  trace=$(openssl rand -hex 16); span=$(openssl rand -hex 8)
  code=$(curl -s -o /dev/null -w '%{http_code}' -u pk-lf-e2e:sk-lf-e2e -X POST "$origin/api/public/otel/v1/traces" \
    -H 'Content-Type: application/json' -H 'x-langfuse-ingestion-version: 4' \
    -d "{\"resourceSpans\":[{\"resource\":{\"attributes\":[{\"key\":\"service.name\",\"value\":{\"stringValue\":\"fixtures\"}}]},\"scopeSpans\":[{\"scope\":{\"name\":\"fixtures\"},\"spans\":[{\"traceId\":\"$trace\",\"spanId\":\"$span\",\"name\":\"fixture-span-$i\",\"kind\":1,\"startTimeUnixNano\":\"$now\",\"endTimeUnixNano\":\"$now\",\"attributes\":[{\"key\":\"langfuse.trace.name\",\"value\":{\"stringValue\":\"fixture-trace-$i\"}},{\"key\":\"langfuse.trace.input\",\"value\":{\"stringValue\":\"question $i\"}},{\"key\":\"langfuse.trace.output\",\"value\":{\"stringValue\":\"answer $i\"}}]}]}]}]}")
  [ "$code" = 200 ] || [ "$code" = 204 ] || { echo "seed $i failed: HTTP $code" >&2; exit 1; }
done
echo "seeded $count fixture traces"
