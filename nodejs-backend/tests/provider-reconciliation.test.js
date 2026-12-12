const test = require("node:test");
const assert = require("node:assert/strict");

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
  providerScenarioConfig,
} = require("../dist/providers/simulatedScenarios.js");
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

/** In-memory records with the same filter the repositories apply in SQL. */
function memoryTarget(records, behaviour = {}) {
  const calls = { provision: [], pages: [] };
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
                record.status === "CREATED" &&
                record.providerReference === null &&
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

test("stale records are still retried and also logged and counted", async () => {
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
  const { target, calls } = memoryTarget(records, {
    outcomes: new Map([[uuid(1), new PaymentProviderUnknownResultError("?")]]),
  });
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

  assert.deepEqual(calls.provision, [uuid(1), uuid(2)]);
  assert.equal(summary.stale.payment, 1);
  assert.deepEqual(
    summary.records.map(({ result, stale }) => [result, stale]),
    [
      ["still_pending", true],
      ["reconciled", false],
    ],
  );
  assert.deepEqual(
    metrics.events.filter(([type]) => type === "stale"),
    [["stale", "payment"]],
  );

  const staleLog = log.lines.find(
    (line) => line.event === "reconciliation.record.stale",
  );

  assert.equal(staleLog.level, "warn");
  assert.equal(staleLog.context.recordId, uuid(1));
  assert.equal(staleLog.context.provider, "payment");
  assert.equal(staleLog.context.durationMs, 2 * 86_400_000);
  assert.deepEqual(
    log.lines.map((line) => line.event),
    [
      "reconciliation.run.started",
      "reconciliation.record.stale",
      "reconciliation.run.completed",
    ],
  );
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
    staleAfterMs: 86_400_000,
    batchSize: 100,
  });

  const invalid = [
    { RECONCILE_MIN_AGE_MS: "9600" },
    { RECONCILE_MIN_AGE_MS: "abc" },
    { RECONCILE_STALE_AFTER_MS: "60000" },
    { RECONCILE_STALE_AFTER_MS: "0" },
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
