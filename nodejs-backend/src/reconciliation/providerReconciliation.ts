import { metrics as defaultMetrics } from "../observability/metrics";
import type {
  ProviderName,
  ReconciliationResult,
} from "../observability/metrics";
import {
  PaymentProviderCircuitOpenError,
  PaymentProviderDefinitiveError,
  PaymentProviderUnavailableError,
  PaymentProviderUnknownResultError,
} from "../providers/paymentProvider";
import {
  RefundProviderCircuitOpenError,
  RefundProviderDeclinedError,
  RefundProviderDefinitiveError,
  RefundProviderUnavailableError,
  RefundProviderUnknownResultError,
} from "../providers/refundProvider";
import type {
  ReconciliationCandidate,
  ReconciliationCursor,
} from "../types/reconciliation";
import { ConflictError, ObjectNotFoundError } from "../utils/customErrors";
import { logger as defaultLogger } from "../utils/logger";
import type { Logger } from "../utils/logger";
import type { ReconciliationConfig } from "./reconciliationConfig";

export type ReconciliationKind = ProviderName;
export type { ReconciliationResult };

export const RECONCILIATION_KINDS: readonly ReconciliationKind[] = [
  "payment",
  "refund",
];

export type ReconcilableSource = {
  findReconcilable(
    createdBefore: Date,
    after: ReconciliationCursor | null,
    take: number,
  ): Promise<ReconciliationCandidate[]>;
};

/** Current state of one record, read again just before it is processed. */
export type ReconcilableState = {
  status: string;
  providerReference: string | null;
  /** Last change; a record changed within the grace period may be in use. */
  updatedAt: Date;
};

/** What the runner needs from each kind: discovery, a fresh read and the provisioning call. */
export type ReconciliationTarget = {
  source: ReconcilableSource;
  /** The status a record must still have to be reconciled. */
  pendingStatus: string;
  /** Payments are pending only while the reference is missing. */
  requiresMissingReference: boolean;
  read(id: string): Promise<ReconcilableState | null>;
  provision(id: string): Promise<unknown>;
  /**
   * An earlier status the provider was never called in. Its own call makes
   * a conditional move to `pendingStatus` and then provisions; refunds use
   * it for REQUESTED.
   */
  resume?: {
    status: string;
    call(id: string): Promise<unknown>;
  };
  /** Status that confirms a definitive answer was applied. */
  declinedStatuses: readonly string[];
  isDefinitive(error: unknown): boolean;
  isStillPending(error: unknown): boolean;
};

export type ReconciliationMetrics = {
  reconciliationRecord(
    kind: ReconciliationKind,
    result: ReconciliationResult,
  ): void;
  reconciliationStale(kind: ReconciliationKind): void;
};

export type ReconciliationOptions = {
  kinds?: readonly ReconciliationKind[];
  dryRun?: boolean;
  config: ReconciliationConfig;
  targets: Record<ReconciliationKind, ReconciliationTarget>;
  now?: () => Date;
  metrics?: ReconciliationMetrics;
  logger?: Pick<Logger, "info" | "warn">;
};

/** Results a run can report; dry runs report `would_reconcile` instead of calling. */
export type ReconciliationOutcome = ReconciliationResult | "would_reconcile";

export type ReconciliationRecordOutcome = {
  kind: ReconciliationKind;
  id: string;
  result: ReconciliationOutcome;
  stale: boolean;
};

export type ReconciliationSummary = {
  dryRun: boolean;
  startedAt: string;
  durationMs: number;
  counts: Record<ReconciliationKind, Record<ReconciliationOutcome, number>>;
  stale: Record<ReconciliationKind, number>;
  records: ReconciliationRecordOutcome[];
};

/** Payment errors that leave the attempt for a later run (C2). */
export function isPaymentStillPending(error: unknown): boolean {
  return (
    error instanceof PaymentProviderUnknownResultError ||
    error instanceof PaymentProviderUnavailableError ||
    error instanceof PaymentProviderCircuitOpenError
  );
}

/** Refund errors that leave the refund for a later run (C2). */
export function isRefundStillPending(error: unknown): boolean {
  return (
    error instanceof RefundProviderUnknownResultError ||
    error instanceof RefundProviderUnavailableError ||
    error instanceof RefundProviderCircuitOpenError
  );
}

export function isPaymentDefinitive(error: unknown): boolean {
  return error instanceof PaymentProviderDefinitiveError;
}

export function isRefundDefinitive(error: unknown): boolean {
  return (
    error instanceof RefundProviderDeclinedError ||
    error instanceof RefundProviderDefinitiveError
  );
}

/**
 * Yields every candidate created before the cutoff, oldest first, one bounded
 * page at a time. Records resolved meanwhile simply drop out of later pages.
 */
export async function* discoverReconcilable(
  source: ReconcilableSource,
  createdBefore: Date,
  batchSize: number,
): AsyncGenerator<ReconciliationCandidate> {
  let cursor: ReconciliationCursor | null = null;

  while (true) {
    const page = await source.findReconcilable(
      createdBefore,
      cursor,
      batchSize,
    );

    for (const candidate of page) {
      yield candidate;
    }

    if (page.length < batchSize) {
      return;
    }

    const last = page[page.length - 1];

    cursor = { createdAt: last.createdAt, id: last.id };
  }
}

