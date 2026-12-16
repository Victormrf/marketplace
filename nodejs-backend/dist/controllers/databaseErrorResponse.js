"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.POOL_EXHAUSTED_RETRY_AFTER_S = void 0;
exports.isPoolExhausted = isPoolExhausted;
exports.respondPoolExhausted = respondPoolExhausted;
const client_1 = require("@prisma/client");
/** Seconds a client should wait after the pool was exhausted. */
exports.POOL_EXHAUSTED_RETRY_AFTER_S = 2;
/**
 * P2024: no pooled connection was freed within pool_timeout. The instance is
 * saturated, not broken, so the answer is a retryable 503 instead of a 500.
 */
function isPoolExhausted(error) {
    return (error instanceof client_1.Prisma.PrismaClientKnownRequestError &&
        error.code === "P2024");
}
/**
 * Answers 503 with Retry-After when the error is an exhausted pool. Returns
 * whether it answered, so controllers call it right before their generic 500.
 */
function respondPoolExhausted(error, res) {
    var _a;
    if (!isPoolExhausted(error)) {
        return false;
    }
    (_a = res.setHeader) === null || _a === void 0 ? void 0 : _a.call(res, "Retry-After", String(exports.POOL_EXHAUSTED_RETRY_AFTER_S));
    res.status(503).json({ error: "Service temporarily unavailable" });
    return true;
}
