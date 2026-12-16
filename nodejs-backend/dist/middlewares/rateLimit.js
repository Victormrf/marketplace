"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.tokenSubjectIdentity = exports.clientAddressIdentity = exports.RATE_LIMIT_FAILURE_LOG_INTERVAL_MS = exports.RATE_LIMIT_COMMAND_TIMEOUT_MS = exports.DEFAULT_RATE_LIMIT_PAYMENT_MAX = exports.DEFAULT_RATE_LIMIT_CHECKOUT_MAX = exports.DEFAULT_RATE_LIMIT_LOGIN_MAX = exports.DEFAULT_RATE_LIMIT_WINDOW_MS = exports.DEFAULT_RATE_LIMIT_PREFIX = void 0;
exports.rateLimitConfig = rateLimitConfig;
exports.createRedisRateLimitStore = createRedisRateLimitStore;
exports.rateLimitKey = rateLimitKey;
exports.createRateLimiter = createRateLimiter;
exports.createRateLimitRuntime = createRateLimitRuntime;
const node_crypto_1 = require("node:crypto");
const ioredis_1 = __importDefault(require("ioredis"));
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const metrics_1 = require("../observability/metrics");
const customErrors_1 = require("../utils/customErrors");
const jwt_1 = require("../utils/jwt");
const logger_1 = require("../utils/logger");
exports.DEFAULT_RATE_LIMIT_PREFIX = "mkt:rl";
exports.DEFAULT_RATE_LIMIT_WINDOW_MS = 60000;
exports.DEFAULT_RATE_LIMIT_LOGIN_MAX = 10;
exports.DEFAULT_RATE_LIMIT_CHECKOUT_MAX = 20;
exports.DEFAULT_RATE_LIMIT_PAYMENT_MAX = 20;
exports.RATE_LIMIT_COMMAND_TIMEOUT_MS = 75;
const RATE_LIMIT_RECONNECT_MAX_DELAY_MS = 30000;
/** At most one failure log per limiter in this interval, so an outage does not flood. */
exports.RATE_LIMIT_FAILURE_LOG_INTERVAL_MS = 10000;
const PREFIX_PATTERN = /^[a-z0-9](?:[a-z0-9:-]{0,78}[a-z0-9])?$/;
function boundedInteger(name, raw, fallback, min, max) {
    if (raw === undefined || raw.trim() === "") {
        return fallback;
    }
    const value = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
        throw new customErrors_1.ValidationError(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}
function redisAddress(raw) {
    try {
        return new URL(raw !== null && raw !== void 0 ? raw : "");
    }
    catch (_a) {
        return null;
    }
}
/**
 * Shared fixed-window rate limiting, off by default (RATE_LIMIT_ENABLED).
 * It uses the cache Redis (CACHE_REDIS_URL) with its own prefix and refuses
 * the delivery queue Redis, so a burst of counters never competes with jobs.
 */
function rateLimitConfig(env = process.env) {
    var _a, _b;
    const flag = (_a = env.RATE_LIMIT_ENABLED) === null || _a === void 0 ? void 0 : _a.trim();
    if (flag === undefined || flag === "" || flag === "false") {
        return { enabled: false };
    }
    if (flag !== "true") {
        throw new customErrors_1.ValidationError("RATE_LIMIT_ENABLED must be true or false");
    }
    const url = redisAddress(env.CACHE_REDIS_URL);
    if (!url) {
        throw new customErrors_1.ValidationError("CACHE_REDIS_URL is required when RATE_LIMIT_ENABLED=true");
    }
    const db = url.pathname === "/" || url.pathname === ""
        ? 0
        : Number(url.pathname.slice(1));
    const prefix = (_b = env.RATE_LIMIT_KEY_PREFIX) !== null && _b !== void 0 ? _b : exports.DEFAULT_RATE_LIMIT_PREFIX;
    if (!["redis:", "rediss:"].includes(url.protocol) ||
        !url.hostname ||
        url.search ||
        url.hash ||
        !Number.isInteger(db) ||
        db < 0 ||
        db > 15 ||
        !PREFIX_PATTERN.test(prefix)) {
        throw new customErrors_1.ValidationError("Invalid rate limit configuration");
    }
    const queue = redisAddress(env.DELIVERY_REDIS_URL);
    const port = url.port || "6379";
    if (queue &&
        queue.hostname === url.hostname &&
        (queue.port || "6379") === port) {
        throw new customErrors_1.ValidationError("Rate limiting must not use the delivery queue Redis (DELIVERY_REDIS_URL)");
    }
    return {
        enabled: true,
        prefix,
        windowMs: boundedInteger("RATE_LIMIT_WINDOW_MS", env.RATE_LIMIT_WINDOW_MS, exports.DEFAULT_RATE_LIMIT_WINDOW_MS, 1000, 3600000),
        limits: {
            login: boundedInteger("RATE_LIMIT_LOGIN_MAX", env.RATE_LIMIT_LOGIN_MAX, exports.DEFAULT_RATE_LIMIT_LOGIN_MAX, 1, 10000),
            checkout: boundedInteger("RATE_LIMIT_CHECKOUT_MAX", env.RATE_LIMIT_CHECKOUT_MAX, exports.DEFAULT_RATE_LIMIT_CHECKOUT_MAX, 1, 10000),
            payment_attempt: boundedInteger("RATE_LIMIT_PAYMENT_MAX", env.RATE_LIMIT_PAYMENT_MAX, exports.DEFAULT_RATE_LIMIT_PAYMENT_MAX, 1, 10000),
        },
        connection: {
            host: url.hostname,
            port: Number(port),
            db,
            username: url.username ? decodeURIComponent(url.username) : undefined,
            password: url.password ? decodeURIComponent(url.password) : undefined,
            tls: url.protocol === "rediss:" ? {} : undefined,
            connectTimeout: 1000,
            commandTimeout: exports.RATE_LIMIT_COMMAND_TIMEOUT_MS,
            maxRetriesPerRequest: 0,
            enableOfflineQueue: false,
            // Never gives up; requests pass (fail open) until Redis is back.
            retryStrategy: (attempt) => Math.min(200 * 2 ** Math.min(attempt, 20), RATE_LIMIT_RECONNECT_MAX_DELAY_MS),
        },
    };
}
function createRedisRateLimitStore(connection, log = logger_1.logger) {
    const client = new ioredis_1.default(Object.assign(Object.assign({}, connection), { lazyConnect: false }));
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
        hit(key, ttlMs) {
            return __awaiter(this, void 0, void 0, function* () {
                var _a;
                // One round trip: the counter and its expiry are set together.
                const replies = yield client.multi().incr(key).pexpire(key, ttlMs).exec();
                const [incrError, count] = (_a = replies === null || replies === void 0 ? void 0 : replies[0]) !== null && _a !== void 0 ? _a : [new Error("No reply"), null];
                if (incrError || typeof count !== "number") {
                    throw incrError !== null && incrError !== void 0 ? incrError : new Error("Invalid counter reply");
                }
                return count;
            });
        },
        close() {
            return __awaiter(this, void 0, void 0, function* () {
                client.disconnect();
            });
        },
    };
}
const clientAddressIdentity = (req) => req.ip ? `ip:${req.ip}` : null;
exports.clientAddressIdentity = clientAddressIdentity;
/**
 * The subject of a valid JWT, read without a database lookup. Without a valid
 * token the request is not counted; the route's own authentication answers 401.
 */
