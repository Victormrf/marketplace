import {
  PaymentProviderCircuitOpenError,
  PaymentProviderDefinitiveError,
  PaymentProviderUnavailableError,
  PaymentProviderUnknownResultError,
} from "../providers/paymentProvider";
import { PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS } from "../providers/providerResilienceConfig";
import {
  RefundProviderCircuitOpenError,
  RefundProviderDeclinedError,
  RefundProviderDefinitiveError,
  RefundProviderUnavailableError,
  RefundProviderUnknownResultError,
} from "../providers/refundProvider";

export type ProviderErrorResponse = {
  status: number;
  body: { error: string; code: string };
  retryAfterSeconds?: number;
};

type ResponseWriter = {
  setHeader(name: string, value: string): unknown;
  status(code: number): { json(body: unknown): unknown };
};

function retryAfterSeconds(retryAfterMs: number): number {
  return Math.max(Math.ceil(retryAfterMs / 1000), 1);
}

/** HTTP answer for a payment provider failure; null for any other error. */
export function paymentProviderErrorResponse(
  error: unknown,
): ProviderErrorResponse | null {
  if (error instanceof PaymentProviderDefinitiveError) {
    return {
      status: 402,
      body: {
        error: "Payment was declined by the provider",
        code: "PAYMENT_DECLINED",
      },
    };
  }

  if (error instanceof PaymentProviderCircuitOpenError) {
    return {
      status: 503,
      body: {
        error: "Payment provider is temporarily unavailable",
        code: "PAYMENT_PROVIDER_UNAVAILABLE",
      },
      retryAfterSeconds: retryAfterSeconds(error.retryAfterMs),
    };
  }

  if (error instanceof PaymentProviderUnavailableError) {
    return {
      status: 503,
      body: {
        error: "Payment provider is temporarily unavailable",
        code: "PAYMENT_PROVIDER_UNAVAILABLE",
      },
      retryAfterSeconds: PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  if (error instanceof PaymentProviderUnknownResultError) {
    return {
      status: 504,
      body: {
        error:
          "Payment provider did not confirm the result; the payment is awaiting confirmation",
        code: "PAYMENT_AWAITING_CONFIRMATION",
      },
    };
  }

  return null;
}

/** HTTP answer for a refund provider failure; null for any other error. */
export function refundProviderErrorResponse(
  error: unknown,
): ProviderErrorResponse | null {
  if (error instanceof RefundProviderDeclinedError) {
    return {
      status: 422,
      body: {
        error: "Refund was declined by the provider",
        code: "REFUND_DECLINED",
      },
    };
  }

  if (error instanceof RefundProviderDefinitiveError) {
    return {
      status: 422,
      body: {
        error: "Refund failed at the provider",
        code: "REFUND_FAILED",
      },
    };
  }

  if (error instanceof RefundProviderCircuitOpenError) {
    return {
      status: 503,
      body: {
        error: "Refund provider is temporarily unavailable",
        code: "REFUND_PROVIDER_UNAVAILABLE",
      },
      retryAfterSeconds: retryAfterSeconds(error.retryAfterMs),
    };
  }

  if (error instanceof RefundProviderUnavailableError) {
    return {
      status: 503,
      body: {
        error: "Refund provider is temporarily unavailable",
        code: "REFUND_PROVIDER_UNAVAILABLE",
      },
      retryAfterSeconds: PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }

  if (error instanceof RefundProviderUnknownResultError) {
    return {
      status: 504,
      body: {
        error:
          "Refund provider did not confirm the result; the refund is awaiting confirmation",
        code: "REFUND_AWAITING_CONFIRMATION",
      },
    };
  }

  return null;
}

/** Writes the mapped answer; the original error and its cause are never exposed. */
export function sendProviderErrorResponse(
  res: ResponseWriter,
  mapped: ProviderErrorResponse,
): void {
  if (mapped.retryAfterSeconds !== undefined) {
    res.setHeader("Retry-After", String(mapped.retryAfterSeconds));
  }

  res.status(mapped.status).json(mapped.body);
}
