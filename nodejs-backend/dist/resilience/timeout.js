"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OperationTimeoutError = exports.realTimers = void 0;
exports.withTimeout = withTimeout;
exports.realTimers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle),
};
class OperationTimeoutError extends Error {
    constructor(timeoutMs) {
        super(`Operation did not finish within ${timeoutMs} ms`);
        this.name = "OperationTimeoutError";
        this.timeoutMs = timeoutMs;
    }
}
exports.OperationTimeoutError = OperationTimeoutError;
/**
 * Rejects with OperationTimeoutError when the operation does not settle in time.
 *
 * The underlying operation keeps running after the timeout: the provider ports
 * accept no cancellation signal, so only the caller stops waiting. A late result
 * or error from the operation is ignored.
 */
function withTimeout(operation, timeoutMs, timers = exports.realTimers) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const handle = timers.setTimeout(() => {
            if (!settled) {
                settled = true;
                reject(new OperationTimeoutError(timeoutMs));
            }
        }, timeoutMs);
        let running;
        try {
            running = operation();
        }
        catch (error) {
            settled = true;
            timers.clearTimeout(handle);
            reject(error);
            return;
        }
        running.then((value) => {
            if (!settled) {
                settled = true;
                timers.clearTimeout(handle);
                resolve(value);
            }
        }, (error) => {
            if (!settled) {
                settled = true;
                timers.clearTimeout(handle);
                reject(error);
            }
        });
    });
}
