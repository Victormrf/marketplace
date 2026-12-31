const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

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
  ProcessingLedger,
  ScenarioSequence,
  providerScenarioConfig,
  simulatorLedgerLimit,
} = require("../dist/providers/simulatedScenarios.js");
const {
  createPaymentProvider,
  createRefundProvider,
} = require("../dist/providers/providerFactories.js");
const {
  discoverReconcilable,
  isPaymentDefinitive,
  isPaymentStillPending,
  isRefundDefinitive,
  isRefundStillPending,
  reconcileRecord,
  runProviderReconciliation,
} = require("../dist/reconciliation/providerReconciliation.js");
const {
  reconciliationConfig,
} = require("../dist/reconciliation/reconciliationConfig.js");
const {
  formatReconciliationSummary,
  parseReconciliationArguments,
} = require("../dist/jobs/providerReconciliationJob.js");
const {
  ConflictError,
  ObjectNotFoundError,
  ValidationError,
} = require("../dist/utils/customErrors.js");
const { createLogger } = require("../dist/utils/logger.js");

const NOW = new Date("2026-12-11T12:00:00.000Z");
const config = { minAgeMs: 60_000, staleAfterMs: 86_400_000, batchSize: 2 };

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

function uuid(n) {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

/**
 * In-memory records with the same filter the repositories apply in SQL.
 * With `behaviour.resume`, records in REQUESTED are also discovered and
 * resumed through a conditional move to CREATED, like refunds in REQUESTED.
 */
function memoryTarget(records, behaviour = {}) {
  const calls = { provision: [], resume: [], pages: [] };
  const state = new Map(records.map((record) => [record.id, { ...record }]));

  return {
    calls,
    state,
    target: {
      source: {
        async findReconcilable(createdBefore, after, take) {
          calls.pages.push({ createdBefore, after, take });

          return [...state.values()]
            .filter(
              (record) =>
                ((record.status === "CREATED" &&
                  record.providerReference === null) ||
                  (behaviour.resume && record.status === "REQUESTED")) &&
                record.createdAt < createdBefore &&
                (!after ||
                  record.createdAt > after.createdAt ||
                  (record.createdAt.getTime() === after.createdAt.getTime() &&
                    record.id > after.id)),
            )
            .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
            .slice(0, take)
            .map(({ id, createdAt }) => ({ id, createdAt }));
        },
      },
      pendingStatus: "CREATED",
      requiresMissingReference: true,
      read: async (id) => {
        if (behaviour.readFails?.has(id)) {
          throw new Error("database unavailable");
        }
        return state.get(id) ?? null;
      },
      provision: async (id) => {
        calls.provision.push(id);
        const outcome = behaviour.outcomes?.get(id);

        if (outcome instanceof Error) {
          if (outcome instanceof PaymentProviderDefinitiveError) {
            state.get(id).status = "FAILED";
          }
          throw outcome;
        }

        state.get(id).providerReference = `ref_${id}`;
        return state.get(id);
      },
      ...(behaviour.resume
        ? {
            resume: {
              status: "REQUESTED",
              call: async (id) => {
                calls.resume.push(id);
                const record = state.get(id);

                // A concurrent run may have moved it first.
                behaviour.beforeResume?.(record);

                if (record.status !== "REQUESTED") {
                  throw new ConflictError("Only REQUESTED can be resumed");
                }

                record.status = "CREATED";
                record.providerReference = `ref_${id}`;
                return record;
              },
            },
          }
        : {}),
      declinedStatuses: ["FAILED"],
      isDefinitive: isPaymentDefinitive,
      isStillPending: isPaymentStillPending,
    },
  };
}

function recordingMetrics() {
  const events = [];

  return {
    events,
    reconciliationRecord: (kind, result) =>
      events.push(["record", kind, result]),
    reconciliationStale: (kind) => events.push(["stale", kind]),
  };
}

function recordingLogger() {
  const lines = [];

  return {
    lines,
    logger: createLogger({
      level: "debug",
      sink: (line) => lines.push(JSON.parse(line)),
    }),
  };
}

function emptyTarget() {
  return memoryTarget([]).target;
}

function minutesAgo(minutes) {
  return new Date(NOW.getTime() - minutes * 60_000);
}

// --- Simulator idempotency (C6) ---------------------------------------------

test("success is idempotent by identity", async () => {
  const provider = new DevPaymentProvider();

  const first = await provider.createAttempt(paymentInput);
  const second = await provider.createAttempt(paymentInput);

  assert.equal(first.providerReference, second.providerReference);
  assert.equal(provider.processedCount(paymentInput.paymentAttemptId), 1);
  assert.equal(
    provider.ledger.requestedCount(paymentInput.paymentAttemptId),
    2,
  );
  assert.equal(provider.ledger.totalProcessed, 1);
  assert.equal(provider.callCount, 2);
});

test("unknown_after_processing records one processing and throws unknown", async () => {
  for (const [Provider, input, identity, ErrorType, method] of [
    [
      DevPaymentProvider,
      paymentInput,
      paymentInput.paymentAttemptId,
      PaymentProviderUnknownResultError,
      "createAttempt",
    ],
    [
      DevRefundProvider,
      refundInput,
      refundInput.refundId,
      RefundProviderUnknownResultError,
      "createRefund",
    ],
  ]) {
    const ledger = new ProcessingLedger();
    const failing = new Provider({
      scenario: "unknown_after_processing",
      ledger,
    });

    await assert.rejects(() => failing[method](input), ErrorType);
    assert.equal(ledger.processedCount(identity), 1);

    await assert.rejects(() => failing[method](input), ErrorType);
    assert.equal(ledger.processedCount(identity), 1);

    const recovered = new Provider({ ledger });
    const result = await recovered[method](input);

    assert.equal(result.providerReference, ledger.referenceFor(identity));
    assert.equal(ledger.processedCount(identity), 1);
    assert.equal(ledger.requestedCount(identity), 3);
  }
});

test("failing scenarios without processing leave the ledger empty", async () => {
  const ledger = new ProcessingLedger();

  for (const scenario of ["decline", "unknown", "unavailable"]) {
    await assert.rejects(() =>
      new DevPaymentProvider({ scenario, ledger }).createAttempt(paymentInput),
    );
  }

  assert.equal(ledger.totalProcessed, 0);
});

test("the new scenario is configurable and refused in production", () => {
  assert.deepEqual(
    providerScenarioConfig({
      PAYMENT_PROVIDER_SCENARIO: "unknown_after_processing,success",
      REFUND_PROVIDER_SCENARIO: "unknown_after_processing",
    }).payment,
    ["unknown_after_processing", "success"],
  );
  assert.throws(
    () =>
      providerScenarioConfig({
        NODE_ENV: "production",
        PAYMENT_PROVIDER_SCENARIO: "unknown_after_processing",
      }),
    /not allowed when NODE_ENV=production/,
  );
});

// --- Discovery ---------------------------------------------------------------

test("discovery pages by keyset and stops on a short page", async () => {
  const records = [1, 2, 3, 4, 5].map((n) => ({
    id: uuid(n),
    status: "CREATED",
    providerReference: null,
    createdAt: minutesAgo(10 - Math.floor(n / 2)),
  }));
  const { target, calls } = memoryTarget(records);
  const seen = [];

  for await (const candidate of discoverReconcilable(target.source, NOW, 2)) {
    seen.push(candidate.id);
  }

  assert.deepEqual(seen, [1, 2, 3, 4, 5].map(uuid));
  assert.equal(calls.pages.length, 3);
  assert.equal(calls.pages[0].after, null);
  assert.deepEqual(calls.pages[1].after, {
    id: uuid(2),
    createdAt: records[1].createdAt,
  });
  assert.ok(calls.pages.every((page) => page.take === 2));
});

test("the run respects the grace period, the status filter and a missing reference", async () => {
  const records = [
    {
      id: uuid(1),
      status: "CREATED",
      providerReference: null,
      createdAt: minutesAgo(5),
    },
    {
      id: uuid(2),
      status: "CREATED",
      providerReference: null,
      createdAt: new Date(NOW.getTime() - 30_000),
    },
    {
      id: uuid(3),
      status: "FAILED",
      providerReference: null,
      createdAt: minutesAgo(5),
    },
    {
      id: uuid(4),
      status: "CREATED",
      providerReference: "already",
      createdAt: minutesAgo(5),
    },
  ];
  const { target, calls } = memoryTarget(records);

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics: recordingMetrics(),
    logger: recordingLogger().logger,
  });

  assert.equal(
    calls.pages[0].createdBefore.getTime(),
    NOW.getTime() - config.minAgeMs,
  );
  assert.deepEqual(calls.provision, [uuid(1)]);
  assert.equal(summary.counts.payment.reconciled, 1);
});

