const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const dotenv = require("dotenv");

const {
  PUBLIC_JWT_SECRETS,
  nodeEnvironment,
  validateEnvironment,
} = require("../dist/config/env.js");
const { loadEnvFile, processKind } = require("../dist/config/bootstrap.js");
const { ValidationError } = require("../dist/utils/customErrors.js");

const BACKEND = path.join(__dirname, "..");
const REPOSITORY = path.join(BACKEND, "..");
const DATABASE_URL =
  "postgresql://user:db-pass-marker@127.0.0.1:5999/unused?connection_limit=5";
const REDIS_URL = "redis://127.0.0.1:6399/0";
const ALL_KINDS = [
  "api",
  "delivery-worker",
  "delivery-discovery-worker",
  "delivery-discovery-configure",
  "delivery-publisher",
  "delivery-queue-admin",
  "delivery-status-updater",
  "provider-reconciliation",
  "unpaid-order-cancellation",
  "demo-catalog",
];

function productionApi(overrides = {}) {
  return {
    NODE_ENV: "production",
    DATABASE_URL,
    JWT_SECRET: randomBytes(32).toString("hex"),
    RATE_LIMIT_ENABLED: "true",
    TRUST_PROXY_HOPS: "1",
    FRONTEND_PROXY_SECRET: randomBytes(32).toString("hex"),
    CACHE_REDIS_URL: "redis://127.0.0.1:6398/0",
    PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
    ...overrides,
  };
}

function errorsOf(kind, env) {
  return validateEnvironment(kind, env).errors;
}

function assertOneError(kind, env, pattern) {
  const errors = errorsOf(kind, env);

  assert.equal(errors.length, 1, JSON.stringify(errors));
  assert.match(errors[0], pattern);
}

// --- NODE_ENV and development defaults ----------------------------------------

test("NODE_ENV accepts the three environments and defaults to development", () => {
  assert.equal(nodeEnvironment({}), "development");
  assert.equal(nodeEnvironment({ NODE_ENV: "" }), "development");

  for (const name of ["development", "test", "production"]) {
    assert.equal(nodeEnvironment({ NODE_ENV: name }), name);
  }

  for (const name of ["prod", "Production", " production", "staging"]) {
    assert.throws(() => nodeEnvironment({ NODE_ENV: name }), ValidationError);
    assertOneError(
      "api",
      { NODE_ENV: name },
      /^NODE_ENV must be one of development, test, production$/,
    );
  }
});

test("development and test start without variables, warning about JWT_SECRET", () => {
  for (const env of [{}, { NODE_ENV: "test" }]) {
    const report = validateEnvironment("api", env);

    assert.deepEqual(report.errors, []);
    assert.equal(report.warnings.length, 1);
    assert.match(report.warnings[0], /^JWT_SECRET is not set/);
  }

  assert.deepEqual(validateEnvironment("api", { JWT_SECRET: "short" }), {
    errors: [],
    warnings: [],
  });
});

// --- Production rules ---------------------------------------------------------

test("a complete production environment is valid and warns about the simulator", () => {
  const { errors, warnings } = validateEnvironment("api", productionApi());

  assert.deepEqual(errors, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true/);
});

test("production requires a private JWT_SECRET of at least 32 characters", () => {
  for (const value of [undefined, "", " ".repeat(40)]) {
    assertOneError(
      "api",
      productionApi({ JWT_SECRET: value }),
      /JWT_SECRET is required/,
    );
  }

  assertOneError(
    "api",
    productionApi({ JWT_SECRET: "x".repeat(31) }),
    /JWT_SECRET must have at least 32 characters/,
  );
  assert.deepEqual(
    errorsOf("api", productionApi({ JWT_SECRET: "x".repeat(32) })),
    [],
  );

  for (const value of PUBLIC_JWT_SECRETS) {
    assertOneError(
      "api",
      productionApi({ JWT_SECRET: value }),
      /JWT_SECRET is a development or test value/,
    );
  }
});

