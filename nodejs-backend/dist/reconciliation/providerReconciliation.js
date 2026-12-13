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
var __await = (this && this.__await) || function (v) { return this instanceof __await ? (this.v = v, this) : new __await(v); }
var __asyncGenerator = (this && this.__asyncGenerator) || function (thisArg, _arguments, generator) {
    if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
    var g = generator.apply(thisArg, _arguments || []), i, q = [];
    return i = Object.create((typeof AsyncIterator === "function" ? AsyncIterator : Object).prototype), verb("next"), verb("throw"), verb("return", awaitReturn), i[Symbol.asyncIterator] = function () { return this; }, i;
    function awaitReturn(f) { return function (v) { return Promise.resolve(v).then(f, reject); }; }
    function verb(n, f) { if (g[n]) { i[n] = function (v) { return new Promise(function (a, b) { q.push([n, v, a, b]) > 1 || resume(n, v); }); }; if (f) i[n] = f(i[n]); } }
    function resume(n, v) { try { step(g[n](v)); } catch (e) { settle(q[0][3], e); } }
    function step(r) { r.value instanceof __await ? Promise.resolve(r.value.v).then(fulfill, reject) : settle(q[0][2], r); }
    function fulfill(value) { resume("next", value); }
    function reject(value) { resume("throw", value); }
    function settle(f, v) { if (f(v), q.shift(), q.length) resume(q[0][0], q[0][1]); }
};
var __asyncValues = (this && this.__asyncValues) || function (o) {
    if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
    var m = o[Symbol.asyncIterator], i;
    return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function () { return this; }, i);
    function verb(n) { i[n] = o[n] && function (v) { return new Promise(function (resolve, reject) { v = o[n](v), settle(resolve, reject, v.done, v.value); }); }; }
    function settle(resolve, reject, d, v) { Promise.resolve(v).then(function(v) { resolve({ value: v, done: d }); }, reject); }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.RECONCILIATION_KINDS = void 0;
exports.isPaymentStillPending = isPaymentStillPending;
exports.isRefundStillPending = isRefundStillPending;
exports.isPaymentDefinitive = isPaymentDefinitive;
exports.isRefundDefinitive = isRefundDefinitive;
exports.discoverReconcilable = discoverReconcilable;
exports.reconcileRecord = reconcileRecord;
exports.runProviderReconciliation = runProviderReconciliation;
const metrics_1 = require("../observability/metrics");
const paymentProvider_1 = require("../providers/paymentProvider");
const refundProvider_1 = require("../providers/refundProvider");
const customErrors_1 = require("../utils/customErrors");
const logger_1 = require("../utils/logger");
exports.RECONCILIATION_KINDS = [
    "payment",
    "refund",
];
/** Payment errors that leave the attempt for a later run (C2). */
function isPaymentStillPending(error) {
    return (error instanceof paymentProvider_1.PaymentProviderUnknownResultError ||
        error instanceof paymentProvider_1.PaymentProviderUnavailableError ||
        error instanceof paymentProvider_1.PaymentProviderCircuitOpenError);
}
/** Refund errors that leave the refund for a later run (C2). */
function isRefundStillPending(error) {
    return (error instanceof refundProvider_1.RefundProviderUnknownResultError ||
        error instanceof refundProvider_1.RefundProviderUnavailableError ||
        error instanceof refundProvider_1.RefundProviderCircuitOpenError);
}
function isPaymentDefinitive(error) {
    return error instanceof paymentProvider_1.PaymentProviderDefinitiveError;
}
function isRefundDefinitive(error) {
    return (error instanceof refundProvider_1.RefundProviderDeclinedError ||
        error instanceof refundProvider_1.RefundProviderDefinitiveError);
}
/**
 * Yields every candidate created before the cutoff, oldest first, one bounded
 * page at a time. Records resolved meanwhile simply drop out of later pages.
 */
function discoverReconcilable(source, createdBefore, batchSize) {
    return __asyncGenerator(this, arguments, function* discoverReconcilable_1() {
        let cursor = null;
        while (true) {
            const page = yield __await(source.findReconcilable(createdBefore, cursor, batchSize));
            for (const candidate of page) {
                yield yield __await(candidate);
            }
            if (page.length < batchSize) {
                return yield __await(void 0);
            }
            const last = page[page.length - 1];
            cursor = { createdAt: last.createdAt, id: last.id };
        }
    });
}
function isPending(state, target) {
    if (state === null) {
        return false;
    }
    if (target.resume && state.status === target.resume.status) {
        return true;
    }
    return (state.status === target.pendingStatus &&
        (!target.requiresMissingReference || state.providerReference === null));
}
/**
 * Repeats the provisioning call with the same identity (C1). Only a provider
 * answer changes state (C2); conditional writes in the repositories keep a
 * concurrent run or request from applying the outcome twice (C5). A record
 * in the target's resume status is first moved on by its own call.
 */
