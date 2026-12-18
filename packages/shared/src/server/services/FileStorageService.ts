import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import type { JsonUploadBody, StorageService } from "./StorageService";
import { stringifyWithSizeHint } from "../utils/stringifyWithSizeHint";

export type FileStorageOptions = {
  /** Directory the files live in, for example a mounted Modal Volume. */
  rootDir: string;
  /** Public base URL of the Langfuse web app, used to build signed URLs. */
  baseUrl: string;
  /** HMAC secret for signed URLs. */
  secret: string;
};

export type SignedAction = "get" | "put";
export type SignedClaims = {
  action: SignedAction;
  path: string;
  exp: number; // unix seconds
  asAttachment?: boolean;
  contentType?: string;
  sha256?: string;
  contentLength?: number;
};

const canonical = (c: SignedClaims) =>
  [c.action, c.path, c.exp, c.asAttachment ? 1 : 0, c.contentType ?? "", c.sha256 ?? "", c.contentLength ?? ""].join("\n");

export const signClaims = (secret: string, c: SignedClaims) =>
  createHmac("sha256", secret).update(canonical(c)).digest("hex");

/** True when the signature matches and the URL has not expired. */
export function verifyClaims(secret: string, c: SignedClaims, sig: string, nowSec = Date.now() / 1000): boolean {
  if (c.exp < nowSec) return false;
  const want = Buffer.from(signClaims(secret, c), "hex");
  const got = Buffer.from(sig, "hex");
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * StorageService over a directory. On Modal the directory is a Volume mounted
 * into the web and worker containers, so no object store is needed. There is
 * no presigning on a filesystem, so signed URLs point at the Langfuse web app
 * (`/api/storage/file`), which verifies an HMAC and then streams or writes the file.
 */
export class FileStorageService implements StorageService {
  readonly canOverrideResponseHeaders = true;
  constructor(private o: FileStorageOptions) {}

  /** Resolve inside rootDir; reject path traversal. */
  resolvePath(path: string): string {
    const root = resolve(this.o.rootDir);
    const full = resolve(root, path.replace(/^\/+/, ""));
    if (full !== root && !full.startsWith(root + sep)) throw new Error(`Invalid storage path: ${path}`);
    return full;
  }

  async uploadFile({ fileName, data }: { fileName: string; fileType: string; data: Readable | string | Uint8Array }) {
    const full = this.resolvePath(fileName);
    await mkdir(dirname(full), { recursive: true });
    if (data instanceof Readable) await pipeline(data, createWriteStream(full));
    else await writeFile(full, data);
  }

  async uploadFileBuffered(p: { fileName: string; fileType: string; data: Readable }) {
    await this.uploadFile(p);
    return undefined;
  }

  async uploadWithSignedUrl(p: { fileName: string; fileType: string; data: Readable | string | Uint8Array; expiresInSeconds: number }) {
    await this.uploadFile(p);
    return { signedUrl: await this.getSignedUrl(p.fileName, p.expiresInSeconds, false) };
  }

  async uploadJson(path: string, body: JsonUploadBody, maxStringLength?: number) {
    await this.uploadFile({ fileName: path, fileType: "application/json", data: stringifyWithSizeHint(body, maxStringLength) });
  }

  /**
   * Read a file from the local directory. A Modal Volume write is not visible to
   * other containers, so on ENOENT ask the web app (which wrote the file) for it
   * through its signed `/api/storage/file` endpoint.
   */
  private async readWithRemoteFallback(path: string): Promise<Buffer> {
    const full = this.resolvePath(path);
    try {
      return await readFile(full);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      const res = await fetch(await this.getSignedUrl(path, 60)).catch(() => null);
      if (!res?.ok) throw e;
      return Buffer.from(await res.arrayBuffer());
    }
  }

  async download(path: string) {
    return (await this.readWithRemoteFallback(path)).toString("utf8");
  }
  async downloadBytes(path: string) {
    return new Uint8Array(await this.readWithRemoteFallback(path));
  }

  private async walk(dir: string, out: string[]) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await this.walk(p, out);
      else out.push(p);
    }
  }

  async listFiles(prefix: string) {
    const root = resolve(this.o.rootDir);
    const all: string[] = [];
    await this.walk(root, all);
    const rel = all.map((f) => relative(root, f).split(sep).join("/")).filter((f) => f.startsWith(prefix.replace(/^\/+/, ""))).sort();
    return Promise.all(rel.map(async (file) => ({ file, createdAt: (await stat(this.resolvePath(file))).birthtime })));
  }

  async listFilePage({ prefix, continuationToken }: { prefix: string; continuationToken?: string }) {
    const PAGE = 1000;
    const files = await this.listFiles(prefix);
    const start = continuationToken ? Number(continuationToken) : 0;
    const next = start + PAGE;
    return { files: files.slice(start, next), continuationToken: next < files.length ? String(next) : undefined };
  }

  async getSignedUrl(fileName: string, ttlSeconds: number, asAttachment = false, responseContentType?: string) {
    return this.url({ action: "get", path: fileName, exp: Math.floor(Date.now() / 1000) + ttlSeconds, asAttachment, contentType: responseContentType });
  }

  async getSignedUploadUrl(p: { path: string; ttlSeconds: number; sha256Hash: string; contentType: string; contentLength: number }) {
    return this.url({ action: "put", path: p.path, exp: Math.floor(Date.now() / 1000) + p.ttlSeconds, contentType: p.contentType, sha256: p.sha256Hash, contentLength: p.contentLength });
  }

  private url(c: SignedClaims) {
    const q = new URLSearchParams({ a: c.action, p: c.path, e: String(c.exp), s: signClaims(this.o.secret, c) });
    if (c.asAttachment) q.set("d", "1");
    if (c.contentType) q.set("t", c.contentType);
    if (c.sha256) q.set("h", c.sha256);
    if (c.contentLength !== undefined) q.set("l", String(c.contentLength));
    return `${this.o.baseUrl.replace(/\/$/, "")}/api/storage/file?${q}`;
  }

  async getObjectContentLength(path: string) {
    try { return (await stat(this.resolvePath(path))).size; } catch { return undefined; }
  }
  protected contentTypeFor(path: string) {
    const ext = path.split(".").pop()?.toLowerCase();
    return ({ json: "application/json", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", pdf: "application/pdf", txt: "text/plain", csv: "text/csv" } as Record<string, string>)[ext ?? ""] ?? "application/octet-stream";
  }

  async getObjectContentType(path: string) {
    // Content types are not stored on a filesystem; infer from the extension.
    if (!(await stat(this.resolvePath(path)).catch(() => null))) return undefined;
    return this.contentTypeFor(path);
  }

  async deleteFiles(paths: string[]) {
    await Promise.all(paths.map((p) => rm(this.resolvePath(p), { force: true })));
  }

  /** Used by the web route: a read stream for a stored file. */
  openReadStream(path: string): Readable {
    return createReadStream(this.resolvePath(path));
  }
  /** Used by the web route: verify a PUT body against the signed sha256 and write it. */
  async writeVerified(path: string, body: Uint8Array, sha256?: string) {
    if (sha256 && createHash("sha256").update(body).digest("base64") !== sha256 && createHash("sha256").update(body).digest("hex") !== sha256) {
      throw new Error("sha256 mismatch");
    }
    await this.uploadFile({ fileName: path, fileType: "", data: body });
  }
}
