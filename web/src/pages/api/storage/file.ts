import type { NextApiRequest, NextApiResponse } from "next";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { getFileStorageService, verifyClaims, type SignedClaims } from "@langfuse/shared/src/server";

// The signed-URL endpoint of the filesystem storage backend (LANGFUSE_STORAGE_BACKEND=filesystem).
export const config = { api: { bodyParser: false } };

async function readBody(req: NextApiRequest, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > max) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!["filesystem", "redis"].includes(process.env.LANGFUSE_STORAGE_BACKEND ?? "")) return res.status(404).end();
  const q = req.query as Record<string, string | undefined>;
  const action = q.a === "put" ? "put" : q.a === "get" ? "get" : null;
  if (!action || !q.p || !q.e || !q.s) return res.status(400).end();
  const claims: SignedClaims = {
    action,
    path: q.p,
    exp: Number(q.e),
    asAttachment: q.d === "1",
    contentType: q.t,
    sha256: q.h,
    contentLength: q.l !== undefined ? Number(q.l) : undefined,
  };
  const storage = getFileStorageService();
  const secret = process.env.LANGFUSE_FILE_STORAGE_SECRET ?? process.env.SALT!;
  if (!/^[0-9a-f]+$/i.test(q.s) || !verifyClaims(secret, claims, q.s)) return res.status(403).end();
  if ((action === "get") !== (req.method === "GET")) return res.status(405).end();
  try {
    if (action === "get") {
      const ct = claims.contentType ?? (await storage.getObjectContentType(claims.path));
      if (!ct) return res.status(404).end();
      res.setHeader("Content-Type", ct);
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (claims.asAttachment) res.setHeader("Content-Disposition", `attachment; filename="${basename(claims.path).replace(/"/g, "")}"`);
      return await pipeline(storage.openReadStream(claims.path), res);
    }
    const body = await readBody(req, claims.contentLength ?? 0);
    if (claims.contentLength !== undefined && body.length !== claims.contentLength) return res.status(400).end();
    await storage.writeVerified(claims.path, body, claims.sha256);
    return res.status(200).end();
  } catch (e) {
    return res.status(String(e).includes("not found") || (e as NodeJS.ErrnoException).code === "ENOENT" ? 404 : 400).end();
  }
}
