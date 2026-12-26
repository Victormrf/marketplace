"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.deliveryQueueConfig = deliveryQueueConfig;
exports.discoveryInterval = discoveryInterval;
const customErrors_1 = require("../utils/customErrors");
function deliveryQueueConfig(env = process.env) {
    var _a, _b, _c;
    let url;
    try {
        url = new URL((_a = env.DELIVERY_REDIS_URL) !== null && _a !== void 0 ? _a : "");
    }
    catch (_d) {
        throw new customErrors_1.ValidationError("DELIVERY_REDIS_URL is required");
    }
    const db = url.pathname === "/" || url.pathname === ""
        ? 0
        : Number(url.pathname.slice(1));
    const concurrency = Number((_b = env.DELIVERY_WORKER_CONCURRENCY) !== null && _b !== void 0 ? _b : "1");
    const prefix = (_c = env.DELIVERY_QUEUE_PREFIX) !== null && _c !== void 0 ? _c : "marketplace-delivery";
    if (!["redis:", "rediss:"].includes(url.protocol) ||
        !url.hostname ||
        url.search ||
        url.hash ||
        !Number.isInteger(db) ||
        db < 0 ||
        db > 15 ||
        !Number.isInteger(concurrency) ||
        concurrency < 1 ||
        concurrency > 4 ||
        !/^[a-z0-9-]{1,80}$/.test(prefix)) {
        throw new customErrors_1.ValidationError("Invalid delivery queue configuration");
    }
    return {
        prefix,
        concurrency,
        connection: {
            host: url.hostname,
            port: Number(url.port || 6379),
            db,
            username: url.username ? decodeURIComponent(url.username) : undefined,
            password: url.password ? decodeURIComponent(url.password) : undefined,
            tls: url.protocol === "rediss:" ? {} : undefined,
            connectTimeout: 3000,
        },
    };
}
function discoveryInterval(env = process.env) {
    var _a;
    const interval = Number((_a = env.DELIVERY_DISCOVERY_INTERVAL_MS) !== null && _a !== void 0 ? _a : "300000");
    if (!Number.isSafeInteger(interval) ||
        interval < 60000 ||
        interval > 86400000) {
        throw new customErrors_1.ValidationError("Discovery interval must be 60000–86400000 ms");
    }
    return interval;
}