// --- Classification ----------------------------------------------------------

test("each provider answer maps to its reconciliation result", async () => {
  const cases = [
    [undefined, "reconciled"],
    [new PaymentProviderDefinitiveError("no"), "declined"],
    [new PaymentProviderUnknownResultError("?"), "still_pending"],
    [new PaymentProviderUnavailableError("down"), "still_pending"],
    [new PaymentProviderCircuitOpenError(1000), "still_pending"],
    [new Error("boom"), "error"],
  ];

  for (const [outcome, expected] of cases) {
    const id = uuid(1);
    const { target } = memoryTarget(
      [{ id, status: "CREATED", providerReference: null, createdAt: NOW }],
      { outcomes: new Map([[id, outcome]]) },
    );

    assert.equal(await reconcileRecord(id, target), expected, String(outcome));
  }
});

test("refund errors are classified as definitive or still pending", () => {
  assert.ok(isRefundDefinitive(new RefundProviderDeclinedError("x")));
  assert.ok(isRefundDefinitive(new RefundProviderDefinitiveError("x")));
  assert.ok(isRefundStillPending(new RefundProviderUnknownResultError("x")));
  assert.ok(isRefundStillPending(new RefundProviderUnavailableError("x")));
  assert.ok(isRefundStillPending(new RefundProviderCircuitOpenError(1)));
  assert.ok(!isRefundStillPending(new RefundProviderDeclinedError("x")));
  assert.ok(!isRefundDefinitive(new PaymentProviderDefinitiveError("x")));
});