test("every JWT_SECRET literal of the repository is refused in production", () => {
  const files = fs
    .readdirSync(__dirname, { recursive: true })
    .filter((file) => file.endsWith(".js"))
    .map((file) => path.join(__dirname, file))
    .filter((file) => file !== __filename);
  const literals = new Set();

  files.push(path.join(REPOSITORY, "nextjs-frontend/playwright.config.mjs"));

  for (const file of files) {
    const source = fs.readFileSync(file, "utf8");

    for (const match of source.matchAll(
      /JWT_SECRET\s*[:=]\s*(?:process\.env\.JWT_SECRET \|\| )?"([^"]+)"/g,
    )) {
      literals.add(match[1]);
    }
  }

  assert.ok(literals.size >= 10, `found only ${literals.size}`);

  for (const literal of literals) {
    assert.ok(PUBLIC_JWT_SECRETS.includes(literal), literal);
  }
});

test("production refuses the rate limit without a trusted proxy", () => {
  for (const hops of [undefined, "0"]) {
    assertOneError(
      "api",
      productionApi({ TRUST_PROXY_HOPS: hops }),
      /RATE_LIMIT_ENABLED=true requires TRUST_PROXY_HOPS/,
    );
  }

  assert.deepEqual(
    errorsOf(
      "api",
      productionApi({ TRUST_PROXY_HOPS: "0", RATE_LIMIT_ENABLED: "false" }),
    ),
    [],
  );
  assert.deepEqual(
    errorsOf(
      "api",
      productionApi({ TRUST_PROXY_HOPS: "0", NODE_ENV: "development" }),
    ),
    [],
  );
});

test("production refuses the rate limit without FRONTEND_PROXY_SECRET", () => {
  for (const secret of [undefined, "", "  "]) {
    assertOneError(
      "api",
      productionApi({ FRONTEND_PROXY_SECRET: secret }),
      /RATE_LIMIT_ENABLED=true requires FRONTEND_PROXY_SECRET/,
    );

    for (const relaxed of [
      { RATE_LIMIT_ENABLED: "false" },
      { NODE_ENV: "development" },
    ]) {
      assert.deepEqual(
        errorsOf(
          "api",
          productionApi({ FRONTEND_PROXY_SECRET: secret, ...relaxed }),
        ),
        [],
      );
    }
  }
});

test("FRONTEND_PROXY_SECRET has at least 32 visible characters in any environment", () => {
  for (const secret of [
    "x".repeat(31),
    `${"x".repeat(32)} y`,
    `${"x".repeat(32)}é`,
  ]) {
    const env = { JWT_SECRET: "any", FRONTEND_PROXY_SECRET: secret };

    assertOneError(
      "api",
      env,
      /^FRONTEND_PROXY_SECRET must have at least 32 visible ASCII characters/,
    );
    assert.doesNotMatch(errorsOf("api", env)[0], /xxx/);
    assert.deepEqual(errorsOf("provider-reconciliation", env), []);
  }

  assert.deepEqual(
    errorsOf("api", { FRONTEND_PROXY_SECRET: "x".repeat(32) }),
    [],
  );
});

test("production requires DATABASE_URL and an explicit connection limit", () => {
  const withoutLimit = DATABASE_URL.split("?")[0];

  assertOneError(
    "api",
    productionApi({ DATABASE_URL: withoutLimit }),
    /DATABASE_CONNECTION_LIMIT, or connection_limit in DATABASE_URL/,
  );
  assert.deepEqual(
    errorsOf(
      "api",
      productionApi({
        DATABASE_URL: withoutLimit,
        DATABASE_CONNECTION_LIMIT: "8",
      }),
    ),
    [],
  );
  assert.ok(
    errorsOf("api", productionApi({ DATABASE_URL: "" })).includes(
      "DATABASE_URL is required",
    ),
  );
  assert.deepEqual(errorsOf("api", { DATABASE_URL: withoutLimit }), []);
});

test("production refuses the simulator without the explicit opt-in", () => {
  assertOneError(
    "api",
    productionApi({ PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: undefined }),
    /PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true/,
  );
  assertOneError(
    "api",
    productionApi({ PAYMENT_PROVIDER_SCENARIO: "decline" }),
    /check PAYMENT_PROVIDER_SCENARIO/,
  );
});

// --- Per-process validation ---------------------------------------------------

