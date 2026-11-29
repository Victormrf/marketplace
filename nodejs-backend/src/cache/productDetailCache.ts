import Redis from "ioredis";
import type { RedisOptions } from "ioredis";
import { ProductCategory } from "@prisma/client";
import { metrics as defaultMetrics } from "../observability/metrics";
import type {
  CacheInvalidationReason,
  CacheOperation,
  CacheOperationOutcome,
  Metrics,
} from "../observability/metrics";
import type { ProductShowcase } from "../types/product";
import { ValidationError } from "../utils/customErrors";
import { logger as defaultLogger } from "../utils/logger";
import type { Logger } from "../utils/logger";

export const PRODUCT_DETAIL_CACHE = "product_detail";
export const PRODUCT_DETAIL_KEY_VERSION = "v1";
export const PRODUCT_DETAIL_TTL_MS = 60_000;
export const PRODUCT_DETAIL_TTL_JITTER = 0.1;
export const CACHE_COMMAND_TIMEOUT_MS = 75;
export const CACHE_RECONNECT_BASE_DELAY_MS = 200;
export const CACHE_MAX_RECONNECT_DELAY_MS = 30_000;
export const DEFAULT_CACHE_KEY_PREFIX = "mkt:cache";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PREFIX_PATTERN = /^[a-z0-9](?:[a-z0-9:-]{0,78}[a-z0-9])?$/;

export interface ProductDetailCachePort {
  getOrLoad(
    productId: string,
    load: () => Promise<ProductShowcase | null>,
  ): Promise<ProductShowcase | null>;
  invalidate(
    productId: string,
    reason: CacheInvalidationReason,
  ): Promise<void>;
}

// Minimal command surface used by the cache; ioredis satisfies it and tests can fake it.
export interface CacheClient {
  get(key: string): Promise<string | null>;
  set(
    key: string,
    value: string,
    mode: "PX",
    milliseconds: number,
  ): Promise<unknown>;
  del(key: string): Promise<number>;
}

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

// The id is used as given: only a UUID already in lowercase becomes a key. Any
// other form (upper case, spaces) bypasses the cache, so the response always
// matches what PostgreSQL returns for that exact id.
export function cacheableProductId(productId: string): string | null {
  return UUID_PATTERN.test(productId) ? productId : null;
}

export function productDetailCacheKey(prefix: string, productId: string) {
  return `${prefix}:${PRODUCT_DETAIL_KEY_VERSION}:product-detail:${productId}`;
}

export function productDetailTtlMs(random: () => number = Math.random) {
  const factor =
    1 - PRODUCT_DETAIL_TTL_JITTER + random() * 2 * PRODUCT_DETAIL_TTL_JITTER;
  return Math.round(PRODUCT_DETAIL_TTL_MS * factor);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

// Values from Redis are untrusted: accept only the exact showcase shape.
export function parseProductShowcase(raw: string): ProductShowcase | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }

  const record = value as Record<string, unknown>;
  const valid =
    typeof record.id === "string" &&
    typeof record.sellerId === "string" &&
    typeof record.sellerName === "string" &&
    typeof record.name === "string" &&
    isNullableString(record.reference) &&
    isNullableString(record.description) &&
    Number.isSafeInteger(record.priceInCents) &&
    record.currency === "BRL" &&
    Object.values(ProductCategory).includes(
      record.category as ProductCategory,
    ) &&
    isNullableString(record.image) &&
    (record.averageRating === null ||
      typeof record.averageRating === "number");
  if (!valid) {
    return null;
  }

  return {
    id: record.id as string,
    sellerId: record.sellerId as string,
    sellerName: record.sellerName as string,
    name: record.name as string,
    reference: record.reference as string | null,
    description: record.description as string | null,
    priceInCents: record.priceInCents as number,
    currency: "BRL",
    category: record.category as ProductCategory,
    image: record.image as string | null,
    averageRating: record.averageRating as number | null,
  };
}

class CacheTimeoutError extends Error {
  constructor() {
    super("Cache command timed out");
    this.name = "CacheTimeoutError";
  }
}

function isTimeout(error: unknown): boolean {
  return (
    error instanceof CacheTimeoutError ||
    (error instanceof Error && /timed? ?out/i.test(error.message))
  );
}

export function createPassthroughProductDetailCache(): ProductDetailCachePort {
  return {
    getOrLoad: (_productId, load) => load(),
    invalidate: async () => {},
  };
}

export type RedisProductDetailCacheOptions = {
  client: CacheClient;
  prefix: string;
  timeoutMs?: number;
  random?: () => number;
  metrics?: Pick<
    Metrics,
    | "cacheRequest"
    | "cacheOperation"
    | "cacheInvalidation"
    | "cacheSingleflightShared"
  >;
  logger?: Logger;
};

