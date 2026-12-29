import { createHash, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import Redis from "ioredis";
import type { RedisOptions } from "ioredis";
import type { Request, RequestHandler } from "express";
import jwt from "jsonwebtoken";
import type { JwtPayload } from "jsonwebtoken";
import { frontendProxySecret } from "../config/frontendProxy";
import { rateLimitConfig } from "../config/rateLimitConfig";
import type { RateLimitConfig } from "../config/rateLimitConfig";
import { metrics as defaultMetrics } from "../observability/metrics";
import type { Metrics, RateLimitRoute } from "../observability/metrics";
import { JWT_ALGORITHMS, requireJwtSecret } from "../utils/jwt";
import { logger as defaultLogger } from "../utils/logger";
import type { Logger } from "../utils/logger";

export {
  DEFAULT_RATE_LIMIT_CHECKOUT_MAX,
  DEFAULT_RATE_LIMIT_LOGIN_MAX,
  DEFAULT_RATE_LIMIT_PAYMENT_MAX,
  DEFAULT_RATE_LIMIT_PREFIX,
  DEFAULT_RATE_LIMIT_REGISTER_MAX,
  DEFAULT_RATE_LIMIT_WINDOW_MS,
  RATE_LIMIT_COMMAND_TIMEOUT_MS,
  rateLimitConfig,
} from "../config/rateLimitConfig";
export type {
  RateLimitConfig,
  RateLimitLimits,
} from "../config/rateLimitConfig";

/** At most one failure log per limiter in this interval, so an outage does not flood. */
export const RATE_LIMIT_FAILURE_LOG_INTERVAL_MS = 10_000;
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

/** Who a request counts against: the visitor IP or the token subject. */
export type RateLimitIdentity = (req: Request) => string | null;

export const clientAddressIdentity: RateLimitIdentity = (req) =>
  req.ip ? `ip:${req.ip}` : null;

/** Equal lengths for timingSafeEqual, whatever the client sends. */
function secretDigest(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/**
 * The visitor address. The Next.js server calls the API on behalf of every
 * visitor, so req.ip would be the same for all of them; it sends the real
 * address in X-Client-IP, believed only with the shared X-Proxy-Secret. Anyone
 * else may forge X-Client-IP, and is counted by req.ip.
 */
export function visitorAddressIdentity(
  secret: string | undefined,
): RateLimitIdentity {
  if (!secret) {
    return clientAddressIdentity;
  }

  const expected = secretDigest(secret);

  return (req) => {
    const provided = req.header("X-Proxy-Secret");
    const address = req.header("X-Client-IP");

    if (
      provided &&
      address &&
      isIP(address) !== 0 &&
      timingSafeEqual(secretDigest(provided), expected)
    ) {
      return `ip:${address}`;
    }

    return clientAddressIdentity(req);
  };
}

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
    const decoded = jwt.verify(token, requireJwtSecret(), {
      algorithms: JWT_ALGORITHMS,
    }) as JwtPayload;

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
  register: RequestHandler;
  checkout: RequestHandler;
  paymentAttempt: RequestHandler;
  close(): Promise<void>;
};

const passThrough: RequestHandler = (_req, _res, next) => next();

/** Builds the limiters from the configuration; all pass through when disabled. */
export function createRateLimitRuntime(
  config: RateLimitConfig = rateLimitConfig(),
  store?: RateLimitStore,
  proxySecret: string | undefined = frontendProxySecret(),
): RateLimitRuntime {
  if (!config.enabled) {
    return {
      enabled: false,
      login: passThrough,
      register: passThrough,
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
  const visitorAddress = visitorAddressIdentity(proxySecret);

  return {
    enabled: true,
    login: limiter("login", visitorAddress),
    register: limiter("register", visitorAddress),
    checkout: limiter("checkout", tokenSubjectIdentity),
    paymentAttempt: limiter("payment_attempt", tokenSubjectIdentity),
    close: () => shared.close(),
  };
}
