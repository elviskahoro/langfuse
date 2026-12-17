import { HotdataClient } from "../../packages/shared/src/server/clickhouse/hotdata/client";
import { readFileSync, writeFileSync } from "fs";
const corpus = JSON.parse(readFileSync("corpus.json", "utf8"));
const c = new HotdataClient({
  apiKey: process.env.HOTDATA_API_KEY!,
  workspaceId: process.env.HOTDATA_WORKSPACE!,
  databaseId: readFileSync("dbid", "utf8").trim(),
});
const dummy = (t0: string): unknown => {
  const t = t0.trim();
  return /^(U?Int|Float|Decimal)/.test(t)
    ? 1
    : /^Array/.test(t)
      ? ["a"]
      : /^DateTime|^Date/.test(t)
        ? "2026-01-01 00:00:00.000"
        : /^Bool/.test(t)
          ? true
          : "x";
};
(async () => {
  const res: any[] = [];
  for (const e of corpus) {
    const params: Record<string, unknown> = {};
    for (const m of e.sql.matchAll(/\{(\w+):([^}]+)\}/g))
      params[m[1]] = m[2].trim() === "Identifier" ? "traces" : dummy(m[2]);
    try {
      const r = await c.query({
        query: e.sql,
        format: "JSONEachRow",
        query_params: params,
      });
      await r.json();
      res.push({ ...e, ok: true });
    } catch (err: any) {
      res.push({ ...e, ok: false, error: String(err.message).slice(0, 300) });
    }
  }
  writeFileSync("results.json", JSON.stringify(res, null, 1));
  const ok = res.filter((r) => r.ok);
  console.log(
    `ok ${ok.length}/${res.length}; no-interp ok ${ok.filter((r) => !r.interp).length}/${res.filter((r) => !r.interp).length}`,
  );
})();
