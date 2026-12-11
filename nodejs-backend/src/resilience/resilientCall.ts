import { CircuitBreaker, CircuitOpenError } from "./circuitBreaker";
import { realWait, withRetry } from "./retry";
import type { BackoffPolicy, Wait } from "./retry";
import { OperationTimeoutError, realTimers, withTimeout } from "./timeout";
import type { Timers } from "./timeout";

export type ResilientCallOptions = {
  timeoutMs: number;
  retry: BackoffPolicy;
  breaker: CircuitBreaker;
  /** Errors that are safe to repeat. Checked after timeouts are translated. */
  isRetryable(error: unknown): boolean;
  /** Errors that signal an unhealthy dependency and count toward opening the breaker. */
  countsForBreaker(error: unknown): boolean;
  /** Translates a per-attempt timeout into the caller's domain error. */
  timeoutError(error: OperationTimeoutError): Error;
  /** Translates an open-circuit rejection into the caller's domain error. */
  circuitOpenError(error: CircuitOpenError): Error;
  timers?: Timers;
  wait?: Wait;
  random?: () => number;
  /** Called after each attempt with its error (already translated) or undefined. */
  onAttempt?(error: unknown | undefined, timedOut: boolean): void;
  onRetry?(): void;
  onRejected?(): void;
};

/**
 * Composes the pieces in a fixed order: circuit breaker outside, retry in the
 * middle and a timeout around each attempt. The breaker sees the final outcome of
 * all attempts, so an unavailable dependency counts once after retries run out.
 */
export async function runResilient<T>(
  operation: () => Promise<T>,
  options: ResilientCallOptions,
): Promise<T> {
  const timers = options.timers ?? realTimers;

  const attempt = async (): Promise<T> => {
    try {
      const result = await withTimeout(operation, options.timeoutMs, timers);

      options.onAttempt?.(undefined, false);

      return result;
    } catch (error) {
      const translated =
        error instanceof OperationTimeoutError
          ? options.timeoutError(error)
          : error;

      options.onAttempt?.(translated, error instanceof OperationTimeoutError);

      throw translated;
    }
  };

  try {
    return await options.breaker.execute(
      () =>
        withRetry(attempt, {
          ...options.retry,
          isRetryable: options.isRetryable,
          random: options.random,
          wait: options.wait ?? realWait,
          onRetry: () => options.onRetry?.(),
        }),
      options.countsForBreaker,
    );
  } catch (error) {
    if (error instanceof CircuitOpenError) {
      options.onRejected?.();

      throw options.circuitOpenError(error);
    }

    throw error;
  }
}
