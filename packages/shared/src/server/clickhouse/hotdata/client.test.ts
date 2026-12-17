import { describe, expect, it, vi } from "vitest";
import {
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
