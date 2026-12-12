"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ResilientPaymentProvider = void 0;
const paymentProvider_1 = require("./paymentProvider");
const providerResilienceRuntime_1 = require("./providerResilienceRuntime");
/**
 * Payment port decorator: circuit breaker, retry only for an unavailable
 * provider, and a timeout per attempt that becomes an unknown result.
 * Declines are valid provider answers: never repeated, never counted.
 */
class ResilientPaymentProvider {
    constructor(inner, config, dependencies = {}) {
        this.inner = inner;
        this.runtime = new providerResilienceRuntime_1.ProviderResilienceRuntime("payment", config, {
            isRetryable: (error) => error instanceof paymentProvider_1.PaymentProviderUnavailableError,
            countsForBreaker: (error) => error instanceof paymentProvider_1.PaymentProviderUnavailableError ||
                error instanceof paymentProvider_1.PaymentProviderUnknownResultError,
            classify: (error) => {
                if (error instanceof paymentProvider_1.PaymentProviderDefinitiveError) {
                    return "decline";
                }
                if (error instanceof paymentProvider_1.PaymentProviderUnknownResultError) {
                    return "unknown";
                }
                if (error instanceof paymentProvider_1.PaymentProviderUnavailableError) {
                    return "unavailable";
                }
                return "error";
            },
            timeoutError: (timeoutMs) => new paymentProvider_1.PaymentProviderUnknownResultError(`Payment provider did not respond within ${timeoutMs} ms`),
            circuitOpenError: (retryAfterMs) => new paymentProvider_1.PaymentProviderCircuitOpenError(retryAfterMs),
        }, dependencies);
    }
    get circuitState() {
        return this.runtime.breaker.state;
    }
    createAttempt(input) {
        return this.runtime.call(() => this.inner.createAttempt(input));
    }
}
exports.ResilientPaymentProvider = ResilientPaymentProvider;
