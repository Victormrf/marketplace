"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RATE_LIMIT_COMMAND_TIMEOUT_MS = exports.DEFAULT_RATE_LIMIT_PAYMENT_MAX = exports.DEFAULT_RATE_LIMIT_CHECKOUT_MAX = exports.DEFAULT_RATE_LIMIT_REGISTER_MAX = exports.DEFAULT_RATE_LIMIT_LOGIN_MAX = exports.DEFAULT_RATE_LIMIT_WINDOW_MS = exports.DEFAULT_RATE_LIMIT_PREFIX = void 0;
exports.rateLimitConfig = rateLimitConfig;
const customErrors_1 = require("../utils/customErrors");
exports.DEFAULT_RATE_LIMIT_PREFIX = "mkt:rl";
exports.DEFAULT_RATE_LIMIT_WINDOW_MS = 60000;
exports.DEFAULT_RATE_LIMIT_LOGIN_MAX = 10;
exports.DEFAULT_RATE_LIMIT_REGISTER_MAX = 10;
exports.DEFAULT_RATE_LIMIT_CHECKOUT_MAX = 20;
exports.DEFAULT_RATE_LIMIT_PAYMENT_MAX = 20;
exports.RATE_LIMIT_COMMAND_TIMEOUT_MS = 75;
const RATE_LIMIT_RECONNECT_MAX_DELAY_MS = 30000;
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
            register: boundedInteger("RATE_LIMIT_REGISTER_MAX", env.RATE_LIMIT_REGISTER_MAX, exports.DEFAULT_RATE_LIMIT_REGISTER_MAX, 1, 10000),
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
