export type Wait = (ms: number) => Promise<void>;

export const realWait: Wait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export type BackoffPolicy = {
  /** Total attempts, including the first one. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Fraction of the delay removed at random: 0 means no jitter, 0.5 up to half. */
  jitter: number;
};

export type RetryPolicy = BackoffPolicy & {
  isRetryable(error: unknown): boolean;
  random?: () => number;
  wait?: Wait;
  onRetry?(attempt: number, delayMs: number, error: unknown): void;
};

/**
 * Delay before the next attempt after `failedAttempt` (1-based): the base doubles
 * per attempt, is capped at maxDelayMs and then loses up to `jitter` of its value.
 * The result never exceeds maxDelayMs.
 */
export function backoffDelayMs(
  failedAttempt: number,
  policy: BackoffPolicy,
  random: () => number = Math.random,
): number {
  const exponential = policy.baseDelayMs * 2 ** (failedAttempt - 1);
  const capped = Math.min(exponential, policy.maxDelayMs);
  const sample = Math.min(Math.max(random(), 0), 1);

  return Math.round(capped * (1 - policy.jitter * sample));
}

/** Sum of the largest possible waits between attempts, used for worst-case bounds. */
export function maxTotalBackoffMs(policy: BackoffPolicy): number {
  let total = 0;

  for (let attempt = 1; attempt < policy.maxAttempts; attempt += 1) {
    total += Math.min(
      policy.baseDelayMs * 2 ** (attempt - 1),
      policy.maxDelayMs,
    );
  }

  return total;
}

/**
 * Runs the operation and repeats it only while the policy says the error is
 * retryable and attempts remain. The last error is rethrown unchanged.
 */
export async function withRetry<T>(
  operation: (attempt: number) => Promise<T>,
  policy: RetryPolicy,
): Promise<T> {
  const wait = policy.wait ?? realWait;
  const random = policy.random ?? Math.random;

  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= policy.maxAttempts || !policy.isRetryable(error)) {
        throw error;
      }

      const delayMs = backoffDelayMs(attempt, policy, random);

      policy.onRetry?.(attempt, delayMs, error);
      await wait(delayMs);
    }
  }
}
