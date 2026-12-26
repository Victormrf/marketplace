import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from "prom-client";
import type { RequestHandler } from "express";
import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { CHECKOUT_CONFLICT_CODES } from "../types/checkout";
import type {
  CheckoutConflictCode,
  CheckoutFailureCode,
} from "../types/checkout";

type HttpResult = {
  method: string;
  route: string;
  status: number | null;
  seconds: number;
  outcome: "finished" | "connection_closed";
};

export const CACHE_NAMES = ["product_detail"] as const;
export const CACHE_REQUEST_RESULTS = ["hit", "miss", "error", "bypass"] as const;
export const CACHE_OPERATIONS = ["get", "set", "del"] as const;
export const CACHE_OPERATION_OUTCOMES = ["success", "error", "timeout"] as const;
export const CACHE_INVALIDATION_REASONS = ["product", "review"] as const;

export type CacheName = (typeof CACHE_NAMES)[number];
export type CacheRequestResult = (typeof CACHE_REQUEST_RESULTS)[number];
export type CacheOperation = (typeof CACHE_OPERATIONS)[number];
export type CacheOperationOutcome = (typeof CACHE_OPERATION_OUTCOMES)[number];
export type CacheInvalidationReason =
  (typeof CACHE_INVALIDATION_REASONS)[number];

export const PROVIDER_NAMES = ["payment", "refund"] as const;
export const PROVIDER_ATTEMPT_RESULTS = [
  "success",
  "decline",
  "definitive_failure",
  "unknown",
  "timeout",
  "unavailable",
  "error",
] as const;
export const PROVIDER_CIRCUIT_STATES = ["closed", "half_open", "open"] as const;

export const RECONCILIATION_RESULTS = [
  "reconciled",
  "declined",
  "still_pending",
  "skipped",
  "error",
  "stale_manual_review",
] as const;

export const RATE_LIMIT_ROUTES = [
  "login",
  "register",
  "checkout",
  "payment_attempt",
] as const;
export const RATE_LIMIT_OUTCOMES = ["allowed", "blocked", "error"] as const;

export type RateLimitRoute = (typeof RATE_LIMIT_ROUTES)[number];
export type RateLimitOutcome = (typeof RATE_LIMIT_OUTCOMES)[number];

export type ProviderName = (typeof PROVIDER_NAMES)[number];
export type ReconciliationResult = (typeof RECONCILIATION_RESULTS)[number];
export type ProviderAttemptResult = (typeof PROVIDER_ATTEMPT_RESULTS)[number];
export type ProviderCircuitState = (typeof PROVIDER_CIRCUIT_STATES)[number];

// Instrumentation is best effort and never changes a business response.
function safely(operation: () => void): boolean {
  try {
    operation();
    return true;
  } catch {
    return false;
  }
}

