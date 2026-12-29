"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.databaseFailureCode = databaseFailureCode;
exports.jobFailureCode = jobFailureCode;
const client_1 = require("@prisma/client");
/** Safe code of a transient database failure Prisma identifies, or null. */
function databaseFailureCode(error) {
    const code = error instanceof client_1.Prisma.PrismaClientKnownRequestError
        ? error.code
        : error instanceof client_1.Prisma.PrismaClientInitializationError
            ? error.errorCode
            : undefined;
    if (code === "P1001" || code === "P1017") {
        return "DATABASE_UNAVAILABLE";
    }
    if (["P1002", "P1008", "P2024"].includes(code !== null && code !== void 0 ? code : "")) {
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
function jobFailureCode(error, unexpected) {
    var _a;
    // Outside a transaction Prisma reports an unreachable database without a code.
    if (error instanceof client_1.Prisma.PrismaClientInitializationError &&
        !error.errorCode) {
        return "DATABASE_UNAVAILABLE";
    }
    return (_a = databaseFailureCode(error)) !== null && _a !== void 0 ? _a : unexpected;
}
