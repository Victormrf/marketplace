const test = require("node:test");
const assert = require("node:assert/strict");

const {
  OperationTimeoutError,
  withTimeout,
} = require("../dist/resilience/timeout.js");
const {
  backoffDelayMs,
  maxTotalBackoffMs,
  withRetry,
} = require("../dist/resilience/retry.js");
const {
  CircuitBreaker,
  CircuitOpenError,
} = require("../dist/resilience/circuitBreaker.js");
const {
  DevPaymentProvider,
  PaymentProviderCircuitOpenError,
  PaymentProviderDefinitiveError,
  PaymentProviderUnavailableError,
  PaymentProviderUnknownResultError,
} = require("../dist/providers/paymentProvider.js");
const {
  DevRefundProvider,
  RefundProviderCircuitOpenError,
  RefundProviderDeclinedError,
  RefundProviderDefinitiveError,
  RefundProviderUnavailableError,
  RefundProviderUnknownResultError,
} = require("../dist/providers/refundProvider.js");
const {
  ResilientPaymentProvider,
} = require("../dist/providers/resilientPaymentProvider.js");
const {
  ResilientRefundProvider,
} = require("../dist/providers/resilientRefundProvider.js");
const {
  MAX_PROVIDER_WORST_CASE_MS,
  PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS,
  providerResilienceConfig,
  providerWorstCaseMs,
} = require("../dist/providers/providerResilienceConfig.js");
const {
  createPaymentProvider,
  createRefundProvider,
} = require("../dist/providers/providerFactories.js");
const {
  providerScenarioConfig,
} = require("../dist/providers/simulatedScenarios.js");
const {
  paymentProviderErrorResponse,
  refundProviderErrorResponse,
  sendProviderErrorResponse,
} = require("../dist/controllers/providerErrorResponse.js");
const { createMetrics } = require("../dist/observability/metrics.js");
const { createLogger } = require("../dist/utils/logger.js");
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

const config = providerResilienceConfig({});

/** Manual clock with timers; nothing runs until advance() is called. */
function fakeClock() {
  let current = 0;
  let nextId = 0;
  const scheduled = new Map();

  return {
    now: () => current,
    timers: {
      setTimeout(callback, ms) {
        nextId += 1;
        scheduled.set(nextId, { at: current + ms, callback });
        return nextId;
      },
      clearTimeout(handle) {
        scheduled.delete(handle);
      },
    },
    /** A wait that resolves only when the clock reaches it. */
    wait(ms) {
      return new Promise((resolve) => {
        this.timers.setTimeout(resolve, ms);
      });
    },
    advance(ms) {
      current += ms;

      for (const [handle, timer] of [...scheduled]) {
        if (timer.at <= current) {
          scheduled.delete(handle);
          timer.callback();
        }
      }
    },
    get pending() {
      return scheduled.size;
    },
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function recordingMetrics() {
  const events = [];

  return {
    events,
    providerAttempt: (provider, result) =>
      events.push(["attempt", provider, result]),
    providerRetry: (provider) => events.push(["retry", provider]),
    providerCircuitRejected: (provider) => events.push(["rejected", provider]),
    providerCircuitState: (provider, state) =>
      events.push(["state", provider, state]),
  };
}

function recordingLogger() {
  const lines = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => lines.push(JSON.parse(line)),
  });

  return { lines, logger };
}

function harness(scenario, kind = "payment", overrides = {}) {
  const clock = fakeClock();
  const waits = [];
  const metrics = recordingMetrics();
  const log = recordingLogger();
  const simulatorOptions = {
    scenario,
    latencyMs: overrides.latencyMs ?? 1000,
    hangMs: 300_000,
    wait: (ms) => clock.wait(ms),
  };
  const inner =
    kind === "payment"
      ? new DevPaymentProvider(simulatorOptions)
      : new DevRefundProvider(simulatorOptions);
  const Decorator =
    kind === "payment" ? ResilientPaymentProvider : ResilientRefundProvider;
  const provider = new Decorator(inner, overrides.config ?? config, {
    timers: clock.timers,
    now: clock.now,
    random: () => 0,
    wait: async (ms) => {
      waits.push(ms);
    },
    metrics,
    logger: log.logger,
  });
  const call = () =>
    kind === "payment"
      ? provider.createAttempt(paymentInput)
      : provider.createRefund(refundInput);

  return { clock, waits, metrics, log, inner, provider, call };
}