function reconcileRecord(id, target, changedBefore) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        const before = yield target.read(id);
        if (!isPending(before, target)) {
            return "skipped";
        }
        // Discovery looks at creation. A record changed within the grace period,
        // such as a refund another run just moved out of REQUESTED, may be in the
        // middle of its own provider call, so it is left alone.
        if (changedBefore && before.updatedAt >= changedBefore) {
            return "skipped";
        }
        // Keep the value, not the object: the read may be a live reference.
        const statusBefore = before.status;
        const resuming = ((_a = target.resume) === null || _a === void 0 ? void 0 : _a.status) === statusBefore;
        try {
            if (resuming && target.resume) {
                yield target.resume.call(id);
            }
            else {
                yield target.provision(id);
            }
            return "reconciled";
        }
        catch (error) {
            if (target.isStillPending(error)) {
                return "still_pending";
            }
            if (target.isDefinitive(error)) {
                const after = yield target.read(id);
                return after && target.declinedStatuses.includes(after.status)
                    ? "declined"
                    : "skipped";
            }
            if (error instanceof customErrors_1.ConflictError ||
                error instanceof customErrors_1.ObjectNotFoundError) {
                // Expected only when the record moved on concurrently: another run won
                // the move out of the resume status, or settled it meanwhile.
                const after = yield target.read(id);
                const movedOn = !isPending(after, target) || after.status !== statusBefore;
                return movedOn ? "skipped" : "error";
            }
            return "error";
        }
    });
}
function emptyCounts() {
    return {
        reconciled: 0,
        declined: 0,
        still_pending: 0,
        skipped: 0,
        error: 0,
        stale_manual_review: 0,
        would_reconcile: 0,
    };
}
/**
 * One sequential pass over the selected kinds; a failing record never stops
 * the run. A record older than `staleAfterMs` is never sent to the provider:
 * its idempotency key may have expired there, so a repeat could charge or
 * refund again. It is reported as `stale_manual_review` and left as it is.
 */
function runProviderReconciliation(options) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a, e_1, _b, _c;
        var _d, _e, _f, _g, _h;
        const now = (_d = options.now) !== null && _d !== void 0 ? _d : (() => new Date());
        const metrics = (_e = options.metrics) !== null && _e !== void 0 ? _e : metrics_1.metrics;
        const log = (_f = options.logger) !== null && _f !== void 0 ? _f : logger_1.logger;
        const kinds = (_g = options.kinds) !== null && _g !== void 0 ? _g : exports.RECONCILIATION_KINDS;
        const dryRun = (_h = options.dryRun) !== null && _h !== void 0 ? _h : false;
        const startedAt = now();
        const createdBefore = new Date(startedAt.getTime() - options.config.minAgeMs);
        const staleBefore = new Date(startedAt.getTime() - options.config.staleAfterMs);
        const summary = {
            dryRun,
            startedAt: startedAt.toISOString(),
            durationMs: 0,
            counts: { payment: emptyCounts(), refund: emptyCounts() },
            stale: { payment: 0, refund: 0 },
            records: [],
        };
        log.info("reconciliation.run.started", { dryRun });
        for (const kind of kinds) {
            const target = options.targets[kind];
            try {
                for (var _j = true, _k = (e_1 = void 0, __asyncValues(discoverReconcilable(target.source, createdBefore, options.config.batchSize))), _l; _l = yield _k.next(), _a = _l.done, !_a; _j = true) {
                    _c = _l.value;
                    _j = false;
                    const candidate = _c;
                    const stale = candidate.createdAt < staleBefore;
                    if (stale) {
                        summary.stale[kind] += 1;
                        log.warn("reconciliation.record.stale", {
                            provider: kind,
                            recordId: candidate.id,
                            durationMs: startedAt.getTime() - candidate.createdAt.getTime(),
                            dryRun,
                        });
                        if (!dryRun) {
                            metrics.reconciliationStale(kind);
                        }
                    }
                    let result;
                    if (stale) {
                        // No provider call, in a dry run or not (revised C4).
                        result = "stale_manual_review";
                        if (!dryRun) {
                            metrics.reconciliationRecord(kind, result);
                        }
                    }
                    else if (dryRun) {
                        result = "would_reconcile";
                    }
                    else {
                        try {
                            result = yield reconcileRecord(candidate.id, target, createdBefore);
                        }
                        catch (_m) {
                            // A failed read must not stop the remaining records.
                            result = "error";
                        }
                        metrics.reconciliationRecord(kind, result);
                    }
                    summary.counts[kind][result] += 1;
                    summary.records.push({ kind, id: candidate.id, result, stale });
                }
            }
            catch (e_1_1) { e_1 = { error: e_1_1 }; }
            finally {
                try {
                    if (!_j && !_a && (_b = _k.return)) yield _b.call(_k);
                }
                finally { if (e_1) throw e_1.error; }
            }
        }
        summary.durationMs = now().getTime() - startedAt.getTime();
        log.info("reconciliation.run.completed", {
            dryRun,
            count: summary.records.length,
            durationMs: summary.durationMs,
        });
        return summary;
    });
}
