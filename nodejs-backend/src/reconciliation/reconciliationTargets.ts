import { PaymentAttemptRepository } from "../repositories/paymentAttemptRepository";
import { RefundRepository } from "../repositories/refundRepository";
import { PaymentService } from "../services/paymentService";
import { RefundService } from "../services/refundService";
import {
  isPaymentDefinitive,
  isPaymentStillPending,
  isRefundDefinitive,
  isRefundStillPending,
} from "./providerReconciliation";
import type {
  ReconciliationKind,
  ReconciliationTarget,
} from "./providerReconciliation";

export function paymentReconciliationTarget(
  repository: PaymentAttemptRepository = new PaymentAttemptRepository(),
  service: Pick<PaymentService, "provisionAttempt"> = new PaymentService(
    repository,
  ),
): ReconciliationTarget {
  return {
    source: repository,
    pendingStatus: "CREATED",
    requiresMissingReference: true,
    read: (id) => repository.findById(id),
    provision: (id) => service.provisionAttempt(id),
    declinedStatuses: ["FAILED"],
    isDefinitive: isPaymentDefinitive,
    isStillPending: isPaymentStillPending,
  };
}

export function refundReconciliationTarget(
  repository: RefundRepository = new RefundRepository(),
  service: Pick<
    RefundService,
    "provisionRefund" | "resumeRequestedRefund"
  > = new RefundService(repository),
): ReconciliationTarget {
  return {
    source: repository,
    pendingStatus: "PROCESSING",
    requiresMissingReference: false,
    read: (id) => repository.findById(id),
    provision: (id) => service.provisionRefund(id),
    resume: {
      status: "REQUESTED",
      call: (id) => service.resumeRequestedRefund(id),
    },
    declinedStatuses: ["DECLINED", "FAILED"],
    isDefinitive: isRefundDefinitive,
    isStillPending: isRefundStillPending,
  };
}

/** Default targets: the services use the resilient providers built at module load. */
export function defaultReconciliationTargets(): Record<
  ReconciliationKind,
  ReconciliationTarget
> {
  return {
    payment: paymentReconciliationTarget(),
    refund: refundReconciliationTarget(),
  };
}
