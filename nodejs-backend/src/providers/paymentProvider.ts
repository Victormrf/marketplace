import { createHash } from "crypto";
import type { PaymentMethod } from "@prisma/client";
import {
  DEFAULT_SIMULATED_HANG_MS,
  DEFAULT_SIMULATED_LATENCY_MS,
  ProcessingLedger,
  realWait,
  ScenarioSequence,
} from "./simulatedScenarios";
import type {
  PaymentProviderScenario,
  ScenarioPlan,
  SimulatedProviderCall,
  SimulatedProviderTiming,
  SimulatedWait,
} from "./simulatedScenarios";

export class PaymentProviderDefinitiveError extends Error {
  readonly failureCode: string;

  constructor(
    message: string,
    failureCode = "PROVIDER_DECLINED",
    cause?: unknown,
  ) {
    super(message);
    this.name = "PaymentProviderDefinitiveError";
    this.failureCode = failureCode;
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

export class PaymentProviderUnknownResultError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "PaymentProviderUnknownResultError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

/** The provider refused before processing the request, so repeating it is safe. */
export class PaymentProviderUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "PaymentProviderUnavailableError";
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

/** The circuit breaker rejected the call without reaching the provider. */
export class PaymentProviderCircuitOpenError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Payment provider circuit is open");
    this.name = "PaymentProviderCircuitOpenError";
    this.retryAfterMs = retryAfterMs;
  }
}

export type PaymentProviderAttemptInput = {
  /**
   * Idempotency key. Every adapter must send it to the provider as the
   * idempotency key of the charge, so a repeat with the same value never
   * charges twice.
   */
  paymentAttemptId: string;
  orderId: string;
  method: PaymentMethod;
  amountInCents: number;
};

/**
 * What the provider answered about the money:
 * - `captured`: the charge is complete, so the order can be confirmed now.
 * - `pending`: the charge was only accepted. A real gateway that confirms
 *   asynchronously, such as by webhook, must answer `pending`; the capture is
 *   then applied later, when that confirmation arrives.
 */
export type PaymentProviderCaptureStatus = "captured" | "pending";

export type PaymentProviderAttemptResult = {
  provider: string;
  providerReference: string;
  captureStatus: PaymentProviderCaptureStatus;
};

/**
 * Port to the payment provider.
 *
 * Idempotency contract, required from every adapter:
 * - `paymentAttemptId` is the provider-side idempotency key. A call repeated
 *   with the same value must return the original result and never create a
 *   second charge, whether the first call succeeded, failed or lost its answer.
 * - The provider must keep that key for longer than RECONCILE_STALE_AFTER_MS
 *   (12 h by default, at most 23 h). Reconciliation repeats calls only within
 *   that window and sends older records to manual review.
 *
 * A provider that cannot meet this contract must not be plugged in as is:
 * reconciliation would risk a double charge.
 */
export interface PaymentProvider {
  createAttempt(
    input: PaymentProviderAttemptInput,
  ): Promise<PaymentProviderAttemptResult>;
}

export type DevPaymentProviderOptions = SimulatedProviderTiming & {
  scenario?: ScenarioPlan<PaymentProviderScenario>;
  /** What a processed attempt answers. Default: `pending`. */
  captureStatus?: PaymentProviderCaptureStatus;
};

export class DevPaymentProvider implements PaymentProvider {
  private readonly sequence: ScenarioSequence<PaymentProviderScenario>;
  private readonly latencyMs: number;
  private readonly hangMs: number;
  private readonly wait: SimulatedWait;
  private readonly captureStatus: PaymentProviderCaptureStatus;
  readonly ledger: ProcessingLedger;

  constructor(options: DevPaymentProviderOptions = {}) {
    this.sequence = new ScenarioSequence(options.scenario ?? "success", {
      recordCalls: options.recordCalls,
    });
    this.latencyMs = options.latencyMs ?? DEFAULT_SIMULATED_LATENCY_MS;
    this.hangMs = options.hangMs ?? DEFAULT_SIMULATED_HANG_MS;
    this.wait = options.wait ?? realWait;
    this.captureStatus = options.captureStatus ?? "pending";
    this.ledger = options.ledger ?? new ProcessingLedger();
  }

  /** Effective processings recorded for one paymentAttemptId: 0 or 1. */
  processedCount(paymentAttemptId: string): number {
    return this.ledger.processedCount(paymentAttemptId);
  }

  get callCount(): number {
    return this.sequence.callCount;
  }

  get calls(): SimulatedProviderCall<PaymentProviderScenario>[] {
    return this.sequence.calls;
  }

  async createAttempt(
    input: PaymentProviderAttemptInput,
  ): Promise<PaymentProviderAttemptResult> {
    const scenario = this.sequence.next();

    switch (scenario) {
      case "decline":
        throw new PaymentProviderDefinitiveError(
          "Payment was declined by the development provider",
        );
      case "unknown":
        throw new PaymentProviderUnknownResultError(
          "Payment provider result is unknown",
        );
      case "unavailable":
        throw new PaymentProviderUnavailableError(
          "Payment provider is unavailable and did not process the request",
        );
      case "hang":
        await this.wait(this.hangMs);
        throw new PaymentProviderUnknownResultError(
          "Payment provider did not respond",
        );
      case "unknown_after_processing":
        this.process(input);
        throw new PaymentProviderUnknownResultError(
          "Payment provider processed the request but the answer was lost",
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
      captureStatus: this.captureStatus,
    };
  }

  /** Idempotent by paymentAttemptId: a repeat returns the same reference. */
  private process(input: PaymentProviderAttemptInput): string {
    return this.ledger.process(input.paymentAttemptId, () => {
      const digest = createHash("sha256")
        .update(input.paymentAttemptId)
        .digest("hex")
        .slice(0, 24);

      return `dev_${digest}`;
    });
  }
}
