"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ResilientRefundProvider = void 0;
const providerResilienceRuntime_1 = require("./providerResilienceRuntime");
const refundProvider_1 = require("./refundProvider");
/**
 * Refund port decorator: circuit breaker, retry only for an unavailable
 * provider, and a timeout per attempt that becomes an unknown result.
 * Declines and definitive failures are valid provider answers: never repeated,
 * never counted.
 */
class ResilientRefundProvider {
    constructor(inner, config, dependencies = {}) {
        this.inner = inner;
        this.runtime = new providerResilienceRuntime_1.ProviderResilienceRuntime("refund", config, {
            isRetryable: (error) => error instanceof refundProvider_1.RefundProviderUnavailableError,
            countsForBreaker: (error) => error instanceof refundProvider_1.RefundProviderUnavailableError ||
                error instanceof refundProvider_1.RefundProviderUnknownResultError,
            classify: (error) => {
                if (error instanceof refundProvider_1.RefundProviderDeclinedError) {
                    return "decline";
                }
                if (error instanceof refundProvider_1.RefundProviderDefinitiveError) {
                    return "definitive_failure";
                }
                if (error instanceof refundProvider_1.RefundProviderUnknownResultError) {
                    return "unknown";
                }
                if (error instanceof refundProvider_1.RefundProviderUnavailableError) {
                    return "unavailable";
                }
                return "error";
            },
            timeoutError: (timeoutMs) => new refundProvider_1.RefundProviderUnknownResultError(`Refund provider did not respond within ${timeoutMs} ms`),
            circuitOpenError: (retryAfterMs) => new refundProvider_1.RefundProviderCircuitOpenError(retryAfterMs),
        }, dependencies);
    }
    get circuitState() {
        return this.runtime.breaker.state;
    }
    createRefund(input) {
        return this.runtime.call(() => this.inner.createRefund(input));
    }
}
exports.ResilientRefundProvider = ResilientRefundProvider;
