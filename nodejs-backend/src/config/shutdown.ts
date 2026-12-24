import { ValidationError } from "../utils/customErrors";

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

/**
 * SHUTDOWN_TIMEOUT_MS: how long a stopping instance waits for in-flight
 * requests. The default (15 s) is above the 9.6 s worst case of a request
 * that calls a provider.
 */
export function shutdownTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.SHUTDOWN_TIMEOUT_MS;

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  const value = Number(raw);

  if (!/^\d+$/.test(raw.trim()) || value < 1_000 || value > 120_000) {
    throw new ValidationError(
      "SHUTDOWN_TIMEOUT_MS must be an integer between 1000 and 120000",
    );
  }

  return value;
}
