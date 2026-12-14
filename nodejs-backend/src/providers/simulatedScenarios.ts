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
export const DEFAULT_LEDGER_MAX_IDENTITIES = 10_000;
export const MAX_LEDGER_MAX_IDENTITIES = 1_000_000;

export const realWait: SimulatedWait = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function assertLedgerLimit(maxIdentities: number): void {
  if (
    !Number.isInteger(maxIdentities) ||
    maxIdentities < 1 ||
    maxIdentities > MAX_LEDGER_MAX_IDENTITIES
  ) {
    throw new ValidationError(
      `The processing ledger limit must be an integer between 1 and ${MAX_LEDGER_MAX_IDENTITIES}`,
    );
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
export class ProcessingLedger {
  readonly maxIdentities: number;
  private evicted = 0;
  private readonly entries = new Map<
    string,
    { providerReference: string; processed: number; requested: number }
  >();

  constructor(maxIdentities: number = DEFAULT_LEDGER_MAX_IDENTITIES) {
    assertLedgerLimit(maxIdentities);
    this.maxIdentities = maxIdentities;
  }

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
    this.evictOldest();

    return providerReference;
  }

  /** Identities currently remembered. */
  get size(): number {
    return this.entries.size;
  }

  /** Identities dropped because the limit was reached. */
  get evictedCount(): number {
    return this.evicted;
  }

  private evictOldest(): void {
    // A Map iterates in insertion order, so the first key is the oldest.
    while (this.entries.size > this.maxIdentities) {
      const oldest = this.entries.keys().next().value as string;

      this.entries.delete(oldest);
      this.evicted += 1;
    }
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

  /** Total effective processings across the identities still remembered. */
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
  /**
   * Keep every call in `calls` for tests. On by default for a simulator built
   * directly; the factories turn it off so a long-running API does not grow.
   */
  recordCalls?: boolean;
};

export type ScenarioSequenceOptions = {
  /** Keep every call in `calls`; the count is kept either way. Default: true. */
  recordCalls?: boolean;
};

/** Holds the plan and the record of calls shared by the payment and refund simulators. */
export class ScenarioSequence<TScenario extends string> {
  private readonly steps: readonly TScenario[];
  private readonly recordCalls: boolean;
  private readonly recorded: SimulatedProviderCall<TScenario>[] = [];
  private count = 0;

  constructor(
    plan: ScenarioPlan<TScenario>,
    options: ScenarioSequenceOptions = {},
  ) {
    const steps: readonly TScenario[] =
      typeof plan === "string" ? [plan] : [...plan];

    if (steps.length === 0) {
      throw new ValidationError("A provider scenario plan cannot be empty");
    }

    this.steps = steps;
    this.recordCalls = options.recordCalls ?? true;
  }

  next(): TScenario {
    const index = Math.min(this.count, this.steps.length - 1);
    const scenario = this.steps[index];

    this.count += 1;

    if (this.recordCalls) {
      this.recorded.push({ scenario });
    }

    return scenario;
  }

  get callCount(): number {
    return this.count;
  }

  /** Every call in order; empty when the record is turned off. */
  get calls(): SimulatedProviderCall<TScenario>[] {
    return this.recorded.map((call) => ({ ...call }));
  }
}

export type ProviderScenarioConfig = {
  payment: readonly PaymentProviderScenario[];
  refund: readonly RefundProviderScenario[];
  latencyMs: number;
  hangMs: number;
  /** Overrides PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES for the factories. */
  ledgerMaxIdentities?: number;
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

function parseBoundedInteger(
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

/**
 * PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true" lets the simulator run with
 * NODE_ENV=production; unset or "false" refuses it. Anything else is an error.
 */
export function simulatorAllowedInProduction(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION;

  if (raw === undefined || raw.trim() === "" || raw.trim() === "false") {
    return false;
  }

  if (raw.trim() === "true") {
    return true;
  }

  throw new ValidationError(
    "PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION must be true or false",
  );
}

/** Identities each simulated ledger remembers; PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES. */
export function simulatorLedgerLimit(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return parseBoundedInteger(
    "PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES",
    env.PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES,
    DEFAULT_LEDGER_MAX_IDENTITIES,
    1,
    MAX_LEDGER_MAX_IDENTITIES,
  );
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
    latencyMs: parseBoundedInteger(
      "PROVIDER_SIMULATED_LATENCY_MS",
      env.PROVIDER_SIMULATED_LATENCY_MS,
      DEFAULT_SIMULATED_LATENCY_MS,
      0,
      MAX_SIMULATED_LATENCY_MS,
    ),
    hangMs: parseBoundedInteger(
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
  const allowedInProduction = simulatorAllowedInProduction(env);

  if (env.NODE_ENV === "production" && faulty) {
    throw new ValidationError(
      "Simulated provider scenarios other than success are not allowed when NODE_ENV=production",
    );
  }

  // A simulator approves payments without charging anyone: production needs
  // an explicit opt-in until a real provider is plugged in (phase 11).
  if (env.NODE_ENV === "production" && !allowedInProduction) {
    throw new ValidationError(
      "The simulated payment and refund providers are not allowed when NODE_ENV=production. " +
        "Configure a real provider, or set PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true " +
        "only for load tests and local production builds; never in a real deploy.",
    );
  }

  return config;
}
