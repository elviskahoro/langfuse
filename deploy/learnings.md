# Learnings: Langfuse on Hotdata and Modal

What we found while running Langfuse (v4.100) with Hotdata as the ClickHouse replacement, Neon for Postgres,
and Modal for compute, queues, Redis and storage. Newest findings are most likely to still matter.

## Architecture that ended up working

| Concern | Choice | Why |
| --- | --- | --- |
| Tracing data (ClickHouse) | Hotdata via `CLICKHOUSE_BACKEND=hotdata` | `HotdataClient` implements the ClickHouse client surface: queries go through Hotdata's `clickhouse` dialect, inserts are NDJSON uploads plus upsert loads |
| Postgres | Neon | All 535 Prisma migrations apply unmodified. DB9 stopped at 435/535 (`ALTER TABLE ... SET (autovacuum...)`, `ADD PRIMARY KEY USING INDEX`, `LOCK TABLE`, `pg_trgm`, hash indexes) |
| Queues (BullMQ) | `modal-bullmq`, a BullMQ-API shim over a pluggable store | One Modal class instance (`max_containers=1`) gives atomic ops. Modal Dicts have no compare-and-swap, so they cannot hold job state |
| Redis (KV, Lua, locks) | `modal-redis`, a RESP2 server backed by a Modal Dict | Langfuse uses Redis directly (Lua scripts, `RedisLock`, caches), not only through BullMQ |
| Object storage | `RedisStorageService` (bytes in modal-redis) | Modal Volumes are not shared between containers (see below) |
| Image | Built on RWX, pushed to Cloudflare's registry, pulled by Modal | Modal deploys dropped from 5+ minutes to 16 seconds |

## Hotdata

- First load into a table must be `replace`. Later loads can be `append`, `upsert` (needs the full row and a `key`), `update` or `delete`.
- Empty `{}` and `[]` in a JSON load used to return HTTP 500; fixed upstream in hotdata-dev/cli#436, so `insert` now sends them as-is (missing columns still become null).
- Column types come from the first load's data. A sample row gives `timestamp` as a string and `metadata` as a struct with that sample's keys. Real Map columns need Parquet loads. Known gap.
- Creating a typed table: load one full sample row (`replace`), then delete it by key (`HotdataClient.bootstrapTable`, samples in `deploy/hotdata-corpus/samples`).
- `command`/`exec` (DDL, deletes, migrations) are not implemented in the client. `system.parts` and other ClickHouse system tables do not exist, so background migrations and event propagation must stay off.
- `topK` is not transpiled, so the `v4-legacy-api-usage-job` fails. It is a background job and does not block ingestion.
- Query corpus: 166 SQL templates from Langfuse, 45 pass unmodified, 64 after our rewrites (`rewrites.ts`). Upstream issues: hotdata-dev/cli #408-#411, tracked in the fork as #1-#4.

## Langfuse v4

- `LANGFUSE_MIGRATION_V4_WRITE_MODE=events_only` is the default: the legacy `/api/public/ingestion` accepts only scores. Send traces to the OTLP endpoint `POST /api/public/otel/v1/traces` with header `x-langfuse-ingestion-version: 4`.
- `DOCKER_BUILD=1` is for `next build` only. At runtime it turns off env validation and therefore defaults and transforms (symptom: `reading 'forEach'` of undefined). Drop it from the runtime environment.
- With validation on, `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD` are required even when unused. `OTEL_EXPORTER_OTLP_ENDPOINT` must be set for instrumentation.
- Several queues create their own Redis connection (monitor, code-eval, in-app-agent) and ignore the options helpers. Use `createQueueConnection` so the Modal queue backend works.
- The ClickHouse version probe in `compatibility.ts` creates its own client and logs a harmless warning against `unused.invalid`.

## Modal

- **A function with `min_containers` is never called.** The container stays warm and nothing runs. Use a class whose `@modal.enter()` starts the process (the worker, modal-redis).
- **The enter event loop is not kept alive.** Start long-running servers on their own thread with their own loop.
- **Modal Volumes (v2) are not shared across containers.** The web container wrote a file, the worker got `ENOENT` for over a minute. The JS SDK cannot commit or reload a Volume either.
- Inside a container `MODAL_SERVER_URL` points at the container socket. The JS SDK ignores the `endpoint` param for auth. Set `MODAL_SERVER_URL` to the public API before creating the client.
- A secret change does not restart containers. Change code (for example bump `scaledown_window`) and redeploy.
- `Image.from_registry` with a private registry only worked with a named secret (`REGISTRY_USERNAME`, `REGISTRY_PASSWORD`), not `Secret.from_dict`. Local mounts (`add_local_dir`) must come last in the image chain.
- Modal TCP tunnels change address on every restart. modal-redis publishes it in a Dict and Langfuse reads it at start.
- Never loop `modal container stop` or `modal app stop` over the whole workspace: they affect other apps.

## modal-redis

Langfuse needed these beyond basics: Lua (`EVAL`, `EVALSHA`, `SCRIPT`) with `redis.call`/`pcall`, `cjson`, `MULTI/EXEC`, `ZRANGE ... BYSCORE/LIMIT/REV`, `ZREMRANGEBYSCORE`, `ZCOUNT`, `HRANDFIELD`, `HLEN`, `HMGET`, `HEXISTS`, `SCAN`, `TIME`, `MEMORY USAGE`, `PEXPIREAT`, `PEXPIRETIME`. Find the next gap by reading the worker logs for `ERR unknown command`.

## Cloudflare container registry

- `registry.cloudflare.com/<account>/<repo>:<tag>` speaks normal OCI basic auth: username `v1`, password a short-lived JWT from `wrangler containers registries credentials registry.cloudflare.com --push --pull --expiration-minutes N`.
- 24 hours worked for pull. The default is 15 minutes, so mint a password per deploy (`deploy/modal/deploy.sh` refreshes the `cf-registry` Modal secret).
- Run `wrangler` from outside the repo: `devEngines` in the repo makes `npx` fail.

## RWX

- Build the image with `.rwx/image.yml`. The default runner (8 GB) is OOM-killed (exit 137) in the Next.js build, use `cpus: 16, memory: 64gb`.
- Tasks run as a non-root user: use `sudo` for `apt`, global installs and creating `/app`, and put `$HOME/.cargo/bin` on `PATH`.
- Valid `$RWX_IMAGE` keys: `user`, `shell`, `command`, `entrypoint`, `labels`, `os`, `workspace`. `workdir` is not one.
- `rwx image build --push-to` built but did not push in our run. `rwx image push <task-id> --to <ref>` with `RWX_PUSH_USERNAME`/`RWX_PUSH_PASSWORD` did.
- You cannot `use` an embedded run (`call:`). Keep dependent tasks in the same file.
- Background processes keep a task alive until its timeout. Kill them on exit and wrap the script in `timeout`.
- End-to-end test: `rwx run .rwx/image.yml --target e2e --init sha=<commit> --wait` starts Postgres, modal-redis, the HTTP queue coordinator, web and worker, sends an OTLP trace and checks Hotdata. It found the empty-value bug that nothing else caught. Secrets live in the `langfuse-e2e` vault.

## Open items

- Deploying the latest code to Modal (Redis storage backend, empty-value fix) needs a working Cloudflare token to push the image.
- The e2e test does not yet log in or read the trace back, and does not run against the real Modal coordinator.
- Map-typed columns, `topK`, and DDL through `command`/`exec` in Hotdata.
- Hotdata, Neon, Modal and Cloudflare credentials were handled through Infisical and RWX vaults. Rotate any token that was pasted into a chat.
