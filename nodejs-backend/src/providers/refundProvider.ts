import { createHash } from "crypto";
import type { Currency } from "@prisma/client";
import {
  DEFAULT_SIMULATED_HANG_MS,
  DEFAULT_SIMULATED_LATENCY_MS,
  ProcessingLedger,
  realWait,
  ScenarioSequence,
} from "./simulatedScenarios";
import type {
  RefundProviderScenario,
  ScenarioPlan,
  SimulatedProviderCall,
  SimulatedProviderTiming,
  SimulatedWait,
} from "./simulatedScenarios";

export class RefundProviderDeclinedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "RefundProviderDeclinedError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export class RefundProviderDefinitiveError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "RefundProviderDefinitiveError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export class RefundProviderUnknownResultError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "RefundProviderUnknownResultError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

/** The provider refused before processing the request, so repeating it is safe. */
export class RefundProviderUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "RefundProviderUnavailableError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

/** The circuit breaker rejected the call without reaching the provider. */
export class RefundProviderCircuitOpenError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Refund provider circuit is open");
    this.name = "RefundProviderCircuitOpenError";
    this.retryAfterMs = retryAfterMs;
  }
}

export type RefundProviderInput = {
  /**
   * Idempotency key. Every adapter must send it to the provider as the
   * idempotency key of the refund, so a repeat with the same value never
   * refunds twice.
   */
  refundId: string;
  paymentAttemptId: string;
  paymentProviderReference: string;
  amountInCents: number;
  currency: Currency;
};

export type RefundProviderResult = {
  provider: string;
  providerReference: string;
};

/**
 * Port to the refund provider.
 *
 * Idempotency contract, required from every adapter:
 * - `refundId` is the provider-side idempotency key. A call repeated with the
 *   same value must return the original result and never create a second
 *   refund, whether the first call succeeded, failed or lost its answer.
 * - The provider must keep that key for longer than RECONCILE_STALE_AFTER_MS
 *   (12 h by default, at most 23 h). Reconciliation repeats calls only within
 *   that window and sends older records to manual review.
 *
 * A provider that cannot meet this contract must not be plugged in as is:
 * reconciliation would risk a double refund.
 */
export interface RefundProvider {
  createRefund(input: RefundProviderInput): Promise<RefundProviderResult>;
}

export type DevRefundProviderOptions = SimulatedProviderTiming & {
  scenario?: ScenarioPlan<RefundProviderScenario>;
};

export class DevRefundProvider implements RefundProvider {
  private readonly sequence: ScenarioSequence<RefundProviderScenario>;
  private readonly latencyMs: number;
  private readonly hangMs: number;
  private readonly wait: SimulatedWait;
  readonly ledger: ProcessingLedger;

  constructor(options: DevRefundProviderOptions = {}) {
    this.sequence = new ScenarioSequence(options.scenario ?? "success", {
      recordCalls: options.recordCalls,
    });
    this.latencyMs = options.latencyMs ?? DEFAULT_SIMULATED_LATENCY_MS;
    this.hangMs = options.hangMs ?? DEFAULT_SIMULATED_HANG_MS;
    this.wait = options.wait ?? realWait;
    this.ledger = options.ledger ?? new ProcessingLedger();
  }

  /** Effective processings recorded for one refundId: 0 or 1. */
  processedCount(refundId: string): number {
    return this.ledger.processedCount(refundId);
  }

  get callCount(): number {
    return this.sequence.callCount;
  }

  get calls(): SimulatedProviderCall<RefundProviderScenario>[] {
    return this.sequence.calls;
  }

  async createRefund(
    input: RefundProviderInput,
  ): Promise<RefundProviderResult> {
    const scenario = this.sequence.next();

    switch (scenario) {
      case "decline":
        throw new RefundProviderDeclinedError(
          "Refund was declined by the development provider",
        );
      case "definitive_failure":
        throw new RefundProviderDefinitiveError(
          "Refund failed definitively in the development provider",
        );
      case "unknown":
        throw new RefundProviderUnknownResultError(
          "Refund provider result is unknown",
        );
      case "unavailable":
        throw new RefundProviderUnavailableError(
          "Refund provider is unavailable and did not process the request",
        );
      case "hang":
        await this.wait(this.hangMs);
        throw new RefundProviderUnknownResultError(
          "Refund provider did not respond",
        );
      case "unknown_after_processing":
        this.process(input);
        throw new RefundProviderUnknownResultError(
          "Refund provider processed the request but the answer was lost",
        );
      case "slow":
        await this.wait(this.latencyMs);
        break;
      case "success":
        break;
    }

    return {
      provider: "DEV_SIMULATOR",
      providerReference: this.process(input),
    };
  }

  /** Idempotent by refundId: a repeat returns the same reference. */
  private process(input: RefundProviderInput): string {
    return this.ledger.process(input.refundId, () => {
      const digest = createHash("sha256")
        .update(input.refundId)
        .digest("hex")
        .slice(0, 24);

      return `dev_refund_${digest}`;
    });
  }
}
