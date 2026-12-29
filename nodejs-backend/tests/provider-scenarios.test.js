const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");

const {
  DevPaymentProvider,
  PaymentProviderDefinitiveError,
  PaymentProviderUnavailableError,
  PaymentProviderUnknownResultError,
} = require("../dist/providers/paymentProvider.js");
const {
  DevRefundProvider,
  RefundProviderDeclinedError,
  RefundProviderDefinitiveError,
  RefundProviderUnavailableError,
  RefundProviderUnknownResultError,
} = require("../dist/providers/refundProvider.js");
const {
  createPaymentProvider,
  createRefundProvider,
} = require("../dist/providers/providerFactories.js");
const {
  ResilientPaymentProvider,
} = require("../dist/providers/resilientPaymentProvider.js");
const {
  ResilientRefundProvider,
} = require("../dist/providers/resilientRefundProvider.js");
const {
  DEFAULT_SIMULATED_HANG_MS,
  DEFAULT_SIMULATED_LATENCY_MS,
  providerScenarioConfig,
} = require("../dist/providers/simulatedScenarios.js");
const { ValidationError } = require("../dist/utils/customErrors.js");

const paymentInput = {
  paymentAttemptId: "8f0d7a43-2b4e-4d0a-9a51-3c1a8b6f2e10",
  orderId: "a3b1c2d4-0000-4000-8000-000000000001",
  method: "PIX",
  amountInCents: 1000,
};

const refundInput = {
  refundId: "c1d2e3f4-0000-4000-8000-000000000002",
  paymentAttemptId: paymentInput.paymentAttemptId,
  paymentProviderReference: "dev_original",
  amountInCents: 500,
  currency: "BRL",
};

function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function recordingWait() {
  const waits = [];
  const wait = async (ms) => {
    waits.push(ms);
  };

  return { waits, wait };
}

test("payment success keeps the current reference derived from the attempt id", async () => {
  const result = await new DevPaymentProvider().createAttempt(paymentInput);

  assert.deepEqual(result, {
    provider: "DEV_SIMULATOR",
    providerReference: `dev_${digest(paymentInput.paymentAttemptId)}`,
    captureStatus: "pending",
  });
});

test("the simulator answers the capture status chosen by its option", async () => {
  for (const captureStatus of ["captured", "pending"]) {
    const provider = new DevPaymentProvider({ captureStatus });
    const first = await provider.createAttempt(paymentInput);
    const repeated = await provider.createAttempt(paymentInput);

    assert.equal(first.captureStatus, captureStatus);
    assert.deepEqual(repeated, first);
  }
});

test("refund success keeps the current reference derived from the refund id", async () => {
  const result = await new DevRefundProvider().createRefund(refundInput);

  assert.deepEqual(result, {
    provider: "DEV_SIMULATOR",
    providerReference: `dev_refund_${digest(refundInput.refundId)}`,
  });
});

test("payment error scenarios throw exactly the mapped typed errors", async () => {
  const cases = [
    ["decline", PaymentProviderDefinitiveError],
    ["unknown", PaymentProviderUnknownResultError],
    ["unavailable", PaymentProviderUnavailableError],
  ];

  for (const [scenario, ErrorType] of cases) {
    const provider = new DevPaymentProvider({ scenario });

    await assert.rejects(
      () => provider.createAttempt(paymentInput),
      (error) => error.constructor === ErrorType,
    );
  }

  const declined = await new DevPaymentProvider({ scenario: "decline" })
    .createAttempt(paymentInput)
    .catch((error) => error);

  assert.equal(declined.failureCode, "PROVIDER_DECLINED");
});

test("refund error scenarios throw exactly the mapped typed errors", async () => {
  const cases = [
    ["decline", RefundProviderDeclinedError],
    ["definitive_failure", RefundProviderDefinitiveError],
    ["unknown", RefundProviderUnknownResultError],
    ["unavailable", RefundProviderUnavailableError],
  ];

  for (const [scenario, ErrorType] of cases) {
    const provider = new DevRefundProvider({ scenario });

    await assert.rejects(
      () => provider.createRefund(refundInput),
      (error) => error.constructor === ErrorType,
    );
  }
});

