import { providerResilienceConfig } from "../providers/providerResilienceConfig";
import {
  providerScenarioConfig,
  simulatorAllowedInProduction,
  simulatorLedgerLimit,
} from "../providers/simulatedScenarios";
import { reconciliationConfig } from "../reconciliation/reconciliationConfig";
import { ValidationError } from "../utils/customErrors";
import { corsAllowedOrigins } from "./cors";
import { databasePoolConfig } from "./databasePool";
import { deliveryQueueConfig, discoveryInterval } from "./deliveryQueueConfig";
import { demoSellerPassword } from "./demoSellerPassword";
import { frontendProxySecret } from "./frontendProxy";
import { instanceId, trustProxyHops } from "./instance";
import { productDetailCacheConfig } from "./productDetailCacheConfig";
import { rateLimitConfig } from "./rateLimitConfig";
import { shutdownTimeoutMs } from "./shutdown";

// Imports here must stay free of side effects: nothing that opens a
// connection or reads the environment while loading.

export const NODE_ENVIRONMENTS = ["development", "test", "production"] as const;
export type NodeEnvironment = (typeof NODE_ENVIRONMENTS)[number];

export const MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;

/**
 * Secrets written in this repository (tests, e2e, example files). They are
 * public, so production refuses them whatever their length.
 */
export const PUBLIC_JWT_SECRETS: readonly string[] = [
  "dev-only-jwt-secret-change-me-before-any-deploy",
  "test-only-jwt-secret-never-use-in-production",
  "e2e-local-only-not-a-production-secret",
  "logging-tests-only-not-a-real-secret",
  "step4-auth-test-secret",
  "dashboard-test-secret",
  "deliveries-test-secret",
  "metrics-test-only",
  "orders-test-secret",
  "payments-test-secret",
  "provider-reconciliation-secret",
  "provider-resilience-http-secret",
  "rate-limit-test-secret",
  "refunds-test-secret",
  "reviews-test-secret",
];

/** What a process does, so each one validates only the variables it uses. */
export type ProcessKind =
  | "api"
  | "delivery-worker"
  | "delivery-discovery-worker"
  | "delivery-discovery-configure"
  | "delivery-publisher"
  | "delivery-queue-admin"
  | "delivery-status-updater"
  | "provider-reconciliation"
  | "unpaid-order-cancellation"
  | "demo-catalog";

export type EnvironmentReport = {
  /** One line per failed check: variable names and reason, never a value. */
  errors: string[];
  warnings: string[];
};

type Check = {
  variables: readonly string[];
  run: (env: NodeJS.ProcessEnv) => unknown;
};

/** NODE_ENV; unset means development and any other name is an error. */
export function nodeEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): NodeEnvironment {
  const raw = env.NODE_ENV;

  if (raw === undefined || raw === "") {
    return "development";
  }

  const known = NODE_ENVIRONMENTS.find((name) => name === raw);

  if (!known) {
    throw new ValidationError(
      `NODE_ENV must be one of ${NODE_ENVIRONMENTS.join(", ")}`,
    );
  }

  return known;
}

function requireValidPort(env: NodeJS.ProcessEnv): void {
  const raw = env.PORT;

  if (raw === undefined || raw === "") {
    return;
  }

  if (!/^\d+$/.test(raw) || Number(raw) > 65_535) {
    throw new ValidationError("PORT must be an integer between 0 and 65535");
  }
}

function requireProductionJwtSecret(env: NodeJS.ProcessEnv): void {
  const secret = env.JWT_SECRET?.trim() ?? "";

  if (secret === "") {
    throw new ValidationError(
      "JWT_SECRET is required when NODE_ENV=production",
    );
  }

  if (PUBLIC_JWT_SECRETS.includes(secret)) {
    throw new ValidationError(
      "JWT_SECRET is a development or test value published in the repository",
    );
  }

  if (secret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH) {
    throw new ValidationError(
      `JWT_SECRET must have at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters when NODE_ENV=production`,
    );
  }
}

/** Behind a proxy, without trusted hops, every client shares one login counter. */
function requireTrustedProxyForRateLimit(env: NodeJS.ProcessEnv): void {
  if (env.RATE_LIMIT_ENABLED?.trim() !== "true") {
    return;
  }

  let hops: number;

  try {
    hops = trustProxyHops(env);
  } catch {
    // Already reported by the TRUST_PROXY_HOPS check.
    return;
  }

  if (hops < 1) {
    throw new ValidationError(
      "RATE_LIMIT_ENABLED=true requires TRUST_PROXY_HOPS of at least 1 when NODE_ENV=production",
    );
  }
}

