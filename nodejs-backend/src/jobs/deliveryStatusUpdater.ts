// First import: loads .env and validates the environment before any other module reads it.
import "../config/bootstrap";
import prisma from "../config/db";
import { DeliveryRepository } from "../repositories/deliveryRepository";
import { DeliveryService } from "../services/deliveryService";
import { jobFailureCode } from "../utils/databaseFailure";
import { logger } from "../utils/logger";
import {
  discoverDeliveryProgressionJobs,
  processDeliveryProgressionJob,
} from "./deliveryProgression";
import { classifyDeliveryFailure } from "./deliveryQueue";

export async function updateDeliveryStatuses(
  repository: Pick<DeliveryRepository, "findForJob"> = new DeliveryRepository(),
  service: Pick<DeliveryService, "advanceForJob"> = new DeliveryService(),
  now: () => Date = () => new Date(),
): Promise<void> {
  for await (const job of discoverDeliveryProgressionJobs(repository, now)) {
    await processDeliveryProgressionJob(job, service, now());
  }
}

async function main(): Promise<void> {
  try {
    await updateDeliveryStatuses();
  } catch (error) {
    // Only the code: the original may name the host, the query or its data.
    logger.error("delivery.status_job.failed", {
      code: jobFailureCode(error, classifyDeliveryFailure(error).code),
    });
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) {
  void main();
}
