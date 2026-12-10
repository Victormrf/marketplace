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
exports.refundProvider = exports.DevRefundProvider = exports.RefundProviderUnavailableError = exports.RefundProviderUnknownResultError = exports.RefundProviderDefinitiveError = exports.RefundProviderDeclinedError = void 0;
exports.createRefundProvider = createRefundProvider;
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
class DevRefundProvider {
    constructor(options = {}) {
        var _a, _b, _c, _d;
        this.sequence = new simulatedScenarios_1.ScenarioSequence((_a = options.scenario) !== null && _a !== void 0 ? _a : "success");
        this.latencyMs = (_b = options.latencyMs) !== null && _b !== void 0 ? _b : simulatedScenarios_1.DEFAULT_SIMULATED_LATENCY_MS;
        this.hangMs = (_c = options.hangMs) !== null && _c !== void 0 ? _c : simulatedScenarios_1.DEFAULT_SIMULATED_HANG_MS;
        this.wait = (_d = options.wait) !== null && _d !== void 0 ? _d : simulatedScenarios_1.realWait;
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
                case "slow":
                    yield this.wait(this.latencyMs);
                    break;
                case "success":
                    break;
            }
            const digest = (0, crypto_1.createHash)("sha256")
                .update(input.refundId)
                .digest("hex")
                .slice(0, 24);
            return {
                provider: "DEV_SIMULATOR",
                providerReference: `dev_refund_${digest}`,
            };
        });
    }
}
exports.DevRefundProvider = DevRefundProvider;
function createRefundProvider(config = (0, simulatedScenarios_1.providerScenarioConfig)(), wait = simulatedScenarios_1.realWait) {
    return new DevRefundProvider({
        scenario: config.refund,
        latencyMs: config.latencyMs,
        hangMs: config.hangMs,
        wait,
    });
}
/** Built once at module load from the environment; services use it by default. */
exports.refundProvider = createRefundProvider();
