import { ValidationError } from "../utils/customErrors";

export type ReconciliationConfig = {
  /** Records younger than this are left alone: a request may still be running. */
  minAgeMs: number;
  /** Records older than this are still retried, and also reported as stale. */
  staleAfterMs: number;
  batchSize: number;
};

export const DEFAULT_RECONCILE_MIN_AGE_MS = 60_000;
export const DEFAULT_RECONCILE_STALE_AFTER_MS = 86_400_000;
export const DEFAULT_RECONCILE_BATCH_SIZE = 100;

/** Above the 9.6 s worst case of one provider request with the 9.2 defaults. */
export const MIN_RECONCILE_MIN_AGE_MS = 15_000;
export const MAX_RECONCILE_MIN_AGE_MS = 86_400_000;
export const MAX_RECONCILE_STALE_AFTER_MS = 30 * 86_400_000;
export const MAX_RECONCILE_BATCH_SIZE = 1_000;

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

export function reconciliationConfig(
  env: NodeJS.ProcessEnv = process.env,
): ReconciliationConfig {
  const minAgeMs = parseInteger(
    "RECONCILE_MIN_AGE_MS",
    env.RECONCILE_MIN_AGE_MS,
    DEFAULT_RECONCILE_MIN_AGE_MS,
    MIN_RECONCILE_MIN_AGE_MS,
    MAX_RECONCILE_MIN_AGE_MS,
  );
  const staleAfterMs = parseInteger(
    "RECONCILE_STALE_AFTER_MS",
    env.RECONCILE_STALE_AFTER_MS,
    DEFAULT_RECONCILE_STALE_AFTER_MS,
    1,
    MAX_RECONCILE_STALE_AFTER_MS,
  );

  if (staleAfterMs <= minAgeMs) {
    throw new ValidationError(
      "RECONCILE_STALE_AFTER_MS must be greater than RECONCILE_MIN_AGE_MS",
    );
  }

  return {
    minAgeMs,
    staleAfterMs,
    batchSize: parseInteger(
      "RECONCILE_BATCH_SIZE",
      env.RECONCILE_BATCH_SIZE,
      DEFAULT_RECONCILE_BATCH_SIZE,
      1,
      MAX_RECONCILE_BATCH_SIZE,
    ),
  };
}