test("a record that moved on is skipped; a conflict on a pending record is an error", async () => {
  const id = uuid(1);
  const moved = memoryTarget([
    { id, status: "CREATED", providerReference: "set", createdAt: NOW },
  ]);

  assert.equal(await reconcileRecord(id, moved.target), "skipped");
  assert.deepEqual(moved.calls.provision, []);
  assert.equal(await reconcileRecord(uuid(9), moved.target), "skipped");

  const racing = memoryTarget([
    { id, status: "CREATED", providerReference: null, createdAt: NOW },
  ]);

  racing.target.provision = async () => {
    racing.state.get(id).status = "PROCESSING";
    throw new ConflictError("Only CREATED attempts can be provisioned");
  };
  assert.equal(await reconcileRecord(id, racing.target), "skipped");

  const stuck = memoryTarget([
    { id, status: "CREATED", providerReference: null, createdAt: NOW },
  ]);

  stuck.target.provision = async () => {
    throw new ObjectNotFoundError("PaymentAttempt");
  };
  assert.equal(await reconcileRecord(id, stuck.target), "error");

  const declinedElsewhere = memoryTarget([
    { id, status: "CREATED", providerReference: null, createdAt: NOW },
  ]);

  declinedElsewhere.target.provision = async () => {
    declinedElsewhere.state.get(id).status = "CANCELLED";
    throw new PaymentProviderDefinitiveError("no");
  };
  assert.equal(await reconcileRecord(id, declinedElsewhere.target), "skipped");
});