function attempts(metrics) {
  return metrics.events
    .filter(([type]) => type === "attempt")
    .map(([, , result]) => result);
}

// --- Generic pieces ---------------------------------------------------------

test("withTimeout resolves in time and clears its timer", async () => {
  const clock = fakeClock();

  const value = await withTimeout(async () => "done", 100, clock.timers);

  assert.equal(value, "done");
  assert.equal(clock.pending, 0);
});

test("withTimeout rejects at the deadline and ignores a late result", async () => {
  const clock = fakeClock();
  let finish;
  const operation = () =>
    new Promise((resolve) => {
      finish = resolve;
    });

  const pending = withTimeout(operation, 100, clock.timers);

  clock.advance(99);
  await flush();
  clock.advance(1);

  await assert.rejects(
    pending,
    (error) =>
      error instanceof OperationTimeoutError && error.timeoutMs === 100,
  );

  finish("late");
  await flush();
});

test("withTimeout passes through errors, including synchronous throws", async () => {
  const clock = fakeClock();
  const failure = new Error("boom");

  await assert.rejects(
    withTimeout(
      async () => {
        throw failure;
      },
      100,
      clock.timers,
    ),
    (error) => error === failure,
  );
  await assert.rejects(
    withTimeout(
      () => {
        throw failure;
      },
      100,
      clock.timers,
    ),
    (error) => error === failure,
  );
  assert.equal(clock.pending, 0);
});

test("backoff doubles, is capped and jitter only shortens the delay", () => {
  const policy = {
    maxAttempts: 5,
    baseDelayMs: 200,
    maxDelayMs: 1000,
    jitter: 0.5,
  };

  assert.deepEqual(
    [1, 2, 3, 4].map((attempt) => backoffDelayMs(attempt, policy, () => 0)),
    [200, 400, 800, 1000],
  );
  assert.deepEqual(
    [1, 2, 3, 4].map((attempt) => backoffDelayMs(attempt, policy, () => 1)),
    [100, 200, 400, 500],
  );
  assert.equal(
    backoffDelayMs(1, policy, () => 0.5),
    150,
  );
  assert.equal(maxTotalBackoffMs(policy), 200 + 400 + 800 + 1000);
});

test("withRetry repeats only retryable errors, waits with backoff and stops at the maximum", async () => {
  const waits = [];
  const retryable = new Error("retry me");
  let calls = 0;

  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw retryable;
      },
      {
        maxAttempts: 3,
        baseDelayMs: 200,
        maxDelayMs: 2000,
        jitter: 0.5,
        isRetryable: (error) => error === retryable,
        random: () => 1,
        wait: async (ms) => {
          waits.push(ms);
        },
      },
    ),
    (error) => error === retryable,
  );

  assert.equal(calls, 3);
  assert.deepEqual(waits, [100, 200]);

  let fatalCalls = 0;
  const fatal = new Error("fatal");

  await assert.rejects(
    withRetry(
      async () => {
        fatalCalls += 1;
        throw fatal;
      },
      {
        maxAttempts: 3,
        baseDelayMs: 200,
        maxDelayMs: 2000,
        jitter: 0.5,
        isRetryable: () => false,
        wait: async () => assert.fail("must not wait"),
      },
    ),
    (error) => error === fatal,
  );
  assert.equal(fatalCalls, 1);
});

test("withRetry returns the first success and passes the attempt number", async () => {
  const seen = [];

  const result = await withRetry(
    async (attempt) => {
      seen.push(attempt);
      if (attempt < 2) {
        throw new Error("again");
      }
      return "ok";
    },
    {
      maxAttempts: 3,
      baseDelayMs: 0,
      maxDelayMs: 0,
      jitter: 0,
      isRetryable: () => true,
      wait: async () => {},
    },
  );

  assert.equal(result, "ok");
  assert.deepEqual(seen, [1, 2]);
});

