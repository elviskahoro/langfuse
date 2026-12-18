// Create Langfuse's ClickHouse tables in Hotdata with typed columns (one sample row, loaded then deleted).
//   HOTDATA_API_KEY=... HOTDATA_WORKSPACE_ID=... HOTDATA_DATABASE_ID=... npx tsx bootstrap.ts
import { readFileSync, readdirSync } from "node:fs";
import { HotdataClient } from "../../packages/shared/src/server/clickhouse/hotdata/client";

const c = new HotdataClient({
  apiKey: process.env.HOTDATA_API_KEY!,
  workspaceId: process.env.HOTDATA_WORKSPACE_ID!,
  databaseId: process.env.HOTDATA_DATABASE_ID!,
});

(async () => {
  for (const f of readdirSync(new URL("./samples", import.meta.url))) {
    const table = f.replace(/^sample_/, "").replace(/\.json$/, "");
    const rows = JSON.parse(readFileSync(new URL(`./samples/${f}`, import.meta.url), "utf8"));
    console.log(table, (await c.bootstrapTable(table, rows[0])) ? "created" : "exists");
  }
})();
