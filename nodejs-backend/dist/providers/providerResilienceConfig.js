"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS = exports.MAX_PROVIDER_WORST_CASE_MS = exports.DEFAULT_PROVIDER_BREAKER_OPEN_MS = exports.DEFAULT_PROVIDER_BREAKER_FAILURE_THRESHOLD = exports.PROVIDER_RETRY_JITTER = exports.DEFAULT_PROVIDER_RETRY_MAX_DELAY_MS = exports.DEFAULT_PROVIDER_RETRY_BASE_DELAY_MS = exports.DEFAULT_PROVIDER_MAX_ATTEMPTS = exports.DEFAULT_PROVIDER_TIMEOUT_MS = void 0;
exports.providerWorstCaseMs = providerWorstCaseMs;
exports.providerResilienceConfig = providerResilienceConfig;
const retry_1 = require("../resilience/retry");
const customErrors_1 = require("../utils/customErrors");
exports.DEFAULT_PROVIDER_TIMEOUT_MS = 3000;
exports.DEFAULT_PROVIDER_MAX_ATTEMPTS = 3;
exports.DEFAULT_PROVIDER_RETRY_BASE_DELAY_MS = 200;
exports.DEFAULT_PROVIDER_RETRY_MAX_DELAY_MS = 2000;
exports.PROVIDER_RETRY_JITTER = 0.5;
exports.DEFAULT_PROVIDER_BREAKER_FAILURE_THRESHOLD = 5;
exports.DEFAULT_PROVIDER_BREAKER_OPEN_MS = 30000;
/** A request never waits longer than this for the provider, retries included. */
exports.MAX_PROVIDER_WORST_CASE_MS = 15000;
/** Retry-After for an unavailable provider after all attempts failed. */
exports.PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;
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
/**
 * Worst case for one request: every attempt runs until its timeout and every
 * wait between attempts takes its maximum (jitter only shortens waits).
 */
function providerWorstCaseMs(config) {
    return (config.retry.maxAttempts * config.timeoutMs +
        (0, retry_1.maxTotalBackoffMs)(config.retry));
}
function providerResilienceConfig(env = process.env) {
    const baseDelayMs = parseInteger("PROVIDER_RETRY_BASE_DELAY_MS", env.PROVIDER_RETRY_BASE_DELAY_MS, exports.DEFAULT_PROVIDER_RETRY_BASE_DELAY_MS, 0, 5000);
    const maxDelayMs = parseInteger("PROVIDER_RETRY_MAX_DELAY_MS", env.PROVIDER_RETRY_MAX_DELAY_MS, exports.DEFAULT_PROVIDER_RETRY_MAX_DELAY_MS, 0, 10000);
    if (maxDelayMs < baseDelayMs) {
        throw new customErrors_1.ValidationError("PROVIDER_RETRY_MAX_DELAY_MS must not be lower than PROVIDER_RETRY_BASE_DELAY_MS");
    }
    const config = {
        timeoutMs: parseInteger("PROVIDER_TIMEOUT_MS", env.PROVIDER_TIMEOUT_MS, exports.DEFAULT_PROVIDER_TIMEOUT_MS, 1, 10000),
        retry: {
            maxAttempts: parseInteger("PROVIDER_MAX_ATTEMPTS", env.PROVIDER_MAX_ATTEMPTS, exports.DEFAULT_PROVIDER_MAX_ATTEMPTS, 1, 5),
            baseDelayMs,
            maxDelayMs,
            jitter: exports.PROVIDER_RETRY_JITTER,
        },
        breaker: {
            failureThreshold: parseInteger("PROVIDER_BREAKER_FAILURE_THRESHOLD", env.PROVIDER_BREAKER_FAILURE_THRESHOLD, exports.DEFAULT_PROVIDER_BREAKER_FAILURE_THRESHOLD, 1, 100),
            openMs: parseInteger("PROVIDER_BREAKER_OPEN_MS", env.PROVIDER_BREAKER_OPEN_MS, exports.DEFAULT_PROVIDER_BREAKER_OPEN_MS, 1000, 600000),
        },
    };
    const worstCaseMs = providerWorstCaseMs(config);
    if (worstCaseMs >= exports.MAX_PROVIDER_WORST_CASE_MS) {
        throw new customErrors_1.ValidationError(`Provider resilience worst case is ${worstCaseMs} ms; it must stay below ${exports.MAX_PROVIDER_WORST_CASE_MS} ms`);
    }
    return config;
}
