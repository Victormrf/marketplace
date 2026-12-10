import { createHash } from "crypto";
import type { Currency } from "@prisma/client";
import {
  DEFAULT_SIMULATED_HANG_MS,
  DEFAULT_SIMULATED_LATENCY_MS,
  providerScenarioConfig,
  realWait,
  ScenarioSequence,
} from "./simulatedScenarios";
import type {
  ProviderScenarioConfig,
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

export type RefundProviderInput = {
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

  constructor(options: DevRefundProviderOptions = {}) {
    this.sequence = new ScenarioSequence(options.scenario ?? "success");
    this.latencyMs = options.latencyMs ?? DEFAULT_SIMULATED_LATENCY_MS;
    this.hangMs = options.hangMs ?? DEFAULT_SIMULATED_HANG_MS;
    this.wait = options.wait ?? realWait;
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
      case "slow":
        await this.wait(this.latencyMs);
        break;
      case "success":
        break;
    }

    const digest = createHash("sha256")
      .update(input.refundId)
      .digest("hex")
      .slice(0, 24);

    return {
      provider: "DEV_SIMULATOR",
      providerReference: `dev_refund_${digest}`,
    };
  }
}

export function createRefundProvider(
  config: ProviderScenarioConfig = providerScenarioConfig(),
  wait: SimulatedWait = realWait,
): DevRefundProvider {
  return new DevRefundProvider({
    scenario: config.refund,
    latencyMs: config.latencyMs,
    hangMs: config.hangMs,
    wait,
  });
}

/** Built once at module load from the environment; services use it by default. */
export const refundProvider: RefundProvider = createRefundProvider();
