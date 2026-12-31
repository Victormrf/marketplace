"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PUBLIC_JWT_SECRETS = exports.MIN_PRODUCTION_JWT_SECRET_LENGTH = exports.NODE_ENVIRONMENTS = void 0;
exports.nodeEnvironment = nodeEnvironment;
exports.validateEnvironment = validateEnvironment;
const providerResilienceConfig_1 = require("../providers/providerResilienceConfig");
const simulatedScenarios_1 = require("../providers/simulatedScenarios");
const reconciliationConfig_1 = require("../reconciliation/reconciliationConfig");
const customErrors_1 = require("../utils/customErrors");
const cors_1 = require("./cors");
const databasePool_1 = require("./databasePool");
const deliveryQueueConfig_1 = require("./deliveryQueueConfig");
const demoSellerPassword_1 = require("./demoSellerPassword");
const frontendProxy_1 = require("./frontendProxy");
const instance_1 = require("./instance");
const productDetailCacheConfig_1 = require("./productDetailCacheConfig");
const rateLimitConfig_1 = require("./rateLimitConfig");
const shutdown_1 = require("./shutdown");
// Imports here must stay free of side effects: nothing that opens a
// connection or reads the environment while loading.
exports.NODE_ENVIRONMENTS = ["development", "test", "production"];
exports.MIN_PRODUCTION_JWT_SECRET_LENGTH = 32;
/**
 * Secrets written in this repository (tests, e2e, example files). They are
 * public, so production refuses them whatever their length.
 */
