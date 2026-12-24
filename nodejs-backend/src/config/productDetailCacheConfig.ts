import type { RedisOptions } from "ioredis";
import { ValidationError } from "../utils/customErrors";

export const CACHE_COMMAND_TIMEOUT_MS = 75;
export const CACHE_RECONNECT_BASE_DELAY_MS = 200;
export const CACHE_MAX_RECONNECT_DELAY_MS = 30_000;
export const DEFAULT_CACHE_KEY_PREFIX = "mkt:cache";
const PREFIX_PATTERN = /^[a-z0-9](?:[a-z0-9:-]{0,78}[a-z0-9])?$/;

export type ProductDetailCacheConfig =
  | { enabled: false }
  | {
      enabled: true;
      prefix: string;
      connection: RedisOptions;
    };

export function productDetailCacheConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProductDetailCacheConfig {
  if (env.PRODUCT_DETAIL_CACHE_ENABLED !== "true") {
    return { enabled: false };
  }

  let url: URL;
  try {
    url = new URL(env.CACHE_REDIS_URL ?? "");
  } catch {
    throw new ValidationError(
      "CACHE_REDIS_URL is required when PRODUCT_DETAIL_CACHE_ENABLED=true",
    );
  }

  const db =
    url.pathname === "/" || url.pathname === ""
      ? 0
      : Number(url.pathname.slice(1));
  const prefix = env.CACHE_KEY_PREFIX ?? DEFAULT_CACHE_KEY_PREFIX;

  if (
    !["redis:", "rediss:"].includes(url.protocol) ||
    !url.hostname ||
    url.search ||
    url.hash ||
    !Number.isInteger(db) ||
    db < 0 ||
    db > 15 ||
    !PREFIX_PATTERN.test(prefix)
  ) {
    throw new ValidationError("Invalid product detail cache configuration");
  }

  return {
    enabled: true,
    prefix,
    connection: {
      host: url.hostname,
      port: Number(url.port || 6379),
      db,
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
      tls: url.protocol === "rediss:" ? {} : undefined,
      connectTimeout: 1000,
      commandTimeout: CACHE_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      // Never gives up: reads stay on PostgreSQL until Redis is back.
      retryStrategy: cacheReconnectDelayMs,
    },
  };
}

// Exponential backoff without an attempt limit: 200 ms, 400 ms, 800 ms ... up to 30 s.
export function cacheReconnectDelayMs(attempt: number): number {
  const exponent = Math.min(Math.max(attempt, 1) - 1, 20);
  return Math.min(
    CACHE_RECONNECT_BASE_DELAY_MS * 2 ** exponent,
    CACHE_MAX_RECONNECT_DELAY_MS,
  );
}
