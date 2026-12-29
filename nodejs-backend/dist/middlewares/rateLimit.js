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
exports.tokenSubjectIdentity = exports.clientAddressIdentity = exports.RATE_LIMIT_FAILURE_LOG_INTERVAL_MS = exports.rateLimitConfig = exports.RATE_LIMIT_COMMAND_TIMEOUT_MS = exports.DEFAULT_RATE_LIMIT_WINDOW_MS = exports.DEFAULT_RATE_LIMIT_REGISTER_MAX = exports.DEFAULT_RATE_LIMIT_PREFIX = exports.DEFAULT_RATE_LIMIT_PAYMENT_MAX = exports.DEFAULT_RATE_LIMIT_LOGIN_MAX = exports.DEFAULT_RATE_LIMIT_CHECKOUT_MAX = void 0;
exports.createRedisRateLimitStore = createRedisRateLimitStore;
exports.visitorAddressIdentity = visitorAddressIdentity;
exports.rateLimitKey = rateLimitKey;
exports.createRateLimiter = createRateLimiter;
exports.createRateLimitRuntime = createRateLimitRuntime;
const node_crypto_1 = require("node:crypto");
const node_net_1 = require("node:net");
const ioredis_1 = __importDefault(require("ioredis"));
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const frontendProxy_1 = require("../config/frontendProxy");
const rateLimitConfig_1 = require("../config/rateLimitConfig");
const metrics_1 = require("../observability/metrics");
const jwt_1 = require("../utils/jwt");
const logger_1 = require("../utils/logger");
var rateLimitConfig_2 = require("../config/rateLimitConfig");
Object.defineProperty(exports, "DEFAULT_RATE_LIMIT_CHECKOUT_MAX", { enumerable: true, get: function () { return rateLimitConfig_2.DEFAULT_RATE_LIMIT_CHECKOUT_MAX; } });
Object.defineProperty(exports, "DEFAULT_RATE_LIMIT_LOGIN_MAX", { enumerable: true, get: function () { return rateLimitConfig_2.DEFAULT_RATE_LIMIT_LOGIN_MAX; } });
Object.defineProperty(exports, "DEFAULT_RATE_LIMIT_PAYMENT_MAX", { enumerable: true, get: function () { return rateLimitConfig_2.DEFAULT_RATE_LIMIT_PAYMENT_MAX; } });
Object.defineProperty(exports, "DEFAULT_RATE_LIMIT_PREFIX", { enumerable: true, get: function () { return rateLimitConfig_2.DEFAULT_RATE_LIMIT_PREFIX; } });
Object.defineProperty(exports, "DEFAULT_RATE_LIMIT_REGISTER_MAX", { enumerable: true, get: function () { return rateLimitConfig_2.DEFAULT_RATE_LIMIT_REGISTER_MAX; } });
Object.defineProperty(exports, "DEFAULT_RATE_LIMIT_WINDOW_MS", { enumerable: true, get: function () { return rateLimitConfig_2.DEFAULT_RATE_LIMIT_WINDOW_MS; } });
Object.defineProperty(exports, "RATE_LIMIT_COMMAND_TIMEOUT_MS", { enumerable: true, get: function () { return rateLimitConfig_2.RATE_LIMIT_COMMAND_TIMEOUT_MS; } });
Object.defineProperty(exports, "rateLimitConfig", { enumerable: true, get: function () { return rateLimitConfig_2.rateLimitConfig; } });
/** At most one failure log per limiter in this interval, so an outage does not flood. */
exports.RATE_LIMIT_FAILURE_LOG_INTERVAL_MS = 10000;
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
/** Equal lengths for timingSafeEqual, whatever the client sends. */
function secretDigest(secret) {
    return (0, node_crypto_1.createHash)("sha256").update(secret).digest();
}
/**
 * The visitor address. The Next.js server calls the API on behalf of every
 * visitor, so req.ip would be the same for all of them; it sends the real
 * address in X-Client-IP, believed only with the shared X-Proxy-Secret. Anyone
 * else may forge X-Client-IP, and is counted by req.ip.
 */
function visitorAddressIdentity(secret) {
    if (!secret) {
        return exports.clientAddressIdentity;
    }
    const expected = secretDigest(secret);
    return (req) => {
        const provided = req.header("X-Proxy-Secret");
        const address = req.header("X-Client-IP");
        if (provided &&
            address &&
            (0, node_net_1.isIP)(address) !== 0 &&
            (0, node_crypto_1.timingSafeEqual)(secretDigest(provided), expected)) {
            return `ip:${address}`;
        }
        return (0, exports.clientAddressIdentity)(req);
    };
}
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
        const decoded = jsonwebtoken_1.default.verify(token, (0, jwt_1.requireJwtSecret)(), {
            algorithms: jwt_1.JWT_ALGORITHMS,
        });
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
/** Builds the limiters from the configuration; all pass through when disabled. */
function createRateLimitRuntime(config = (0, rateLimitConfig_1.rateLimitConfig)(), store, proxySecret = (0, frontendProxy_1.frontendProxySecret)()) {
    if (!config.enabled) {
        return {
            enabled: false,
            login: passThrough,
            register: passThrough,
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
    const visitorAddress = visitorAddressIdentity(proxySecret);
    return {
        enabled: true,
        login: limiter("login", visitorAddress),
        register: limiter("register", visitorAddress),
        checkout: limiter("checkout", exports.tokenSubjectIdentity),
        paymentAttempt: limiter("payment_attempt", exports.tokenSubjectIdentity),
        close: () => shared.close(),
    };
}
