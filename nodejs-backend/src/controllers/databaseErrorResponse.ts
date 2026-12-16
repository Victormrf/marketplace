import { Prisma } from "@prisma/client";

/**
 * The part of an Express response the helper needs. Some controllers type
 * their handlers structurally; at runtime it is always an Express response.
 */
export type PoolExhaustedResponse = {
  status(code: number): { json(body: unknown): unknown };
  setHeader?(name: string, value: string): unknown;
};

/** Seconds a client should wait after the pool was exhausted. */
export const POOL_EXHAUSTED_RETRY_AFTER_S = 2;

/**
 * P2024: no pooled connection was freed within pool_timeout. The instance is
 * saturated, not broken, so the answer is a retryable 503 instead of a 500.
 */
export function isPoolExhausted(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2024"
  );
}

/**
 * Answers 503 with Retry-After when the error is an exhausted pool. Returns
 * whether it answered, so controllers call it right before their generic 500.
 */
export function respondPoolExhausted(
  error: unknown,
  res: PoolExhaustedResponse,
): boolean {
  if (!isPoolExhausted(error)) {
    return false;
  }

  res.setHeader?.("Retry-After", String(POOL_EXHAUSTED_RETRY_AFTER_S));
  res.status(503).json({ error: "Service temporarily unavailable" });

  return true;
}
