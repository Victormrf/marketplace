"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ProviderResilienceRuntime = void 0;
const metrics_1 = require("../observability/metrics");
const circuitBreaker_1 = require("../resilience/circuitBreaker");
const resilientCall_1 = require("../resilience/resilientCall");
const logger_1 = require("../utils/logger");
/** One circuit breaker per provider and per process, plus the composed call. */
class ProviderResilienceRuntime {
    constructor(provider, config, rules, dependencies = {}) {
        var _a, _b;
        this.provider = provider;
        this.config = config;
        this.rules = rules;
        this.dependencies = dependencies;
        const log = (_a = dependencies.logger) !== null && _a !== void 0 ? _a : logger_1.logger;
        this.metrics = (_b = dependencies.metrics) !== null && _b !== void 0 ? _b : metrics_1.metrics;
        this.breaker = new circuitBreaker_1.CircuitBreaker({
            failureThreshold: config.breaker.failureThreshold,
            openMs: config.breaker.openMs,
            now: dependencies.now,
            onStateChange: (state) => {
                this.metrics.providerCircuitState(provider, state);
                if (state === "open") {
                    log.warn("provider.circuit.opened", {
                        provider,
                        count: this.breaker.failures,
                        durationMs: config.breaker.openMs,
                    });
                }
                else if (state === "half_open") {
                    log.info("provider.circuit.half_opened", { provider });
                }
                else {
                    log.info("provider.circuit.closed", { provider });
                }
            },
        });
        this.metrics.providerCircuitState(provider, "closed");
    }
    call(operation) {
        return (0, resilientCall_1.runResilient)(operation, {
            timeoutMs: this.config.timeoutMs,
            retry: this.config.retry,
            breaker: this.breaker,
            isRetryable: this.rules.isRetryable,
            countsForBreaker: this.rules.countsForBreaker,
            timeoutError: (error) => this.rules.timeoutError(error.timeoutMs),
            circuitOpenError: (error) => this.rules.circuitOpenError(error.retryAfterMs),
            timers: this.dependencies.timers,
            wait: this.dependencies.wait,
            random: this.dependencies.random,
            onAttempt: (error, timedOut) => {
                let result = "success";
                if (timedOut) {
                    result = "timeout";
                }
                else if (error !== undefined) {
                    result = this.rules.classify(error);
                }
                this.metrics.providerAttempt(this.provider, result);
            },
            onRetry: () => this.metrics.providerRetry(this.provider),
            onRejected: () => this.metrics.providerCircuitRejected(this.provider),
        });
    }
}
exports.ProviderResilienceRuntime = ProviderResilienceRuntime;
