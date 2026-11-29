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
exports.productDetailCache = exports.productDetailCacheRuntime = exports.DEFAULT_CACHE_KEY_PREFIX = exports.CACHE_MAX_RECONNECT_DELAY_MS = exports.CACHE_RECONNECT_BASE_DELAY_MS = exports.CACHE_COMMAND_TIMEOUT_MS = exports.PRODUCT_DETAIL_TTL_JITTER = exports.PRODUCT_DETAIL_TTL_MS = exports.PRODUCT_DETAIL_KEY_VERSION = exports.PRODUCT_DETAIL_CACHE = void 0;
exports.productDetailCacheConfig = productDetailCacheConfig;
exports.cacheReconnectDelayMs = cacheReconnectDelayMs;
exports.cacheableProductId = cacheableProductId;
exports.productDetailCacheKey = productDetailCacheKey;
exports.productDetailTtlMs = productDetailTtlMs;
exports.parseProductShowcase = parseProductShowcase;
exports.createPassthroughProductDetailCache = createPassthroughProductDetailCache;
exports.createRedisProductDetailCache = createRedisProductDetailCache;
exports.createProductDetailCacheRuntime = createProductDetailCacheRuntime;
const ioredis_1 = __importDefault(require("ioredis"));
const client_1 = require("@prisma/client");
const metrics_1 = require("../observability/metrics");
const customErrors_1 = require("../utils/customErrors");
const logger_1 = require("../utils/logger");
exports.PRODUCT_DETAIL_CACHE = "product_detail";
exports.PRODUCT_DETAIL_KEY_VERSION = "v1";
exports.PRODUCT_DETAIL_TTL_MS = 60000;
exports.PRODUCT_DETAIL_TTL_JITTER = 0.1;
exports.CACHE_COMMAND_TIMEOUT_MS = 75;
exports.CACHE_RECONNECT_BASE_DELAY_MS = 200;
exports.CACHE_MAX_RECONNECT_DELAY_MS = 30000;
exports.DEFAULT_CACHE_KEY_PREFIX = "mkt:cache";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
// The id is used as given: only a UUID already in lowercase becomes a key. Any
// other form (upper case, spaces) bypasses the cache, so the response always
// matches what PostgreSQL returns for that exact id.
function cacheableProductId(productId) {
    return UUID_PATTERN.test(productId) ? productId : null;
}
function productDetailCacheKey(prefix, productId) {
    return `${prefix}:${exports.PRODUCT_DETAIL_KEY_VERSION}:product-detail:${productId}`;
}
function productDetailTtlMs(random = Math.random) {
    const factor = 1 - exports.PRODUCT_DETAIL_TTL_JITTER + random() * 2 * exports.PRODUCT_DETAIL_TTL_JITTER;
    return Math.round(exports.PRODUCT_DETAIL_TTL_MS * factor);
}
function isNullableString(value) {
    return value === null || typeof value === "string";
}
// Values from Redis are untrusted: accept only the exact showcase shape.
function parseProductShowcase(raw) {
    let value;
    try {
        value = JSON.parse(raw);
    }
    catch (_a) {
        return null;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }
    const record = value;
    const valid = typeof record.id === "string" &&
        typeof record.sellerId === "string" &&
        typeof record.sellerName === "string" &&
        typeof record.name === "string" &&
        isNullableString(record.reference) &&
        isNullableString(record.description) &&
        Number.isSafeInteger(record.priceInCents) &&
        record.currency === "BRL" &&
        Object.values(client_1.ProductCategory).includes(record.category) &&
        isNullableString(record.image) &&
        (record.averageRating === null ||
            typeof record.averageRating === "number");
    if (!valid) {
        return null;
    }
    return {
        id: record.id,
        sellerId: record.sellerId,
        sellerName: record.sellerName,
        name: record.name,
        reference: record.reference,
        description: record.description,
        priceInCents: record.priceInCents,
        currency: "BRL",
        category: record.category,
        image: record.image,
        averageRating: record.averageRating,
    };
}
class CacheTimeoutError extends Error {
    constructor() {
        super("Cache command timed out");
        this.name = "CacheTimeoutError";
    }
}
function isTimeout(error) {
    return (error instanceof CacheTimeoutError ||
        (error instanceof Error && /timed? ?out/i.test(error.message)));
}
function createPassthroughProductDetailCache() {
    return {
        getOrLoad: (_productId, load) => load(),
        invalidate: () => __awaiter(this, void 0, void 0, function* () { }),
    };
}
function createRedisProductDetailCache(options) {
    var _a, _b, _c, _d;
    const timeoutMs = (_a = options.timeoutMs) !== null && _a !== void 0 ? _a : exports.CACHE_COMMAND_TIMEOUT_MS;
    const random = (_b = options.random) !== null && _b !== void 0 ? _b : Math.random;
    const measurements = (_c = options.metrics) !== null && _c !== void 0 ? _c : metrics_1.metrics;
    const log = (_d = options.logger) !== null && _d !== void 0 ? _d : logger_1.logger;
    const inFlight = new Map();
    // Generation per key, kept only while loads for that key are running. An
    // invalidation bumps it, so a load that started earlier never writes its value.
    const generations = new Map();
    function startLoad(key) {
        var _a;
        const state = (_a = generations.get(key)) !== null && _a !== void 0 ? _a : { generation: 0, running: 0 };
        state.running += 1;
        generations.set(key, state);
        return state.generation;
    }
    function finishLoad(key) {
        const state = generations.get(key);
        if (!state) {
            return;
        }
        state.running -= 1;
        if (state.running === 0) {
            generations.delete(key);
        }
    }
    function currentGeneration(key) {
        var _a;
        return (_a = generations.get(key)) === null || _a === void 0 ? void 0 : _a.generation;
    }
    // Every command is bounded and reports duration; failures surface as rejections.
    function command(operation, run) {
        return __awaiter(this, void 0, void 0, function* () {
            const started = process.hrtime.bigint();
            let timer;
            let outcome = "success";
            try {
                return yield Promise.race([
                    run(),
                    new Promise((_resolve, reject) => {
                        timer = setTimeout(() => reject(new CacheTimeoutError()), timeoutMs);
                    }),
                ]);
            }
            catch (error) {
                outcome = isTimeout(error) ? "timeout" : "error";
                throw error;
            }
            finally {
                if (timer) {
                    clearTimeout(timer);
                }
                const seconds = Number(process.hrtime.bigint() - started) / 1e9;
                measurements.cacheOperation(operation, outcome, seconds);
            }
        });
    }
    function failureCode(error) {
        return isTimeout(error) ? "CACHE_TIMEOUT" : "CACHE_UNAVAILABLE";
    }
    function read(key) {
        return __awaiter(this, void 0, void 0, function* () {
            try {
                const raw = yield command("get", () => options.client.get(key));
                if (raw === null) {
                    return { result: "miss" };
                }
                const value = parseProductShowcase(raw);
                if (!value) {
                    log.warn("cache.operation.failed", { code: "CACHE_INVALID_VALUE" });
                    return { result: "miss" };
                }
                return { result: "hit", value };
            }
            catch (error) {
                log.warn("cache.operation.failed", { code: failureCode(error) });
                return { result: "error" };
            }
        });
    }
    function write(key, value) {
        return __awaiter(this, void 0, void 0, function* () {
            try {
                yield command("set", () => options.client.set(key, JSON.stringify(value), "PX", productDetailTtlMs(random)));
            }
            catch (error) {
                log.warn("cache.operation.failed", { code: failureCode(error) });
            }
        });
    }
    return {
        getOrLoad(productId, load) {
            return __awaiter(this, void 0, void 0, function* () {
                const id = cacheableProductId(productId);
                if (!id) {
                    measurements.cacheRequest(exports.PRODUCT_DETAIL_CACHE, "bypass");
                    return load();
                }
                const key = productDetailCacheKey(options.prefix, id);
                const cached = yield read(key);
                if (cached.result === "hit") {
                    measurements.cacheRequest(exports.PRODUCT_DETAIL_CACHE, "hit");
                    return cached.value;
                }
                measurements.cacheRequest(exports.PRODUCT_DETAIL_CACHE, cached.result);
                const shared = inFlight.get(key);
                if (shared) {
                    measurements.cacheSingleflightShared(exports.PRODUCT_DETAIL_CACHE);
                    return shared;
                }
                const startedAt = startLoad(key);
                // Assigned before the async body reaches its first await, so finally sees it.
                let loading;
                loading = (() => __awaiter(this, void 0, void 0, function* () {
                    try {
                        const value = yield load();
                        // Best effort and not awaited; 404 (null) is never cached, and a load
                        // overtaken by an invalidation must not write a possibly stale value.
                        if (value &&
                            cached.result === "miss" &&
                            currentGeneration(key) === startedAt) {
                            void write(key, value);
                        }
                        return value;
                    }
                    finally {
                        // A newer load may own the entry after an invalidation; keep it.
                        if (inFlight.get(key) === loading) {
                            inFlight.delete(key);
                        }
                        finishLoad(key);
                    }
                }))();
                inFlight.set(key, loading);
                return loading;
            });
        },
        invalidate(productId, reason) {
            return __awaiter(this, void 0, void 0, function* () {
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
                    yield command("del", () => options.client.del(key));
                    measurements.cacheInvalidation(reason, "success");
                }
                catch (error) {
                    measurements.cacheInvalidation(reason, isTimeout(error) ? "timeout" : "error");
                    log.warn("cache.invalidation.failed", { code: failureCode(error) });
                }
            });
        },
    };
}
function createProductDetailCacheRuntime(config = productDetailCacheConfig(), log = logger_1.logger) {
    if (!config.enabled) {
        return {
            cache: createPassthroughProductDetailCache(),
            close: () => __awaiter(this, void 0, void 0, function* () { }),
        };
    }
    const client = new ioredis_1.default(config.connection);
    // Without a listener ioredis raises unhandled errors; reads fall back to PostgreSQL.
    client.on("error", (error) => {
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
        close() {
            return __awaiter(this, void 0, void 0, function* () {
                try {
                    yield client.quit();
                }
                catch (_a) {
                    client.disconnect();
                }
            });
        },
    };
}
exports.productDetailCacheRuntime = createProductDetailCacheRuntime();
exports.productDetailCache = exports.productDetailCacheRuntime.cache;
