import { describe, expect, it, vi } from "vitest";
import { ensureHotdataSchema } from "./bootstrap";
import {
  HOTDATA_TABLE_KEYS,
  HotdataClient,
  HotdataQueryError,
  inlineIdentifierParams,
} from "./client";

const ok = (body: unknown) =>
  vi.fn(
    async () => ({ ok: true, status: 200, json: async () => body }) as Response,
  );

const opts = { apiKey: "k", workspaceId: "w", databaseId: "d" };

describe("HotdataClient", () => {
  it("sends clickhouse dialect with headers and returns JSONEachRow", async () => {
    const f = ok({ columns: ["a", "b"], rows: [[1, "x"]], row_count: 1 });
    const c = new HotdataClient({ ...opts, fetchImpl: f as any });
    const rs = await c.query({
      query:
        "SELECT bitAnd(a, 1) AS a FROM {t:Identifier} WHERE id = {id:String}",
      format: "JSONEachRow",
      query_params: { t: "traces", id: "1" },
    });
    expect(await rs.json()).toEqual([{ a: 1, b: "x" }]);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.hotdata.dev/v1/query");
    expect((init.headers as any)["X-Database-Id"]).toBe("d");
    const body = JSON.parse(init.body as string);
    expect(body.dialect).toBe("clickhouse");
    expect(body.sql).toContain('FROM "traces"');
    expect(body.sql).toContain("((a) & (1))");
    expect(body.params).toEqual({ id: "1" });
  });

  it("throws HotdataQueryError on API errors", async () => {
    const f = vi.fn(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ error: { message: "bad", code: "E" } }),
    })) as any;
    const c = new HotdataClient({ ...opts, fetchImpl: f });
    await expect(c.query({ query: "SELECT 1" })).rejects.toBeInstanceOf(
      HotdataQueryError,
    );
  });

  it("quotes identifier params", () => {
    expect(
      inlineIdentifierParams("FROM {t:Identifier}", { t: 'a"b' }).sql,
    ).toBe('FROM "a""b"');
  });
});

describe("HotdataClient.insert", () => {
  it("uploads NDJSON and upserts by key with full rows", async () => {
    const calls: { url: string; body?: string; method?: string }[] = [];
    const f = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: init?.body as string, method: init?.method });
      if (url.endsWith("/query"))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            columns: ["column_name"],
            rows: [["id"], ["project_id"], ["name"], ["attributes"], ["tags"]],
            row_count: 5,
          }),
        } as Response;
      if (url.endsWith("/uploads"))
        return {
          ok: true,
          status: 200,
          json: async () => ({
            upload_id: "u1",
            url: "https://s3/put",
            finalize_token: "tok",
          }),
        } as Response;
      return { ok: true, status: 200, json: async () => ({}) } as Response;
    });
    const c = new HotdataClient({ ...opts, fetchImpl: f as any });
    await c.insert({
      table: "traces",
      values: [
        { id: "a", project_id: "p", name: "x" },
        { id: "a", project_id: "p", name: "y" },
        { id: "b", project_id: "p", attributes: {}, tags: [] },
      ],
    });
    const put = calls.find((x) => x.url === "https://s3/put")!;
    expect(put.method).toBe("PUT");
    const rows = (put.body as unknown as Uint8Array).toString
      ? Buffer.from(put.body as any)
          .toString()
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l))
      : [];
    expect(rows).toEqual([
      { id: "a", project_id: "p", name: "y", attributes: null, tags: null },
      {
        id: "b",
        project_id: "p",
        name: null,
        attributes: {},
        tags: [],
      },
    ]);
    const load = calls.find((x) => x.url.includes("/loads"))!;
    expect(JSON.parse(load.body!)).toMatchObject({
      mode: "upsert",
      key: ["project_id", "id"],
      upload_id: "u1",
    });
  });
  it("runs command through the query path", async () => {
    const f = ok({ columns: ["rows_affected"], rows: [[3]], row_count: 1 });
    const c = new HotdataClient({ ...opts, fetchImpl: f as any });
    const res = await c.command({
      query: "ALTER TABLE traces DELETE WHERE project_id = {p:String}",
      query_params: { p: "proj" },
    });
    expect(res.query_id).toBe("");
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.hotdata.dev/v1/query");
    const body = JSON.parse(init.body as string);
    expect(body.dialect).toBe("clickhouse");
    expect(body.sql).toContain("DELETE WHERE project_id = {p:String}");
    expect(body.params).toEqual({ p: "proj" });
  });
});

describe("ensureHotdataSchema", () => {
  it("creates only the tables Hotdata does not have", async () => {
    const existing = new Set(["traces"]);
    const bootstrapTable = vi.fn(async (t: string) => !existing.has(t));
    const created = await ensureHotdataSchema({ bootstrapTable } as any);
    expect(bootstrapTable).toHaveBeenCalledTimes(
      Object.keys(HOTDATA_TABLE_KEYS).length,
    );
    expect(created).not.toContain("traces");
    expect(created).toContain("events_full");
  });
});
