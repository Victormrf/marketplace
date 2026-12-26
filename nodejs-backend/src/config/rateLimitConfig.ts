import type { RedisOptions } from "ioredis";
import type { RateLimitRoute } from "../observability/metrics";
import { ValidationError } from "../utils/customErrors";

export const DEFAULT_RATE_LIMIT_PREFIX = "mkt:rl";
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_LOGIN_MAX = 10;
export const DEFAULT_RATE_LIMIT_REGISTER_MAX = 10;
export const DEFAULT_RATE_LIMIT_CHECKOUT_MAX = 20;
export const DEFAULT_RATE_LIMIT_PAYMENT_MAX = 20;
export const RATE_LIMIT_COMMAND_TIMEOUT_MS = 75;
const RATE_LIMIT_RECONNECT_MAX_DELAY_MS = 30_000;
const PREFIX_PATTERN = /^[a-z0-9](?:[a-z0-9:-]{0,78}[a-z0-9])?$/;

export type RateLimitLimits = Record<RateLimitRoute, number>;

export type RateLimitConfig =
  | { enabled: false }
  | {
      enabled: true;
      prefix: string;
      windowMs: number;
      limits: RateLimitLimits;
      connection: RedisOptions;
    };

function boundedInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);

  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new ValidationError(
      `${name} must be an integer between ${min} and ${max}`,
    );
  }

  return value;
}

function redisAddress(raw: string | undefined): URL | null {
  try {
    return new URL(raw ?? "");
  } catch {
    return null;
  }
}

/**
 * Shared fixed-window rate limiting, off by default (RATE_LIMIT_ENABLED).
 * It uses the cache Redis (CACHE_REDIS_URL) with its own prefix and refuses
 * the delivery queue Redis, so a burst of counters never competes with jobs.
 */
export function rateLimitConfig(
  env: NodeJS.ProcessEnv = process.env,
): RateLimitConfig {
  const flag = env.RATE_LIMIT_ENABLED?.trim();

  if (flag === undefined || flag === "" || flag === "false") {
    return { enabled: false };
  }

  if (flag !== "true") {
    throw new ValidationError("RATE_LIMIT_ENABLED must be true or false");
  }

  const url = redisAddress(env.CACHE_REDIS_URL);

  if (!url) {
    throw new ValidationError(
      "CACHE_REDIS_URL is required when RATE_LIMIT_ENABLED=true",
    );
  }

  const db =
    url.pathname === "/" || url.pathname === ""
      ? 0
      : Number(url.pathname.slice(1));
  const prefix = env.RATE_LIMIT_KEY_PREFIX ?? DEFAULT_RATE_LIMIT_PREFIX;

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
    throw new ValidationError("Invalid rate limit configuration");
  }

  const queue = redisAddress(env.DELIVERY_REDIS_URL);
  const port = url.port || "6379";

  if (
    queue &&
    queue.hostname === url.hostname &&
    (queue.port || "6379") === port
  ) {
    throw new ValidationError(
      "Rate limiting must not use the delivery queue Redis (DELIVERY_REDIS_URL)",
    );
  }

  return {
    enabled: true,
    prefix,
    windowMs: boundedInteger(
      "RATE_LIMIT_WINDOW_MS",
      env.RATE_LIMIT_WINDOW_MS,
      DEFAULT_RATE_LIMIT_WINDOW_MS,
      1_000,
      3_600_000,
    ),
    limits: {
      login: boundedInteger(
        "RATE_LIMIT_LOGIN_MAX",
        env.RATE_LIMIT_LOGIN_MAX,
        DEFAULT_RATE_LIMIT_LOGIN_MAX,
        1,
        10_000,
      ),
      register: boundedInteger(
        "RATE_LIMIT_REGISTER_MAX",
        env.RATE_LIMIT_REGISTER_MAX,
        DEFAULT_RATE_LIMIT_REGISTER_MAX,
        1,
        10_000,
      ),
      checkout: boundedInteger(
        "RATE_LIMIT_CHECKOUT_MAX",
        env.RATE_LIMIT_CHECKOUT_MAX,
        DEFAULT_RATE_LIMIT_CHECKOUT_MAX,
        1,
        10_000,
      ),
      payment_attempt: boundedInteger(
        "RATE_LIMIT_PAYMENT_MAX",
        env.RATE_LIMIT_PAYMENT_MAX,
        DEFAULT_RATE_LIMIT_PAYMENT_MAX,
        1,
        10_000,
      ),
    },
    connection: {
      host: url.hostname,
      port: Number(port),
      db,
      username: url.username ? decodeURIComponent(url.username) : undefined,
      password: url.password ? decodeURIComponent(url.password) : undefined,
      tls: url.protocol === "rediss:" ? {} : undefined,
      connectTimeout: 1000,
      commandTimeout: RATE_LIMIT_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: 0,
      enableOfflineQueue: false,
      // Never gives up; requests pass (fail open) until Redis is back.
      retryStrategy: (attempt: number) =>
        Math.min(
          200 * 2 ** Math.min(attempt, 20),
          RATE_LIMIT_RECONNECT_MAX_DELAY_MS,
        ),
    },
  };
}
