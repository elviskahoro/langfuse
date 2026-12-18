#!/usr/bin/env bash
# Brings up the Langfuse stack (Postgres, modal-redis, coordinator, worker, web) for end-to-end checks.
# Source it: `. deploy/e2e/stack.sh`. Defines cleanup/fail and leaves the web app healthy on :3000.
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
(cd deploy/hotdata-corpus && pnpm dlx tsx bootstrap.ts) > "$LOGS/hotdata-bootstrap.log" 2>&1 || fail "hotdata schema bootstrap"

nohup node worker/dist/index.js > "$LOGS/worker.log" 2>&1 &
(PORT=3000 HOSTNAME=0.0.0.0 nohup pnpm --filter web exec next start -p 3000 -H 0.0.0.0 > "$LOGS/web.log" 2>&1 &)
for i in $(seq 1 90); do curl -sf -o /dev/null http://127.0.0.1:3000/api/public/health && break; sleep 2; done
curl -sf -o /dev/null http://127.0.0.1:3000/api/public/health || fail "web did not become healthy"
