import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileStorageService, signClaims, verifyClaims } from "./FileStorageService";

const mk = async () => new FileStorageService({ rootDir: await mkdtemp(join(tmpdir(), "fs-")), baseUrl: "https://lf.example", secret: "s3cret" });

describe("FileStorageService", () => {
  it("round-trips files, json, listing, length and delete", async () => {
    const s = await mk();
    await s.uploadFile({ fileName: "a/b/one.txt", fileType: "text/plain", data: "hello" });
    await s.uploadJson("a/two.json", { x: 1 });
    expect(await s.download("a/b/one.txt")).toBe("hello");
    expect(Buffer.from(await s.downloadBytes("a/two.json")).toString()).toBe('{"x":1}');
    expect((await s.listFiles("a/")).map((f) => f.file)).toEqual(["a/b/one.txt", "a/two.json"]);
    expect((await s.listFilePage({ prefix: "a/b" })).files).toHaveLength(1);
    expect(await s.getObjectContentLength("a/b/one.txt")).toBe(5);
    expect(await s.getObjectContentType("a/two.json")).toBe("application/json");
    expect(await s.getObjectContentType("missing")).toBeUndefined();
    await s.deleteFiles(["a/b/one.txt"]);
    expect(await s.getObjectContentLength("a/b/one.txt")).toBeUndefined();
  });
  it("rejects path traversal", async () => {
    const s = await mk();
    await expect(s.download("../etc/passwd")).rejects.toThrow(/Invalid storage path/);
  });
  it("signs and verifies URLs, rejecting tampering and expiry", async () => {
    const s = await mk();
    const url = new URL(await s.getSignedUrl("a/one.txt", 60, true, "text/plain"));
    const q = url.searchParams;
    const c = { action: "get" as const, path: q.get("p")!, exp: Number(q.get("e")), asAttachment: q.get("d") === "1", contentType: q.get("t")! };
    expect(verifyClaims("s3cret", c, q.get("s")!)).toBe(true);
    expect(verifyClaims("s3cret", { ...c, path: "other" }, q.get("s")!)).toBe(false);
    expect(verifyClaims("wrong", c, q.get("s")!)).toBe(false);
    expect(verifyClaims("s3cret", { ...c, exp: 1 }, signClaims("s3cret", { ...c, exp: 1 }))).toBe(false);
  });
  it("writes verified uploads and rejects a wrong hash", async () => {
    const s = await mk();
    const body = new TextEncoder().encode("data");
    const { createHash } = await import("node:crypto");
    await s.writeVerified("u/f.bin", body, createHash("sha256").update(body).digest("base64"));
    expect(await s.download("u/f.bin")).toBe("data");
    await expect(s.writeVerified("u/g.bin", body, "AAAA")).rejects.toThrow(/sha256/);
  });
  afterEach(() => vi.unstubAllGlobals());
  it("falls back to the web app when the file is not visible locally", async () => {
    const writer = await mk();
    const reader = await mk();
    await writer.uploadFile({ fileName: "otel/x.json", fileType: "application/json", data: "{}" });
    vi.stubGlobal("fetch", async (url: string) => {
      const q = new URL(url).searchParams;
      const ok = verifyClaims("s3cret", { action: "get", path: q.get("p")!, exp: Number(q.get("e")) }, q.get("s")!);
      if (!ok) return new Response(null, { status: 403 });
      if ((await writer.getObjectContentLength(q.get("p")!)) === undefined) return new Response(null, { status: 404 });
      return new Response(await writer.download(q.get("p")!));
    });
    expect(await reader.download("otel/x.json")).toBe("{}");
    await expect(reader.download("otel/missing.json")).rejects.toThrow();
  });
});