exports.PUBLIC_JWT_SECRETS = [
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
/** NODE_ENV; unset means development and any other name is an error. */
function nodeEnvironment(env = process.env) {
    const raw = env.NODE_ENV;
    if (raw === undefined || raw === "") {
        return "development";
    }
    const known = exports.NODE_ENVIRONMENTS.find((name) => name === raw);
    if (!known) {
        throw new customErrors_1.ValidationError(`NODE_ENV must be one of ${exports.NODE_ENVIRONMENTS.join(", ")}`);
    }
    return known;
}
function requireValidPort(env) {
    const raw = env.PORT;
    if (raw === undefined || raw === "") {
        return;
    }
    if (!/^\d+$/.test(raw) || Number(raw) > 65535) {
        throw new customErrors_1.ValidationError("PORT must be an integer between 0 and 65535");
    }
}
function requireProductionJwtSecret(env) {
    var _a, _b;
    const secret = (_b = (_a = env.JWT_SECRET) === null || _a === void 0 ? void 0 : _a.trim()) !== null && _b !== void 0 ? _b : "";
    if (secret === "") {
        throw new customErrors_1.ValidationError("JWT_SECRET is required when NODE_ENV=production");
    }
    if (exports.PUBLIC_JWT_SECRETS.includes(secret)) {
        throw new customErrors_1.ValidationError("JWT_SECRET is a development or test value published in the repository");
    }
    if (secret.length < exports.MIN_PRODUCTION_JWT_SECRET_LENGTH) {
        throw new customErrors_1.ValidationError(`JWT_SECRET must have at least ${exports.MIN_PRODUCTION_JWT_SECRET_LENGTH} characters when NODE_ENV=production`);
    }
}
/** Behind a proxy, without trusted hops, every client shares one login counter. */
function requireTrustedProxyForRateLimit(env) {
    var _a;
    if (((_a = env.RATE_LIMIT_ENABLED) === null || _a === void 0 ? void 0 : _a.trim()) !== "true") {
        return;
    }
    let hops;
    try {
        hops = (0, instance_1.trustProxyHops)(env);
    }
    catch (_b) {
        // Already reported by the TRUST_PROXY_HOPS check.
        return;
    }
    if (hops < 1) {
        throw new customErrors_1.ValidationError("RATE_LIMIT_ENABLED=true requires TRUST_PROXY_HOPS of at least 1 when NODE_ENV=production");
    }
}
/** Without it, every visitor of the frontend shares one login counter. */
function requireProxySecretForRateLimit(env) {
    var _a, _b;
    if (((_a = env.RATE_LIMIT_ENABLED) === null || _a === void 0 ? void 0 : _a.trim()) === "true" &&
        !((_b = env.FRONTEND_PROXY_SECRET) === null || _b === void 0 ? void 0 : _b.trim())) {
        throw new customErrors_1.ValidationError("RATE_LIMIT_ENABLED=true requires FRONTEND_PROXY_SECRET when NODE_ENV=production");
    }
}
function requireDatabaseUrl(env) {
    var _a;
    if (!((_a = env.DATABASE_URL) === null || _a === void 0 ? void 0 : _a.trim())) {
        throw new customErrors_1.ValidationError("DATABASE_URL is required");
    }
}
function requireExplicitConnectionLimit(env) {
    let source;
    try {
        source = (0, databasePool_1.databasePoolConfig)(env).connectionLimitSource;
    }
    catch (_a) {
        // Already reported by the pool check.
        return;
    }
    if (source === "default") {
        throw new customErrors_1.ValidationError("DATABASE_CONNECTION_LIMIT, or connection_limit in DATABASE_URL, must be set when NODE_ENV=production");
    }
}
const NODE_ENV_CHECK = { variables: ["NODE_ENV"], run: nodeEnvironment };
// Every process loads src/config/db.ts, which reads the pool settings.
const DATABASE_POOL_CHECK = {
    variables: [
        "DATABASE_URL",
        "DATABASE_CONNECTION_LIMIT",
        "DATABASE_POOL_TIMEOUT_S",
    ],
    run: databasePool_1.databasePoolConfig,
};
const DATABASE_URL_CHECK = {
    variables: ["DATABASE_URL"],
    run: requireDatabaseUrl,
};
const API_CHECKS = [
    { variables: ["PORT"], run: requireValidPort },
    { variables: ["CORS_ALLOWED_ORIGINS"], run: cors_1.corsAllowedOrigins },
    { variables: ["TRUST_PROXY_HOPS"], run: instance_1.trustProxyHops },
    { variables: ["FRONTEND_PROXY_SECRET"], run: frontendProxy_1.frontendProxySecret },
    { variables: ["INSTANCE_ID"], run: instance_1.instanceId },
    { variables: ["SHUTDOWN_TIMEOUT_MS"], run: shutdown_1.shutdownTimeoutMs },
    {
        variables: [
            "RATE_LIMIT_ENABLED",
            "CACHE_REDIS_URL",
            "RATE_LIMIT_KEY_PREFIX",
        ],
        run: rateLimitConfig_1.rateLimitConfig,
    },
    {
        variables: [
            "PRODUCT_DETAIL_CACHE_ENABLED",
            "CACHE_REDIS_URL",
            "CACHE_KEY_PREFIX",
        ],
        run: productDetailCacheConfig_1.productDetailCacheConfig,
    },
];
const API_PRODUCTION_CHECKS = [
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
const PROVIDER_CHECKS = [
    {
        variables: [
            "PAYMENT_PROVIDER_SCENARIO",
            "REFUND_PROVIDER_SCENARIO",
            "PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION",
        ],
        run: simulatedScenarios_1.providerScenarioConfig,
    },
    {
        variables: ["PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES"],
        run: simulatedScenarios_1.simulatorLedgerLimit,
    },
    {
        variables: [
            "PROVIDER_TIMEOUT_MS",
            "PROVIDER_MAX_ATTEMPTS",
            "PROVIDER_RETRY_BASE_DELAY_MS",
            "PROVIDER_RETRY_MAX_DELAY_MS",
        ],
        run: providerResilienceConfig_1.providerResilienceConfig,
    },
];
const QUEUE_CHECK = {
    variables: [
        "DELIVERY_REDIS_URL",
        "DELIVERY_QUEUE_PREFIX",
        "DELIVERY_WORKER_CONCURRENCY",
    ],
    run: deliveryQueueConfig_1.deliveryQueueConfig,
};
const DISCOVERY_CHECK = {
    variables: ["DELIVERY_DISCOVERY_INTERVAL_MS"],
    run: deliveryQueueConfig_1.discoveryInterval,
};
const RECONCILIATION_CHECK = {
    variables: [
        "RECONCILE_MIN_AGE_MS",
        "RECONCILE_STALE_AFTER_MS",
        "RECONCILE_BATCH_SIZE",
    ],
    run: reconciliationConfig_1.reconciliationConfig,
};
const DEMO_PASSWORD_CHECK = {
    variables: ["DEMO_SELLER_PASSWORD"],
    run: demoSellerPassword_1.demoSellerPassword,
};
const PROFILES = {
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
function namesVariable(message, check) {
    var _a;
    const named = (_a = message.match(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) !== null && _a !== void 0 ? _a : [];
    return (check.variables.some((name) => message.includes(name)) ||
        named.some((name) => name !== "NODE_ENV"));
}
function describeFailure(error, check) {
    const names = check.variables.join(", ");
    if (!(error instanceof customErrors_1.ValidationError)) {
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
function validateEnvironment(kind, env = process.env) {
    var _a, _b;
    const profile = PROFILES[kind];
    const production = env.NODE_ENV === "production";
    const checks = [NODE_ENV_CHECK];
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
        checks.push(...((_a = profile.productionChecks) !== null && _a !== void 0 ? _a : []));
    }
    const report = { errors: [], warnings: [] };
    for (const check of checks) {
        try {
            check.run(env);
        }
        catch (error) {
            report.errors.push(describeFailure(error, check));
        }
    }
    if (kind === "api" && !production && !((_b = env.JWT_SECRET) === null || _b === void 0 ? void 0 : _b.trim())) {
        report.warnings.push("JWT_SECRET is not set: login and authenticated routes will fail");
    }
    if (production &&
        profile.usesProviders &&
        report.errors.length === 0 &&
        (0, simulatedScenarios_1.simulatorAllowedInProduction)(env)) {
        report.warnings.push("PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true: payments and refunds are simulated, no one is charged");
    }
    return report;
}
