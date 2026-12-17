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