export function createMetrics(enabled = false, processMetrics = true) {
  const registry = new Registry();
  const registers = enabled ? [registry] : [];
  const completed = new Counter({
    name: "marketplace_http_requests_total",
    help: "Completed HTTP responses, including 4xx and 5xx; excludes scrapes and aborted responses.",
    labelNames: ["method", "route", "status"] as const,
    registers,
  });
  const duration = new Histogram({
    name: "marketplace_http_request_duration_seconds",
    help: "HTTP duration through response finish; excludes aborted responses.",
    labelNames: ["method", "route", "status"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers,
  });
  const inFlight = new Gauge({
    name: "marketplace_http_requests_in_flight",
    help: "Application requests not yet finished or closed.",
    registers,
  });
  const closed = new Counter({
    name: "marketplace_http_connections_closed_total",
    help: "Requests closed before response finish; not completed HTTP responses.",
    labelNames: ["method", "route"] as const,
    registers,
  });
  const created = new Counter({
    name: "marketplace_checkout_created_total",
    help: "Checkout creations after transaction success; not replays.",
    registers,
  });
  const replayed = new Counter({
    name: "marketplace_checkout_replayed_total",
    help: "Successful idempotent checkout replays, not new purchases.",
    registers,
  });
  const conflicts = new Counter({
    name: "marketplace_checkout_conflicts_total",
    help: "Checkout business conflicts by safe code.",
    labelNames: ["code"] as const,
    registers,
  });
  const failures = new Counter({
    name: "marketplace_checkout_failures_total",
    help: "Unexpected checkout failures by safe classification.",
    labelNames: ["code"] as const,
    registers,
  });
  const queries = new Counter({
    name: "marketplace_prisma_queries_total",
    help: "Query events emitted by this Prisma client, including transaction control and monitoring SQL when emitted.",
    registers,
  });
  const queryDuration = new Histogram({
    name: "marketplace_prisma_query_duration_seconds",
    help: "Prisma query event duration, not request or transaction duration.",
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers,
  });
  const connections = new Gauge({
    name: "marketplace_postgres_connections",
    help: "Client sessions in the current database, including the monitoring connection; NaN when unavailable.",
    registers,
  });
  const activeSessions = new Gauge({
    name: "marketplace_postgres_active_sessions",
    help: "Active sessions visible to the database role, excluding the monitoring query; NaN when unavailable.",
    registers,
  });
  const databaseUp = new Gauge({
    name: "marketplace_postgres_collection_up",
    help: "1 if the last database collection succeeded, otherwise 0.",
    registers,
  });
  const databaseLastSuccess = new Gauge({
    name: "marketplace_postgres_last_success_timestamp_seconds",
    help: "Unix timestamp of last successful collection; 0 before first success.",
    registers,
  });
  const collectionErrors = new Counter({
    name: "marketplace_postgres_collection_errors_total",
    help: "Failed database collection attempts, without error text or SQL labels.",
    registers,
  });
  const collectionDuration = new Histogram({
    name: "marketplace_postgres_collection_duration_seconds",
    help: "Collector wall duration including connection acquisition and read-only transaction setup.",
    labelNames: ["outcome"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers,
  });

  const cacheRequests = new Counter({
    name: "marketplace_cache_requests_total",
    help: "Cache lookups by result; bypass means the key was not eligible for caching.",
    labelNames: ["cache", "result"] as const,
    registers,
  });
  const cacheOperationDuration = new Histogram({
    name: "marketplace_cache_operation_duration_seconds",
    help: "Duration of individual cache commands, including timeouts and failures.",
    labelNames: ["operation", "outcome"] as const,
    buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25],
    registers,
  });
  const cacheInvalidations = new Counter({
    name: "marketplace_cache_invalidations_total",
    help: "Cache invalidations after committed writes, by reason and outcome.",
    labelNames: ["reason", "outcome"] as const,
    registers,
  });
  const providerAttempts = new Counter({
    name: "marketplace_provider_attempts_total",
    help: "Individual calls to an external provider by result; a timeout is counted apart from an unknown result.",
    labelNames: ["provider", "result"] as const,
    registers,
  });
  const providerRetries = new Counter({
    name: "marketplace_provider_retries_total",
    help: "Repeated provider calls after an unavailable answer; first attempts are not counted.",
    labelNames: ["provider"] as const,
    registers,
  });
  const providerCircuitRejections = new Counter({
    name: "marketplace_provider_circuit_rejections_total",
    help: "Provider calls rejected by an open circuit without reaching the provider.",
    labelNames: ["provider"] as const,
    registers,
  });
  const providerCircuitState = new Gauge({
    name: "marketplace_provider_circuit_state",
    help: "Circuit breaker state in this process: 0 closed, 1 half-open, 2 open.",
    labelNames: ["provider"] as const,
    registers,
  });
  const reconciliationRecords = new Counter({
    name: "marketplace_reconciliation_records_total",
    help: "Ambiguous payment attempts and refunds handled by reconciliation, by kind and result; dry runs are not counted.",
    labelNames: ["kind", "result"] as const,
    registers,
  });
  const reconciliationStale = new Counter({
    name: "marketplace_reconciliation_stale_records_total",
    help: "Records found pending longer than the stale threshold, once per reconciliation run that saw them.",
    labelNames: ["kind"] as const,
    registers,
  });
  const rateLimitDecisions = new Counter({
    name: "marketplace_rate_limit_requests_total",
    help: "Rate limit decisions by route: allowed, blocked (429) or error (Redis failed and the request passed).",
    labelNames: ["route", "outcome"] as const,
    registers,
  });
  const cacheSingleflightShared = new Counter({
    name: "marketplace_cache_singleflight_shared_total",
    help: "Cache misses that reused an in-flight database load in this process.",
    labelNames: ["cache"] as const,
    registers,
  });

  if (enabled) {
    connections.set(Number.NaN);
    activeSessions.set(Number.NaN);
    if (processMetrics) {
      collectDefaultMetrics({ register: registry, prefix: "marketplace_" });
    }
  }

  const update = (operation: () => void) => {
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
      return (result: HttpResult) => {
        if (ended || !enabled) {
          return;
        }
        ended = true;
        if (counted) {
          safely(() => inFlight.dec());
        }
        if (result.outcome === "connection_closed") {
          update(() =>
            closed.inc({ method: result.method, route: result.route }),
          );
        } else {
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
    checkoutConflict(code: CheckoutConflictCode) {
      if (CHECKOUT_CONFLICT_CODES.includes(code)) {
        update(() => conflicts.inc({ code }));
      }
    },
    checkoutFailed(code: CheckoutFailureCode) {
      if (
        [
          "DATABASE_UNAVAILABLE",
          "DATABASE_TIMEOUT",
          "UNEXPECTED_CHECKOUT_ERROR",
        ].includes(code)
      ) {
        update(() => failures.inc({ code }));
      }
    },
    query(milliseconds: number) {
      if (Number.isFinite(milliseconds) && milliseconds >= 0) {
        update(() => queries.inc());
        update(() => queryDuration.observe(milliseconds / 1000));
      }
    },
    cacheRequest(cache: CacheName, result: CacheRequestResult) {
      if (
        CACHE_NAMES.includes(cache) &&
        CACHE_REQUEST_RESULTS.includes(result)
      ) {
        update(() => cacheRequests.inc({ cache, result }));
      }
    },
    cacheOperation(
      operation: CacheOperation,
      outcome: CacheOperationOutcome,
      seconds: number,
    ) {
      if (
        CACHE_OPERATIONS.includes(operation) &&
        CACHE_OPERATION_OUTCOMES.includes(outcome) &&
        Number.isFinite(seconds) &&
        seconds >= 0
      ) {
        update(() =>
          cacheOperationDuration.observe({ operation, outcome }, seconds),
        );
      }
    },
    cacheInvalidation(
      reason: CacheInvalidationReason,
      outcome: CacheOperationOutcome,
    ) {
      if (
        CACHE_INVALIDATION_REASONS.includes(reason) &&
        CACHE_OPERATION_OUTCOMES.includes(outcome)
      ) {
        update(() => cacheInvalidations.inc({ reason, outcome }));
      }
    },
    providerAttempt(provider: ProviderName, result: ProviderAttemptResult) {
      if (
        PROVIDER_NAMES.includes(provider) &&
        PROVIDER_ATTEMPT_RESULTS.includes(result)
      ) {
        update(() => providerAttempts.inc({ provider, result }));
      }
    },
    providerRetry(provider: ProviderName) {
      if (PROVIDER_NAMES.includes(provider)) {
        update(() => providerRetries.inc({ provider }));
      }
    },
    providerCircuitRejected(provider: ProviderName) {
      if (PROVIDER_NAMES.includes(provider)) {
        update(() => providerCircuitRejections.inc({ provider }));
      }
    },
    providerCircuitState(
      provider: ProviderName,
      state: ProviderCircuitState,
    ) {
      const value = PROVIDER_CIRCUIT_STATES.indexOf(state);

      if (PROVIDER_NAMES.includes(provider) && value >= 0) {
        update(() => providerCircuitState.set({ provider }, value));
      }
    },
    reconciliationRecord(kind: ProviderName, result: ReconciliationResult) {
      if (
        PROVIDER_NAMES.includes(kind) &&
        RECONCILIATION_RESULTS.includes(result)
      ) {
        update(() => reconciliationRecords.inc({ kind, result }));
      }
    },
    rateLimit(route: RateLimitRoute, outcome: RateLimitOutcome) {
      if (
        RATE_LIMIT_ROUTES.includes(route) &&
        RATE_LIMIT_OUTCOMES.includes(outcome)
      ) {
        update(() => rateLimitDecisions.inc({ route, outcome }));
      }
    },
    reconciliationStale(kind: ProviderName) {
      if (PROVIDER_NAMES.includes(kind)) {
        update(() => reconciliationStale.inc({ kind }));
      }
    },
    cacheSingleflightShared(cache: CacheName) {
      if (CACHE_NAMES.includes(cache)) {
        update(() => cacheSingleflightShared.inc({ cache }));
      }
    },
    databaseResult(
      snapshot: { connections: number; active: number } | null,
      seconds: number,
    ) {
      update(() => connections.set(snapshot?.connections ?? Number.NaN));
      update(() => activeSessions.set(snapshot?.active ?? Number.NaN));
      update(() => databaseUp.set(snapshot ? 1 : 0));
      update(() =>
        collectionDuration.observe(
          { outcome: snapshot ? "success" : "failure" },
          seconds,
        ),
      );
      if (snapshot) {
        update(() => databaseLastSuccess.set(Date.now() / 1000));
      } else {
        update(() => collectionErrors.inc());
      }
    },
  };
}

export type Metrics = ReturnType<typeof createMetrics>;
export const metrics = createMetrics(process.env.METRICS_ENABLED === "true");

export function isMetricsScrape(method: string, path: string): boolean {
  return (
    (method === "GET" || method === "HEAD") && /^\/metrics\/?$/i.test(path)
  );
}

export function metricsHandler(
  measurements: Metrics = metrics,
  remote: { addresses: string[]; token?: string } = remoteMetricsAccess(),
): RequestHandler {
  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!measurements.enabled) {
      res.sendStatus(404);
      return;
    }
    const address = req.socket.remoteAddress ?? "";
    const local = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(address);
    const supplied = req.header("Authorization") ?? "";
    const expected = remote.token ? `Bearer ${remote.token}` : "";
    const authorized =
      expected.length > 0 &&
      Buffer.byteLength(supplied) === Buffer.byteLength(expected) &&
      timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
    if (
      !local &&
      !(
        remote.addresses.includes(address.replace(/^::ffff:/, "")) && authorized
      )
    ) {
      res.sendStatus(403);
      return;
    }
    try {
      const body = await measurements.registry.metrics();
      res.type(measurements.registry.contentType).send(body);
    } catch {
      res.sendStatus(503);
    }
  };
}

function remoteMetricsAccess(): { addresses: string[]; token?: string } {
  const addresses = (process.env.METRICS_REMOTE_ADDRESSES ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  try {
    const token = readFileSync(
      process.env.METRICS_REMOTE_TOKEN_FILE ?? "",
      "utf8",
    ).trim();
    return {
      addresses,
      token: /^[a-f0-9]{64}$/.test(token) ? token : undefined,
    };
  } catch {
    return { addresses: [] };
  }
}
