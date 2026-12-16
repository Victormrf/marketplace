import { createHash } from "node:crypto";
import Redis from "ioredis";
import type { RedisOptions } from "ioredis";
import type { Request, RequestHandler } from "express";
import jwt from "jsonwebtoken";
import type { JwtPayload } from "jsonwebtoken";
import { metrics as defaultMetrics } from "../observability/metrics";
import type { Metrics, RateLimitRoute } from "../observability/metrics";
import { ValidationError } from "../utils/customErrors";
import { requireJwtSecret } from "../utils/jwt";
import { logger as defaultLogger } from "../utils/logger";
import type { Logger } from "../utils/logger";

export const DEFAULT_RATE_LIMIT_PREFIX = "mkt:rl";
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_RATE_LIMIT_LOGIN_MAX = 10;
export const DEFAULT_RATE_LIMIT_CHECKOUT_MAX = 20;
export const DEFAULT_RATE_LIMIT_PAYMENT_MAX = 20;
export const RATE_LIMIT_COMMAND_TIMEOUT_MS = 75;
const RATE_LIMIT_RECONNECT_MAX_DELAY_MS = 30_000;
/** At most one failure log per limiter in this interval, so an outage does not flood. */
export const RATE_LIMIT_FAILURE_LOG_INTERVAL_MS = 10_000;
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

/** Minimal store surface; ioredis satisfies it and tests can fake it. */
export interface RateLimitStore {
  /** Increments the counter of `key` and makes it expire after `ttlMs`; returns the new count. */
  hit(key: string, ttlMs: number): Promise<number>;
  close(): Promise<void>;
}

export function createRedisRateLimitStore(
  connection: RedisOptions,
  log: Logger = defaultLogger,
): RateLimitStore {
  const client = new Redis({ ...connection, lazyConnect: false });
  let reported = false;

  client.on("error", () => {
    // ioredis repeats this while reconnecting; one log per outage is enough.
    if (!reported) {
      reported = true;
      log.warn("rate_limit.store.failed", { code: "RATE_LIMIT_UNAVAILABLE" });
    }
  });
  client.on("ready", () => {
    reported = false;
  });

  return {
    async hit(key, ttlMs) {
      // One round trip: the counter and its expiry are set together.
      const replies = await client.multi().incr(key).pexpire(key, ttlMs).exec();
      const [incrError, count] = replies?.[0] ?? [new Error("No reply"), null];

      if (incrError || typeof count !== "number") {
        throw incrError ?? new Error("Invalid counter reply");
      }

      return count;
    },
    async close() {
      client.disconnect();
    },
  };
}

/** Who a request counts against: the client IP or the token subject. */
export type RateLimitIdentity = (req: Request) => string | null;

export const clientAddressIdentity: RateLimitIdentity = (req) =>
  req.ip ? `ip:${req.ip}` : null;

/**
 * The subject of a valid JWT, read without a database lookup. Without a valid
 * token the request is not counted; the route's own authentication answers 401.
 */
export const tokenSubjectIdentity: RateLimitIdentity = (req) => {
  const header = req.header("Authorization");
  const token = header?.startsWith("Bearer ")
    ? header.slice(7)
    : req.cookies?.token;

  if (!token) {
    return null;
  }

  try {
    const decoded = jwt.verify(token, requireJwtSecret()) as JwtPayload;

    return typeof decoded.sub === "string" ? `user:${decoded.sub}` : null;
  } catch {
    return null;
  }
};

export type RateLimiterOptions = {
  route: RateLimitRoute;
  limit: number;
  windowMs: number;
  prefix: string;
  identity: RateLimitIdentity;
  store: RateLimitStore;
  now?: () => number;
  metrics?: Pick<Metrics, "rateLimit">;
  logger?: Logger;
};

/** Key of one identity in one window; the identity is hashed, never stored raw. */
export function rateLimitKey(
  prefix: string,
  route: RateLimitRoute,
  identity: string,
  window: number,
): string {
  const digest = createHash("sha256")
    .update(identity)
    .digest("hex")
    .slice(0, 32);

  return `${prefix}:v1:${route}:${digest}:${window}`;
}

/**
 * Fixed window shared by every instance: the counter lives in Redis, so the
 * limit holds for the total across instances. Fail open: when Redis fails the
 * request passes, with a metric and a log.
 */
export function createRateLimiter(options: RateLimiterOptions): RequestHandler {
  const now = options.now ?? Date.now;
  const measurements = options.metrics ?? defaultMetrics;
  const log = options.logger ?? defaultLogger;
  let lastFailureLogAt = Number.NEGATIVE_INFINITY;

  return async (req, res, next) => {
    const identity = options.identity(req);

    if (!identity) {
      next();
      return;
    }

    const at = now();
    const window = Math.floor(at / options.windowMs);
    const windowEnd = (window + 1) * options.windowMs;
    let count: number;

    try {
      count = await options.store.hit(
        rateLimitKey(options.prefix, options.route, identity, window),
        windowEnd - at,
      );
    } catch (error) {
      measurements.rateLimit(options.route, "error");

      if (at - lastFailureLogAt >= RATE_LIMIT_FAILURE_LOG_INTERVAL_MS) {
        lastFailureLogAt = at;
        log.warn("rate_limit.store.failed", {
          code:
            error instanceof Error && /timed? ?out/i.test(error.message)
              ? "RATE_LIMIT_TIMEOUT"
              : "RATE_LIMIT_UNAVAILABLE",
        });
      }

      next();
      return;
    }

    if (count > options.limit) {
      measurements.rateLimit(options.route, "blocked");
      res.setHeader(
        "Retry-After",
        String(Math.max(1, Math.ceil((windowEnd - at) / 1000))),
      );
      res.status(429).json({ error: "Too many requests" });
      return;
    }

    measurements.rateLimit(options.route, "allowed");
    next();
  };
}

export type RateLimitRuntime = {
  enabled: boolean;
  login: RequestHandler;
  checkout: RequestHandler;
  paymentAttempt: RequestHandler;
  close(): Promise<void>;
};

const passThrough: RequestHandler = (_req, _res, next) => next();

/** Builds the three limiters from the configuration; all pass through when disabled. */
export function createRateLimitRuntime(
  config: RateLimitConfig = rateLimitConfig(),
  store?: RateLimitStore,
): RateLimitRuntime {
  if (!config.enabled) {
    return {
      enabled: false,
      login: passThrough,
      checkout: passThrough,
      paymentAttempt: passThrough,
      close: async () => undefined,
    };
  }

  const shared = store ?? createRedisRateLimitStore(config.connection);
  const limiter = (route: RateLimitRoute, identity: RateLimitIdentity) =>
    createRateLimiter({
      route,
      limit: config.limits[route],
      windowMs: config.windowMs,
      prefix: config.prefix,
      identity,
      store: shared,
    });

  return {
    enabled: true,
    login: limiter("login", clientAddressIdentity),
    checkout: limiter("checkout", tokenSubjectIdentity),
    paymentAttempt: limiter("payment_attempt", tokenSubjectIdentity),
    close: () => shared.close(),
  };
}
