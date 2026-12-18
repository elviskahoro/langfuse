#!/usr/bin/env bash
# End-to-end check: sends an OTLP trace and waits for it to show up in Hotdata.
# Needs: a built checkout in /app, HOTDATA_API_KEY / HOTDATA_WORKSPACE_ID / HOTDATA_DATABASE_ID.
. /app/deploy/e2e/stack.sh


# BOMBADIL=1: fuzz the running web app with Bombadil instead of the Hotdata round trip.
if [ "${BOMBADIL:-0}" = 1 ]; then
  SPEC=/tmp/bombadil-spec; rm -rf "$SPEC"; mkdir -p "$SPEC"
  (cd "$SPEC" && npm init -y >/dev/null && npm install --silent @antithesishq/bombadil@0.8.0)
  cp /app/deploy/e2e/bombadil.spec.ts "$SPEC/spec.ts"
  bombadil browser test --headless --no-sandbox --instrument-javascript=inline --output-path="$LOGS/bombadil" --output-path-overwrite \
    --time-limit="${TIME_LIMIT:-2m}" http://127.0.0.1:3000/auth/sign-in "$SPEC/spec.ts" || fail "bombadil found a violation"
  echo "BOMBADIL OK"; exit 0
fi

TRACE=$(openssl rand -hex 16); SPAN=$(openssl rand -hex 8); NOW=$(date +%s)000000000
CODE=$(curl -s -o "$LOGS/otlp.out" -w '%{http_code}' -u pk-lf-e2e:sk-lf-e2e -X POST http://127.0.0.1:3000/api/public/otel/v1/traces \
  -H 'Content-Type: application/json' -H 'x-langfuse-ingestion-version: 4' \
  -d "{\"resourceSpans\":[{\"resource\":{\"attributes\":[{\"key\":\"service.name\",\"value\":{\"stringValue\":\"e2e\"}}]},\"scopeSpans\":[{\"scope\":{\"name\":\"e2e\"},\"spans\":[{\"traceId\":\"$TRACE\",\"spanId\":\"$SPAN\",\"name\":\"e2e-span\",\"kind\":1,\"startTimeUnixNano\":\"$NOW\",\"endTimeUnixNano\":\"$NOW\",\"attributes\":[{\"key\":\"langfuse.trace.name\",\"value\":{\"stringValue\":\"e2e\"}}]}]}]}]}")
[ "$CODE" = 200 ] || [ "$CODE" = 204 ] || fail "OTLP ingestion returned HTTP $CODE"

q() { curl -s -X POST https://api.hotdata.dev/v1/query -H "Authorization: Bearer $HOTDATA_API_KEY" -H "X-Workspace-Id: $HOTDATA_WORKSPACE_ID" -H "X-Database-Id: $HOTDATA_DATABASE_ID" -H 'Content-Type: application/json' -d "{\"sql\":\"$1\"}"; }
for i in $(seq 1 60); do
  for t in events_full events_core; do
    N=$(q "select count(*) from $t where trace_id = '$TRACE'" | python3 -c "import sys,json;print(json.load(sys.stdin)['rows'][0][0])" 2>/dev/null || echo 0)
    if [ "$N" -gt 0 ]; then echo "E2E OK: trace $TRACE is in Hotdata table $t"; exit 0; fi
  done
  sleep 5
done
fail "trace $TRACE did not reach Hotdata"