test("each process validates only the variables it uses", () => {
  const apiOnly = {
    JWT_SECRET: "",
    CORS_ALLOWED_ORIGINS: "*",
    RATE_LIMIT_ENABLED: "maybe",
    TRUST_PROXY_HOPS: "99",
    SHUTDOWN_TIMEOUT_MS: "1",
    PORT: "abc",
  };
  const base = {
    NODE_ENV: "production",
    DATABASE_URL,
    DELIVERY_REDIS_URL: REDIS_URL,
    PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
    DEMO_SELLER_PASSWORD: randomBytes(12).toString("hex"),
  };

  for (const kind of ALL_KINDS.filter((name) => name !== "api")) {
    assert.deepEqual(errorsOf(kind, { ...base, ...apiOnly }), [], kind);
  }

  // Only its own job reads the password of the demonstration stores.
  for (const kind of ALL_KINDS.filter((name) => name !== "demo-catalog")) {
    assert.deepEqual(
      errorsOf(kind, {
        ...productionApi(),
        ...base,
        DEMO_SELLER_PASSWORD: "short",
      }),
      [],
      kind,
    );
  }

  // No queue, discovery or reconciliation variable matters to the API.
  assert.deepEqual(
    errorsOf(
      "api",
      productionApi({
        DELIVERY_WORKER_CONCURRENCY: "99",
        DELIVERY_DISCOVERY_INTERVAL_MS: "1",
        RECONCILE_BATCH_SIZE: "0",
      }),
    ),
    [],
  );
});

test("queue, discovery and reconciliation settings fail in their own process", () => {
  const queueKinds = [
    "delivery-worker",
    "delivery-discovery-worker",
    "delivery-discovery-configure",
    "delivery-publisher",
    "delivery-queue-admin",
  ];

  for (const kind of queueKinds) {
    assertOneError(kind, { DATABASE_URL }, /^DELIVERY_REDIS_URL is required$/);
    assertOneError(
      kind,
      {
        DATABASE_URL,
        DELIVERY_REDIS_URL: REDIS_URL,
        DELIVERY_WORKER_CONCURRENCY: "9",
      },
      /check .*DELIVERY_WORKER_CONCURRENCY/,
    );
  }

  const badInterval = {
    DATABASE_URL,
    DELIVERY_REDIS_URL: REDIS_URL,
    DELIVERY_DISCOVERY_INTERVAL_MS: "1",
  };

  assertOneError(
    "delivery-discovery-configure",
    badInterval,
    /DELIVERY_DISCOVERY_INTERVAL_MS/,
  );
  assert.deepEqual(errorsOf("delivery-discovery-worker", badInterval), []);
  assertOneError(
    "provider-reconciliation",
    { DATABASE_URL, RECONCILE_BATCH_SIZE: "0" },
    /RECONCILE_BATCH_SIZE/,
  );
});

test("the demonstration password is private and fits bcrypt", () => {
  const withPassword = (value) => ({
    DATABASE_URL,
    DEMO_SELLER_PASSWORD: value,
  });
  const published = EXAMPLES.map(
    (file) => dotenv.parse(readExample(file)).DEMO_SELLER_PASSWORD,
  ).filter(Boolean);
  // The password written in the development seed, read from the seed itself.
  const [, seedPassword] = fs
    .readFileSync(path.join(BACKEND, "prisma/seed.js"), "utf8")
    .match(/hashSync\(\s*"([^"]+)"/);

  assert.equal(published.length, 2);

  for (const [value, reason] of [
    [undefined, /is required$/],
    ["", /is required$/],
    [" ".repeat(20), /is required$/],
    ["x".repeat(11), /at least 12 characters$/],
    ["x".repeat(73), /at most 72 bytes$/],
    // 37 characters, but two bytes each.
    ["é".repeat(37), /at most 72 bytes$/],
    ...[seedPassword, ...published].map((password) => [
      password,
      /published in the repository$/,
    ]),
  ]) {
    assertOneError("demo-catalog", withPassword(value), reason);

    if (value?.trim()) {
      assert.ok(
        !errorsOf("demo-catalog", withPassword(value))[0].includes(value),
      );
    }
  }

  for (const value of ["x".repeat(12), "x".repeat(72), "é".repeat(36)]) {
    assert.deepEqual(errorsOf("demo-catalog", withPassword(value)), []);
  }
});

