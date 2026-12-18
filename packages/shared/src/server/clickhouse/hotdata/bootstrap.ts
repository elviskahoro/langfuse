import { HOTDATA_TABLE_KEYS, type HotdataClient } from "./client";
import { HOTDATA_SAMPLE_ROWS } from "./samples";

/** Creates every missing Langfuse table in Hotdata; returns the tables it created. */
export async function ensureHotdataSchema(
  client: Pick<HotdataClient, "bootstrapTable">,
): Promise<string[]> {
  const created: string[] = [];
  for (const table of Object.keys(HOTDATA_TABLE_KEYS)) {
    const sample = HOTDATA_SAMPLE_ROWS[table];
    if (!sample) throw new Error(`no sample row for table ${table}`);
    if (await client.bootstrapTable(table, sample)) created.push(table);
  }
  return created;
}
