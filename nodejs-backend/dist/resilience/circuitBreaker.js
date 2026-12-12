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
exports.CircuitBreaker = exports.CircuitOpenError = void 0;
class CircuitOpenError extends Error {
    constructor(retryAfterMs) {
        super("Circuit is open");
        this.name = "CircuitOpenError";
        this.retryAfterMs = retryAfterMs;
    }
}
exports.CircuitOpenError = CircuitOpenError;
/**
 * Closed: calls pass and counted failures accumulate. Open: calls are rejected
 * without running. After `openMs`, the next call moves to half-open and is the
 * only trial allowed: success closes the circuit, a counted failure reopens it.
 *
 * An error that does not count (a valid answer from the dependency) resets the
 * consecutive failures, because the dependency did respond.
 */
class CircuitBreaker {
    constructor(options) {
        var _a;
        this.options = options;
        this.current = "closed";
        this.consecutiveFailures = 0;
        this.openedAt = 0;
        this.trialRunning = false;
        this.now = (_a = options.now) !== null && _a !== void 0 ? _a : Date.now;
    }
    get state() {
        return this.current;
    }
    get failures() {
        return this.consecutiveFailures;
    }
    /** Remaining open time, or 0 when the circuit is not open. */
    retryAfterMs() {
        if (this.current !== "open") {
            return 0;
        }
        return Math.max(this.openedAt + this.options.openMs - this.now(), 0);
    }
    execute(operation, countsAsFailure) {
        return __awaiter(this, void 0, void 0, function* () {
            this.admit();
            const trial = this.current === "half_open";
            if (trial) {
                this.trialRunning = true;
            }
            try {
                const result = yield operation();
                this.onSuccess();
                return result;
            }
            catch (error) {
                if (countsAsFailure(error)) {
                    this.onFailure();
                }
                else {
                    this.onSuccess();
                }
                throw error;
            }
            finally {
                if (trial) {
                    this.trialRunning = false;
                }
            }
        });
    }
    admit() {
        if (this.current === "open") {
            const remaining = this.retryAfterMs();
            if (remaining > 0) {
                throw new CircuitOpenError(remaining);
            }
            this.transition("half_open");
            return;
        }
        if (this.current === "half_open" && this.trialRunning) {
            throw new CircuitOpenError(0);
        }
    }
    onSuccess() {
        this.consecutiveFailures = 0;
        if (this.current !== "closed") {
            this.transition("closed");
        }
    }
    onFailure() {
        this.consecutiveFailures += 1;
        if (this.current === "half_open" ||
            this.consecutiveFailures >= this.options.failureThreshold) {
            this.openedAt = this.now();
            this.transition("open");
        }
    }
    transition(next) {
        var _a, _b;
        const previous = this.current;
        if (previous === next) {
            return;
        }
        this.current = next;
        try {
            (_b = (_a = this.options).onStateChange) === null || _b === void 0 ? void 0 : _b.call(_a, next, previous);
        }
        catch (_c) {
            // Observers must not change the breaker decision.
        }
    }
}
exports.CircuitBreaker = CircuitBreaker;
