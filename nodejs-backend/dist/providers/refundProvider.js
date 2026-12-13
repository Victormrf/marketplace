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
exports.DevRefundProvider = exports.RefundProviderCircuitOpenError = exports.RefundProviderUnavailableError = exports.RefundProviderUnknownResultError = exports.RefundProviderDefinitiveError = exports.RefundProviderDeclinedError = void 0;
const crypto_1 = require("crypto");
const simulatedScenarios_1 = require("./simulatedScenarios");
class RefundProviderDeclinedError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = "RefundProviderDeclinedError";
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}
exports.RefundProviderDeclinedError = RefundProviderDeclinedError;
class RefundProviderDefinitiveError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = "RefundProviderDefinitiveError";
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}
exports.RefundProviderDefinitiveError = RefundProviderDefinitiveError;
class RefundProviderUnknownResultError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = "RefundProviderUnknownResultError";
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}
exports.RefundProviderUnknownResultError = RefundProviderUnknownResultError;
/** The provider refused before processing the request, so repeating it is safe. */
class RefundProviderUnavailableError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = "RefundProviderUnavailableError";
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}
exports.RefundProviderUnavailableError = RefundProviderUnavailableError;
/** The circuit breaker rejected the call without reaching the provider. */
class RefundProviderCircuitOpenError extends Error {
    constructor(retryAfterMs) {
        super("Refund provider circuit is open");
        this.name = "RefundProviderCircuitOpenError";
        this.retryAfterMs = retryAfterMs;
    }
}
exports.RefundProviderCircuitOpenError = RefundProviderCircuitOpenError;
class DevRefundProvider {
    constructor(options = {}) {
        var _a, _b, _c, _d, _e;
        this.sequence = new simulatedScenarios_1.ScenarioSequence((_a = options.scenario) !== null && _a !== void 0 ? _a : "success", {
            recordCalls: options.recordCalls,
        });
        this.latencyMs = (_b = options.latencyMs) !== null && _b !== void 0 ? _b : simulatedScenarios_1.DEFAULT_SIMULATED_LATENCY_MS;
        this.hangMs = (_c = options.hangMs) !== null && _c !== void 0 ? _c : simulatedScenarios_1.DEFAULT_SIMULATED_HANG_MS;
        this.wait = (_d = options.wait) !== null && _d !== void 0 ? _d : simulatedScenarios_1.realWait;
        this.ledger = (_e = options.ledger) !== null && _e !== void 0 ? _e : new simulatedScenarios_1.ProcessingLedger();
    }
    /** Effective processings recorded for one refundId: 0 or 1. */
    processedCount(refundId) {
        return this.ledger.processedCount(refundId);
    }
    get callCount() {
        return this.sequence.callCount;
    }
    get calls() {
        return this.sequence.calls;
    }
    createRefund(input) {
        return __awaiter(this, void 0, void 0, function* () {
            const scenario = this.sequence.next();
            switch (scenario) {
                case "decline":
                    throw new RefundProviderDeclinedError("Refund was declined by the development provider");
                case "definitive_failure":
                    throw new RefundProviderDefinitiveError("Refund failed definitively in the development provider");
                case "unknown":
                    throw new RefundProviderUnknownResultError("Refund provider result is unknown");
                case "unavailable":
                    throw new RefundProviderUnavailableError("Refund provider is unavailable and did not process the request");
                case "hang":
                    yield this.wait(this.hangMs);
                    throw new RefundProviderUnknownResultError("Refund provider did not respond");
                case "unknown_after_processing":
                    this.process(input);
                    throw new RefundProviderUnknownResultError("Refund provider processed the request but the answer was lost");
                case "slow":
                    yield this.wait(this.latencyMs);
                    break;
                case "success":
                    break;
            }
            return {
                provider: "DEV_SIMULATOR",
                providerReference: this.process(input),
            };
        });
    }
    /** Idempotent by refundId: a repeat returns the same reference. */
    process(input) {
        return this.ledger.process(input.refundId, () => {
            const digest = (0, crypto_1.createHash)("sha256")
                .update(input.refundId)
                .digest("hex")
                .slice(0, 24);
            return `dev_refund_${digest}`;
        });
    }
}
exports.DevRefundProvider = DevRefundProvider;
