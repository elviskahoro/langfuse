import { env } from "../../env";
import { FileStorageService } from "./FileStorageService";

let instance: FileStorageService | undefined;

/** Singleton built from LANGFUSE_FILE_STORAGE_* and NEXTAUTH_URL. */
export function getFileStorageService(): FileStorageService {
  if (!instance) {
    const secret = env.LANGFUSE_FILE_STORAGE_SECRET ?? process.env.SALT;
    if (!secret) throw new Error("LANGFUSE_FILE_STORAGE_SECRET (or SALT) is required for the filesystem storage backend");
    instance = new FileStorageService({
      rootDir: env.LANGFUSE_FILE_STORAGE_DIR,
      baseUrl: process.env.NEXTAUTH_URL ?? "http://localhost:3000",
      secret,
    });
  }
  return instance;
}
