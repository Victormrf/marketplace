"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_CACHE_KEY_PREFIX = exports.CACHE_MAX_RECONNECT_DELAY_MS = exports.CACHE_RECONNECT_BASE_DELAY_MS = exports.CACHE_COMMAND_TIMEOUT_MS = void 0;
exports.productDetailCacheConfig = productDetailCacheConfig;
exports.cacheReconnectDelayMs = cacheReconnectDelayMs;
const customErrors_1 = require("../utils/customErrors");
exports.CACHE_COMMAND_TIMEOUT_MS = 75;
exports.CACHE_RECONNECT_BASE_DELAY_MS = 200;
exports.CACHE_MAX_RECONNECT_DELAY_MS = 30000;
exports.DEFAULT_CACHE_KEY_PREFIX = "mkt:cache";
const PREFIX_PATTERN = /^[a-z0-9](?:[a-z0-9:-]{0,78}[a-z0-9])?$/;
function productDetailCacheConfig(env = process.env) {
    var _a, _b;
    if (env.PRODUCT_DETAIL_CACHE_ENABLED !== "true") {
        return { enabled: false };
    }
    let url;
    try {
        url = new URL((_a = env.CACHE_REDIS_URL) !== null && _a !== void 0 ? _a : "");
    }
    catch (_c) {
        throw new customErrors_1.ValidationError("CACHE_REDIS_URL is required when PRODUCT_DETAIL_CACHE_ENABLED=true");
    }
    const db = url.pathname === "/" || url.pathname === ""
        ? 0
        : Number(url.pathname.slice(1));
    const prefix = (_b = env.CACHE_KEY_PREFIX) !== null && _b !== void 0 ? _b : exports.DEFAULT_CACHE_KEY_PREFIX;
    if (!["redis:", "rediss:"].includes(url.protocol) ||
        !url.hostname ||
        url.search ||
        url.hash ||
        !Number.isInteger(db) ||
        db < 0 ||
        db > 15 ||
        !PREFIX_PATTERN.test(prefix)) {
        throw new customErrors_1.ValidationError("Invalid product detail cache configuration");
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
            commandTimeout: exports.CACHE_COMMAND_TIMEOUT_MS,
            maxRetriesPerRequest: 0,
            enableOfflineQueue: false,
            // Never gives up: reads stay on PostgreSQL until Redis is back.
            retryStrategy: cacheReconnectDelayMs,
        },
    };
}
// Exponential backoff without an attempt limit: 200 ms, 400 ms, 800 ms ... up to 30 s.
function cacheReconnectDelayMs(attempt) {
    const exponent = Math.min(Math.max(attempt, 1) - 1, 20);
    return Math.min(exports.CACHE_RECONNECT_BASE_DELAY_MS * 2 ** exponent, exports.CACHE_MAX_RECONNECT_DELAY_MS);
}
