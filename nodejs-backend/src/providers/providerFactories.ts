import { DevPaymentProvider } from "./paymentProvider";
import type { PaymentProvider } from "./paymentProvider";
import { providerResilienceConfig } from "./providerResilienceConfig";
import type { ProviderResilienceConfig } from "./providerResilienceConfig";
import type { ResilientProviderDependencies } from "./providerResilienceRuntime";
import { DevRefundProvider } from "./refundProvider";
import type { RefundProvider } from "./refundProvider";
import { ResilientPaymentProvider } from "./resilientPaymentProvider";
import { ResilientRefundProvider } from "./resilientRefundProvider";
import { providerScenarioConfig, realWait } from "./simulatedScenarios";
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
};

/** Simulated payment provider wrapped by the resilience decorator. */
export function createPaymentProvider(
  options: ProviderFactoryOptions = {},
): PaymentProvider {
  const scenarios = options.scenarios ?? providerScenarioConfig();

  return new ResilientPaymentProvider(
    new DevPaymentProvider({
      scenario: scenarios.payment,
      latencyMs: scenarios.latencyMs,
      hangMs: scenarios.hangMs,
      wait: options.simulatorWait ?? realWait,
    }),
    options.resilience ?? providerResilienceConfig(),
    options.dependencies,
  );
}

/** Simulated refund provider wrapped by the resilience decorator. */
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
    }),
    options.resilience ?? providerResilienceConfig(),
    options.dependencies,
  );
}

/** Built once at module load from the environment; services use them by default. */
export const paymentProvider: PaymentProvider = createPaymentProvider();
export const refundProvider: RefundProvider = createRefundProvider();