test("the database is required only by the processes that open it", () => {
  const env = {
    DELIVERY_REDIS_URL: REDIS_URL,
    DEMO_SELLER_PASSWORD: randomBytes(12).toString("hex"),
  };

  for (const kind of [
    "delivery-worker",
    "delivery-discovery-worker",
    "delivery-publisher",
    "unpaid-order-cancellation",
    "demo-catalog",
  ]) {
    assertOneError(kind, env, /^DATABASE_URL is required$/);
  }

  for (const kind of ["delivery-discovery-configure", "delivery-queue-admin"]) {
    assert.deepEqual(errorsOf(kind, { ...env, NODE_ENV: "production" }), []);
  }

  for (const kind of ["delivery-status-updater", "provider-reconciliation"]) {
    assert.deepEqual(errorsOf(kind, {}), []);
    assert.ok(
      errorsOf(kind, {
        NODE_ENV: "production",
        PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
      }).includes("DATABASE_URL is required"),
    );
  }
});

test("entrypoints map to a process and anything else to none", () => {
  const root = path.join(BACKEND, "dist");
  const kindOf = (file, ...args) =>
    processKind(path.join(root, file), args, root);

  assert.equal(kindOf("server.js"), "api");
  assert.equal(kindOf("server.ts"), "api");
  assert.equal(kindOf("jobs/deliveryQueueWorker.js"), "delivery-worker");
  assert.equal(
    kindOf("jobs/deliveryDiscoveryRunner.js", "worker"),
    "delivery-discovery-worker",
  );
  assert.equal(
    kindOf("jobs/deliveryDiscoveryRunner.js", "configure"),
    "delivery-discovery-configure",
  );
  assert.equal(
    kindOf("jobs/deliveryDiscoveryRunner.js", "remove"),
    "delivery-queue-admin",
  );
  assert.equal(kindOf("jobs/deliveryQueuePublisher.js"), "delivery-publisher");
  assert.equal(
    kindOf("jobs/deliveryQueuePublisher.js", "--status"),
    "delivery-queue-admin",
  );
  assert.equal(
    kindOf("jobs/deliveryStatusUpdater.js"),
    "delivery-status-updater",
  );
  assert.equal(
    kindOf("jobs/providerReconciliationJob.js"),
    "provider-reconciliation",
  );
  assert.equal(
    kindOf("jobs/unpaidOrderCancellationJob.js"),
    "unpaid-order-cancellation",
  );
  assert.equal(kindOf("jobs/demoCatalogJob.js"), "demo-catalog");
  assert.equal(kindOf("config/env.js"), undefined);
  assert.equal(processKind(undefined, []), undefined);
  assert.equal(processKind(__filename, []), undefined);
});

test("every entrypoint imports the bootstrap before anything else", () => {
  const entrypoints = [
    "server.ts",
    "jobs/deliveryQueueWorker.ts",
    "jobs/deliveryDiscoveryRunner.ts",
    "jobs/deliveryQueuePublisher.ts",
    "jobs/deliveryStatusUpdater.ts",
    "jobs/providerReconciliationJob.ts",
    "jobs/unpaidOrderCancellationJob.ts",
    "jobs/demoCatalogJob.ts",
  ];

  for (const file of entrypoints) {
    const source = fs.readFileSync(path.join(BACKEND, "src", file), "utf8");
    const firstImport = source.match(/^import .*$/m)[0];

    assert.match(firstImport, /^import "\.{1,2}\/config\/bootstrap";$/, file);
  }
});

// --- Values never leave the process -------------------------------------------