const tokenSubjectIdentity = (req) => {
    var _a;
    const header = req.header("Authorization");
    const token = (header === null || header === void 0 ? void 0 : header.startsWith("Bearer "))
        ? header.slice(7)
        : (_a = req.cookies) === null || _a === void 0 ? void 0 : _a.token;
    if (!token) {
        return null;
    }
    try {
        const decoded = jsonwebtoken_1.default.verify(token, (0, jwt_1.requireJwtSecret)());
        return typeof decoded.sub === "string" ? `user:${decoded.sub}` : null;
    }
    catch (_b) {
        return null;
    }
};
exports.tokenSubjectIdentity = tokenSubjectIdentity;
/** Key of one identity in one window; the identity is hashed, never stored raw. */
function rateLimitKey(prefix, route, identity, window) {
    const digest = (0, node_crypto_1.createHash)("sha256")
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
function createRateLimiter(options) {
    var _a, _b, _c;
    const now = (_a = options.now) !== null && _a !== void 0 ? _a : Date.now;
    const measurements = (_b = options.metrics) !== null && _b !== void 0 ? _b : metrics_1.metrics;
    const log = (_c = options.logger) !== null && _c !== void 0 ? _c : logger_1.logger;
    let lastFailureLogAt = Number.NEGATIVE_INFINITY;
    return (req, res, next) => __awaiter(this, void 0, void 0, function* () {
        const identity = options.identity(req);
        if (!identity) {
            next();
            return;
        }
        const at = now();
        const window = Math.floor(at / options.windowMs);
        const windowEnd = (window + 1) * options.windowMs;
        let count;
        try {
            count = yield options.store.hit(rateLimitKey(options.prefix, options.route, identity, window), windowEnd - at);
        }
        catch (error) {
            measurements.rateLimit(options.route, "error");
            if (at - lastFailureLogAt >= exports.RATE_LIMIT_FAILURE_LOG_INTERVAL_MS) {
                lastFailureLogAt = at;
                log.warn("rate_limit.store.failed", {
                    code: error instanceof Error && /timed? ?out/i.test(error.message)
                        ? "RATE_LIMIT_TIMEOUT"
                        : "RATE_LIMIT_UNAVAILABLE",
                });
            }
            next();
            return;
        }
        if (count > options.limit) {
            measurements.rateLimit(options.route, "blocked");
            res.setHeader("Retry-After", String(Math.max(1, Math.ceil((windowEnd - at) / 1000))));
            res.status(429).json({ error: "Too many requests" });
            return;
        }
        measurements.rateLimit(options.route, "allowed");
        next();
    });
}
const passThrough = (_req, _res, next) => next();
/** Builds the three limiters from the configuration; all pass through when disabled. */
function createRateLimitRuntime(config = rateLimitConfig(), store) {
    if (!config.enabled) {
        return {
            enabled: false,
            login: passThrough,
            checkout: passThrough,
            paymentAttempt: passThrough,
            close: () => __awaiter(this, void 0, void 0, function* () { return undefined; }),
        };
    }
    const shared = store !== null && store !== void 0 ? store : createRedisRateLimitStore(config.connection);
    const limiter = (route, identity) => createRateLimiter({
        route,
        limit: config.limits[route],
        windowMs: config.windowMs,
        prefix: config.prefix,
        identity,
        store: shared,
    });
    return {
        enabled: true,
        login: limiter("login", exports.clientAddressIdentity),
        checkout: limiter("checkout", exports.tokenSubjectIdentity),
        paymentAttempt: limiter("payment_attempt", exports.tokenSubjectIdentity),
        close: () => shared.close(),
    };
}
