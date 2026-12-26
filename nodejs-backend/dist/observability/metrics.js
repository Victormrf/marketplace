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
Object.defineProperty(exports, "__esModule", { value: true });
exports.metrics = exports.RATE_LIMIT_OUTCOMES = exports.RATE_LIMIT_ROUTES = exports.RECONCILIATION_RESULTS = exports.PROVIDER_CIRCUIT_STATES = exports.PROVIDER_ATTEMPT_RESULTS = exports.PROVIDER_NAMES = exports.CACHE_INVALIDATION_REASONS = exports.CACHE_OPERATION_OUTCOMES = exports.CACHE_OPERATIONS = exports.CACHE_REQUEST_RESULTS = exports.CACHE_NAMES = void 0;
exports.createMetrics = createMetrics;
exports.isMetricsScrape = isMetricsScrape;
exports.metricsHandler = metricsHandler;
const prom_client_1 = require("prom-client");
const node_fs_1 = require("node:fs");
const node_crypto_1 = require("node:crypto");
const checkout_1 = require("../types/checkout");
exports.CACHE_NAMES = ["product_detail"];
exports.CACHE_REQUEST_RESULTS = ["hit", "miss", "error", "bypass"];
exports.CACHE_OPERATIONS = ["get", "set", "del"];
exports.CACHE_OPERATION_OUTCOMES = ["success", "error", "timeout"];
exports.CACHE_INVALIDATION_REASONS = ["product", "review"];
exports.PROVIDER_NAMES = ["payment", "refund"];
exports.PROVIDER_ATTEMPT_RESULTS = [
    "success",
    "decline",
    "definitive_failure",
    "unknown",
    "timeout",
    "unavailable",
    "error",
];
exports.PROVIDER_CIRCUIT_STATES = ["closed", "half_open", "open"];
exports.RECONCILIATION_RESULTS = [
    "reconciled",
    "declined",
    "still_pending",
    "skipped",
    "error",
    "stale_manual_review",
];
exports.RATE_LIMIT_ROUTES = [
    "login",
    "register",
    "checkout",
    "payment_attempt",
];
exports.RATE_LIMIT_OUTCOMES = ["allowed", "blocked", "error"];
// Instrumentation is best effort and never changes a business response.
function safely(operation) {
    try {
        operation();
        return true;
    }
    catch (_a) {
        return false;
    }
}
function createMetrics(enabled = false, processMetrics = true) {
    const registry = new prom_client_1.Registry();
    const registers = enabled ? [registry] : [];
    const completed = new prom_client_1.Counter({
        name: "marketplace_http_requests_total",
        help: "Completed HTTP responses, including 4xx and 5xx; excludes scrapes and aborted responses.",
        labelNames: ["method", "route", "status"],
        registers,
    });
    const duration = new prom_client_1.Histogram({
        name: "marketplace_http_request_duration_seconds",
        help: "HTTP duration through response finish; excludes aborted responses.",
        labelNames: ["method", "route", "status"],
        buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
        registers,
    });
    const inFlight = new prom_client_1.Gauge({
        name: "marketplace_http_requests_in_flight",
        help: "Application requests not yet finished or closed.",
        registers,
    });
    const closed = new prom_client_1.Counter({
        name: "marketplace_http_connections_closed_total",
        help: "Requests closed before response finish; not completed HTTP responses.",
        labelNames: ["method", "route"],
        registers,
    });
    const created = new prom_client_1.Counter({
        name: "marketplace_checkout_created_total",
        help: "Checkout creations after transaction success; not replays.",
        registers,
    });
    const replayed = new prom_client_1.Counter({
        name: "marketplace_checkout_replayed_total",
        help: "Successful idempotent checkout replays, not new purchases.",
        registers,
    });
    const conflicts = new prom_client_1.Counter({
        name: "marketplace_checkout_conflicts_total",
        help: "Checkout business conflicts by safe code.",
        labelNames: ["code"],
        registers,
    });
    const failures = new prom_client_1.Counter({
        name: "marketplace_checkout_failures_total",
        help: "Unexpected checkout failures by safe classification.",
        labelNames: ["code"],
        registers,
    });
    const queries = new prom_client_1.Counter({
        name: "marketplace_prisma_queries_total",
        help: "Query events emitted by this Prisma client, including transaction control and monitoring SQL when emitted.",
        registers,
    });
    const queryDuration = new prom_client_1.Histogram({
        name: "marketplace_prisma_query_duration_seconds",
        help: "Prisma query event duration, not request or transaction duration.",
        buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
        registers,
    });
    const connections = new prom_client_1.Gauge({
        name: "marketplace_postgres_connections",
        help: "Client sessions in the current database, including the monitoring connection; NaN when unavailable.",
        registers,
    });
    const activeSessions = new prom_client_1.Gauge({
        name: "marketplace_postgres_active_sessions",
        help: "Active sessions visible to the database role, excluding the monitoring query; NaN when unavailable.",
        registers,
    });
    const databaseUp = new prom_client_1.Gauge({
        name: "marketplace_postgres_collection_up",
        help: "1 if the last database collection succeeded, otherwise 0.",
        registers,
    });
    const databaseLastSuccess = new prom_client_1.Gauge({
        name: "marketplace_postgres_last_success_timestamp_seconds",
        help: "Unix timestamp of last successful collection; 0 before first success.",
        registers,
    });
    const collectionErrors = new prom_client_1.Counter({
        name: "marketplace_postgres_collection_errors_total",
        help: "Failed database collection attempts, without error text or SQL labels.",
        registers,
    });
    const collectionDuration = new prom_client_1.Histogram({
        name: "marketplace_postgres_collection_duration_seconds",
        help: "Collector wall duration including connection acquisition and read-only transaction setup.",
        labelNames: ["outcome"],
        buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
        registers,
    });
    const cacheRequests = new prom_client_1.Counter({
        name: "marketplace_cache_requests_total",
        help: "Cache lookups by result; bypass means the key was not eligible for caching.",
        labelNames: ["cache", "result"],
        registers,
    });
    const cacheOperationDuration = new prom_client_1.Histogram({
        name: "marketplace_cache_operation_duration_seconds",
        help: "Duration of individual cache commands, including timeouts and failures.",
        labelNames: ["operation", "outcome"],
        buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25],
        registers,
    });
    const cacheInvalidations = new prom_client_1.Counter({
        name: "marketplace_cache_invalidations_total",
        help: "Cache invalidations after committed writes, by reason and outcome.",
        labelNames: ["reason", "outcome"],
        registers,
    });
    const providerAttempts = new prom_client_1.Counter({
        name: "marketplace_provider_attempts_total",
        help: "Individual calls to an external provider by result; a timeout is counted apart from an unknown result.",
        labelNames: ["provider", "result"],
        registers,
    });
    const providerRetries = new prom_client_1.Counter({
        name: "marketplace_provider_retries_total",
        help: "Repeated provider calls after an unavailable answer; first attempts are not counted.",
        labelNames: ["provider"],
        registers,
    });
    const providerCircuitRejections = new prom_client_1.Counter({
        name: "marketplace_provider_circuit_rejections_total",
        help: "Provider calls rejected by an open circuit without reaching the provider.",
        labelNames: ["provider"],
        registers,
    });
    const providerCircuitState = new prom_client_1.Gauge({
        name: "marketplace_provider_circuit_state",
        help: "Circuit breaker state in this process: 0 closed, 1 half-open, 2 open.",
        labelNames: ["provider"],
        registers,
    });
    const reconciliationRecords = new prom_client_1.Counter({
        name: "marketplace_reconciliation_records_total",
        help: "Ambiguous payment attempts and refunds handled by reconciliation, by kind and result; dry runs are not counted.",
        labelNames: ["kind", "result"],
        registers,
    });
    const reconciliationStale = new prom_client_1.Counter({
        name: "marketplace_reconciliation_stale_records_total",
        help: "Records found pending longer than the stale threshold, once per reconciliation run that saw them.",
        labelNames: ["kind"],
        registers,
    });
    const rateLimitDecisions = new prom_client_1.Counter({
        name: "marketplace_rate_limit_requests_total",
        help: "Rate limit decisions by route: allowed, blocked (429) or error (Redis failed and the request passed).",
        labelNames: ["route", "outcome"],
        registers,
    });
    const cacheSingleflightShared = new prom_client_1.Counter({
        name: "marketplace_cache_singleflight_shared_total",
        help: "Cache misses that reused an in-flight database load in this process.",
        labelNames: ["cache"],
        registers,
    });
    if (enabled) {
        connections.set(Number.NaN);
        activeSessions.set(Number.NaN);
        if (processMetrics) {
            (0, prom_client_1.collectDefaultMetrics)({ register: registry, prefix: "marketplace_" });
        }
    }
    const update = (operation) => {
        if (enabled) {
            safely(operation);
        }
    };
    return {
        enabled,
        registry,
        startHttp() {
            const counted = enabled && safely(() => inFlight.inc());
            let ended = false;
            return (result) => {
                if (ended || !enabled) {
                    return;
                }
                ended = true;
                if (counted) {
                    safely(() => inFlight.dec());
                }
                if (result.outcome === "connection_closed") {
                    update(() => closed.inc({ method: result.method, route: result.route }));
                }
                else {
                    const labels = {
                        method: result.method,
                        route: result.route,
                        status: String(result.status),
                    };
                    update(() => completed.inc(labels));
                    update(() => duration.observe(labels, result.seconds));
                }
            };
        },
        checkoutCreated: () => update(() => created.inc()),
        checkoutReplayed: () => update(() => replayed.inc()),
        checkoutConflict(code) {
            if (checkout_1.CHECKOUT_CONFLICT_CODES.includes(code)) {
                update(() => conflicts.inc({ code }));
            }
        },
        checkoutFailed(code) {
            if ([
                "DATABASE_UNAVAILABLE",
                "DATABASE_TIMEOUT",
                "UNEXPECTED_CHECKOUT_ERROR",
            ].includes(code)) {
                update(() => failures.inc({ code }));
            }
        },
        query(milliseconds) {
            if (Number.isFinite(milliseconds) && milliseconds >= 0) {
                update(() => queries.inc());
                update(() => queryDuration.observe(milliseconds / 1000));
            }
        },
        cacheRequest(cache, result) {
            if (exports.CACHE_NAMES.includes(cache) &&
                exports.CACHE_REQUEST_RESULTS.includes(result)) {
                update(() => cacheRequests.inc({ cache, result }));
            }
        },
        cacheOperation(operation, outcome, seconds) {
            if (exports.CACHE_OPERATIONS.includes(operation) &&
                exports.CACHE_OPERATION_OUTCOMES.includes(outcome) &&
                Number.isFinite(seconds) &&
                seconds >= 0) {
                update(() => cacheOperationDuration.observe({ operation, outcome }, seconds));
            }
        },
        cacheInvalidation(reason, outcome) {
            if (exports.CACHE_INVALIDATION_REASONS.includes(reason) &&
                exports.CACHE_OPERATION_OUTCOMES.includes(outcome)) {
                update(() => cacheInvalidations.inc({ reason, outcome }));
            }
        },
        providerAttempt(provider, result) {
            if (exports.PROVIDER_NAMES.includes(provider) &&
                exports.PROVIDER_ATTEMPT_RESULTS.includes(result)) {
                update(() => providerAttempts.inc({ provider, result }));
            }
        },
        providerRetry(provider) {
            if (exports.PROVIDER_NAMES.includes(provider)) {
                update(() => providerRetries.inc({ provider }));
            }
        },
        providerCircuitRejected(provider) {
            if (exports.PROVIDER_NAMES.includes(provider)) {
                update(() => providerCircuitRejections.inc({ provider }));
            }
        },
        providerCircuitState(provider, state) {
            const value = exports.PROVIDER_CIRCUIT_STATES.indexOf(state);
            if (exports.PROVIDER_NAMES.includes(provider) && value >= 0) {
                update(() => providerCircuitState.set({ provider }, value));
            }
        },
        reconciliationRecord(kind, result) {
            if (exports.PROVIDER_NAMES.includes(kind) &&
                exports.RECONCILIATION_RESULTS.includes(result)) {
                update(() => reconciliationRecords.inc({ kind, result }));
            }
        },
        rateLimit(route, outcome) {
            if (exports.RATE_LIMIT_ROUTES.includes(route) &&
                exports.RATE_LIMIT_OUTCOMES.includes(outcome)) {
                update(() => rateLimitDecisions.inc({ route, outcome }));
            }
        },
        reconciliationStale(kind) {
            if (exports.PROVIDER_NAMES.includes(kind)) {
                update(() => reconciliationStale.inc({ kind }));
            }
        },
        cacheSingleflightShared(cache) {
            if (exports.CACHE_NAMES.includes(cache)) {
                update(() => cacheSingleflightShared.inc({ cache }));
            }
        },
        databaseResult(snapshot, seconds) {
            update(() => { var _a; return connections.set((_a = snapshot === null || snapshot === void 0 ? void 0 : snapshot.connections) !== null && _a !== void 0 ? _a : Number.NaN); });
            update(() => { var _a; return activeSessions.set((_a = snapshot === null || snapshot === void 0 ? void 0 : snapshot.active) !== null && _a !== void 0 ? _a : Number.NaN); });
            update(() => databaseUp.set(snapshot ? 1 : 0));
            update(() => collectionDuration.observe({ outcome: snapshot ? "success" : "failure" }, seconds));
            if (snapshot) {
                update(() => databaseLastSuccess.set(Date.now() / 1000));
            }
            else {
                update(() => collectionErrors.inc());
            }
        },
    };
}
exports.metrics = createMetrics(process.env.METRICS_ENABLED === "true");
function isMetricsScrape(method, path) {
    return ((method === "GET" || method === "HEAD") && /^\/metrics\/?$/i.test(path));
}
function metricsHandler(measurements = exports.metrics, remote = remoteMetricsAccess()) {
    return (req, res) => __awaiter(this, void 0, void 0, function* () {
        var _a, _b;
        res.setHeader("Cache-Control", "no-store");
        if (!measurements.enabled) {
            res.sendStatus(404);
            return;
        }
        const address = (_a = req.socket.remoteAddress) !== null && _a !== void 0 ? _a : "";
        const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
        const supplied = (_b = req.header("Authorization")) !== null && _b !== void 0 ? _b : "";
        const expected = remote.token ? `Bearer ${remote.token}` : "";
        const authorized = expected.length > 0 &&
            Buffer.byteLength(supplied) === Buffer.byteLength(expected) &&
            (0, node_crypto_1.timingSafeEqual)(Buffer.from(supplied), Buffer.from(expected));
        if (!local &&
            !(remote.addresses.includes(address.replace(/^::ffff:/, "")) && authorized)) {
            res.sendStatus(403);
            return;
        }
        try {
            const body = yield measurements.registry.metrics();
            res.type(measurements.registry.contentType).send(body);
        }
        catch (_c) {
            res.sendStatus(503);
        }
    });
}
function remoteMetricsAccess() {
    var _a, _b;
    const addresses = ((_a = process.env.METRICS_REMOTE_ADDRESSES) !== null && _a !== void 0 ? _a : "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
    try {
        const token = (0, node_fs_1.readFileSync)((_b = process.env.METRICS_REMOTE_TOKEN_FILE) !== null && _b !== void 0 ? _b : "", "utf8").trim();
        return {
            addresses,
            token: /^[a-f0-9]{64}$/.test(token) ? token : undefined,
        };
    }
    catch (_c) {
        return { addresses: [] };
    }
}
