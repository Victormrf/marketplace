import { ValidationError } from "../utils/customErrors";

export const PAYMENT_PROVIDER_SCENARIOS = [
  "success",
  "slow",
  "hang",
  "decline",
  "unknown",
  "unknown_after_processing",
  "unavailable",
] as const;

export const REFUND_PROVIDER_SCENARIOS = [
  "success",
  "slow",
  "hang",
  "decline",
  "definitive_failure",
  "unknown",
  "unknown_after_processing",
  "unavailable",
] as const;

export type PaymentProviderScenario =
  (typeof PAYMENT_PROVIDER_SCENARIOS)[number];
export type RefundProviderScenario = (typeof REFUND_PROVIDER_SCENARIOS)[number];

/** A single scenario, or a sequence consumed call by call that repeats its last item. */
export type ScenarioPlan<TScenario extends string> =
  TScenario | readonly TScenario[];

export type SimulatedWait = (ms: number) => Promise<void>;

export type SimulatedProviderCall<TScenario extends string> = {
  scenario: TScenario;
};

export const DEFAULT_SIMULATED_LATENCY_MS = 2_000;
export const DEFAULT_SIMULATED_HANG_MS = 300_000;
export const MAX_SIMULATED_LATENCY_MS = 60_000;
export const MAX_SIMULATED_HANG_MS = 3_600_000;
export const MAX_SCENARIO_SEQUENCE_LENGTH = 20;

export const realWait: SimulatedWait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * In-memory record of what the simulated provider actually processed, by
 * identity (paymentAttemptId or refundId). Processing the same identity again
 * returns the stored reference without a second effect, like an idempotent
 * provider. Share one ledger between simulators to model a provider that
 * recovers after failing.
 */
export class ProcessingLedger {
  private readonly entries = new Map<
    string,
    { providerReference: string; processed: number; requested: number }
  >();

  process(identity: string, makeReference: () => string): string {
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

    return providerReference;
  }

  /** Effective processings for one identity: 0 or 1. */
  processedCount(identity: string): number {
    return this.entries.get(identity)?.processed ?? 0;
  }

  /** Requests that reached processing for one identity, repeats included. */
  requestedCount(identity: string): number {
    return this.entries.get(identity)?.requested ?? 0;
  }

  referenceFor(identity: string): string | null {
    return this.entries.get(identity)?.providerReference ?? null;
  }

  /** Total effective processings across all identities. */
  get totalProcessed(): number {
    let total = 0;

    for (const entry of this.entries.values()) {
      total += entry.processed;
    }

    return total;
  }
}

export type SimulatedProviderTiming = {
  latencyMs?: number;
  hangMs?: number;
  wait?: SimulatedWait;
  /** Shared processing record; each simulator creates its own by default. */
  ledger?: ProcessingLedger;
};

/** Holds the plan and the record of calls shared by the payment and refund simulators. */
export class ScenarioSequence<TScenario extends string> {
  private readonly steps: readonly TScenario[];
  private readonly recorded: SimulatedProviderCall<TScenario>[] = [];

  constructor(plan: ScenarioPlan<TScenario>) {
    const steps: readonly TScenario[] =
      typeof plan === "string" ? [plan] : [...plan];

    if (steps.length === 0) {
      throw new ValidationError("A provider scenario plan cannot be empty");
    }

    this.steps = steps;
  }

  next(): TScenario {
    const index = Math.min(this.recorded.length, this.steps.length - 1);
    const scenario = this.steps[index];

    this.recorded.push({ scenario });

    return scenario;
  }

  get callCount(): number {
    return this.recorded.length;
  }

  get calls(): SimulatedProviderCall<TScenario>[] {
    return this.recorded.map((call) => ({ ...call }));
  }
}

export type ProviderScenarioConfig = {
  payment: readonly PaymentProviderScenario[];
  refund: readonly RefundProviderScenario[];
  latencyMs: number;
  hangMs: number;
};

function parsePlan<TScenario extends string>(
  name: string,
  raw: string | undefined,
  allowed: readonly TScenario[],
): TScenario[] {
  if (raw === undefined || raw.trim() === "") {
    return ["success" as TScenario];
  }

  const steps = raw.split(",").map((step) => step.trim());

  if (steps.length > MAX_SCENARIO_SEQUENCE_LENGTH) {
    throw new ValidationError(
      `${name} accepts at most ${MAX_SCENARIO_SEQUENCE_LENGTH} scenarios`,
    );
  }

  for (const step of steps) {
    if (!(allowed as readonly string[]).includes(step)) {
      throw new ValidationError(
        `${name} has an invalid scenario; allowed: ${allowed.join(", ")}`,
      );
    }
  }

  return steps as TScenario[];
}

function parseDuration(
  name: string,
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }

  const value = Number(raw);

  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new ValidationError(
      `${name} must be an integer between ${min} and ${max}`,
    );
  }

  return value;
}

/** Reads the simulated provider configuration; without variables every call succeeds. */
export function providerScenarioConfig(
  env: NodeJS.ProcessEnv = process.env,
): ProviderScenarioConfig {
  const config: ProviderScenarioConfig = {
    payment: parsePlan(
      "PAYMENT_PROVIDER_SCENARIO",
      env.PAYMENT_PROVIDER_SCENARIO,
      PAYMENT_PROVIDER_SCENARIOS,
    ),
    refund: parsePlan(
      "REFUND_PROVIDER_SCENARIO",
      env.REFUND_PROVIDER_SCENARIO,
      REFUND_PROVIDER_SCENARIOS,
    ),
    latencyMs: parseDuration(
      "PROVIDER_SIMULATED_LATENCY_MS",
      env.PROVIDER_SIMULATED_LATENCY_MS,
      DEFAULT_SIMULATED_LATENCY_MS,
      0,
      MAX_SIMULATED_LATENCY_MS,
    ),
    hangMs: parseDuration(
      "PROVIDER_SIMULATED_HANG_MS",
      env.PROVIDER_SIMULATED_HANG_MS,
      DEFAULT_SIMULATED_HANG_MS,
      1,
      MAX_SIMULATED_HANG_MS,
    ),
  };

  const faulty = [...config.payment, ...config.refund].some(
    (scenario) => scenario !== "success",
  );

  if (env.NODE_ENV === "production" && faulty) {
    throw new ValidationError(
      "Simulated provider scenarios other than success are not allowed when NODE_ENV=production",
    );
  }

  return config;
}