test("no error message carries a value", () => {
  const marker = "leak-marker";
  const { errors } = validateEnvironment("api", {
    NODE_ENV: "production",
    PORT: marker,
    DATABASE_URL: `${marker}://`,
    DATABASE_CONNECTION_LIMIT: marker,
    JWT_SECRET: marker,
    CORS_ALLOWED_ORIGINS: marker,
    TRUST_PROXY_HOPS: marker,
    FRONTEND_PROXY_SECRET: marker,
    INSTANCE_ID: `${marker}!`,
    SHUTDOWN_TIMEOUT_MS: marker,
    RATE_LIMIT_ENABLED: marker,
    PRODUCT_DETAIL_CACHE_ENABLED: "true",
    // A broken escape makes decodeURIComponent throw a native error.
    CACHE_REDIS_URL: `redis://user:%E0%A4%A${marker}@127.0.0.1:6398/0`,
    PAYMENT_PROVIDER_SCENARIO: marker,
    PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES: marker,
    PROVIDER_TIMEOUT_MS: marker,
  });

  assert.ok(errors.length >= 12, JSON.stringify(errors, null, 2));
  assert.doesNotMatch(errors.join("\n"), new RegExp(marker));

  for (const error of errors) {
    assert.match(error, /[A-Z]+_[A-Z]+|PORT/);
  }
});

// --- Documentation and example files ------------------------------------------

const EXAMPLES = [
  ".env.example",
  ".env.test.example",
  ".env.production.example",
];
const SIMULATOR_VARIABLES = [
  "PAYMENT_PROVIDER_SCENARIO",
  "REFUND_PROVIDER_SCENARIO",
  "PROVIDER_SIMULATED_LATENCY_MS",
  "PROVIDER_SIMULATED_HANG_MS",
  "PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES",
  "PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION",
];

function readExample(name) {
  return fs.readFileSync(path.join(BACKEND, name), "utf8");
}

/** Every `env.NAME` and `process.env.NAME` read in src/. */
function variablesReadInSource() {
  const source = path.join(BACKEND, "src");
  const names = new Set();

  for (const file of fs.readdirSync(source, { recursive: true })) {
    if (!file.endsWith(".ts")) {
      continue;
    }

    const text = fs.readFileSync(path.join(source, file), "utf8");

    for (const match of text.matchAll(/\benv\??\.([A-Z][A-Z0-9_]+)/g)) {
      names.add(match[1]);
    }
  }

  return [...names].sort();
}

test("every variable read in src is documented and in the examples", () => {
  const names = variablesReadInSource();
  const documentation = readExample("docs/ENVIRONMENT.md")
    .split("## Variáveis do backend")[1]
    .split("## Secrets")[0];
  const documented = [...documentation.matchAll(/^\| `([A-Z][A-Z0-9_]+)` \|/gm)]
    .map((match) => match[1])
    .sort();

  assert.ok(names.length >= 45, `found only ${names.length}`);
  assert.deepEqual(documented, names);

  for (const file of EXAMPLES) {
    const expected = file.includes("production")
      ? names.filter((name) => !SIMULATOR_VARIABLES.includes(name))
      : names;

    assert.deepEqual(
      Object.keys(dotenv.parse(readExample(file))).sort(),
      expected,
      file,
    );
  }
});

test("the examples hold no real secret", () => {
  const placeholder = /^$|change-me|never-use-in-production/;

  for (const file of EXAMPLES) {
    const values = dotenv.parse(readExample(file));

    for (const name of [
      "JWT_SECRET",
      "FRONTEND_PROXY_SECRET",
      "CLOUDINARY_API_KEY",
      "CLOUDINARY_API_SECRET",
      "METRICS_REMOTE_TOKEN_FILE",
      "DEMO_SELLER_PASSWORD",
    ]) {
      assert.match(values[name], placeholder, `${file} ${name}`);
    }

    for (const name of [
      "DATABASE_URL",
      "CACHE_REDIS_URL",
      "DELIVERY_REDIS_URL",
    ]) {
      const { password } = new URL(values[name]);
      const allowed = ["", "PASSWORD"];

      if (file === ".env.example" && name === "DATABASE_URL") {
        // Credential of the local Docker Compose, the only exception.
        allowed.push("marketplace_dev_password");
      }

      assert.ok(allowed.includes(password), `${file} ${name}`);
    }
  }
});

test("the development and test examples are valid for every process", () => {
  for (const file of [".env.example", ".env.test.example"]) {
    // The published password is refused on purpose; everything else is valid.
    const values = {
      ...dotenv.parse(readExample(file)),
      DEMO_SELLER_PASSWORD: randomBytes(12).toString("hex"),
    };

    for (const kind of ALL_KINDS) {
      assert.deepEqual(
        validateEnvironment(kind, values),
        { errors: [], warnings: [] },
        `${file} ${kind}`,
      );
    }
  }
});

