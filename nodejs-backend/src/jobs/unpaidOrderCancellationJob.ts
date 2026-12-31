// First import: loads .env and validates the environment before any other module reads it.
import "../config/bootstrap";
import prisma, { logDatabasePool } from "../config/db";
import { UnpaidOrderRepository } from "../repositories/unpaidOrderRepository";
import type { UnpaidOrderCandidate } from "../repositories/unpaidOrderRepository";
import { jobFailureCode } from "../utils/databaseFailure";
import { logger } from "../utils/logger";

const PAGE_SIZE = 100;

export type UnpaidOrderCancellationSummary = {
  cancelled: number;
  /** Changed between the discovery and the lock, such as a new payment. */
  skipped: number;
  failed: number;
};

/**
 * Cancels every unpaid order whose reservations have expired, one at a time.
 * An order that fails is counted and logged, and the next ones go on.
 */
export async function cancelUnpaidOrders(
  repository: Pick<
    UnpaidOrderRepository,
    "findExpired" | "cancelExpired"
  > = new UnpaidOrderRepository(),
  pageSize = PAGE_SIZE,
  now = new Date(),
): Promise<UnpaidOrderCancellationSummary> {
  const summary = { cancelled: 0, skipped: 0, failed: 0 };
  let cursor: UnpaidOrderCandidate | null = null;

  while (true) {
    const page: UnpaidOrderCandidate[] = await repository.findExpired(
      now,
      cursor,
      pageSize,
    );

    for (const { id } of page) {
      try {
        const cancelled = await repository.cancelExpired(id, now);

        summary[cancelled ? "cancelled" : "skipped"] += 1;
      } catch (error) {
        summary.failed += 1;
        // Only the code: the original may name the host, the query or its data.
        logger.error("order.cancellation.failed", {
          recordId: id,
          code: jobFailureCode(error, "UNEXPECTED_ORDER_CANCELLATION_ERROR"),
        });
      }
    }

    if (page.length < pageSize) {
      return summary;
    }

    cursor = page[page.length - 1];
  }
}

async function main(): Promise<void> {
  try {
    logDatabasePool();
    const summary = await cancelUnpaidOrders();

    process.stdout.write(`${JSON.stringify(summary)}\n`);

    if (summary.failed > 0) {
      process.exitCode = 1;
    }
  } catch (error) {
    logger.error("order.cancellation.run.failed", {
      code: jobFailureCode(error, "UNEXPECTED_ORDER_CANCELLATION_ERROR"),
    });
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) {
  void main();
}
