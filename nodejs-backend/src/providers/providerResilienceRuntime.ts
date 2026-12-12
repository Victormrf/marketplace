import { metrics as defaultMetrics } from "../observability/metrics";
import type {
  ProviderAttemptResult,
  ProviderName,
} from "../observability/metrics";
import { CircuitBreaker } from "../resilience/circuitBreaker";
import type { CircuitState } from "../resilience/circuitBreaker";
import { runResilient } from "../resilience/resilientCall";
import type { Wait } from "../resilience/retry";
import type { Timers } from "../resilience/timeout";
import { logger as defaultLogger } from "../utils/logger";
import type { Logger } from "../utils/logger";
import type { ProviderResilienceConfig } from "./providerResilienceConfig";

export type ProviderMetrics = {
  providerAttempt(provider: ProviderName, result: ProviderAttemptResult): void;
  providerRetry(provider: ProviderName): void;
  providerCircuitRejected(provider: ProviderName): void;
  providerCircuitState(provider: ProviderName, state: CircuitState): void;
};

/** Optional collaborators; tests inject clocks, timers and waits to avoid real time. */
export type ResilientProviderDependencies = {
  timers?: Timers;
  wait?: Wait;
  random?: () => number;
  now?: () => number;
  metrics?: ProviderMetrics;
  logger?: Pick<Logger, "info" | "warn">;
};

/** Domain rules supplied by each provider decorator. */
export type ProviderErrorRules = {
  isRetryable(error: unknown): boolean;
  countsForBreaker(error: unknown): boolean;
  classify(error: unknown): ProviderAttemptResult;
  timeoutError(timeoutMs: number): Error;
  circuitOpenError(retryAfterMs: number): Error;
};

/** One circuit breaker per provider and per process, plus the composed call. */
export class ProviderResilienceRuntime {
  readonly breaker: CircuitBreaker;
  private readonly metrics: ProviderMetrics;

  constructor(
    private readonly provider: ProviderName,
    private readonly config: ProviderResilienceConfig,
    private readonly rules: ProviderErrorRules,
    private readonly dependencies: ResilientProviderDependencies = {},
  ) {
    const log = dependencies.logger ?? defaultLogger;

    this.metrics = dependencies.metrics ?? defaultMetrics;
    this.breaker = new CircuitBreaker({
      failureThreshold: config.breaker.failureThreshold,
      openMs: config.breaker.openMs,
      now: dependencies.now,
      onStateChange: (state) => {
        this.metrics.providerCircuitState(provider, state);

        if (state === "open") {
          log.warn("provider.circuit.opened", {
            provider,
            count: this.breaker.failures,
            durationMs: config.breaker.openMs,
          });
        } else if (state === "half_open") {
          log.info("provider.circuit.half_opened", { provider });
        } else {
          log.info("provider.circuit.closed", { provider });
        }
      },
    });
    this.metrics.providerCircuitState(provider, "closed");
  }

  call<T>(operation: () => Promise<T>): Promise<T> {
    return runResilient(operation, {
      timeoutMs: this.config.timeoutMs,
      retry: this.config.retry,
      breaker: this.breaker,
      isRetryable: this.rules.isRetryable,
      countsForBreaker: this.rules.countsForBreaker,
      timeoutError: (error) => this.rules.timeoutError(error.timeoutMs),
      circuitOpenError: (error) =>
        this.rules.circuitOpenError(error.retryAfterMs),
      timers: this.dependencies.timers,
      wait: this.dependencies.wait,
      random: this.dependencies.random,
      onAttempt: (error, timedOut) => {
        let result: ProviderAttemptResult = "success";

        if (timedOut) {
          result = "timeout";
        } else if (error !== undefined) {
          result = this.rules.classify(error);
        }

        this.metrics.providerAttempt(this.provider, result);
      },
      onRetry: () => this.metrics.providerRetry(this.provider),
      onRejected: () => this.metrics.providerCircuitRejected(this.provider),
    });
  }
}