test("the production example never carries the simulator opt-in", () => {
  const text = readExample(".env.production.example");
  const values = dotenv.parse(text);

  assert.doesNotMatch(text, /PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION/);
  assert.equal(values.RATE_LIMIT_ENABLED, "true");
  assert.equal(values.TRUST_PROXY_HOPS, "1");

  // Only what has to come from outside the file is missing.
  const errors = errorsOf("api", values);

  assert.equal(errors.length, 3, JSON.stringify(errors));
  assert.match(errors.join("\n"), /JWT_SECRET is required/);
  assert.match(errors.join("\n"), /requires FRONTEND_PROXY_SECRET/);
  assert.match(
    errors.join("\n"),
    /PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true/,
  );
  assert.deepEqual(
    errorsOf("api", {
      ...values,
      JWT_SECRET: randomBytes(32).toString("hex"),
      FRONTEND_PROXY_SECRET: randomBytes(32).toString("hex"),
      PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
    }),
    [],
  );

  for (const kind of ALL_KINDS.filter(
    (name) =>
      !["api", "provider-reconciliation", "demo-catalog"].includes(name),
  )) {
    assert.deepEqual(errorsOf(kind, values), [], kind);
  }

  assert.deepEqual(errorsOf("demo-catalog", values), [
    "DEMO_SELLER_PASSWORD is required",
  ]);
});

// --- .env file and real processes ---------------------------------------------

/**
 * A copy of dist/ next to its own .env, so the developer's real .env is never
 * read by the validation. node_modules is linked, not copied.
 */
function isolatedBackend(t, envFile) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "env-test-"));

  t.after(() => {
    fs.unlinkSync(path.join(directory, "node_modules"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  fs.cpSync(path.join(BACKEND, "dist"), path.join(directory, "dist"), {
    recursive: true,
  });
  fs.symlinkSync(
    path.join(BACKEND, "node_modules"),
    path.join(directory, "node_modules"),
    "junction",
  );

  if (envFile !== undefined) {
    fs.writeFileSync(path.join(directory, ".env"), envFile);
  }

  return directory;
}

function systemEnv(extra) {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ...extra,
  };
}

function runProcess(directory, entry, env, args = []) {
  return spawnSync(
    process.execPath,
    [path.join(directory, "dist", entry), ...args],
    {
      cwd: directory,
      env: systemEnv(env),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();

      server.close(() => resolve(port));
    });
  });
}

function accepts(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");

    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

test("loadEnvFile fills only what is missing and tolerates no file", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "env-file-"));
  const file = path.join(directory, ".env");
  const env = { KEPT: "environment", EMPTY: "" };

  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(file, "KEPT=file\nEMPTY=file\nADDED=file\n");
  loadEnvFile(file, env);
  assert.deepEqual(env, { KEPT: "environment", EMPTY: "", ADDED: "file" });
  loadEnvFile(path.join(directory, "missing"), env);
});

