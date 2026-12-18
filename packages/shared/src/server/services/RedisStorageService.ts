import { Readable } from "node:stream";
import type { Redis, Cluster } from "ioredis";
import { FileStorageService, type FileStorageOptions } from "./FileStorageService";
import type { JsonUploadBody } from "./StorageService";
import { stringifyWithSizeHint } from "../utils/stringifyWithSizeHint";

const DATA = "lfs:d:";
const META = "lfs:m:";

/**
 * Same API and signed-URL scheme as FileStorageService, but the bytes live in a
 * Redis-protocol store (modal-redis on Modal). Modal Volumes do not show writes across
 * containers (see the issue on Volume visibility), while this store is shared by the web and worker.
 */
export class RedisStorageService extends FileStorageService {
  constructor(
    o: FileStorageOptions,
    private redis: Redis | Cluster,
  ) {
    super(o);
  }

  private key(path: string) {
    // Same traversal check as the filesystem service.
    return this.resolvePath(path).slice(this.resolvePath("").length).replace(/^\/+/, "");
  }

  async uploadFile({ fileName, data }: { fileName: string; fileType: string; data: Readable | string | Uint8Array }) {
    const k = this.key(fileName);
    let buf: Buffer;
    if (data instanceof Readable) {
      const chunks: Buffer[] = [];
      for await (const c of data) chunks.push(Buffer.from(c));
      buf = Buffer.concat(chunks);
    } else buf = Buffer.from(data);
    await this.redis.set(DATA + k, buf);
    await this.redis.set(META + k, String(Date.now()));
  }

  async uploadJson(path: string, body: JsonUploadBody, maxStringLength?: number) {
    await this.uploadFile({ fileName: path, fileType: "application/json", data: stringifyWithSizeHint(body, maxStringLength) });
  }

  private async read(path: string): Promise<Buffer> {
    const v = await this.redis.getBuffer(DATA + this.key(path));
    if (!v) throw Object.assign(new Error(`not found: ${path}`), { code: "ENOENT" });
    return v;
  }

  async download(path: string) {
    return (await this.read(path)).toString("utf8");
  }
  async downloadBytes(path: string) {
    return new Uint8Array(await this.read(path));
  }

  async listFiles(prefix: string) {
    const p = prefix.replace(/^\/+/, "");
    const keys = (await this.redis.keys(`${DATA}${p.replace(/[*?[\]\\]/g, "\\$&")}*`)).map((k) => k.slice(DATA.length)).sort();
    const stamps = keys.length ? await this.redis.mget(keys.map((k) => META + k)) : [];
    return keys.map((file, i) => ({ file, createdAt: new Date(Number(stamps[i] ?? 0)) }));
  }

  async getObjectContentLength(path: string) {
    const n = await this.redis.strlen(DATA + this.key(path));
    return n > 0 ? n : undefined;
  }

  async getObjectContentType(path: string) {
    if ((await this.redis.exists(DATA + this.key(path))) === 0) return undefined;
    return this.contentTypeFor(path);
  }

  async deleteFiles(paths: string[]) {
    const ks = paths.map((p) => this.key(p));
    if (ks.length) await this.redis.del(...ks.map((k) => DATA + k), ...ks.map((k) => META + k));
  }

  openReadStream(path: string) {
    const self = this;
    return Readable.from(
      (async function* () {
        yield await self.read(path);
      })(),
    );
  }
}
