"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.logger = void 0;
exports.createLogger = createLogger;
const node_net_1 = require("node:net");
const api_1 = require("@opentelemetry/api");
const requestContext_1 = require("./requestContext");
const checkout_1 = require("../types/checkout");
const logCodes = [
    ...checkout_1.CHECKOUT_CONFLICT_CODES,
    "DATABASE_UNAVAILABLE",
    "DATABASE_TIMEOUT",
    "UNEXPECTED_CHECKOUT_ERROR",
    "HTTP_BAD_REQUEST",
    "HTTP_UNAUTHENTICATED",
    "HTTP_FORBIDDEN",
    "HTTP_NOT_FOUND",
    "HTTP_CONFLICT",
    "HTTP_CLIENT_ERROR",
    "HTTP_SERVER_ERROR",
    "HTTP_CONNECTION_CLOSED",
    "INVALID_DELIVERY_JOB",
    "DATABASE_RETRYABLE_CONFLICT",
    "UNEXPECTED_DELIVERY_JOB_ERROR",
    "UNEXPECTED_RECONCILIATION_ERROR",
    "UNEXPECTED_ORDER_CANCELLATION_ERROR",
    "DEMO_CATALOG_EMAIL_CONFLICT",
    "UNEXPECTED_DEMO_CATALOG_ERROR",
    "QUEUE_UNAVAILABLE",
    "QUEUE_PUBLICATION_FAILED",
    "WORKER_SHUTDOWN_INCOMPLETE",
    "QUEUE_SHUTDOWN_INCOMPLETE",
    "CACHE_UNAVAILABLE",
    "CACHE_TIMEOUT",
    "CACHE_INVALID_VALUE",
    "RATE_LIMIT_UNAVAILABLE",
    "RATE_LIMIT_TIMEOUT",
    "SHUTDOWN_TIMEOUT",
];
/** Same rule as INSTANCE_ID in src/server.ts. */
const INSTANCE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const levels = { debug: 10, info: 20, warn: 30, error: 40 };
const events = [
    "http.completed",
    "http.error.unhandled",
    "checkout.created",
    "checkout.replayed",
    "checkout.conflict",
    "checkout.failed",
    "server.started",
    "server.stopped",
    "server.stopping",
    "server.shutdown.timeout",
    "delivery.job.published",
    "delivery.publication.completed",
    "delivery.job.completed",
    "delivery.job.failed",
    "delivery.status_job.failed",
    "delivery.queue.failed",
    "delivery.worker.started",
    "delivery.worker.stopped",
    "delivery.discovery.configured",
    "delivery.discovery.removed",
    "delivery.discovery.started",
    "delivery.discovery.completed",
    "delivery.discovery.failed",
    "delivery.discovery.stopped",
    "cache.operation.failed",
    "cache.invalidation.failed",
    "cache.connection.failed",
    "provider.circuit.opened",
    "provider.circuit.half_opened",
    "provider.circuit.closed",
    "reconciliation.run.started",
    "reconciliation.run.completed",
    "reconciliation.run.failed",
    "reconciliation.record.stale",
    "order.cancellation.failed",
    "order.cancellation.run.failed",
    "demo.catalog.failed",
    "database.pool.configured",
    "rate_limit.store.failed",
];
function safeContext(input) {
    var _a;
    // Select primitive fields; never enumerate arbitrary request/error/Prisma objects.
    const result = {};
    if ([
        "GET",
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "HEAD",
        "OPTIONS",
        "OTHER",
    ].includes((_a = input.method) !== null && _a !== void 0 ? _a : "")) {
        result.method = input.method;
    }
    if (typeof input.route === "string" &&
        input.route.length <= 200 &&
        /^(?:\/[A-Za-z0-9_/:,.*()-]*|\[unmatched\]|\[mounted\])$/.test(input.route)) {
        result.route = input.route;
    }
    for (const field of ["status", "durationMs", "port"]) {
        const value = input[field];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
            result[field] = value;
        }
    }
    if (input.status === null) {
        result.status = null;
    }
    if (input.outcome === "finished" || input.outcome === "connection_closed") {
        result.outcome = input.outcome;
    }
    if (input.code !== undefined && logCodes.includes(input.code)) {
        result.code = input.code;
    }
    if (typeof input.jobId === "string" &&
        /^delivery-progression-v1-[a-f0-9]{64}$/.test(input.jobId)) {
        result.jobId = input.jobId;
    }
    if (input.jobOutcome === "applied" || input.jobOutcome === "ignored") {
        result.jobOutcome = input.jobOutcome;
    }
    if (input.provider === "payment" || input.provider === "refund") {
        result.provider = input.provider;
    }
    if (typeof input.recordId === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(input.recordId)) {
        result.recordId = input.recordId;
    }
    if (typeof input.dryRun === "boolean") {
        result.dryRun = input.dryRun;
    }
    if (typeof input.clientIp === "string" && (0, node_net_1.isIP)(input.clientIp) !== 0) {
        result.clientIp = input.clientIp;
    }
    if (typeof input.instanceId === "string" &&
        INSTANCE_ID_PATTERN.test(input.instanceId)) {
        result.instanceId = input.instanceId;
    }
    for (const field of ["connectionLimitSource", "poolTimeoutSource"]) {
        const value = input[field];
        if (value === "url" || value === "env" || value === "default") {
            result[field] = value;
        }
    }
    for (const field of [
        "attempt",
        "count",
        "connectionLimit",
        "poolTimeoutS",
    ]) {
        if (Number.isSafeInteger(input[field]) && input[field] >= 0) {
            result[field] = input[field];
        }
    }
    return result;
}
function createLogger(options = {}) {
    var _a, _b, _c;
    const configured = (_b = (_a = options.level) !== null && _a !== void 0 ? _a : process.env.LOG_LEVEL) !== null && _b !== void 0 ? _b : "info";
    const minimum = Object.prototype.hasOwnProperty.call(levels, configured)
        ? levels[configured]
        : levels.info;
    const sink = (_c = options.sink) !== null && _c !== void 0 ? _c : ((line, level) => {
        (level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
    });
    function write(level, event, context = {}) {
        var _a;
        if (levels[level] < minimum) {
            return;
        }
        try {
            const active = (_a = api_1.trace.getActiveSpan()) === null || _a === void 0 ? void 0 : _a.spanContext();
            const correlation = active && (0, api_1.isSpanContextValid)(active)
                ? { traceId: active.traceId, spanId: active.spanId }
                : {};
            const record = {
                timestamp: new Date().toISOString(),
                level,
                event: events.includes(event) ? event : "log.invalid_event",
                context: Object.assign(Object.assign(Object.assign({}, safeContext(context)), { requestId: (0, requestContext_1.getRequestId)() }), correlation),
            };
            sink(JSON.stringify(record), level);
        }
        catch (_b) {
            // Logging failure must not change HTTP/business results; never print raw errors.
        }
    }
    return {
        debug: (event, context) => write("debug", event, context),
        info: (event, context) => write("info", event, context),
        warn: (event, context) => write("warn", event, context),
        error: (event, context) => write("error", event, context),
    };
}
exports.logger = createLogger();
