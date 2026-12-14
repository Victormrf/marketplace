"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ScenarioSequence = exports.ProcessingLedger = exports.realWait = exports.MAX_LEDGER_MAX_IDENTITIES = exports.DEFAULT_LEDGER_MAX_IDENTITIES = exports.MAX_SCENARIO_SEQUENCE_LENGTH = exports.MAX_SIMULATED_HANG_MS = exports.MAX_SIMULATED_LATENCY_MS = exports.DEFAULT_SIMULATED_HANG_MS = exports.DEFAULT_SIMULATED_LATENCY_MS = exports.REFUND_PROVIDER_SCENARIOS = exports.PAYMENT_PROVIDER_SCENARIOS = void 0;
exports.simulatorAllowedInProduction = simulatorAllowedInProduction;
exports.simulatorLedgerLimit = simulatorLedgerLimit;
exports.providerScenarioConfig = providerScenarioConfig;
const customErrors_1 = require("../utils/customErrors");
exports.PAYMENT_PROVIDER_SCENARIOS = [
    "success",
    "slow",
    "hang",
    "decline",
    "unknown",
    "unknown_after_processing",
    "unavailable",
];
exports.REFUND_PROVIDER_SCENARIOS = [
    "success",
    "slow",
    "hang",
    "decline",
    "definitive_failure",
    "unknown",
    "unknown_after_processing",
    "unavailable",
];
exports.DEFAULT_SIMULATED_LATENCY_MS = 2000;
exports.DEFAULT_SIMULATED_HANG_MS = 300000;
exports.MAX_SIMULATED_LATENCY_MS = 60000;
exports.MAX_SIMULATED_HANG_MS = 3600000;
exports.MAX_SCENARIO_SEQUENCE_LENGTH = 20;
exports.DEFAULT_LEDGER_MAX_IDENTITIES = 10000;
exports.MAX_LEDGER_MAX_IDENTITIES = 1000000;
const realWait = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});
exports.realWait = realWait;
function assertLedgerLimit(maxIdentities) {
    if (!Number.isInteger(maxIdentities) ||
        maxIdentities < 1 ||
        maxIdentities > exports.MAX_LEDGER_MAX_IDENTITIES) {
        throw new customErrors_1.ValidationError(`The processing ledger limit must be an integer between 1 and ${exports.MAX_LEDGER_MAX_IDENTITIES}`);
    }
}
/**
 * In-memory record of what the simulated provider actually processed, by
 * identity (paymentAttemptId or refundId). Processing the same identity again
 * returns the stored reference without a second effect, like an idempotent
 * provider. Share one ledger between simulators to model a provider that
 * recovers after failing.
 *
 * Memory is bounded: past `maxIdentities` the oldest identities are dropped.
 * A dropped identity loses its simulated idempotency, so processing it again
 * counts as a new processing. It lives only in this process and is lost on
 * restart; a real provider keeps this record on its own side.
 */
