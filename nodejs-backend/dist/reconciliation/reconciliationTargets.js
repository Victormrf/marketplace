"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.paymentReconciliationTarget = paymentReconciliationTarget;
exports.refundReconciliationTarget = refundReconciliationTarget;
exports.defaultReconciliationTargets = defaultReconciliationTargets;
const paymentAttemptRepository_1 = require("../repositories/paymentAttemptRepository");
const refundRepository_1 = require("../repositories/refundRepository");
const paymentService_1 = require("../services/paymentService");
const refundService_1 = require("../services/refundService");
const providerReconciliation_1 = require("./providerReconciliation");
function paymentReconciliationTarget(repository = new paymentAttemptRepository_1.PaymentAttemptRepository(), service = new paymentService_1.PaymentService(repository)) {
    return {
        source: repository,
        pendingStatus: "CREATED",
        requiresMissingReference: true,
        read: (id) => repository.findById(id),
        provision: (id) => service.provisionAttempt(id),
        declinedStatuses: ["FAILED"],
        isDefinitive: providerReconciliation_1.isPaymentDefinitive,
        isStillPending: providerReconciliation_1.isPaymentStillPending,
    };
}
function refundReconciliationTarget(repository = new refundRepository_1.RefundRepository(), service = new refundService_1.RefundService(repository)) {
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
        isDefinitive: providerReconciliation_1.isRefundDefinitive,
        isStillPending: providerReconciliation_1.isRefundStillPending,
    };
}
/** Default targets: the services use the resilient providers built at module load. */
function defaultReconciliationTargets() {
    return {
        payment: paymentReconciliationTarget(),
        refund: refundReconciliationTarget(),
    };
}