test("slow uses the injected wait and then succeeds", async () => {
  const payment = recordingWait();
  const refund = recordingWait();

  const paid = await new DevPaymentProvider({
    scenario: "slow",
    latencyMs: 1500,
    wait: payment.wait,
  }).createAttempt(paymentInput);
  const refunded = await new DevRefundProvider({
    scenario: "slow",
    wait: refund.wait,
  }).createRefund(refundInput);

  assert.deepEqual(payment.waits, [1500]);
  assert.deepEqual(refund.waits, [DEFAULT_SIMULATED_LATENCY_MS]);
  assert.equal(
    paid.providerReference,
    `dev_${digest(paymentInput.paymentAttemptId)}`,
  );
  assert.equal(
    refunded.providerReference,
    `dev_refund_${digest(refundInput.refundId)}`,
  );
});

test("hang waits for the configured time without real delay and ends as unknown", async () => {
  const payment = recordingWait();
  const refund = recordingWait();
  const startedAt = Date.now();

  await assert.rejects(
    () =>
      new DevPaymentProvider({
        scenario: "hang",
        wait: payment.wait,
      }).createAttempt(paymentInput),
    PaymentProviderUnknownResultError,
  );
  await assert.rejects(
    () =>
      new DevRefundProvider({
        scenario: "hang",
        hangMs: 90_000,
        wait: refund.wait,
      }).createRefund(refundInput),
    RefundProviderUnknownResultError,
  );

  assert.deepEqual(payment.waits, [DEFAULT_SIMULATED_HANG_MS]);
  assert.deepEqual(refund.waits, [90_000]);
  assert.ok(Date.now() - startedAt < 1000);
});