test("one failing record does not stop the others", async () => {
  const records = [1, 2, 3].map((n) => ({
    id: uuid(n),
    status: "CREATED",
    providerReference: null,
    createdAt: minutesAgo(10 - n),
  }));
  const { target, calls } = memoryTarget(records, {
    outcomes: new Map([[uuid(2), new Error("boom")]]),
    readFails: new Set([uuid(3)]),
  });
  const metrics = recordingMetrics();

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics,
    logger: recordingLogger().logger,
  });

  assert.deepEqual(calls.provision, [uuid(1), uuid(2)]);
  assert.deepEqual(
    summary.records.map((record) => record.result),
    ["reconciled", "error", "error"],
  );
  assert.equal(summary.counts.payment.error, 2);
  assert.deepEqual(metrics.events, [
    ["record", "payment", "reconciled"],
    ["record", "payment", "error"],
    ["record", "payment", "error"],
  ]);
});

test("dry run lists candidates without calling the provider or counting metrics", async () => {
  const records = [1, 2].map((n) => ({
    id: uuid(n),
    status: "CREATED",
    providerReference: null,
    createdAt: minutesAgo(10),
  }));
  const { target, calls } = memoryTarget(records);
  const metrics = recordingMetrics();

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    dryRun: true,
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics,
    logger: recordingLogger().logger,
  });

  assert.deepEqual(calls.provision, []);
  assert.equal(summary.dryRun, true);
  assert.equal(summary.counts.payment.would_reconcile, 2);
  assert.deepEqual(metrics.events, []);
});

test("stale records go to manual review without calling the provider", async () => {
  const records = [
    {
      id: uuid(1),
      status: "CREATED",
      providerReference: null,
      createdAt: new Date(NOW.getTime() - 2 * 86_400_000),
    },
    {
      id: uuid(2),
      status: "CREATED",
      providerReference: null,
      createdAt: minutesAgo(10),
    },
  ];
  const { target, calls, state } = memoryTarget(records);
  const metrics = recordingMetrics();
  const log = recordingLogger();

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics,
    logger: log.logger,
  });

  assert.deepEqual(calls.provision, [uuid(2)]);
  assert.equal(state.get(uuid(1)).status, "CREATED");
  assert.equal(state.get(uuid(1)).providerReference, null);
  assert.equal(summary.stale.payment, 1);
  assert.equal(summary.counts.payment.stale_manual_review, 1);
  assert.deepEqual(
    summary.records.map(({ result, stale }) => [result, stale]),
    [
      ["stale_manual_review", true],
      ["reconciled", false],
    ],
  );
  assert.deepEqual(metrics.events, [
    ["stale", "payment"],
    ["record", "payment", "stale_manual_review"],
    ["record", "payment", "reconciled"],
  ]);

  const staleLog = log.lines.find(
    (line) => line.event === "reconciliation.record.stale",
  );

  assert.equal(staleLog.level, "warn");
  assert.equal(staleLog.context.recordId, uuid(1));
  assert.equal(staleLog.context.provider, "payment");
  assert.equal(staleLog.context.durationMs, 2 * 86_400_000);
  assert.equal(staleLog.context.dryRun, false);
  assert.deepEqual(
    log.lines.map((line) => line.event),
    [
      "reconciliation.run.started",
      "reconciliation.record.stale",
      "reconciliation.run.completed",
    ],
  );
});

test("a record just inside the deadline keeps the 9.3 flow", async () => {
  const { target, calls } = memoryTarget([
    {
      id: uuid(1),
      status: "CREATED",
      providerReference: null,
      createdAt: new Date(NOW.getTime() - config.staleAfterMs + 1),
    },
  ]);

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics: recordingMetrics(),
    logger: recordingLogger().logger,
  });

  assert.deepEqual(calls.provision, [uuid(1)]);
  assert.equal(summary.records[0].result, "reconciled");
  assert.equal(summary.stale.payment, 0);
});