test("circuit breaker goes closed, open, half-open and closed again", async () => {
  const clock = fakeClock();
  const changes = [];
  const breaker = new CircuitBreaker({
    failureThreshold: 2,
    openMs: 1000,
    now: clock.now,
    onStateChange: (state, previous) => changes.push(`${previous}->${state}`),
  });
  const fail = () =>
    breaker.execute(
      async () => {
        throw new Error("down");
      },
      () => true,
    );

  await assert.rejects(fail());
  assert.equal(breaker.state, "closed");
  await assert.rejects(fail());
  assert.equal(breaker.state, "open");

  let ran = false;

  await assert.rejects(
    breaker.execute(
      async () => {
        ran = true;
      },
      () => true,
    ),
    (error) => error instanceof CircuitOpenError && error.retryAfterMs === 1000,
  );
  assert.equal(ran, false);

  clock.advance(400);
  assert.equal(breaker.retryAfterMs(), 600);
  clock.advance(600);

  assert.equal(
    await breaker.execute(
      async () => "trial ok",
      () => true,
    ),
    "trial ok",
  );
  assert.equal(breaker.state, "closed");
  assert.deepEqual(changes, [
    "closed->open",
    "open->half_open",
    "half_open->closed",
  ]);
});

test("a failed half-open trial reopens and only one trial runs at a time", async () => {
  const clock = fakeClock();
  const breaker = new CircuitBreaker({
    failureThreshold: 1,
    openMs: 1000,
    now: clock.now,
  });

  await assert.rejects(
    breaker.execute(
      async () => {
        throw new Error("down");
      },
      () => true,
    ),
  );
  clock.advance(1000);

  let release;
  const trial = breaker.execute(
    () =>
      new Promise((_, reject) => {
        release = () => reject(new Error("still down"));
      }),
    () => true,
  );

  assert.equal(breaker.state, "half_open");
  await assert.rejects(
    breaker.execute(
      async () => "second",
      () => true,
    ),
    CircuitOpenError,
  );

  release();
  await assert.rejects(trial);
  assert.equal(breaker.state, "open");
  assert.equal(breaker.retryAfterMs(), 1000);
});

test("errors that do not count reset the consecutive failures", async () => {
  const breaker = new CircuitBreaker({ failureThreshold: 2, openMs: 1000 });
  const counted = new Error("counted");
  const valid = new Error("valid answer");
  const run = (error) =>
    breaker.execute(
      async () => {
        throw error;
      },
      (candidate) => candidate === counted,
    );

  await assert.rejects(run(counted));
  await assert.rejects(run(valid));
  await assert.rejects(run(counted));

  assert.equal(breaker.state, "closed");
  assert.equal(breaker.failures, 1);
});

// --- Decorators with the 9.1 scenarios ---------------------------------------

test("success passes through with one call and the simulator reference", async () => {
  const { inner, call, metrics, clock } = harness("success");

  const result = await call();

  assert.equal(result.provider, "DEV_SIMULATOR");
  assert.match(result.providerReference, /^dev_[a-f0-9]{24}$/);
  assert.equal(inner.callCount, 1);
  assert.deepEqual(attempts(metrics), ["success"]);
  assert.equal(clock.pending, 0);
});

test("slow below the timeout succeeds; above it becomes an unknown result", async () => {
  const below = harness("slow", "payment", { latencyMs: 2999 });
  const fast = below.call();

  await flush();
  below.clock.advance(2999);
  assert.ok((await fast).providerReference);
  assert.equal(below.inner.callCount, 1);

  const above = harness("slow", "refund", { latencyMs: 3001 });
  const late = above.call();

  await flush();
  above.clock.advance(3000);
  await assert.rejects(late, RefundProviderUnknownResultError);
  assert.equal(above.inner.callCount, 1);
  assert.deepEqual(attempts(above.metrics), ["timeout"]);
});

test("hang ends as an unknown result at the timeout with a single call", async () => {
  for (const [kind, ErrorType] of [
    ["payment", PaymentProviderUnknownResultError],
    ["refund", RefundProviderUnknownResultError],
  ]) {
    const { inner, call, clock, metrics, provider, waits } = harness(
      "hang",
      kind,
    );
    const pending = call();

    await flush();
    clock.advance(2999);
    await flush();
    assert.equal(inner.callCount, 1);
    clock.advance(1);

    await assert.rejects(
      pending,
      (error) =>
        error instanceof ErrorType && /within 3000 ms/.test(error.message),
    );
    assert.equal(inner.callCount, 1);
    assert.deepEqual(waits, []);
    assert.deepEqual(attempts(metrics), ["timeout"]);
    assert.equal(provider.circuitState, "closed");
  }
});

