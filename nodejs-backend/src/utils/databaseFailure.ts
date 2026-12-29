import { Prisma } from "@prisma/client";
import type { LogCode } from "./logger";

export type DatabaseFailureCode = Extract<
  LogCode,
  "DATABASE_UNAVAILABLE" | "DATABASE_TIMEOUT" | "DATABASE_RETRYABLE_CONFLICT"
>;

/** Safe code of a transient database failure Prisma identifies, or null. */
export function databaseFailureCode(
  error: unknown,
): DatabaseFailureCode | null {
  const code =
    error instanceof Prisma.PrismaClientKnownRequestError
      ? error.code
      : error instanceof Prisma.PrismaClientInitializationError
        ? error.errorCode
        : undefined;
  if (code === "P1001" || code === "P1017") {
    return "DATABASE_UNAVAILABLE";
  }
  if (["P1002", "P1008", "P2024"].includes(code ?? "")) {
    return "DATABASE_TIMEOUT";
  }
  if (code === "P2034") {
    return "DATABASE_RETRYABLE_CONFLICT";
  }
  return null;
}

/**
 * Code a one-shot job logs before it exits; `unexpected` is the job's own code
 * for anything that is not a database failure. Never log the error itself: it
 * may name the host, the query or its data.
 */
export function jobFailureCode(error: unknown, unexpected: LogCode): LogCode {
  // Outside a transaction Prisma reports an unreachable database without a code.
  if (
    error instanceof Prisma.PrismaClientInitializationError &&
    !error.errorCode
  ) {
    return "DATABASE_UNAVAILABLE";
  }

  return databaseFailureCode(error) ?? unexpected;
}
