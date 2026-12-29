// First import: loads .env and validates the environment before any other module reads it.
import "../config/bootstrap";
import prisma, { logDatabasePool } from "../config/db";
import {
  RECONCILIATION_KINDS,
  runProviderReconciliation,
} from "../reconciliation/providerReconciliation";
import type {
  ReconciliationKind,
  ReconciliationSummary,
} from "../reconciliation/providerReconciliation";
import { reconciliationConfig } from "../reconciliation/reconciliationConfig";
import { defaultReconciliationTargets } from "../reconciliation/reconciliationTargets";
import { ValidationError } from "../utils/customErrors";
import { jobFailureCode } from "../utils/databaseFailure";
import { logger } from "../utils/logger";

export type ReconciliationArguments = {
  kinds: readonly ReconciliationKind[];
  dryRun: boolean;
};

/** `--payments`, `--refunds` (both when neither is given) and `--dry-run`. */
export function parseReconciliationArguments(
  args: readonly string[],
): ReconciliationArguments {
  const allowed = new Set(["--payments", "--refunds", "--dry-run"]);

  for (const arg of args) {
    if (!allowed.has(arg)) {
      throw new ValidationError(
        `Unknown argument ${arg}; use --payments, --refunds or --dry-run`,
      );
    }
  }

  const kinds: ReconciliationKind[] = [];

  if (args.includes("--payments")) {
    kinds.push("payment");
  }

  if (args.includes("--refunds")) {
    kinds.push("refund");
  }

  return {
    kinds: kinds.length > 0 ? kinds : RECONCILIATION_KINDS,
    dryRun: args.includes("--dry-run"),
  };
}

/** Counts by kind and result, plus the ids that need attention. */
export function formatReconciliationSummary(
  summary: ReconciliationSummary,
): string {
  return JSON.stringify(
    {
      dryRun: summary.dryRun,
      durationMs: summary.durationMs,
      counts: summary.counts,
      stale: summary.stale,
      pending: summary.records
        .filter(
          (record) =>
            record.result === "still_pending" ||
            record.result === "error" ||
            record.result === "stale_manual_review" ||
            record.result === "would_reconcile",
        )
        .map((record) => ({
          kind: record.kind,
          id: record.id,
          result: record.result,
          stale: record.stale,
        })),
    },
    null,
    2,
  );
}

export async function runReconciliationJob(
  args: readonly string[] = process.argv.slice(2),
): Promise<ReconciliationSummary> {
  const parsed = parseReconciliationArguments(args);

  return runProviderReconciliation({
    kinds: parsed.kinds,
    dryRun: parsed.dryRun,
    config: reconciliationConfig(),
    targets: defaultReconciliationTargets(),
  });
}

async function main(): Promise<number> {
  let exitCode = 0;

  try {
    logDatabasePool();
    const summary = await runReconciliationJob();

    await new Promise<void>((resolve) => {
      process.stdout.write(`${formatReconciliationSummary(summary)}\n`, () =>
        resolve(),
      );
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      // Written by this application about its own arguments and settings.
      console.error("Provider reconciliation job failed:", error.message);
    } else {
      // Only the code: the original may name the host, the query or its data.
      logger.error("reconciliation.run.failed", {
        code: jobFailureCode(error, "UNEXPECTED_RECONCILIATION_ERROR"),
      });
    }
    // The caller exits right away, which could cut a line still in the pipe.
    await new Promise<void>((resolve) => {
      process.stderr.write("", () => resolve());
    });
    exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }

  return exitCode;
}

if (require.main === module) {
  // Exit explicitly: a provider call abandoned by the timeout may still hold a
  // timer, and a one-shot job must not wait for it.
  void main().then((exitCode) => process.exit(exitCode));
}