test("hang stays pending while the injected wait has not resolved", async () => {
  let release;
  const wait = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const provider = new DevPaymentProvider({ scenario: "hang", wait });
  let settled = false;

  const pending = provider.createAttempt(paymentInput).catch((error) => {
    settled = true;
    return error;
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  release();
  assert.ok((await pending) instanceof PaymentProviderUnknownResultError);
});

test("a sequence is consumed in order and repeats its last item", async () => {
  const provider = new DevPaymentProvider({
    scenario: ["unavailable", "unavailable", "success"],
  });
  const outcomes = [];

  for (let call = 0; call < 5; call += 1) {
    try {
      await provider.createAttempt(paymentInput);
      outcomes.push("success");
    } catch (error) {
      outcomes.push(error.name);
    }
  }

  assert.deepEqual(outcomes, [
    "PaymentProviderUnavailableError",
    "PaymentProviderUnavailableError",
    "success",
    "success",
    "success",
  ]);

  const refund = new DevRefundProvider({ scenario: ["success", "unknown"] });

  await refund.createRefund(refundInput);
  await assert.rejects(
    () => refund.createRefund(refundInput),
    RefundProviderUnknownResultError,
  );
  await assert.rejects(
    () => refund.createRefund(refundInput),
    RefundProviderUnknownResultError,
  );
});

test("the call record counts every call with its scenario", async () => {
  const provider = new DevRefundProvider({
    scenario: ["unavailable", "success"],
  });

  assert.equal(provider.callCount, 0);
  assert.deepEqual(provider.calls, []);

  await provider.createRefund(refundInput).catch(() => undefined);
  await provider.createRefund(refundInput);
  await provider.createRefund(refundInput);

  assert.equal(provider.callCount, 3);
  assert.deepEqual(provider.calls, [
    { scenario: "unavailable" },
    { scenario: "success" },
    { scenario: "success" },
  ]);

  provider.calls.push({ scenario: "decline" });
  assert.equal(provider.callCount, 3);

  const instances = [new DevPaymentProvider(), new DevPaymentProvider()];

  await instances[0].createAttempt(paymentInput);
  assert.equal(instances[0].callCount, 1);
  assert.equal(instances[1].callCount, 0);
});

test("an empty scenario sequence is refused", () => {
  assert.throws(
    () => new DevPaymentProvider({ scenario: [] }),
    ValidationError,
  );
});

test("configuration defaults to success with the default timings", () => {
  assert.deepEqual(providerScenarioConfig({}), {
    payment: ["success"],
    refund: ["success"],
    latencyMs: DEFAULT_SIMULATED_LATENCY_MS,
    hangMs: DEFAULT_SIMULATED_HANG_MS,
  });
  assert.deepEqual(
    providerScenarioConfig({
      PAYMENT_PROVIDER_SCENARIO: "",
      REFUND_PROVIDER_SCENARIO: "  ",
    }).payment,
    ["success"],
  );
});

test("configuration parses sequences and timings", () => {
  assert.deepEqual(
    providerScenarioConfig({
      PAYMENT_PROVIDER_SCENARIO: "unavailable, unavailable,success",
      REFUND_PROVIDER_SCENARIO: "definitive_failure",
      PROVIDER_SIMULATED_LATENCY_MS: "250",
      PROVIDER_SIMULATED_HANG_MS: "10000",
    }),
    {
      payment: ["unavailable", "unavailable", "success"],
      refund: ["definitive_failure"],
      latencyMs: 250,
      hangMs: 10000,
    },
  );
});

test("configuration refuses invalid values", () => {
  const invalid = [
    { PAYMENT_PROVIDER_SCENARIO: "timeout" },
    { PAYMENT_PROVIDER_SCENARIO: "definitive_failure" },
    { PAYMENT_PROVIDER_SCENARIO: "SUCCESS" },
    { REFUND_PROVIDER_SCENARIO: "success,,success" },
    { REFUND_PROVIDER_SCENARIO: Array(21).fill("success").join(",") },
    { PROVIDER_SIMULATED_LATENCY_MS: "-1" },
    { PROVIDER_SIMULATED_LATENCY_MS: "1.5" },
    { PROVIDER_SIMULATED_LATENCY_MS: "60001" },
    { PROVIDER_SIMULATED_LATENCY_MS: "abc" },
    { PROVIDER_SIMULATED_HANG_MS: "0" },
    { PROVIDER_SIMULATED_HANG_MS: "3600001" },
  ];

  for (const env of invalid) {
    assert.throws(() => providerScenarioConfig(env), ValidationError);
  }
});

test("production refuses any scenario other than success", () => {
  assert.throws(
    () =>
      providerScenarioConfig({
        NODE_ENV: "production",
        PAYMENT_PROVIDER_SCENARIO: "slow",
      }),
    /not allowed when NODE_ENV=production/,
  );
  assert.throws(
    () =>
      providerScenarioConfig({
        NODE_ENV: "production",
        REFUND_PROVIDER_SCENARIO: "success,unavailable",
      }),
    ValidationError,
  );
  // Since 10.1, success also needs the explicit opt-in in production.
  assert.deepEqual(
    providerScenarioConfig({
      NODE_ENV: "production",
      PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
      PAYMENT_PROVIDER_SCENARIO: "success",
    }).payment,
    ["success"],
  );
});

test("production refuses the simulator without the explicit opt-in, even with success", () => {
  for (const env of [
    { NODE_ENV: "production" },
    { NODE_ENV: "production", PAYMENT_PROVIDER_SCENARIO: "success" },
    { NODE_ENV: "production", PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "false" },
  ]) {
    assert.throws(
      () => providerScenarioConfig(env),
      (error) =>
        error instanceof ValidationError &&
        /PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true/.test(error.message),
    );
  }

  // The opt-in never lifts the refusal of fault scenarios.
  assert.throws(
    () =>
      providerScenarioConfig({
        NODE_ENV: "production",
        PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
        REFUND_PROVIDER_SCENARIO: "unknown",
      }),
    /other than success are not allowed/,
  );

  for (const raw of ["1", "yes", "TRUE"]) {
    assert.throws(
      () =>
        providerScenarioConfig({
          NODE_ENV: "production",
          PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: raw,
        }),
      /must be true or false/,
    );
  }

  // Outside production nothing changes.
  assert.deepEqual(
    providerScenarioConfig({ NODE_ENV: "development" }).payment,
    ["success"],
  );
  assert.deepEqual(providerScenarioConfig({}).refund, ["success"]);
});

test("factories wrap simulators built with the configured plan and timings", async () => {
  const config = providerScenarioConfig({
    PAYMENT_PROVIDER_SCENARIO: "slow,decline",
    REFUND_PROVIDER_SCENARIO: "hang",
    PROVIDER_SIMULATED_LATENCY_MS: "40",
    PROVIDER_SIMULATED_HANG_MS: "70",
  });
  const { waits, wait } = recordingWait();

  const payment = createPaymentProvider({
    scenarios: config,
    simulatorWait: wait,
  });
  const refund = createRefundProvider({
    scenarios: config,
    simulatorWait: wait,
  });

  assert.ok(payment instanceof ResilientPaymentProvider);
  assert.ok(refund instanceof ResilientRefundProvider);
  assert.ok(payment.inner instanceof DevPaymentProvider);
  assert.ok(refund.inner instanceof DevRefundProvider);

  await payment.createAttempt(paymentInput);
  await assert.rejects(
    () => payment.createAttempt(paymentInput),
    PaymentProviderDefinitiveError,
  );
  await assert.rejects(
    () => refund.createRefund(refundInput),
    RefundProviderUnknownResultError,
  );

  assert.deepEqual(waits, [40, 70]);
  assert.deepEqual(payment.inner.calls, [
    { scenario: "slow" },
    { scenario: "decline" },
  ]);
});

test("the factory used by the API and the job answers captured", async () => {
  const payment = createPaymentProvider({
    scenarios: providerScenarioConfig({
      PAYMENT_PROVIDER_SCENARIO: "unknown_after_processing,success",
    }),
  });

  await assert.rejects(
    () => payment.createAttempt(paymentInput),
    PaymentProviderUnknownResultError,
  );
  assert.equal(
    (await payment.createAttempt(paymentInput)).captureStatus,
    "captured",
  );
});

test("factories without variables return success simulators", async () => {
  const payment = createPaymentProvider({
    scenarios: providerScenarioConfig({}),
  });
  const refund = createRefundProvider({
    scenarios: providerScenarioConfig({}),
  });

  assert.equal(
    (await payment.createAttempt(paymentInput)).providerReference,
    `dev_${digest(paymentInput.paymentAttemptId)}`,
  );
  assert.equal(
    (await refund.createRefund(refundInput)).providerReference,
    `dev_refund_${digest(refundInput.refundId)}`,
  );
  assert.deepEqual(payment.inner.calls, [{ scenario: "success" }]);
});

test("module load builds the default instances and refuses faults in production", () => {
  const { spawnSync } = require("node:child_process");
  const script = [
    'const payment = require("./dist/providers/paymentProvider.js");',
    'const refund = require("./dist/providers/refundProvider.js");',
    'const factories = require("./dist/providers/providerFactories.js");',
    "console.log(JSON.stringify([",
    "  factories.paymentProvider.inner instanceof payment.DevPaymentProvider,",
    "  factories.refundProvider.inner instanceof refund.DevRefundProvider,",
    "]));",
  ].join("\n");
  const run = (env) =>
    spawnSync(process.execPath, ["-e", script], {
      cwd: require("node:path").join(__dirname, ".."),
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        ...env,
      },
      encoding: "utf8",
    });

  const development = run({ NODE_ENV: "development" });

  assert.equal(development.status, 0, development.stderr);
  assert.equal(development.stdout.trim(), "[true,true]");

  const production = run({
    NODE_ENV: "production",
    REFUND_PROVIDER_SCENARIO: "unknown",
  });

  assert.notEqual(production.status, 0);
  assert.match(production.stderr, /not allowed when NODE_ENV=production/);
});

test("module load in production starts only with the simulator opt-in", () => {
  const { spawnSync } = require("node:child_process");
  const script =
    'require("./dist/providers/providerFactories.js"); console.log("loaded");';
  const run = (env) =>
    spawnSync(process.execPath, ["-e", script], {
      cwd: require("node:path").join(__dirname, ".."),
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_ENV: "production",
        ...env,
      },
      encoding: "utf8",
    });

  const refused = run({ PAYMENT_PROVIDER_SCENARIO: "success" });

  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true/);

  const allowed = run({ PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true" });

  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stdout.trim(), "loaded");
});
