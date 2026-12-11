"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.realWait = void 0;
exports.backoffDelayMs = backoffDelayMs;
exports.maxTotalBackoffMs = maxTotalBackoffMs;
exports.withRetry = withRetry;
const realWait = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});
exports.realWait = realWait;
/**
 * Delay before the next attempt after `failedAttempt` (1-based): the base doubles
 * per attempt, is capped at maxDelayMs and then loses up to `jitter` of its value.
 * The result never exceeds maxDelayMs.
 */
function backoffDelayMs(failedAttempt, policy, random = Math.random) {
    const exponential = policy.baseDelayMs * 2 ** (failedAttempt - 1);
    const capped = Math.min(exponential, policy.maxDelayMs);
    const sample = Math.min(Math.max(random(), 0), 1);
    return Math.round(capped * (1 - policy.jitter * sample));
}
/** Sum of the largest possible waits between attempts, used for worst-case bounds. */
function maxTotalBackoffMs(policy) {
    let total = 0;
    for (let attempt = 1; attempt < policy.maxAttempts; attempt += 1) {
        total += Math.min(policy.baseDelayMs * 2 ** (attempt - 1), policy.maxDelayMs);
    }
    return total;
}
/**
 * Runs the operation and repeats it only while the policy says the error is
 * retryable and attempts remain. The last error is rethrown unchanged.
 */
function withRetry(operation, policy) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, _b, _c;
        const wait = (_a = policy.wait) !== null && _a !== void 0 ? _a : exports.realWait;
        const random = (_b = policy.random) !== null && _b !== void 0 ? _b : Math.random;
        for (let attempt = 1;; attempt += 1) {
            try {
                return yield operation(attempt);
            }
            catch (error) {
                if (attempt >= policy.maxAttempts || !policy.isRetryable(error)) {
                    throw error;
                }
                const delayMs = backoffDelayMs(attempt, policy, random);
                (_c = policy.onRetry) === null || _c === void 0 ? void 0 : _c.call(policy, attempt, delayMs, error);
                yield wait(delayMs);
            }
        }
    });
}
