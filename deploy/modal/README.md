# Running Langfuse queues on Modal (no Redis for BullMQ)

Status: **wiring only, untested in this monorepo** (it was not installed or built; the coordinator itself is deployed and tested separately).

1. Deploy the coordinator from https://github.com/elviskahoro/modal-bullmq (`modal deploy modal_app.py`).
2. In the deployment's install step, alias `bullmq` to it. Do not commit this to `main` (it would drop BullMQ for everyone): add under `overrides:` in `pnpm-workspace.yaml`
   `bullmq: github:elviskahoro/modal-bullmq#main`
3. Set `QUEUE_BACKEND=modal`, `MODAL_BULLMQ=modal`, `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` on both web and worker.

`QUEUE_BACKEND=modal` makes `createBullMQQueueOptionsWithRedis`/`createBullMQWorkerOptionsWithRedis` return options without a Redis connection.

## Known gaps
- Langfuse also uses Redis directly (caches, locks, rate limits, ~11 Lua evals). Those paths use `redis?.` and degrade when `REDIS_CONNECTION_STRING` is unset, but which features break has not been checked. `elviskahoro/modal-redis` is the start of a replacement.
- modal-bullmq does not yet support `deduplication`, sharded queues, `QueueEvents` or metrics.

## Decisions
- **Postgres:** Neon (DB9 was tried first and rejected: 435 of 535 migrations applied after patching hash indexes, and the rest failed on `ALTER TABLE ... SET (...)`, `ADD PRIMARY KEY USING INDEX`, `LOCK TABLE ... ACCESS EXCLUSIVE` and primary-key swaps; Neon applied all 535 unmodified). Set `DATABASE_URL`/`DIRECT_URL` to the Neon connection string.
- **Object storage:** a Modal Volume, no S3. `LANGFUSE_STORAGE_BACKEND=filesystem` selects `FileStorageService`, which reads and writes `LANGFUSE_FILE_STORAGE_DIR` (default `/data/storage`; mount the Volume there in both the web and worker containers). Presigned URLs become HMAC-signed links to `/api/storage/file` on the web app (`NEXTAUTH_URL`), which streams or writes the file; set `LANGFUSE_FILE_STORAGE_SECRET` (falls back to `SALT`). `LANGFUSE_S3_EVENT_UPLOAD_BUCKET` is still required by the env schema: set any placeholder.
  - Unit tests pass (4, in a scratch directory). Volume writes are not visible across containers and the JS SDK cannot commit or reload, so on `ENOENT` `FileStorageService.download*` fetches the file from the web app through a signed `/api/storage/file` URL (the worker needs `NEXTAUTH_URL` set to the public web URL). **Not verified:** the monorepo build and the web route.
  - Only the deployment's own storage uses it; blob-storage integrations that pass an explicit provider keep theirs.
- **Redis (non-queue):** `elviskahoro/modal-redis` (Lua and MULTI done; untested against Langfuse's scripts).
- **ClickHouse:** Hotdata (`CLICKHOUSE_BACKEND=hotdata`). Reads and `insert` work; `command`/`exec` (deletes, migrations) do not. `deploy.sh` runs `deploy/hotdata-corpus/bootstrap.ts` first to create any missing tables, so `HOTDATA_API_KEY`, `HOTDATA_WORKSPACE_ID` and `HOTDATA_DATABASE_ID` must be in the environment.

## Deploying
Credentials come from the Infisical `dev` environment, read per path (never `--recursive`, which pulls other projects' duplicate keys): `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from `/langfuse` (a token scoped to Workers Containers Write), and `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` from `/elviskahoro`.

    T="--token $INFISICAL_TOKEN_AI --projectId $INFISICAL_PROJECT_ID_AI --env dev"
    infisical run $T --path /elviskahoro -- infisical run $T --path /langfuse -- bash deploy/modal/deploy.sh <image-tag>

Run it from an RWX sandbox (`.rwx/sandbox.yml`, Python 3.14 with `modal`) via `rwx sandbox exec`. The image tag is the 12-character commit sha the image was pushed under.
