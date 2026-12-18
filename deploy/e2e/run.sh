#!/usr/bin/env bash
# End-to-end check: Langfuse (web + worker) with Postgres, modal-redis, the HTTP queue coordinator
# and Hotdata. Sends an OTLP trace and waits for it to show up in Hotdata.
# Needs: a built checkout in /app, HOTDATA_API_KEY / HOTDATA_WORKSPACE_ID / HOTDATA_DATABASE_ID.
set -euo pipefail
cd /app
LOGS=${LOGS:-/tmp/e2e-logs}; mkdir -p "$LOGS"
cleanup() { pkill -f "worker/dist/index.js" || true; pkill -f "next start" || true; pkill -f coordinator_server.py || true; pkill -f "modal_redis" || true; }
trap cleanup EXIT
fail() {
  echo "E2E FAILED: $1"
  echo "--- worker (errors, no queue metrics)"; grep -i "error\|failed" "$LOGS/worker.log" | grep -v "Queue metrics\|fetch failed\|unused.invalid" | tail -30 | cut -c1-400
  echo "--- web (errors)"; grep -i "error\|failed" "$LOGS/web.log" | grep -v "unused.invalid" | tail -15 | cut -c1-400
  echo "--- otlp response"; cat "$LOGS/otlp.out" 2>/dev/null | head -c 500
  exit 1
}

# Postgres
sudo apt-get install -y postgresql python3-venv >/dev/null
VER=$(ls /usr/lib/postgresql | head -1)
sudo pg_ctlcluster "$VER" main start
sudo -u postgres psql -qc "ALTER USER postgres PASSWORD 'postgres'" -c "CREATE DATABASE langfuse"

# modal-redis and the queue coordinator
rm -rf /tmp/svc && mkdir -p /tmp/svc && cd /tmp/svc
git clone -q https://github.com/elviskahoro/modal-redis.git
git clone -q https://github.com/elviskahoro/modal-bullmq.git
python3 -m venv venv
./venv/bin/pip install -q lupa
(cd modal-redis && PYTHONPATH=src nohup /tmp/svc/venv/bin/python -m modal_redis > "$LOGS/redis.log" 2>&1 &)
(cd modal-bullmq && nohup /tmp/svc/venv/bin/python coordinator_server.py 8787 > "$LOGS/coordinator.log" 2>&1 &)
cd /app

export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/langfuse DIRECT_URL=postgresql://postgres:postgres@127.0.0.1:5432/langfuse
export NEXTAUTH_URL=http://127.0.0.1:3000 NEXTAUTH_SECRET=e2e-secret SALT=e2e-salt
export ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000
export QUEUE_BACKEND=modal MODAL_BULLMQ=http MODAL_BULLMQ_URL=http://127.0.0.1:8787 REDIS_CONNECTION_STRING=redis://127.0.0.1:6379
export CLICKHOUSE_BACKEND=hotdata CLICKHOUSE_URL=http://unused.invalid:8123 CLICKHOUSE_MIGRATION_URL=clickhouse://unused.invalid:9000 CLICKHOUSE_USER=unused CLICKHOUSE_PASSWORD=unused
export LANGFUSE_AUTO_CLICKHOUSE_MIGRATION_DISABLED=true LANGFUSE_ENABLE_BACKGROUND_MIGRATIONS=false QUEUE_CONSUMER_EVENT_PROPAGATION_QUEUE_IS_ENABLED=false
export LANGFUSE_STORAGE_BACKEND=redis LANGFUSE_S3_EVENT_UPLOAD_BUCKET=unused TELEMETRY_ENABLED=false OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export LANGFUSE_INIT_ORG_ID=e2e-org LANGFUSE_INIT_PROJECT_ID=e2e-proj LANGFUSE_INIT_PROJECT_PUBLIC_KEY=pk-lf-e2e LANGFUSE_INIT_PROJECT_SECRET_KEY=sk-lf-e2e
export LANGFUSE_INIT_USER_EMAIL=e2e@example.com LANGFUSE_INIT_USER_NAME=e2e LANGFUSE_INIT_USER_PASSWORD=e2e-password-123
unset DOCKER_BUILD

pnpm --filter @langfuse/shared exec prisma migrate deploy > "$LOGS/migrate.log" 2>&1 || fail "prisma migrate"

nohup node worker/dist/index.js > "$LOGS/worker.log" 2>&1 &
(PORT=3000 HOSTNAME=0.0.0.0 nohup pnpm --filter web exec next start -p 3000 -H 0.0.0.0 > "$LOGS/web.log" 2>&1 &)
for i in $(seq 1 90); do curl -sf -o /dev/null http://127.0.0.1:3000/api/public/health && break; sleep 2; done
curl -sf -o /dev/null http://127.0.0.1:3000/api/public/health || fail "web did not become healthy"

# BOMBADIL=1: fuzz the running web app with Bombadil instead of the Hotdata round trip.
if [ "${BOMBADIL:-0}" = 1 ]; then
  SPEC=/tmp/bombadil-spec; rm -rf "$SPEC"; mkdir -p "$SPEC"
  (cd "$SPEC" && npm init -y >/dev/null && npm install --silent @antithesishq/bombadil@0.8.0)
  cp /app/deploy/e2e/bombadil.spec.ts "$SPEC/spec.ts"
  echo "--- diag: http"; curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://127.0.0.1:3000/auth/sign-in
  echo "--- diag: dom"; timeout 60 google-chrome --headless --no-sandbox --virtual-time-budget=15000 --dump-dom http://127.0.0.1:3000/auth/sign-in 2>/dev/null | head -c 3000
  echo; echo "--- diag: spec"; ls "$SPEC" "$SPEC/node_modules/@antithesishq" 2>&1 | head
  bombadil browser test --headless --no-sandbox --output-path="$LOGS/bombadil" --output-path-overwrite \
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
