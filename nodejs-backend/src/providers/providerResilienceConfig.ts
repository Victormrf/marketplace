import { maxTotalBackoffMs } from "../resilience/retry";
import type { BackoffPolicy } from "../resilience/retry";
import { ValidationError } from "../utils/customErrors";

export type ProviderResilienceConfig = {
  timeoutMs: number;
  retry: BackoffPolicy;
  breaker: {
    failureThreshold: number;
    openMs: number;
  };
};

export const DEFAULT_PROVIDER_TIMEOUT_MS = 3_000;
export const DEFAULT_PROVIDER_MAX_ATTEMPTS = 3;
export const DEFAULT_PROVIDER_RETRY_BASE_DELAY_MS = 200;
export const DEFAULT_PROVIDER_RETRY_MAX_DELAY_MS = 2_000;
export const PROVIDER_RETRY_JITTER = 0.5;
export const DEFAULT_PROVIDER_BREAKER_FAILURE_THRESHOLD = 5;
export const DEFAULT_PROVIDER_BREAKER_OPEN_MS = 30_000;

/** A request never waits longer than this for the provider, retries included. */
export const MAX_PROVIDER_WORST_CASE_MS = 15_000;

/** Retry-After for an unavailable provider after all attempts failed. */
export const PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;

function parseInteger(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);

  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new ValidationError(
      `${name} must be an integer between ${min} and ${max}`,
    );
  }

  return value;
}

/**
 * Worst case for one request: every attempt runs until its timeout and every
 * wait between attempts takes its maximum (jitter only shortens waits).
 */
export function providerWorstCaseMs(config: ProviderResilienceConfig): number {
  return (
    config.retry.maxAttempts * config.timeoutMs +
    maxTotalBackoffMs(config.retry)
  );
}

export function providerResilienceConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProviderResilienceConfig {
  const baseDelayMs = parseInteger(
    "PROVIDER_RETRY_BASE_DELAY_MS",
    env.PROVIDER_RETRY_BASE_DELAY_MS,
    DEFAULT_PROVIDER_RETRY_BASE_DELAY_MS,
    0,
    5_000,
  );
  const maxDelayMs = parseInteger(
    "PROVIDER_RETRY_MAX_DELAY_MS",
    env.PROVIDER_RETRY_MAX_DELAY_MS,
    DEFAULT_PROVIDER_RETRY_MAX_DELAY_MS,
    0,
    10_000,
  );

  if (maxDelayMs < baseDelayMs) {
    throw new ValidationError(
      "PROVIDER_RETRY_MAX_DELAY_MS must not be lower than PROVIDER_RETRY_BASE_DELAY_MS",
    );
  }

  const config: ProviderResilienceConfig = {
    timeoutMs: parseInteger(
      "PROVIDER_TIMEOUT_MS",
      env.PROVIDER_TIMEOUT_MS,
      DEFAULT_PROVIDER_TIMEOUT_MS,
      1,
      10_000,
    ),
    retry: {
      maxAttempts: parseInteger(
        "PROVIDER_MAX_ATTEMPTS",
        env.PROVIDER_MAX_ATTEMPTS,
        DEFAULT_PROVIDER_MAX_ATTEMPTS,
        1,
        5,
      ),
      baseDelayMs,
      maxDelayMs,
      jitter: PROVIDER_RETRY_JITTER,
    },
    breaker: {
      failureThreshold: parseInteger(
        "PROVIDER_BREAKER_FAILURE_THRESHOLD",
        env.PROVIDER_BREAKER_FAILURE_THRESHOLD,
        DEFAULT_PROVIDER_BREAKER_FAILURE_THRESHOLD,
        1,
        100,
      ),
      openMs: parseInteger(
        "PROVIDER_BREAKER_OPEN_MS",
        env.PROVIDER_BREAKER_OPEN_MS,
        DEFAULT_PROVIDER_BREAKER_OPEN_MS,
        1_000,
        600_000,
      ),
    },
  };

  const worstCaseMs = providerWorstCaseMs(config);

  if (worstCaseMs >= MAX_PROVIDER_WORST_CASE_MS) {
    throw new ValidationError(
      `Provider resilience worst case is ${worstCaseMs} ms; it must stay below ${MAX_PROVIDER_WORST_CASE_MS} ms`,
    );
  }

  return config;
}