test("declines and definitive failures are never repeated and never counted", async () => {
  const cases = [
    ["payment", "decline", PaymentProviderDefinitiveError, "decline"],
    ["refund", "decline", RefundProviderDeclinedError, "decline"],
    [
      "refund",
      "definitive_failure",
      RefundProviderDefinitiveError,
      "definitive_failure",
    ],
  ];

  for (const [kind, scenario, ErrorType, label] of cases) {
    const { inner, call, waits, metrics, provider } = harness(scenario, kind);

    for (let request = 0; request < 7; request += 1) {
      await assert.rejects(call(), ErrorType);
    }

    assert.equal(inner.callCount, 7);
    assert.deepEqual(waits, []);
    assert.equal(provider.circuitState, "closed");
    assert.ok(attempts(metrics).every((result) => result === label));
  }
});

test("unknown is not repeated and counts toward the breaker", async () => {
  const { inner, call, waits, metrics, provider } = harness("unknown");

  await assert.rejects(call(), PaymentProviderUnknownResultError);

  assert.equal(inner.callCount, 1);
  assert.deepEqual(waits, []);
  assert.deepEqual(attempts(metrics), ["unknown"]);
  assert.equal(provider.circuitState, "closed");
});

test("unavailable twice and then success retries with backoff", async () => {
  const { inner, call, waits, metrics } = harness([
    "unavailable",
    "unavailable",
    "success",
  ]);

  const result = await call();

  assert.ok(result.providerReference);
  assert.equal(inner.callCount, 3);
  assert.deepEqual(waits, [200, 400]);
  assert.deepEqual(attempts(metrics), [
    "unavailable",
    "unavailable",
    "success",
  ]);
  assert.equal(metrics.events.filter(([type]) => type === "retry").length, 2);
});

test("always unavailable exhausts the attempts and rethrows unavailable", async () => {
  const { inner, call, waits } = harness("unavailable", "refund");

  await assert.rejects(call(), RefundProviderUnavailableError);

  assert.equal(inner.callCount, 3);
  assert.deepEqual(waits, [200, 400]);
});

test("consecutive failures open the breaker, which rejects without calling the provider", async () => {
  const sequence = [...Array(5).fill("unknown"), "success"];
  const { inner, call, clock, metrics, log, provider } = harness(sequence);

  for (let request = 0; request < 5; request += 1) {
    await assert.rejects(call(), PaymentProviderUnknownResultError);
  }

  assert.equal(provider.circuitState, "open");
  await assert.rejects(
    call(),
    (error) =>
      error instanceof PaymentProviderCircuitOpenError &&
      error.retryAfterMs === 30_000,
  );
  assert.equal(inner.callCount, 5);
  assert.equal(
    metrics.events.filter(([type]) => type === "rejected").length,
    1,
  );

  clock.advance(10_000);
  await assert.rejects(
    call(),
    (error) =>
      error instanceof PaymentProviderCircuitOpenError &&
      error.retryAfterMs === 20_000,
  );
  assert.equal(inner.callCount, 5);

  clock.advance(20_000);
  assert.ok((await call()).providerReference);
  assert.equal(inner.callCount, 6);
  assert.equal(provider.circuitState, "closed");

  assert.deepEqual(
    log.lines.map((line) => [line.event, line.context.provider]),
    [
      ["provider.circuit.opened", "payment"],
      ["provider.circuit.half_opened", "payment"],
      ["provider.circuit.closed", "payment"],
    ],
  );
  assert.equal(log.lines[0].context.count, 5);
  assert.equal(log.lines[0].context.durationMs, 30_000);
  assert.deepEqual(
    metrics.events
      .filter(([type]) => type === "state")
      .map(([, , state]) => state),
    ["closed", "open", "half_open", "closed"],
  );
});

test("a failed trial after the open period reopens the breaker", async () => {
  const { inner, call, clock, provider } = harness("unavailable", "refund");

  for (let request = 0; request < 5; request += 1) {
    await assert.rejects(call(), RefundProviderUnavailableError);
  }

  assert.equal(inner.callCount, 15);
  assert.equal(provider.circuitState, "open");
  await assert.rejects(call(), RefundProviderCircuitOpenError);

  clock.advance(30_000);
  await assert.rejects(call(), RefundProviderUnavailableError);

  assert.equal(inner.callCount, 18);
  assert.equal(provider.circuitState, "open");
  await assert.rejects(call(), RefundProviderCircuitOpenError);
  assert.equal(inner.callCount, 18);
});

