import type { CircuitState } from "../resilience/circuitBreaker";
import type { ProviderResilienceConfig } from "./providerResilienceConfig";
import { ProviderResilienceRuntime } from "./providerResilienceRuntime";
import type { ResilientProviderDependencies } from "./providerResilienceRuntime";
import {
  RefundProviderCircuitOpenError,
  RefundProviderDeclinedError,
  RefundProviderDefinitiveError,
  RefundProviderUnavailableError,
  RefundProviderUnknownResultError,
} from "./refundProvider";
import type {
  RefundProvider,
  RefundProviderInput,
  RefundProviderResult,
} from "./refundProvider";

/**
 * Refund port decorator: circuit breaker, retry only for an unavailable
 * provider, and a timeout per attempt that becomes an unknown result.
 * Declines and definitive failures are valid provider answers: never repeated,
 * never counted.
 */
export class ResilientRefundProvider implements RefundProvider {
  private readonly runtime: ProviderResilienceRuntime;

  constructor(
    readonly inner: RefundProvider,
    config: ProviderResilienceConfig,
    dependencies: ResilientProviderDependencies = {},
  ) {
    this.runtime = new ProviderResilienceRuntime(
      "refund",
      config,
      {
        isRetryable: (error) => error instanceof RefundProviderUnavailableError,
        countsForBreaker: (error) =>
          error instanceof RefundProviderUnavailableError ||
          error instanceof RefundProviderUnknownResultError,
        classify: (error) => {
          if (error instanceof RefundProviderDeclinedError) {
            return "decline";
          }
          if (error instanceof RefundProviderDefinitiveError) {
            return "definitive_failure";
          }
          if (error instanceof RefundProviderUnknownResultError) {
            return "unknown";
          }
          if (error instanceof RefundProviderUnavailableError) {
            return "unavailable";
          }
          return "error";
        },
        timeoutError: (timeoutMs) =>
          new RefundProviderUnknownResultError(
            `Refund provider did not respond within ${timeoutMs} ms`,
          ),
        circuitOpenError: (retryAfterMs) =>
          new RefundProviderCircuitOpenError(retryAfterMs),
      },
      dependencies,
    );
  }

  get circuitState(): CircuitState {
    return this.runtime.breaker.state;
  }

  createRefund(input: RefundProviderInput): Promise<RefundProviderResult> {
    return this.runtime.call(() => this.inner.createRefund(input));
  }
}