test("a process loads .env before validating, without overriding variables", (t) => {
  const directory = isolatedBackend(
    t,
    "NODE_ENV=production\nTRUST_PROXY_HOPS=99\nSHUTDOWN_TIMEOUT_MS=1\n",
  );
  const result = runProcess(directory, "server.js", {
    ...productionApi(),
    NODE_ENV: undefined,
    TRUST_PROXY_HOPS: "1",
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /SHUTDOWN_TIMEOUT_MS must be/);
  assert.match(result.stderr, /1 configuration problem/);
});

test("a real API process shows every problem, no value, and opens no port", async (t) => {
  const directory = isolatedBackend(t);
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [path.join(directory, "dist/server.js")],
    {
      cwd: directory,
      env: systemEnv({
        NODE_ENV: "production",
        PORT: String(port),
        DATABASE_URL: DATABASE_URL.split("?")[0],
        JWT_SECRET: "jwt-value-marker",
        RATE_LIMIT_ENABLED: "true",
        CACHE_REDIS_URL: "redis://:redis-pass-marker@127.0.0.1:6398/0",
        CORS_ALLOWED_ORIGINS: "https://cors-marker.example/path",
        FRONTEND_PROXY_SECRET: "proxy-secret-marker",
        SHUTDOWN_TIMEOUT_MS: "7",
      }),
    },
  );
  let output = "";
  let opened = false;
  let exited = false;

  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));

  const code = new Promise((resolve) => {
    child.once("close", (status) => {
      exited = true;
      resolve(status);
    });
  });

  while (!exited) {
    opened ||= await accepts(port);
  }

  assert.equal(await code, 1);
  assert.equal(opened, false);
  assert.doesNotMatch(output, /server\.started/);

  for (const name of [
    "DATABASE_CONNECTION_LIMIT",
    "JWT_SECRET",
    "TRUST_PROXY_HOPS",
    "FRONTEND_PROXY_SECRET",
    "CORS_ALLOWED_ORIGINS",
    "SHUTDOWN_TIMEOUT_MS",
    "PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION",
  ]) {
    assert.match(output, new RegExp(`\\[env\\] - .*${name}`), name);
  }

  assert.doesNotMatch(output, /marker|marketplace_dev_password/);
  assert.doesNotMatch(output, /\n\s+at /);
});

test("workers and jobs refuse to start with their own problems only", (t) => {
  const directory = isolatedBackend(t);
  const worker = runProcess(directory, "jobs/deliveryQueueWorker.js", {
    JWT_SECRET: "",
    CORS_ALLOWED_ORIGINS: "*",
  });

  assert.equal(worker.status, 1);
  assert.match(worker.stderr, /delivery-worker not started: 2 config/);
  assert.match(worker.stderr, /DATABASE_URL is required/);
  assert.match(worker.stderr, /DELIVERY_REDIS_URL is required/);
  assert.doesNotMatch(worker.stderr, /JWT_SECRET|CORS/);

  const job = runProcess(directory, "jobs/providerReconciliationJob.js", {
    RECONCILE_MIN_AGE_MS: "1",
  });

  assert.equal(job.status, 1);
  assert.match(job.stderr, /provider-reconciliation not started: 1 config/);
  assert.match(job.stderr, /RECONCILE_MIN_AGE_MS/);
});

/** Starts the API and resolves with its output once it listens. */
async function startedApi(t, directory, env) {
  const child = spawn(
    process.execPath,
    [path.join(directory, "dist/server.js")],
    { cwd: directory, env: systemEnv(env) },
  );
  let output = "";

  t.after(() => child.kill("SIGKILL"));

  return new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error(`not started: ${output}`)),
      30_000,
    );
    const collect = (chunk) => {
      output += chunk;

      if (output.includes('"server.started"')) {
        clearTimeout(deadline);
        child.once("close", () => resolve(output));
        child.kill("SIGKILL");
      }
    };

    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("exit", (code) => {
      if (code !== null) {
        clearTimeout(deadline);
        reject(new Error(`exit ${code}: ${output}`));
      }
    });
  });
}

test("the API still starts in development, and in production with the opt-in", async (t) => {
  const directory = isolatedBackend(t);
  const development = await startedApi(t, directory, {
    PORT: String(await freePort()),
    DATABASE_URL,
    JWT_SECRET: "",
  });

  assert.match(development, /\[env\] warning: JWT_SECRET is not set/);

  const production = await startedApi(
    t,
    directory,
    productionApi({
      PORT: String(await freePort()),
      RATE_LIMIT_ENABLED: "false",
    }),
  );

  assert.match(
    production,
    /\[env\] warning: PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true/,
  );
});

test("importing the app validates nothing and does not end the process", (t) => {
  const directory = isolatedBackend(t, "NODE_ENV=staging\n");
  const script =
    'const { app } = require("./dist/server.js");' +
    'if (typeof app !== "function") process.exit(9);' +
    "process.stdout.write(`imported ${process.env.NODE_ENV}`);" +
    "process.exit(0);";
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: directory,
    env: systemEnv({ NODE_ENV: "not-valid", DATABASE_URL }),
    encoding: "utf8",
    timeout: 30_000,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "imported not-valid");
  assert.doesNotMatch(result.stderr, /\[env\]/);
});
