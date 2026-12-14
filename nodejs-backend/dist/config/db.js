"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.databasePool = void 0;
exports.logDatabasePool = logDatabasePool;
const { PrismaClient } = require("@prisma/client");
const metrics_1 = require("../observability/metrics");
const logger_1 = require("../utils/logger");
const databasePool_1 = require("./databasePool");
/** Pool of this process, validated at load; holds no credentials. */
const pool = (0, databasePool_1.databasePoolConfig)();
exports.databasePool = {
    connectionLimit: pool.connectionLimit,
    poolTimeoutS: pool.poolTimeoutS,
    connectionLimitSource: pool.connectionLimitSource,
    poolTimeoutSource: pool.poolTimeoutSource,
};
const prisma = new PrismaClient(Object.assign(Object.assign({}, (pool.url ? { datasourceUrl: pool.url } : {})), { log: metrics_1.metrics.enabled ? [{ emit: "event", level: "query" }] : [] }));
if (metrics_1.metrics.enabled) {
    prisma.$on("query", (event) => {
        // Never read or retain query text, parameters, target or credentials.
        metrics_1.metrics.query(event.duration);
    });
}
/** Startup log of the effective pool; only numbers and sources, never the URL. */
function logDatabasePool(log = logger_1.logger) {
    log.info("database.pool.configured", {
        connectionLimit: exports.databasePool.connectionLimit,
        poolTimeoutS: exports.databasePool.poolTimeoutS,
        connectionLimitSource: exports.databasePool.connectionLimitSource,
        poolTimeoutSource: exports.databasePool.poolTimeoutSource,
    });
}
exports.default = prisma;