test("payment and refund breakers are independent", async () => {
  const payment = harness("unknown", "payment");
  const refund = harness("success", "refund");

  for (let request = 0; request < 5; request += 1) {
    await assert.rejects(payment.call(), PaymentProviderUnknownResultError);
  }

  assert.equal(payment.provider.circuitState, "open");
  assert.ok((await refund.call()).providerReference);
  assert.equal(refund.provider.circuitState, "closed");
});

test("decorator metrics land in the registry with bounded labels", async () => {
  const measured = createMetrics(true, false);
  const inner = new DevPaymentProvider({
    scenario: ["unavailable", "success"],
  });
  const provider = new ResilientPaymentProvider(inner, config, {
    metrics: measured,
    wait: async () => {},
    random: () => 0,
  });

  await provider.createAttempt(paymentInput);

  const text = await measured.registry.metrics();

  assert.match(
    text,
    /marketplace_provider_attempts_total\{provider="payment",result="unavailable"\} 1/,
  );
  assert.match(
    text,
    /marketplace_provider_attempts_total\{provider="payment",result="success"\} 1/,
  );
  assert.match(
    text,
    /marketplace_provider_retries_total\{provider="payment"\} 1/,
  );
  assert.match(
    text,
    /marketplace_provider_circuit_state\{provider="payment"\} 0/,
  );
  assert.doesNotMatch(text, /8f0d7a43/);

  measured.providerAttempt("payment", "not-a-result");
  measured.providerRetry("other");
  assert.doesNotMatch(
    await measured.registry.metrics(),
    /not-a-result|provider="other"/,
  );
});

// --- Configuration and factories ---------------------------------------------

test("resilience configuration defaults and worst case stay below 15 s", () => {
  assert.deepEqual(config, {
    timeoutMs: 3000,
    retry: { maxAttempts: 3, baseDelayMs: 200, maxDelayMs: 2000, jitter: 0.5 },
    breaker: { failureThreshold: 5, openMs: 30_000 },
  });
  assert.equal(providerWorstCaseMs(config), 3 * 3000 + 200 + 400);
  assert.ok(providerWorstCaseMs(config) < MAX_PROVIDER_WORST_CASE_MS);

  assert.deepEqual(
    providerResilienceConfig({
      PROVIDER_TIMEOUT_MS: "500",
      PROVIDER_MAX_ATTEMPTS: "2",
      PROVIDER_RETRY_BASE_DELAY_MS: "0",
      PROVIDER_RETRY_MAX_DELAY_MS: "0",
      PROVIDER_BREAKER_FAILURE_THRESHOLD: "1",
      PROVIDER_BREAKER_OPEN_MS: "1000",
    }),
    {
      timeoutMs: 500,
      retry: { maxAttempts: 2, baseDelayMs: 0, maxDelayMs: 0, jitter: 0.5 },
      breaker: { failureThreshold: 1, openMs: 1000 },
    },
  );
});

test("invalid resilience configuration is refused", () => {
  const invalid = [
    { PROVIDER_TIMEOUT_MS: "0" },
    { PROVIDER_TIMEOUT_MS: "abc" },
    { PROVIDER_TIMEOUT_MS: "10001" },
    { PROVIDER_MAX_ATTEMPTS: "0" },
    { PROVIDER_MAX_ATTEMPTS: "6" },
    { PROVIDER_RETRY_BASE_DELAY_MS: "-1" },
    { PROVIDER_RETRY_BASE_DELAY_MS: "500", PROVIDER_RETRY_MAX_DELAY_MS: "100" },
    { PROVIDER_BREAKER_FAILURE_THRESHOLD: "0" },
    { PROVIDER_BREAKER_OPEN_MS: "999" },
    { PROVIDER_TIMEOUT_MS: "5000" },
    { PROVIDER_TIMEOUT_MS: "3000", PROVIDER_MAX_ATTEMPTS: "5" },
  ];

  for (const env of invalid) {
    assert.throws(() => providerResilienceConfig(env), ValidationError);
  }

  assert.throws(
    () => providerResilienceConfig({ PROVIDER_TIMEOUT_MS: "5000" }),
    /worst case is 15600 ms/,
  );
});