export function createRedisProductDetailCache(
  options: RedisProductDetailCacheOptions,
): ProductDetailCachePort {
  const timeoutMs = options.timeoutMs ?? CACHE_COMMAND_TIMEOUT_MS;
  const random = options.random ?? Math.random;
  const measurements = options.metrics ?? defaultMetrics;
  const log = options.logger ?? defaultLogger;
  const inFlight = new Map<string, Promise<ProductShowcase | null>>();
  // Generation per key, kept only while loads for that key are running. An
  // invalidation bumps it, so a load that started earlier never writes its value.
  const generations = new Map<string, { generation: number; running: number }>();

  function startLoad(key: string): number {
    const state = generations.get(key) ?? { generation: 0, running: 0 };
    state.running += 1;
    generations.set(key, state);
    return state.generation;
  }

  function finishLoad(key: string): void {
    const state = generations.get(key);
    if (!state) {
      return;
    }
    state.running -= 1;
    if (state.running === 0) {
      generations.delete(key);
    }
  }

  function currentGeneration(key: string): number | undefined {
    return generations.get(key)?.generation;
  }

  // Every command is bounded and reports duration; failures surface as rejections.
  async function command<T>(
    operation: CacheOperation,
    run: () => Promise<T>,
  ): Promise<T> {
    const started = process.hrtime.bigint();
    let timer: NodeJS.Timeout | undefined;
    let outcome: CacheOperationOutcome = "success";
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new CacheTimeoutError()), timeoutMs);
        }),
      ]);
    } catch (error) {
      outcome = isTimeout(error) ? "timeout" : "error";
      throw error;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
      const seconds = Number(process.hrtime.bigint() - started) / 1e9;
      measurements.cacheOperation(operation, outcome, seconds);
    }
  }

  function failureCode(error: unknown) {
    return isTimeout(error) ? "CACHE_TIMEOUT" : "CACHE_UNAVAILABLE";
  }

  async function read(
    key: string,
  ): Promise<
    | { result: "hit"; value: ProductShowcase }
    | { result: "miss" }
    | { result: "error" }
  > {
    try {
      const raw = await command("get", () => options.client.get(key));
      if (raw === null) {
        return { result: "miss" };
      }
      const value = parseProductShowcase(raw);
      if (!value) {
        log.warn("cache.operation.failed", { code: "CACHE_INVALID_VALUE" });
        return { result: "miss" };
      }
      return { result: "hit", value };
    } catch (error) {
      log.warn("cache.operation.failed", { code: failureCode(error) });
      return { result: "error" };
    }
  }

  async function write(key: string, value: ProductShowcase): Promise<void> {
    try {
      await command("set", () =>
        options.client.set(
          key,
          JSON.stringify(value),
          "PX",
          productDetailTtlMs(random),
        ),
      );
    } catch (error) {
      log.warn("cache.operation.failed", { code: failureCode(error) });
    }
  }

  return {
    async getOrLoad(productId, load) {
      const id = cacheableProductId(productId);
      if (!id) {
        measurements.cacheRequest(PRODUCT_DETAIL_CACHE, "bypass");
        return load();
      }

      const key = productDetailCacheKey(options.prefix, id);
      const cached = await read(key);
      if (cached.result === "hit") {
        measurements.cacheRequest(PRODUCT_DETAIL_CACHE, "hit");
        return cached.value;
      }
      measurements.cacheRequest(PRODUCT_DETAIL_CACHE, cached.result);

      const shared = inFlight.get(key);
      if (shared) {
        measurements.cacheSingleflightShared(PRODUCT_DETAIL_CACHE);
        return shared;
      }

      const startedAt = startLoad(key);
      // Assigned before the async body reaches its first await, so finally sees it.
      let loading: Promise<ProductShowcase | null> | undefined;
      loading = (async () => {
        try {
          const value = await load();
          // Best effort and not awaited; 404 (null) is never cached, and a load
          // overtaken by an invalidation must not write a possibly stale value.
          if (
            value &&
            cached.result === "miss" &&
            currentGeneration(key) === startedAt
          ) {
            void write(key, value);
          }
          return value;
        } finally {
          // A newer load may own the entry after an invalidation; keep it.
          if (inFlight.get(key) === loading) {
            inFlight.delete(key);
          }
          finishLoad(key);
        }
      })();
      inFlight.set(key, loading);
      return loading;
    },

    async invalidate(productId, reason) {
      const id = cacheableProductId(productId);
      if (!id) {
        return;
      }
      const key = productDetailCacheKey(options.prefix, id);
      // New reads must not join a load that started before this write.
      inFlight.delete(key);
      const state = generations.get(key);
      if (state) {
        state.generation += 1;
      }
      try {
        await command("del", () => options.client.del(key));
        measurements.cacheInvalidation(reason, "success");
      } catch (error) {
        measurements.cacheInvalidation(
          reason,
          isTimeout(error) ? "timeout" : "error",
        );
        log.warn("cache.invalidation.failed", { code: failureCode(error) });
      }
    },
  };
}

export type ProductDetailCacheRuntime = {
  cache: ProductDetailCachePort;
  close(): Promise<void>;
};

export function createProductDetailCacheRuntime(
  config: ProductDetailCacheConfig = productDetailCacheConfig(),
  log: Logger = defaultLogger,
): ProductDetailCacheRuntime {
  if (!config.enabled) {
    return {
      cache: createPassthroughProductDetailCache(),
      close: async () => {},
    };
  }

  const client = new Redis(config.connection);
  // Without a listener ioredis raises unhandled errors; reads fall back to PostgreSQL.
  client.on("error", (error: unknown) => {
    log.warn("cache.connection.failed", {
      code: isTimeout(error) ? "CACHE_TIMEOUT" : "CACHE_UNAVAILABLE",
    });
  });

  return {
    cache: createRedisProductDetailCache({
      client,
      prefix: config.prefix,
      logger: log,
    }),
    async close() {
      try {
        await client.quit();
      } catch {
        client.disconnect();
      }
    },
  };
}

export const productDetailCacheRuntime = createProductDetailCacheRuntime();
export const productDetailCache = productDetailCacheRuntime.cache;
