// Create Langfuse's ClickHouse tables in Hotdata with typed columns (one sample row, loaded then deleted).
//   HOTDATA_API_KEY=... HOTDATA_WORKSPACE_ID=... HOTDATA_DATABASE_ID=... npx tsx bootstrap.ts
import { HotdataClient } from "../../packages/shared/src/server/clickhouse/hotdata/client";
import { ensureHotdataSchema } from "../../packages/shared/src/server/clickhouse/hotdata/bootstrap";

for (const name of [
  "HOTDATA_API_KEY",
  "HOTDATA_WORKSPACE_ID",
  "HOTDATA_DATABASE_ID",
]) {
  if (!process.env[name]) throw new Error(`${name} is not set`);
}

const c = new HotdataClient({
  apiKey: process.env.HOTDATA_API_KEY!,
  workspaceId: process.env.HOTDATA_WORKSPACE_ID!,
  databaseId: process.env.HOTDATA_DATABASE_ID!,
});

ensureHotdataSchema(c).then((created) =>
  console.log(
    created.length ? `created: ${created.join(", ")}` : "all tables exist",
  ),
);