/** Without it, every visitor of the frontend shares one login counter. */
function requireProxySecretForRateLimit(env: NodeJS.ProcessEnv): void {
  if (
    env.RATE_LIMIT_ENABLED?.trim() === "true" &&
    !env.FRONTEND_PROXY_SECRET?.trim()
  ) {
    throw new ValidationError(
      "RATE_LIMIT_ENABLED=true requires FRONTEND_PROXY_SECRET when NODE_ENV=production",
    );
  }
}

function requireDatabaseUrl(env: NodeJS.ProcessEnv): void {
  if (!env.DATABASE_URL?.trim()) {
    throw new ValidationError("DATABASE_URL is required");
  }
}

function requireExplicitConnectionLimit(env: NodeJS.ProcessEnv): void {
  let source: string;

  try {
    source = databasePoolConfig(env).connectionLimitSource;
  } catch {
    // Already reported by the pool check.
    return;
  }

  if (source === "default") {
    throw new ValidationError(
      "DATABASE_CONNECTION_LIMIT, or connection_limit in DATABASE_URL, must be set when NODE_ENV=production",
    );
  }
}

const NODE_ENV_CHECK: Check = { variables: ["NODE_ENV"], run: nodeEnvironment };

// Every process loads src/config/db.ts, which reads the pool settings.
const DATABASE_POOL_CHECK: Check = {
  variables: [
    "DATABASE_URL",
    "DATABASE_CONNECTION_LIMIT",
    "DATABASE_POOL_TIMEOUT_S",
  ],
  run: databasePoolConfig,
};

const DATABASE_URL_CHECK: Check = {
  variables: ["DATABASE_URL"],
  run: requireDatabaseUrl,
};

const API_CHECKS: readonly Check[] = [
  { variables: ["PORT"], run: requireValidPort },
  { variables: ["CORS_ALLOWED_ORIGINS"], run: corsAllowedOrigins },
  { variables: ["TRUST_PROXY_HOPS"], run: trustProxyHops },
  { variables: ["FRONTEND_PROXY_SECRET"], run: frontendProxySecret },
  { variables: ["INSTANCE_ID"], run: instanceId },
  { variables: ["SHUTDOWN_TIMEOUT_MS"], run: shutdownTimeoutMs },
  {
    variables: [
      "RATE_LIMIT_ENABLED",
      "CACHE_REDIS_URL",
      "RATE_LIMIT_KEY_PREFIX",
    ],
    run: rateLimitConfig,
  },
  {
    variables: [
      "PRODUCT_DETAIL_CACHE_ENABLED",
      "CACHE_REDIS_URL",
      "CACHE_KEY_PREFIX",
    ],
    run: productDetailCacheConfig,
  },
];

const API_PRODUCTION_CHECKS: readonly Check[] = [
  { variables: ["JWT_SECRET"], run: requireProductionJwtSecret },
  {
    variables: ["RATE_LIMIT_ENABLED", "TRUST_PROXY_HOPS"],
    run: requireTrustedProxyForRateLimit,
  },
  {
    variables: ["RATE_LIMIT_ENABLED", "FRONTEND_PROXY_SECRET"],
    run: requireProxySecretForRateLimit,
  },
];

const PROVIDER_CHECKS: readonly Check[] = [
  {
    variables: [
      "PAYMENT_PROVIDER_SCENARIO",
      "REFUND_PROVIDER_SCENARIO",
      "PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION",
    ],
    run: providerScenarioConfig,
  },
  {
    variables: ["PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES"],
    run: simulatorLedgerLimit,
  },
  {
    variables: [
      "PROVIDER_TIMEOUT_MS",
      "PROVIDER_MAX_ATTEMPTS",
      "PROVIDER_RETRY_BASE_DELAY_MS",
      "PROVIDER_RETRY_MAX_DELAY_MS",
    ],
    run: providerResilienceConfig,
  },
];

const QUEUE_CHECK: Check = {
  variables: [
    "DELIVERY_REDIS_URL",
    "DELIVERY_QUEUE_PREFIX",
    "DELIVERY_WORKER_CONCURRENCY",
  ],
  run: deliveryQueueConfig,
};

const DISCOVERY_CHECK: Check = {
  variables: ["DELIVERY_DISCOVERY_INTERVAL_MS"],
  run: discoveryInterval,
};