test("dry run shows what would go to manual review", async () => {
  const { target, calls } = memoryTarget([
    {
      id: uuid(1),
      status: "CREATED",
      providerReference: null,
      createdAt: new Date(NOW.getTime() - 2 * 86_400_000),
    },
    {
      id: uuid(2),
      status: "CREATED",
      providerReference: null,
      createdAt: minutesAgo(10),
    },
  ]);
  const metrics = recordingMetrics();

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    dryRun: true,
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics,
    logger: recordingLogger().logger,
  });
  const report = JSON.parse(formatReconciliationSummary(summary));

  assert.deepEqual(calls.provision, []);
  assert.deepEqual(metrics.events, []);
  assert.equal(summary.counts.payment.stale_manual_review, 1);
  assert.equal(summary.counts.payment.would_reconcile, 1);
  assert.deepEqual(
    report.pending.map(({ id, result }) => [id, result]),
    [
      [uuid(1), "stale_manual_review"],
      [uuid(2), "would_reconcile"],
    ],
  );
});

// --- Records in an earlier status (9.3b) -------------------------------------

test("a record changed within the grace period is skipped without a call", async () => {
  const { target, calls } = memoryTarget([
    {
      id: uuid(1),
      status: "CREATED",
      providerReference: null,
      createdAt: minutesAgo(30),
      // Moved by another caller seconds ago, e.g. out of REQUESTED.
      updatedAt: new Date(NOW.getTime() - 5_000),
    },
    {
      id: uuid(2),
      status: "CREATED",
      providerReference: null,
      createdAt: minutesAgo(30),
      updatedAt: minutesAgo(30),
    },
  ]);

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics: recordingMetrics(),
    logger: recordingLogger().logger,
  });

  assert.deepEqual(calls.provision, [uuid(2)]);
  assert.deepEqual(
    summary.records.map(({ id, result }) => [id, result]),
    [
      [uuid(1), "skipped"],
      [uuid(2), "reconciled"],
    ],
  );
});

test("a record in the resume status is moved on by its own call", async () => {
  const { target, calls, state } = memoryTarget(
    [
      {
        id: uuid(1),
        status: "REQUESTED",
        providerReference: null,
        createdAt: minutesAgo(10),
      },
      {
        id: uuid(2),
        status: "REQUESTED",
        providerReference: null,
        createdAt: minutesAgo(1),
      },
    ],
    { resume: true },
  );

  const summary = await runProviderReconciliation({
    kinds: ["payment"],
    config,
    targets: { payment: target, refund: emptyTarget() },
    now: () => NOW,
    metrics: recordingMetrics(),
    logger: recordingLogger().logger,
  });

  // The second one is inside the grace period.
  assert.deepEqual(calls.resume, [uuid(1)]);
  assert.deepEqual(calls.provision, []);
  assert.equal(summary.records[0].result, "reconciled");
  assert.equal(state.get(uuid(1)).providerReference, `ref_${uuid(1)}`);
  assert.equal(state.get(uuid(2)).status, "REQUESTED");
});

test("losing the move out of the resume status is skipped, not an error", async () => {
  const { target, calls } = memoryTarget(
    [
      {
        id: uuid(1),
        status: "REQUESTED",
        providerReference: null,
        createdAt: minutesAgo(10),
      },
    ],
    {
      resume: true,
      // Another run claims it between the read and the move.
      beforeResume: (record) => {
        record.status = "CREATED";
      },
    },
  );

  assert.equal(await reconcileRecord(uuid(1), target), "skipped");
  assert.deepEqual(calls.resume, [uuid(1)]);
  assert.deepEqual(calls.provision, []);
});

test("the run only visits the selected kinds", async () => {
  const payment = memoryTarget([
    {
      id: uuid(1),
      status: "CREATED",
      providerReference: null,
      createdAt: minutesAgo(10),
    },
  ]);
  const refund = memoryTarget([]);

  await runProviderReconciliation({
    kinds: ["refund"],
    config,
    targets: { payment: payment.target, refund: refund.target },
    now: () => NOW,
    metrics: recordingMetrics(),
    logger: recordingLogger().logger,
  });

  assert.equal(payment.calls.pages.length, 0);
  assert.equal(refund.calls.pages.length, 1);
});

// --- Configuration and arguments ---------------------------------------------

