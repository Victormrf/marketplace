"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_RECONCILE_BATCH_SIZE = exports.MAX_RECONCILE_STALE_AFTER_MS = exports.MAX_RECONCILE_MIN_AGE_MS = exports.MIN_RECONCILE_MIN_AGE_MS = exports.DEFAULT_RECONCILE_BATCH_SIZE = exports.DEFAULT_RECONCILE_STALE_AFTER_MS = exports.DEFAULT_RECONCILE_MIN_AGE_MS = void 0;
exports.reconciliationConfig = reconciliationConfig;
const customErrors_1 = require("../utils/customErrors");
exports.DEFAULT_RECONCILE_MIN_AGE_MS = 60000;
/** 12 h: well inside the ~24 h idempotency key lifetime common among providers. */
exports.DEFAULT_RECONCILE_STALE_AFTER_MS = 12 * 3600000;
exports.DEFAULT_RECONCILE_BATCH_SIZE = 100;
/** Above the 9.6 s worst case of one provider request with the 9.2 defaults. */
exports.MIN_RECONCILE_MIN_AGE_MS = 15000;
exports.MAX_RECONCILE_MIN_AGE_MS = 86400000;
/** 23 h: a repeat past the provider's key lifetime could charge again. */
exports.MAX_RECONCILE_STALE_AFTER_MS = 23 * 3600000;
exports.MAX_RECONCILE_BATCH_SIZE = 1000;
function parseInteger(name, raw, fallback, min, max) {
    if (raw === undefined || raw.trim() === "") {
        return fallback;
    }
    const value = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
        throw new customErrors_1.ValidationError(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}
function reconciliationConfig(env = process.env) {
    const minAgeMs = parseInteger("RECONCILE_MIN_AGE_MS", env.RECONCILE_MIN_AGE_MS, exports.DEFAULT_RECONCILE_MIN_AGE_MS, exports.MIN_RECONCILE_MIN_AGE_MS, exports.MAX_RECONCILE_MIN_AGE_MS);
    const staleAfterMs = parseInteger("RECONCILE_STALE_AFTER_MS", env.RECONCILE_STALE_AFTER_MS, exports.DEFAULT_RECONCILE_STALE_AFTER_MS, 1, exports.MAX_RECONCILE_STALE_AFTER_MS);
    if (staleAfterMs <= minAgeMs) {
        throw new customErrors_1.ValidationError("RECONCILE_STALE_AFTER_MS must be greater than RECONCILE_MIN_AGE_MS");
    }
    return {
        minAgeMs,
        staleAfterMs,
        batchSize: parseInteger("RECONCILE_BATCH_SIZE", env.RECONCILE_BATCH_SIZE, exports.DEFAULT_RECONCILE_BATCH_SIZE, 1, exports.MAX_RECONCILE_BATCH_SIZE),
    };
}
