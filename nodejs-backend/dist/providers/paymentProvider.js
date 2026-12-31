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
exports.DevPaymentProvider = exports.PaymentProviderCircuitOpenError = exports.PaymentProviderUnavailableError = exports.PaymentProviderUnknownResultError = exports.PaymentProviderDefinitiveError = void 0;
const crypto_1 = require("crypto");
const simulatedScenarios_1 = require("./simulatedScenarios");
class PaymentProviderDefinitiveError extends Error {
    constructor(message, failureCode = "PROVIDER_DECLINED", cause) {
        super(message);
        this.name = "PaymentProviderDefinitiveError";
        this.failureCode = failureCode;
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}
exports.PaymentProviderDefinitiveError = PaymentProviderDefinitiveError;
class PaymentProviderUnknownResultError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = "PaymentProviderUnknownResultError";
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}
exports.PaymentProviderUnknownResultError = PaymentProviderUnknownResultError;
/** The provider refused before processing the request, so repeating it is safe. */
class PaymentProviderUnavailableError extends Error {
    constructor(message, cause) {
        super(message);
        this.name = "PaymentProviderUnavailableError";
        if (cause !== undefined) {
            this.cause = cause;
        }
    }
}
exports.PaymentProviderUnavailableError = PaymentProviderUnavailableError;
/** The circuit breaker rejected the call without reaching the provider. */
class PaymentProviderCircuitOpenError extends Error {
    constructor(retryAfterMs) {
        super("Payment provider circuit is open");
        this.name = "PaymentProviderCircuitOpenError";
        this.retryAfterMs = retryAfterMs;
    }
}
exports.PaymentProviderCircuitOpenError = PaymentProviderCircuitOpenError;
class DevPaymentProvider {
    constructor(options = {}) {
        var _a, _b, _c, _d, _e, _f;
        this.sequence = new simulatedScenarios_1.ScenarioSequence((_a = options.scenario) !== null && _a !== void 0 ? _a : "success", {
            recordCalls: options.recordCalls,
        });
        this.latencyMs = (_b = options.latencyMs) !== null && _b !== void 0 ? _b : simulatedScenarios_1.DEFAULT_SIMULATED_LATENCY_MS;
        this.hangMs = (_c = options.hangMs) !== null && _c !== void 0 ? _c : simulatedScenarios_1.DEFAULT_SIMULATED_HANG_MS;
        this.wait = (_d = options.wait) !== null && _d !== void 0 ? _d : simulatedScenarios_1.realWait;
        this.captureStatus = (_e = options.captureStatus) !== null && _e !== void 0 ? _e : "pending";
        this.ledger = (_f = options.ledger) !== null && _f !== void 0 ? _f : new simulatedScenarios_1.ProcessingLedger();
    }
    /** Effective processings recorded for one paymentAttemptId: 0 or 1. */
    processedCount(paymentAttemptId) {
        return this.ledger.processedCount(paymentAttemptId);
    }
    get callCount() {
        return this.sequence.callCount;
    }
    get calls() {
        return this.sequence.calls;
    }
    createAttempt(input) {
        return __awaiter(this, void 0, void 0, function* () {
            const scenario = this.sequence.next();
            switch (scenario) {
                case "decline":
                    throw new PaymentProviderDefinitiveError("Payment was declined by the development provider");
                case "unknown":
                    throw new PaymentProviderUnknownResultError("Payment provider result is unknown");
                case "unavailable":
                    throw new PaymentProviderUnavailableError("Payment provider is unavailable and did not process the request");
                case "hang":
                    yield this.wait(this.hangMs);
                    throw new PaymentProviderUnknownResultError("Payment provider did not respond");
                case "unknown_after_processing":
                    this.process(input);
                    throw new PaymentProviderUnknownResultError("Payment provider processed the request but the answer was lost");
                case "slow":
                    yield this.wait(this.latencyMs);
                    break;
                case "success":
                    break;
            }
            return {
                provider: "DEV_SIMULATOR",
                providerReference: this.process(input),
                captureStatus: this.captureStatus,
            };
        });
    }
    /** Idempotent by paymentAttemptId: a repeat returns the same reference. */
    process(input) {
        return this.ledger.process(input.paymentAttemptId, () => {
            const digest = (0, crypto_1.createHash)("sha256")
                .update(input.paymentAttemptId)
                .digest("hex")
                .slice(0, 24);
            return `dev_${digest}`;
        });
    }
}
exports.DevPaymentProvider = DevPaymentProvider;
