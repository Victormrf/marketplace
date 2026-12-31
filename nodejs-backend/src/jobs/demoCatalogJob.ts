// First import: loads .env and validates the environment before any other module reads it.
import "../config/bootstrap";
import bcrypt from "bcrypt";
import prisma, { logDatabasePool } from "../config/db";
import { demoSellerPassword } from "../config/demoSellerPassword";
import { DEMO_STORES } from "../demo/demoCatalog";
import {
  DemoCatalogRepository,
  DemoEmailConflictError,
} from "../repositories/demoCatalogRepository";
import type { DemoCatalogResult } from "../repositories/demoCatalogRepository";
import { jobFailureCode } from "../utils/databaseFailure";
import { logger } from "../utils/logger";

/** The same cost as the registration in userService. */
const PASSWORD_HASH_COST = 10;

export async function createDemoCatalog(
  password = demoSellerPassword(),
): Promise<DemoCatalogResult> {
  return new DemoCatalogRepository().createMissing(
    DEMO_STORES,
    await bcrypt.hash(password, PASSWORD_HASH_COST),
  );
}

async function main(): Promise<void> {
  try {
    logDatabasePool();
    const created = await createDemoCatalog();

    process.stdout.write(`${JSON.stringify({ created })}\n`);
  } catch (error) {
    // Only the code: the original may name the host, the query or its data.
    logger.error("demo.catalog.failed", {
      code:
        error instanceof DemoEmailConflictError
          ? "DEMO_CATALOG_EMAIL_CONFLICT"
          : jobFailureCode(error, "UNEXPECTED_DEMO_CATALOG_ERROR"),
    });
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) {
  void main();
}
