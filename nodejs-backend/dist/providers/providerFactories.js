"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.refundProvider = exports.paymentProvider = void 0;
exports.createPaymentProvider = createPaymentProvider;
exports.createRefundProvider = createRefundProvider;
const paymentProvider_1 = require("./paymentProvider");
const providerResilienceConfig_1 = require("./providerResilienceConfig");
const refundProvider_1 = require("./refundProvider");
const resilientPaymentProvider_1 = require("./resilientPaymentProvider");
const resilientRefundProvider_1 = require("./resilientRefundProvider");
const simulatedScenarios_1 = require("./simulatedScenarios");
function boundedLedger(scenarios) {
    var _a;
    return new simulatedScenarios_1.ProcessingLedger((_a = scenarios.ledgerMaxIdentities) !== null && _a !== void 0 ? _a : (0, simulatedScenarios_1.simulatorLedgerLimit)());
}
/** Simulated payment provider wrapped by the resilience decorator, with a bounded ledger. */
function createPaymentProvider(options = {}) {
    var _a, _b, _c, _d;
    const scenarios = (_a = options.scenarios) !== null && _a !== void 0 ? _a : (0, simulatedScenarios_1.providerScenarioConfig)();
    return new resilientPaymentProvider_1.ResilientPaymentProvider(new paymentProvider_1.DevPaymentProvider({
        scenario: scenarios.payment,
        // The simulator has no later confirmation, so it settles at once.
        captureStatus: "captured",
        latencyMs: scenarios.latencyMs,
        hangMs: scenarios.hangMs,
        wait: (_b = options.simulatorWait) !== null && _b !== void 0 ? _b : simulatedScenarios_1.realWait,
        ledger: boundedLedger(scenarios),
        recordCalls: (_c = options.recordSimulatorCalls) !== null && _c !== void 0 ? _c : true,
    }), (_d = options.resilience) !== null && _d !== void 0 ? _d : (0, providerResilienceConfig_1.providerResilienceConfig)(), options.dependencies);
}
/** Simulated refund provider wrapped by the resilience decorator, with a bounded ledger. */
function createRefundProvider(options = {}) {
    var _a, _b, _c, _d;
    const scenarios = (_a = options.scenarios) !== null && _a !== void 0 ? _a : (0, simulatedScenarios_1.providerScenarioConfig)();
    return new resilientRefundProvider_1.ResilientRefundProvider(new refundProvider_1.DevRefundProvider({
        scenario: scenarios.refund,
        latencyMs: scenarios.latencyMs,
        hangMs: scenarios.hangMs,
        wait: (_b = options.simulatorWait) !== null && _b !== void 0 ? _b : simulatedScenarios_1.realWait,
        ledger: boundedLedger(scenarios),
        recordCalls: (_c = options.recordSimulatorCalls) !== null && _c !== void 0 ? _c : true,
    }), (_d = options.resilience) !== null && _d !== void 0 ? _d : (0, providerResilienceConfig_1.providerResilienceConfig)(), options.dependencies);
}
/**
 * Built once at module load from the environment; services use them by
 * default. They live as long as the process, so the simulator keeps no call
 * record.
 */
exports.paymentProvider = createPaymentProvider({
    recordSimulatorCalls: false,
});
exports.refundProvider = createRefundProvider({
    recordSimulatorCalls: false,
});
