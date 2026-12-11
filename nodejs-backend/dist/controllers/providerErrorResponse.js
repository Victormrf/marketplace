"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.paymentProviderErrorResponse = paymentProviderErrorResponse;
exports.refundProviderErrorResponse = refundProviderErrorResponse;
exports.sendProviderErrorResponse = sendProviderErrorResponse;
const paymentProvider_1 = require("../providers/paymentProvider");
const providerResilienceConfig_1 = require("../providers/providerResilienceConfig");
const refundProvider_1 = require("../providers/refundProvider");
function retryAfterSeconds(retryAfterMs) {
    return Math.max(Math.ceil(retryAfterMs / 1000), 1);
}
/** HTTP answer for a payment provider failure; null for any other error. */
function paymentProviderErrorResponse(error) {
    if (error instanceof paymentProvider_1.PaymentProviderDefinitiveError) {
        return {
            status: 402,
            body: {
                error: "Payment was declined by the provider",
                code: "PAYMENT_DECLINED",
            },
        };
    }
    if (error instanceof paymentProvider_1.PaymentProviderCircuitOpenError) {
        return {
            status: 503,
            body: {
                error: "Payment provider is temporarily unavailable",
                code: "PAYMENT_PROVIDER_UNAVAILABLE",
            },
            retryAfterSeconds: retryAfterSeconds(error.retryAfterMs),
        };
    }
    if (error instanceof paymentProvider_1.PaymentProviderUnavailableError) {
        return {
            status: 503,
            body: {
                error: "Payment provider is temporarily unavailable",
                code: "PAYMENT_PROVIDER_UNAVAILABLE",
            },
            retryAfterSeconds: providerResilienceConfig_1.PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS,
        };
    }
    if (error instanceof paymentProvider_1.PaymentProviderUnknownResultError) {
        return {
            status: 504,
            body: {
                error: "Payment provider did not confirm the result; the payment is awaiting confirmation",
                code: "PAYMENT_AWAITING_CONFIRMATION",
            },
        };
    }
    return null;
}
/** HTTP answer for a refund provider failure; null for any other error. */
function refundProviderErrorResponse(error) {
    if (error instanceof refundProvider_1.RefundProviderDeclinedError) {
        return {
            status: 422,
            body: {
                error: "Refund was declined by the provider",
                code: "REFUND_DECLINED",
            },
        };
    }
    if (error instanceof refundProvider_1.RefundProviderDefinitiveError) {
        return {
            status: 422,
            body: {
                error: "Refund failed at the provider",
                code: "REFUND_FAILED",
            },
        };
    }
    if (error instanceof refundProvider_1.RefundProviderCircuitOpenError) {
        return {
            status: 503,
            body: {
                error: "Refund provider is temporarily unavailable",
                code: "REFUND_PROVIDER_UNAVAILABLE",
            },
            retryAfterSeconds: retryAfterSeconds(error.retryAfterMs),
        };
    }
    if (error instanceof refundProvider_1.RefundProviderUnavailableError) {
        return {
            status: 503,
            body: {
                error: "Refund provider is temporarily unavailable",
                code: "REFUND_PROVIDER_UNAVAILABLE",
            },
            retryAfterSeconds: providerResilienceConfig_1.PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS,
        };
    }
    if (error instanceof refundProvider_1.RefundProviderUnknownResultError) {
        return {
            status: 504,
            body: {
                error: "Refund provider did not confirm the result; the refund is awaiting confirmation",
                code: "REFUND_AWAITING_CONFIRMATION",
            },
        };
    }
    return null;
}
/** Writes the mapped answer; the original error and its cause are never exposed. */
function sendProviderErrorResponse(res, mapped) {
    if (mapped.retryAfterSeconds !== undefined) {
        res.setHeader("Retry-After", String(mapped.retryAfterSeconds));
    }
    res.status(mapped.status).json(mapped.body);
}
