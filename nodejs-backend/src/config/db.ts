const { PrismaClient } = require("@prisma/client");
import { metrics } from "../observability/metrics";
import { logger } from "../utils/logger";
import { databasePoolConfig } from "./databasePool";

/** Pool of this process, validated at load; holds no credentials. */
const pool = databasePoolConfig();

export const databasePool = {
  connectionLimit: pool.connectionLimit,
  poolTimeoutS: pool.poolTimeoutS,
  connectionLimitSource: pool.connectionLimitSource,
  poolTimeoutSource: pool.poolTimeoutSource,
};

const prisma = new PrismaClient({
  ...(pool.url ? { datasourceUrl: pool.url } : {}),
  log: metrics.enabled ? [{ emit: "event", level: "query" }] : [],
});

if (metrics.enabled) {
  prisma.$on("query", (event: { duration: number }) => {
    // Never read or retain query text, parameters, target or credentials.
    metrics.query(event.duration);
  });
}

/** Startup log of the effective pool; only numbers and sources, never the URL. */
export function logDatabasePool(log = logger): void {
  log.info("database.pool.configured", {
    connectionLimit: databasePool.connectionLimit,
    poolTimeoutS: databasePool.poolTimeoutS,
    connectionLimitSource: databasePool.connectionLimitSource,
    poolTimeoutSource: databasePool.poolTimeoutSource,
  });
}

export default prisma;
