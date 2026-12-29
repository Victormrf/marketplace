import { DevPaymentProvider } from "./paymentProvider";
import type { PaymentProvider } from "./paymentProvider";
import { providerResilienceConfig } from "./providerResilienceConfig";
import type { ProviderResilienceConfig } from "./providerResilienceConfig";
import type { ResilientProviderDependencies } from "./providerResilienceRuntime";
import { DevRefundProvider } from "./refundProvider";
import type { RefundProvider } from "./refundProvider";
import { ResilientPaymentProvider } from "./resilientPaymentProvider";
import { ResilientRefundProvider } from "./resilientRefundProvider";
import {
  ProcessingLedger,
  providerScenarioConfig,
  realWait,
  simulatorLedgerLimit,
} from "./simulatedScenarios";
import type {
  ProviderScenarioConfig,
  SimulatedWait,
} from "./simulatedScenarios";

export type ProviderFactoryOptions = {
  scenarios?: ProviderScenarioConfig;
  resilience?: ProviderResilienceConfig;
  /** Wait used by the simulator for `slow` and `hang`. */
  simulatorWait?: SimulatedWait;
  dependencies?: ResilientProviderDependencies;
  /**
   * Keep every simulator call in `inner.calls`. Default: true, for tests that
   * build providers directly. The instances built at module load, the only
   * ones the API and the job use, turn it off so they do not grow.
   */
  recordSimulatorCalls?: boolean;
};

function boundedLedger(scenarios: ProviderScenarioConfig): ProcessingLedger {
  return new ProcessingLedger(
    scenarios.ledgerMaxIdentities ?? simulatorLedgerLimit(),
  );
}

/** Simulated payment provider wrapped by the resilience decorator, with a bounded ledger. */
export function createPaymentProvider(
  options: ProviderFactoryOptions = {},
): PaymentProvider {
  const scenarios = options.scenarios ?? providerScenarioConfig();

  return new ResilientPaymentProvider(
    new DevPaymentProvider({
      scenario: scenarios.payment,
      // The simulator has no later confirmation, so it settles at once.
      captureStatus: "captured",
      latencyMs: scenarios.latencyMs,
      hangMs: scenarios.hangMs,
      wait: options.simulatorWait ?? realWait,
      ledger: boundedLedger(scenarios),
      recordCalls: options.recordSimulatorCalls ?? true,
    }),
    options.resilience ?? providerResilienceConfig(),
    options.dependencies,
  );
}

/** Simulated refund provider wrapped by the resilience decorator, with a bounded ledger. */
export function createRefundProvider(
  options: ProviderFactoryOptions = {},
): RefundProvider {
  const scenarios = options.scenarios ?? providerScenarioConfig();

  return new ResilientRefundProvider(
    new DevRefundProvider({
      scenario: scenarios.refund,
      latencyMs: scenarios.latencyMs,
      hangMs: scenarios.hangMs,
      wait: options.simulatorWait ?? realWait,
      ledger: boundedLedger(scenarios),
      recordCalls: options.recordSimulatorCalls ?? true,
    }),
    options.resilience ?? providerResilienceConfig(),
    options.dependencies,
  );
}

/**
 * Built once at module load from the environment; services use them by
 * default. They live as long as the process, so the simulator keeps no call
 * record.
 */
export const paymentProvider: PaymentProvider = createPaymentProvider({
  recordSimulatorCalls: false,
});
export const refundProvider: RefundProvider = createRefundProvider({
  recordSimulatorCalls: false,
});