const RECONCILIATION_CHECK: Check = {
  variables: [
    "RECONCILE_MIN_AGE_MS",
    "RECONCILE_STALE_AFTER_MS",
    "RECONCILE_BATCH_SIZE",
  ],
  run: reconciliationConfig,
};

const DEMO_PASSWORD_CHECK: Check = {
  variables: ["DEMO_SELLER_PASSWORD"],
  run: demoSellerPassword,
};

type ProcessProfile = {
  checks: readonly Check[];
  productionChecks?: readonly Check[];
  opensDatabase: boolean;
  /** These processes refuse to run without DATABASE_URL in any environment. */
  alwaysNeedsDatabaseUrl?: boolean;
  usesProviders?: boolean;
};

const PROFILES: Record<ProcessKind, ProcessProfile> = {
  api: {
    checks: [...API_CHECKS, ...PROVIDER_CHECKS],
    productionChecks: API_PRODUCTION_CHECKS,
    opensDatabase: true,
    usesProviders: true,
  },
  "delivery-worker": {
    checks: [QUEUE_CHECK],
    opensDatabase: true,
    alwaysNeedsDatabaseUrl: true,
  },
  "delivery-discovery-worker": {
    checks: [QUEUE_CHECK],
    opensDatabase: true,
    alwaysNeedsDatabaseUrl: true,
  },
  "delivery-discovery-configure": {
    checks: [QUEUE_CHECK, DISCOVERY_CHECK],
    opensDatabase: false,
  },
  "delivery-publisher": {
    checks: [QUEUE_CHECK],
    opensDatabase: true,
    alwaysNeedsDatabaseUrl: true,
  },
  "delivery-queue-admin": {
    checks: [QUEUE_CHECK],
    opensDatabase: false,
  },
  "delivery-status-updater": {
    checks: [],
    opensDatabase: true,
  },
  "provider-reconciliation": {
    checks: [RECONCILIATION_CHECK, ...PROVIDER_CHECKS],
    opensDatabase: true,
    usesProviders: true,
  },
  "unpaid-order-cancellation": {
    checks: [],
    opensDatabase: true,
    alwaysNeedsDatabaseUrl: true,
  },
  "demo-catalog": {
    checks: [DEMO_PASSWORD_CHECK],
    opensDatabase: true,
    alwaysNeedsDatabaseUrl: true,
  },
};

/** NODE_ENV alone does not tell which variable to fix. */
function namesVariable(message: string, check: Check): boolean {
  const named = message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g) ?? [];

  return (
    check.variables.some((name) => message.includes(name)) ||
    named.some((name) => name !== "NODE_ENV")
  );
}

function describeFailure(error: unknown, check: Check): string {
  const names = check.variables.join(", ");

  if (!(error instanceof ValidationError)) {
    // A native error may carry the raw value: report only the variables.
    return `${names}: invalid value`;
  }

  return namesVariable(error.message, check)
    ? error.message
    : `${error.message} (check ${names})`;
}

/**
 * Runs every check of the process and collects all problems, so one start
 * shows everything that has to be fixed.
 */
export function validateEnvironment(
  kind: ProcessKind,
  env: NodeJS.ProcessEnv = process.env,
): EnvironmentReport {
  const profile = PROFILES[kind];
  const production = env.NODE_ENV === "production";
  const checks: Check[] = [NODE_ENV_CHECK];

  if (profile.alwaysNeedsDatabaseUrl || (production && profile.opensDatabase)) {
    checks.push(DATABASE_URL_CHECK);
  }

  checks.push(DATABASE_POOL_CHECK);

  if (production && profile.opensDatabase) {
    checks.push({
      variables: ["DATABASE_CONNECTION_LIMIT"],
      run: requireExplicitConnectionLimit,
    });
  }

  checks.push(...profile.checks);

  if (production) {
    checks.push(...(profile.productionChecks ?? []));
  }

  const report: EnvironmentReport = { errors: [], warnings: [] };

  for (const check of checks) {
    try {
      check.run(env);
    } catch (error) {
      report.errors.push(describeFailure(error, check));
    }
  }

  if (kind === "api" && !production && !env.JWT_SECRET?.trim()) {
    report.warnings.push(
      "JWT_SECRET is not set: login and authenticated routes will fail",
    );
  }

  if (
    production &&
    profile.usesProviders &&
    report.errors.length === 0 &&
    simulatorAllowedInProduction(env)
  ) {
    report.warnings.push(
      "PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true: payments and refunds are simulated, no one is charged",
    );
  }

  return report;
}