function isPending(
  state: ReconcilableState | null,
  target: ReconciliationTarget,
): state is ReconcilableState {
  if (state === null) {
    return false;
  }

  if (target.resume && state.status === target.resume.status) {
    return true;
  }

  return (
    state.status === target.pendingStatus &&
    (!target.requiresMissingReference || state.providerReference === null)
  );
}

/**
 * Repeats the provisioning call with the same identity (C1). Only a provider
 * answer changes state (C2); conditional writes in the repositories keep a
 * concurrent run or request from applying the outcome twice (C5). A record
 * in the target's resume status is first moved on by its own call.
 */
export async function reconcileRecord(
  id: string,
  target: ReconciliationTarget,
  changedBefore?: Date,
): Promise<ReconciliationResult> {
  const before = await target.read(id);

  if (!isPending(before, target)) {
    return "skipped";
  }

  // Discovery looks at creation. A record changed within the grace period,
  // such as a refund another run just moved out of REQUESTED, may be in the
  // middle of its own provider call, so it is left alone.
  if (changedBefore && before.updatedAt >= changedBefore) {
    return "skipped";
  }

  // Keep the value, not the object: the read may be a live reference.
  const statusBefore = before.status;
  const resuming = target.resume?.status === statusBefore;

  try {
    if (resuming && target.resume) {
      await target.resume.call(id);
    } else {
      await target.provision(id);
    }

    return "reconciled";
  } catch (error) {
    if (target.isStillPending(error)) {
      return "still_pending";
    }

    if (target.isDefinitive(error)) {
      const after = await target.read(id);

      return after && target.declinedStatuses.includes(after.status)
        ? "declined"
        : "skipped";
    }

    if (
      error instanceof ConflictError ||
      error instanceof ObjectNotFoundError
    ) {
      // Expected only when the record moved on concurrently: another run won
      // the move out of the resume status, or settled it meanwhile.
      const after = await target.read(id);
      const movedOn =
        !isPending(after, target) || after.status !== statusBefore;

      return movedOn ? "skipped" : "error";
    }

    return "error";
  }
}

function emptyCounts(): Record<ReconciliationOutcome, number> {
  return {
    reconciled: 0,
    declined: 0,
    still_pending: 0,
    skipped: 0,
    error: 0,
    stale_manual_review: 0,
    would_reconcile: 0,
  };
}

/**
 * One sequential pass over the selected kinds; a failing record never stops
 * the run. A record older than `staleAfterMs` is never sent to the provider:
 * its idempotency key may have expired there, so a repeat could charge or
 * refund again. It is reported as `stale_manual_review` and left as it is.
 */
export async function runProviderReconciliation(
  options: ReconciliationOptions,
): Promise<ReconciliationSummary> {
  const now = options.now ?? (() => new Date());
  const metrics = options.metrics ?? defaultMetrics;
  const log = options.logger ?? defaultLogger;
  const kinds = options.kinds ?? RECONCILIATION_KINDS;
  const dryRun = options.dryRun ?? false;
  const startedAt = now();
  const createdBefore = new Date(startedAt.getTime() - options.config.minAgeMs);
  const staleBefore = new Date(
    startedAt.getTime() - options.config.staleAfterMs,
  );
  const summary: ReconciliationSummary = {
    dryRun,
    startedAt: startedAt.toISOString(),
    durationMs: 0,
    counts: { payment: emptyCounts(), refund: emptyCounts() },
    stale: { payment: 0, refund: 0 },
    records: [],
  };

  log.info("reconciliation.run.started", { dryRun });

  for (const kind of kinds) {
    const target = options.targets[kind];

    for await (const candidate of discoverReconcilable(
      target.source,
      createdBefore,
      options.config.batchSize,
    )) {
      const stale = candidate.createdAt < staleBefore;

      if (stale) {
        summary.stale[kind] += 1;
        log.warn("reconciliation.record.stale", {
          provider: kind,
          recordId: candidate.id,
          durationMs: startedAt.getTime() - candidate.createdAt.getTime(),
          dryRun,
        });

        if (!dryRun) {
          metrics.reconciliationStale(kind);
        }
      }

      let result: ReconciliationOutcome;

      if (stale) {
        // No provider call, in a dry run or not (revised C4).
        result = "stale_manual_review";

        if (!dryRun) {
          metrics.reconciliationRecord(kind, result);
        }
      } else if (dryRun) {
        result = "would_reconcile";
      } else {
        try {
          result = await reconcileRecord(candidate.id, target, createdBefore);
        } catch {
          // A failed read must not stop the remaining records.
          result = "error";
        }

        metrics.reconciliationRecord(kind, result);
      }

      summary.counts[kind][result] += 1;
      summary.records.push({ kind, id: candidate.id, result, stale });
    }
  }

  summary.durationMs = now().getTime() - startedAt.getTime();
  log.info("reconciliation.run.completed", {
    dryRun,
    count: summary.records.length,
    durationMs: summary.durationMs,
  });

  return summary;
}