class ProcessingLedger {
    constructor(maxIdentities = exports.DEFAULT_LEDGER_MAX_IDENTITIES) {
        this.evicted = 0;
        this.entries = new Map();
        assertLedgerLimit(maxIdentities);
        this.maxIdentities = maxIdentities;
    }
    process(identity, makeReference) {
        const existing = this.entries.get(identity);
        if (existing) {
            existing.requested += 1;
            return existing.providerReference;
        }
        const providerReference = makeReference();
        this.entries.set(identity, {
            providerReference,
            processed: 1,
            requested: 1,
        });
        this.evictOldest();
        return providerReference;
    }
    /** Identities currently remembered. */
    get size() {
        return this.entries.size;
    }
    /** Identities dropped because the limit was reached. */
    get evictedCount() {
        return this.evicted;
    }
    evictOldest() {
        // A Map iterates in insertion order, so the first key is the oldest.
        while (this.entries.size > this.maxIdentities) {
            const oldest = this.entries.keys().next().value;
            this.entries.delete(oldest);
            this.evicted += 1;
        }
    }
    /** Effective processings for one identity: 0 or 1. */
    processedCount(identity) {
        var _a, _b;
        return (_b = (_a = this.entries.get(identity)) === null || _a === void 0 ? void 0 : _a.processed) !== null && _b !== void 0 ? _b : 0;
    }
    /** Requests that reached processing for one identity, repeats included. */
    requestedCount(identity) {
        var _a, _b;
        return (_b = (_a = this.entries.get(identity)) === null || _a === void 0 ? void 0 : _a.requested) !== null && _b !== void 0 ? _b : 0;
    }
    referenceFor(identity) {
        var _a, _b;
        return (_b = (_a = this.entries.get(identity)) === null || _a === void 0 ? void 0 : _a.providerReference) !== null && _b !== void 0 ? _b : null;
    }
    /** Total effective processings across the identities still remembered. */
    get totalProcessed() {
        let total = 0;
        for (const entry of this.entries.values()) {
            total += entry.processed;
        }
        return total;
    }
}
exports.ProcessingLedger = ProcessingLedger;
/** Holds the plan and the record of calls shared by the payment and refund simulators. */
class ScenarioSequence {
    constructor(plan, options = {}) {
        var _a;
        this.recorded = [];
        this.count = 0;
        const steps = typeof plan === "string" ? [plan] : [...plan];
        if (steps.length === 0) {
            throw new customErrors_1.ValidationError("A provider scenario plan cannot be empty");
        }
        this.steps = steps;
        this.recordCalls = (_a = options.recordCalls) !== null && _a !== void 0 ? _a : true;
    }
    next() {
        const index = Math.min(this.count, this.steps.length - 1);
        const scenario = this.steps[index];
        this.count += 1;
        if (this.recordCalls) {
            this.recorded.push({ scenario });
        }
        return scenario;
    }
    get callCount() {
        return this.count;
    }
    /** Every call in order; empty when the record is turned off. */
    get calls() {
        return this.recorded.map((call) => (Object.assign({}, call)));
    }
}
exports.ScenarioSequence = ScenarioSequence;
function parsePlan(name, raw, allowed) {
    if (raw === undefined || raw.trim() === "") {
        return ["success"];
    }
    const steps = raw.split(",").map((step) => step.trim());
    if (steps.length > exports.MAX_SCENARIO_SEQUENCE_LENGTH) {
        throw new customErrors_1.ValidationError(`${name} accepts at most ${exports.MAX_SCENARIO_SEQUENCE_LENGTH} scenarios`);
    }
    for (const step of steps) {
        if (!allowed.includes(step)) {
            throw new customErrors_1.ValidationError(`${name} has an invalid scenario; allowed: ${allowed.join(", ")}`);
        }
    }
    return steps;
}
function parseBoundedInteger(name, raw, fallback, min, max) {
    if (raw === undefined || raw.trim() === "") {
        return fallback;
    }
    const value = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
        throw new customErrors_1.ValidationError(`${name} must be an integer between ${min} and ${max}`);
    }
    return value;
}
/**
 * PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true" lets the simulator run with
 * NODE_ENV=production; unset or "false" refuses it. Anything else is an error.
 */
function simulatorAllowedInProduction(env = process.env) {
    const raw = env.PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION;
    if (raw === undefined || raw.trim() === "" || raw.trim() === "false") {
        return false;
    }
    if (raw.trim() === "true") {
        return true;
    }
    throw new customErrors_1.ValidationError("PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION must be true or false");
}
/** Identities each simulated ledger remembers; PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES. */
function simulatorLedgerLimit(env = process.env) {
    return parseBoundedInteger("PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES", env.PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES, exports.DEFAULT_LEDGER_MAX_IDENTITIES, 1, exports.MAX_LEDGER_MAX_IDENTITIES);
}
/** Reads the simulated provider configuration; without variables every call succeeds. */
function providerScenarioConfig(env = process.env) {
    const config = {
        payment: parsePlan("PAYMENT_PROVIDER_SCENARIO", env.PAYMENT_PROVIDER_SCENARIO, exports.PAYMENT_PROVIDER_SCENARIOS),
        refund: parsePlan("REFUND_PROVIDER_SCENARIO", env.REFUND_PROVIDER_SCENARIO, exports.REFUND_PROVIDER_SCENARIOS),
        latencyMs: parseBoundedInteger("PROVIDER_SIMULATED_LATENCY_MS", env.PROVIDER_SIMULATED_LATENCY_MS, exports.DEFAULT_SIMULATED_LATENCY_MS, 0, exports.MAX_SIMULATED_LATENCY_MS),
        hangMs: parseBoundedInteger("PROVIDER_SIMULATED_HANG_MS", env.PROVIDER_SIMULATED_HANG_MS, exports.DEFAULT_SIMULATED_HANG_MS, 1, exports.MAX_SIMULATED_HANG_MS),
    };
    const faulty = [...config.payment, ...config.refund].some((scenario) => scenario !== "success");
    const allowedInProduction = simulatorAllowedInProduction(env);
    if (env.NODE_ENV === "production" && faulty) {
        throw new customErrors_1.ValidationError("Simulated provider scenarios other than success are not allowed when NODE_ENV=production");
    }
    // A simulator approves payments without charging anyone: production needs
    // an explicit opt-in until a real provider is plugged in (phase 11).
    if (env.NODE_ENV === "production" && !allowedInProduction) {
        throw new customErrors_1.ValidationError("The simulated payment and refund providers are not allowed when NODE_ENV=production. " +
            "Configure a real provider, or set PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true " +
            "only for load tests and local production builds; never in a real deploy.");
    }
    return config;
}
