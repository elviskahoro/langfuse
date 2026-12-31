# Deploying Langfuse web on Vercel with Hotdata as the ClickHouse backend

Status: **config only, not yet deployed or verified.** The web app builds as a Next.js project; the Hotdata backend serves reads, inserts and deletes (see Limits).

## Project settings
- Root Directory: `web`; enable "Include source files outside of the Root Directory" (monorepo). `web/vercel.json` sets the install and build commands.
- Node 24+ and pnpm 12.23 (`devEngines`); set Node in Project Settings.

## Environment
| Variable | Value |
| --- | --- |
| `CLICKHOUSE_BACKEND` | `hotdata` |
| `HOTDATA_API_KEY` | Hotdata API key |
| `HOTDATA_WORKSPACE_ID` | workspace id |
| `HOTDATA_DATABASE_ID` | database id that holds the Langfuse tables |
| `HOTDATA_API_URL` | optional, default `https://api.hotdata.dev/v1` |
| `CLICKHOUSE_URL` | any valid URL; required by the env schema, unused in hotdata mode |
| `DATABASE_URL`, `DIRECT_URL` | hosted Postgres (Langfuse metadata) |
| `REDIS_CONNECTION_STRING` | hosted Redis (Upstash etc.) |
| `NEXTAUTH_URL`, `NEXTAUTH_SECRET`, `SALT`, `ENCRYPTION_KEY` | as in the Langfuse self-hosting docs |
| `LANGFUSE_S3_*` | hosted S3-compatible bucket |

## Limits
- **Writes:** `insert` works (NDJSON upload, then a Hotdata load that upserts by the table's logical key; the first insert into a missing table creates it with types detected from the data, so Map/Array columns follow the JSON shape). `command` and `exec` (deletes, updates) run through the query path since hotdata-dev/cli#431; DDL and ClickHouse migrations still fail server-side.
- **No worker.** The BullMQ worker (`worker/`) needs an always-on process; it cannot run on Vercel. Run it on Modal or another host (not yet configured).
- Known query gaps: `corpus/GAPS.md` and the issues tracked in elviskahoro/langfuse #1-#4.