test("reconciliation configuration defaults and validation", () => {
  assert.deepEqual(reconciliationConfig({}), {
    minAgeMs: 60_000,
    staleAfterMs: 12 * 3_600_000,
    batchSize: 100,
  });
  assert.equal(
    reconciliationConfig({ RECONCILE_STALE_AFTER_MS: String(23 * 3_600_000) })
      .staleAfterMs,
    23 * 3_600_000,
  );

  const invalid = [
    { RECONCILE_MIN_AGE_MS: "9600" },
    { RECONCILE_MIN_AGE_MS: "abc" },
    { RECONCILE_STALE_AFTER_MS: "60000" },
    { RECONCILE_STALE_AFTER_MS: "0" },
    { RECONCILE_STALE_AFTER_MS: String(23 * 3_600_000 + 1) },
    { RECONCILE_STALE_AFTER_MS: "86400000" },
    { RECONCILE_BATCH_SIZE: "0" },
    { RECONCILE_BATCH_SIZE: "1001" },
  ];

  for (const env of invalid) {
    assert.throws(() => reconciliationConfig(env), ValidationError);
  }
});

test("command arguments select kinds and dry run", () => {
  assert.deepEqual(parseReconciliationArguments([]), {
    kinds: ["payment", "refund"],
    dryRun: false,
  });
  assert.deepEqual(parseReconciliationArguments(["--refunds", "--dry-run"]), {
    kinds: ["refund"],
    dryRun: true,
  });
  assert.deepEqual(parseReconciliationArguments(["--payments"]).kinds, [
    "payment",
  ]);
  assert.throws(
    () => parseReconciliationArguments(["--all"]),
    /Unknown argument/,
  );
});

