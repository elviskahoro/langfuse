import { env } from "../../env";
import { FileStorageService } from "./FileStorageService";
import { RedisStorageService } from "./RedisStorageService";
import { createNewRedisInstance } from "../redis/redis";

let instance: FileStorageService | undefined;

/** Singleton built from LANGFUSE_FILE_STORAGE_* and NEXTAUTH_URL. */
export function getFileStorageService(): FileStorageService {
  if (!instance) {
    const secret = env.LANGFUSE_FILE_STORAGE_SECRET ?? process.env.SALT;
    if (!secret) throw new Error("LANGFUSE_FILE_STORAGE_SECRET (or SALT) is required for the filesystem storage backend");
    const o = {
      rootDir: env.LANGFUSE_FILE_STORAGE_DIR,
      baseUrl: process.env.NEXTAUTH_URL ?? "http://localhost:3000",
      secret,
    };
    if (env.LANGFUSE_STORAGE_BACKEND === "redis") {
      const redis = createNewRedisInstance();
      if (!redis) throw new Error("LANGFUSE_STORAGE_BACKEND=redis needs REDIS_CONNECTION_STRING");
      instance = new RedisStorageService(o, redis);
    } else instance = new FileStorageService(o);
  }
  return instance;
}
