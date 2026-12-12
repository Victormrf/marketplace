import type { CircuitState } from "../resilience/circuitBreaker";
import {
  PaymentProviderCircuitOpenError,
  PaymentProviderDefinitiveError,
  PaymentProviderUnavailableError,
  PaymentProviderUnknownResultError,
} from "./paymentProvider";
import type {
  PaymentProvider,
  PaymentProviderAttemptInput,
  PaymentProviderAttemptResult,
} from "./paymentProvider";
import type { ProviderResilienceConfig } from "./providerResilienceConfig";
import { ProviderResilienceRuntime } from "./providerResilienceRuntime";
import type { ResilientProviderDependencies } from "./providerResilienceRuntime";

/**
 * Payment port decorator: circuit breaker, retry only for an unavailable
 * provider, and a timeout per attempt that becomes an unknown result.
 * Declines are valid provider answers: never repeated, never counted.
 */
export class ResilientPaymentProvider implements PaymentProvider {
  private readonly runtime: ProviderResilienceRuntime;

  constructor(
    readonly inner: PaymentProvider,
    config: ProviderResilienceConfig,
    dependencies: ResilientProviderDependencies = {},
  ) {
    this.runtime = new ProviderResilienceRuntime(
      "payment",
      config,
      {
        isRetryable: (error) =>
          error instanceof PaymentProviderUnavailableError,
        countsForBreaker: (error) =>
          error instanceof PaymentProviderUnavailableError ||
          error instanceof PaymentProviderUnknownResultError,
        classify: (error) => {
          if (error instanceof PaymentProviderDefinitiveError) {
            return "decline";
          }
          if (error instanceof PaymentProviderUnknownResultError) {
            return "unknown";
          }
          if (error instanceof PaymentProviderUnavailableError) {
            return "unavailable";
          }
          return "error";
        },
        timeoutError: (timeoutMs) =>
          new PaymentProviderUnknownResultError(
            `Payment provider did not respond within ${timeoutMs} ms`,
          ),
        circuitOpenError: (retryAfterMs) =>
          new PaymentProviderCircuitOpenError(retryAfterMs),
      },
      dependencies,
    );
  }

  get circuitState(): CircuitState {
    return this.runtime.breaker.state;
  }

  createAttempt(
    input: PaymentProviderAttemptInput,
  ): Promise<PaymentProviderAttemptResult> {
    return this.runtime.call(() => this.inner.createAttempt(input));
  }
}
