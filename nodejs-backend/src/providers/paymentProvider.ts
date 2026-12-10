import { createHash } from "crypto";
import type { PaymentMethod } from "@prisma/client";
import {
  DEFAULT_SIMULATED_HANG_MS,
  DEFAULT_SIMULATED_LATENCY_MS,
  providerScenarioConfig,
  realWait,
  ScenarioSequence,
} from "./simulatedScenarios";
import type {
  PaymentProviderScenario,
  ProviderScenarioConfig,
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

export type PaymentProviderAttemptInput = {
  paymentAttemptId: string;
  orderId: string;
  method: PaymentMethod;
  amountInCents: number;
};

export type PaymentProviderAttemptResult = {
  provider: string;
  providerReference: string;
};

export interface PaymentProvider {
  createAttempt(
    input: PaymentProviderAttemptInput,
  ): Promise<PaymentProviderAttemptResult>;
}

export type DevPaymentProviderOptions = SimulatedProviderTiming & {
  scenario?: ScenarioPlan<PaymentProviderScenario>;
};

export class DevPaymentProvider implements PaymentProvider {
  private readonly sequence: ScenarioSequence<PaymentProviderScenario>;
  private readonly latencyMs: number;
  private readonly hangMs: number;
  private readonly wait: SimulatedWait;

  constructor(options: DevPaymentProviderOptions = {}) {
    this.sequence = new ScenarioSequence(options.scenario ?? "success");
    this.latencyMs = options.latencyMs ?? DEFAULT_SIMULATED_LATENCY_MS;
    this.hangMs = options.hangMs ?? DEFAULT_SIMULATED_HANG_MS;
    this.wait = options.wait ?? realWait;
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
      case "slow":
        await this.wait(this.latencyMs);
        break;
      case "success":
        break;
    }

    const digest = createHash("sha256")
      .update(input.paymentAttemptId)
      .digest("hex")
      .slice(0, 24);

    return { provider: "DEV_SIMULATOR", providerReference: `dev_${digest}` };
  }
}

export function createPaymentProvider(
  config: ProviderScenarioConfig = providerScenarioConfig(),
  wait: SimulatedWait = realWait,
): DevPaymentProvider {
  return new DevPaymentProvider({
    scenario: config.payment,
    latencyMs: config.latencyMs,
    hangMs: config.hangMs,
    wait,
  });
}

/** Built once at module load from the environment; services use it by default. */
export const paymentProvider: PaymentProvider = createPaymentProvider();