test("factories return the port wrapped around the configured simulator", async () => {
  const scenarios = providerScenarioConfig({
    PAYMENT_PROVIDER_SCENARIO: "unavailable,success",
    REFUND_PROVIDER_SCENARIO: "decline",
  });
  const options = {
    scenarios,
    resilience: config,
    dependencies: {
      wait: async () => {},
      metrics: recordingMetrics(),
    },
  };

  const payment = createPaymentProvider(options);
  const refund = createRefundProvider(options);

  assert.ok(payment instanceof ResilientPaymentProvider);
  assert.ok(refund instanceof ResilientRefundProvider);
  assert.ok(payment.inner instanceof DevPaymentProvider);
  assert.ok(refund.inner instanceof DevRefundProvider);

  assert.ok((await payment.createAttempt(paymentInput)).providerReference);
  assert.equal(payment.inner.callCount, 2);
  await assert.rejects(
    () => refund.createRefund(refundInput),
    RefundProviderDeclinedError,
  );
  assert.equal(refund.inner.callCount, 1);
});

test("factories refuse invalid resilience variables at module load", () => {
  const { spawnSync } = require("node:child_process");
  const run = (env) =>
    spawnSync(
      process.execPath,
      ["-e", 'require("./dist/providers/providerFactories.js")'],
      {
        cwd: require("node:path").join(__dirname, ".."),
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          ...env,
        },
        encoding: "utf8",
      },
    );

  assert.equal(run({}).status, 0);

  const invalid = run({ PROVIDER_MAX_ATTEMPTS: "9" });

  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /PROVIDER_MAX_ATTEMPTS must be an integer/);
});

// --- HTTP mapping --------------------------------------------------------------

function written(mapped) {
  const response = { headers: {}, status: undefined, body: undefined };

  sendProviderErrorResponse(
    {
      setHeader: (name, value) => {
        response.headers[name] = value;
      },
      status: (code) => {
        response.status = code;
        return {
          json: (body) => {
            response.body = body;
          },
        };
      },
    },
    mapped,
  );

  return response;
}

test("payment provider errors map to the agreed HTTP answers", () => {
  const secret = new Error("socket detail 10.0.0.1");
  const cases = [
    [
      new PaymentProviderDefinitiveError("declined", "X", secret),
      402,
      "PAYMENT_DECLINED",
      undefined,
    ],
    [
      new PaymentProviderUnavailableError("down", secret),
      503,
      "PAYMENT_PROVIDER_UNAVAILABLE",
      String(PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS),
    ],
    [
      new PaymentProviderCircuitOpenError(12_300),
      503,
      "PAYMENT_PROVIDER_UNAVAILABLE",
      "13",
    ],
    [
      new PaymentProviderUnknownResultError("timeout", secret),
      504,
      "PAYMENT_AWAITING_CONFIRMATION",
      undefined,
    ],
  ];

  for (const [error, status, code, retryAfter] of cases) {
    const response = written(paymentProviderErrorResponse(error));

    assert.equal(response.status, status);
    assert.equal(response.body.code, code);
    assert.equal(response.headers["Retry-After"], retryAfter);
    assert.deepEqual(Object.keys(response.body).sort(), ["code", "error"]);
    assert.doesNotMatch(JSON.stringify(response.body), /socket|10\.0\.0\.1/);
  }

  assert.match(
    paymentProviderErrorResponse(new PaymentProviderUnknownResultError("x"))
      .body.error,
    /awaiting confirmation/,
  );
  assert.equal(paymentProviderErrorResponse(new Error("other")), null);
  assert.equal(
    paymentProviderErrorResponse(new RefundProviderDeclinedError("x")),
    null,
  );
});

test("refund provider errors map to the agreed HTTP answers", () => {
  const cases = [
    [new RefundProviderDeclinedError("no"), 422, "REFUND_DECLINED", undefined],
    [new RefundProviderDefinitiveError("no"), 422, "REFUND_FAILED", undefined],
    [
      new RefundProviderUnavailableError("down"),
      503,
      "REFUND_PROVIDER_UNAVAILABLE",
      String(PROVIDER_UNAVAILABLE_RETRY_AFTER_SECONDS),
    ],
    [
      new RefundProviderCircuitOpenError(0),
      503,
      "REFUND_PROVIDER_UNAVAILABLE",
      "1",
    ],
    [
      new RefundProviderUnknownResultError("x"),
      504,
      "REFUND_AWAITING_CONFIRMATION",
      undefined,
    ],
  ];

  for (const [error, status, code, retryAfter] of cases) {
    const response = written(refundProviderErrorResponse(error));

    assert.equal(response.status, status);
    assert.equal(response.body.code, code);
    assert.equal(response.headers["Retry-After"], retryAfter);
  }

  assert.equal(refundProviderErrorResponse(new Error("other")), null);
});
