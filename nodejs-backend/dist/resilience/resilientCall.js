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
exports.runResilient = runResilient;
const circuitBreaker_1 = require("./circuitBreaker");
const retry_1 = require("./retry");
const timeout_1 = require("./timeout");
/**
 * Composes the pieces in a fixed order: circuit breaker outside, retry in the
 * middle and a timeout around each attempt. The breaker sees the final outcome of
 * all attempts, so an unavailable dependency counts once after retries run out.
 */
function runResilient(operation, options) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, _b;
        const timers = (_a = options.timers) !== null && _a !== void 0 ? _a : timeout_1.realTimers;
        const attempt = () => __awaiter(this, void 0, void 0, function* () {
            var _a, _b;
            try {
                const result = yield (0, timeout_1.withTimeout)(operation, options.timeoutMs, timers);
                (_a = options.onAttempt) === null || _a === void 0 ? void 0 : _a.call(options, undefined, false);
                return result;
            }
            catch (error) {
                const translated = error instanceof timeout_1.OperationTimeoutError
                    ? options.timeoutError(error)
                    : error;
                (_b = options.onAttempt) === null || _b === void 0 ? void 0 : _b.call(options, translated, error instanceof timeout_1.OperationTimeoutError);
                throw translated;
            }
        });
        try {
            return yield options.breaker.execute(() => {
                var _a;
                return (0, retry_1.withRetry)(attempt, Object.assign(Object.assign({}, options.retry), { isRetryable: options.isRetryable, random: options.random, wait: (_a = options.wait) !== null && _a !== void 0 ? _a : retry_1.realWait, onRetry: () => { var _a; return (_a = options.onRetry) === null || _a === void 0 ? void 0 : _a.call(options); } }));
            }, options.countsForBreaker);
        }
        catch (error) {
            if (error instanceof circuitBreaker_1.CircuitOpenError) {
                (_b = options.onRejected) === null || _b === void 0 ? void 0 : _b.call(options);
                throw options.circuitOpenError(error);
            }
            throw error;
        }
    });
}