/** Runs the real job; the preload replaces its discovery, when given. */
function runJob(args, failure) {
  const file = path.resolve(
    __dirname,
    "../dist/jobs/providerReconciliationJob.js",
  );
  const preload = failure
    ? `const { PaymentAttemptRepository } = require("./dist/repositories/paymentAttemptRepository.js");
       PaymentAttemptRepository.prototype.findReconcilable = async () => { ${failure} };`
    : "";
  const script = `${preload}
    process.argv = [process.execPath, ...process.argv.slice(1)];
    require("node:module").runMain(process.argv[1]);`;

  return spawnSync(process.execPath, ["-e", script, file, ...args], {
    cwd: path.join(__dirname, ".."),
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      NODE_ENV: "test",
      LOG_LEVEL: "info",
      METRICS_ENABLED: "false",
      // Nothing listens there, and it wins over the developer's .env.
      DATABASE_URL:
        "postgresql://user-marker:pass-marker@127.0.0.1:5999/database-marker?connection_limit=1&connect_timeout=2",
    },
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("a failed job exits with 1 and logs only a safe code", () => {
  for (const [failure, code] of [
    [undefined, "DATABASE_UNAVAILABLE"],
    [
      'throw new Error("private-marker at SELECT * FROM payment_attempt");',
      "UNEXPECTED_RECONCILIATION_ERROR",
    ],
  ]) {
    const { status, stdout, stderr } = runJob([], failure);
    const lines = stderr.trim().split(/\r?\n/);

    assert.equal(status, 1, stderr);
    assert.equal(lines.length, 1, stderr);

    const { level, event, context } = JSON.parse(lines[0]);

    assert.deepEqual(
      { level, event, context },
      {
        level: "error",
        event: "reconciliation.run.failed",
        context: { code },
      },
    );
    assert.match(stdout, /reconciliation\.run\.started/);
    assert.doesNotMatch(
      stdout + stderr,
      /marker|127\.0\.0\.1|5999|postgres|SELECT|prisma/i,
    );
  }
});

test("a wrong argument still explains itself", () => {
  const { status, stderr } = runJob(["--all"]);

  assert.equal(status, 1);
  assert.match(stderr, /Unknown argument --all; use --payments/);
});

// --- Simulator memory (9.3b) -------------------------------------------------

test("the ledger drops the oldest identities past its limit", () => {
  const ledger = new ProcessingLedger(2);

  ledger.process("a", () => "ref_a");
  ledger.process("b", () => "ref_b");
  ledger.process("a", () => "unused");
  ledger.process("c", () => "ref_c");

  assert.equal(ledger.size, 2);
  assert.equal(ledger.evictedCount, 1);
  assert.equal(ledger.referenceFor("a"), null);
  assert.equal(ledger.referenceFor("c"), "ref_c");

  // A dropped identity loses its simulated idempotency.
  ledger.process("a", () => "ref_a_again");
  assert.equal(ledger.referenceFor("a"), "ref_a_again");
  assert.equal(ledger.referenceFor("b"), null);
  assert.equal(new ProcessingLedger().maxIdentities, 10_000);
});

test("invalid ledger limits are refused", () => {
  for (const limit of [0, -1, 1.5, 1_000_001, Number.NaN]) {
    assert.throws(() => new ProcessingLedger(limit), ValidationError);
  }

  assert.equal(simulatorLedgerLimit({}), 10_000);
  assert.equal(
    simulatorLedgerLimit({ PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES: "50" }),
    50,
  );

  for (const raw of ["0", "abc", "1000001", "-5"]) {
    assert.throws(
      () =>
        simulatorLedgerLimit({ PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES: raw }),
      ValidationError,
    );
  }
});

test("factories bound the ledger with the configured limit", async () => {
  const scenarios = { ...providerScenarioConfig({}), ledgerMaxIdentities: 1 };
  const payment = createPaymentProvider({ scenarios });
  const refund = createRefundProvider({ scenarios });

  await payment.createAttempt(paymentInput);
  await payment.createAttempt({ ...paymentInput, paymentAttemptId: uuid(9) });
  await refund.createRefund(refundInput);

  assert.equal(payment.inner.ledger.maxIdentities, 1);
  assert.equal(payment.inner.ledger.size, 1);
  assert.equal(payment.inner.ledger.evictedCount, 1);
  assert.equal(refund.inner.ledger.maxIdentities, 1);
});

test("the call record is kept by default and can be turned off", async () => {
  const recording = new ScenarioSequence(["decline", "success"]);
  const silent = new ScenarioSequence(["decline", "success"], {
    recordCalls: false,
  });

  for (const sequence of [recording, silent]) {
    assert.equal(sequence.next(), "decline");
    assert.equal(sequence.next(), "success");
    assert.equal(sequence.next(), "success");
  }

  assert.equal(recording.callCount, 3);
  assert.equal(recording.calls.length, 3);
  assert.equal(silent.callCount, 3);
  assert.deepEqual(silent.calls, []);

  const direct = new DevRefundProvider();

  await direct.createRefund(refundInput);
  assert.deepEqual(direct.calls, [{ scenario: "success" }]);

  const off = new DevPaymentProvider({ recordCalls: false });

  await off.createAttempt(paymentInput);
  assert.equal(off.callCount, 1);
  assert.deepEqual(off.calls, []);
});

test("the instances built at module load keep no call record", async () => {
  const { spawnSync } = require("node:child_process");
  const script = [
    'const factories = require("./dist/providers/providerFactories.js");',
    "(async () => {",
    "  await factories.paymentProvider.createAttempt({",
    `    paymentAttemptId: "${paymentInput.paymentAttemptId}",`,
    `    orderId: "${paymentInput.orderId}",`,
    '    method: "PIX",',
    "    amountInCents: 1000,",
    "  });",
    "  const inner = factories.paymentProvider.inner;",
    "  console.log(JSON.stringify([",
    "    inner.callCount,",
    "    inner.calls.length,",
    "    inner.ledger.maxIdentities,",
    "    factories.refundProvider.inner.calls.length,",
    "  ]));",
    "})();",
  ].join("\n");
  const run = spawnSync(process.execPath, ["-e", script], {
    cwd: require("node:path").join(__dirname, ".."),
    env: {
      PATH: process.env.PATH,
      PROVIDER_SIMULATED_LEDGER_MAX_IDENTITIES: "25",
    },
    encoding: "utf8",
  });

  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(
    JSON.parse(run.stdout.trim().split("\n").pop()),
    [1, 0, 25, 0],
  );
});
