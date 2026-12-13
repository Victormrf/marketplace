const assert = require("node:assert/strict");
const { after, before, test: nodeTest } = require("node:test");
const { PrismaClient } = require("@prisma/client");
const jwt = require("jsonwebtoken");

const url = new URL(
  process.env.TEST_DATABASE_URL ||
    "postgresql://marketplace_dev:marketplace_dev_password@localhost:5433/marketplace_dev",
);

if (
  !["localhost", "127.0.0.1"].includes(url.hostname) ||
  url.port !== "5433" ||
  url.pathname !== "/marketplace_dev"
) {
  throw new Error(
    "Reconciliation tests require localhost:5433/marketplace_dev",
  );
}

process.env.DATABASE_URL = url.toString();
process.env.JWT_SECRET = "provider-reconciliation-secret";

const { PaymentService } = require("../dist/services/paymentService.js");
const { RefundService } = require("../dist/services/refundService.js");
const {
  PaymentAttemptRepository,
} = require("../dist/repositories/paymentAttemptRepository.js");
const {
  RefundRepository,
} = require("../dist/repositories/refundRepository.js");
const { DevPaymentProvider } = require("../dist/providers/paymentProvider.js");
const { DevRefundProvider } = require("../dist/providers/refundProvider.js");
const {
  ResilientPaymentProvider,
} = require("../dist/providers/resilientPaymentProvider.js");
const {
  ResilientRefundProvider,
} = require("../dist/providers/resilientRefundProvider.js");
const {
  providerResilienceConfig,
} = require("../dist/providers/providerResilienceConfig.js");
const { ProcessingLedger } = require("../dist/providers/simulatedScenarios.js");
const {
  runProviderReconciliation,
} = require("../dist/reconciliation/providerReconciliation.js");
const {
  paymentReconciliationTarget,
  refundReconciliationTarget,
} = require("../dist/reconciliation/reconciliationTargets.js");
const { app } = require("../dist/server.js");

const prisma = new PrismaClient();
const test = (name, fn) => nodeTest(name, { concurrency: false }, fn);

const id = (suffix) =>
  `96000000-0000-0000-0000-${String(suffix).padStart(12, "0")}`;
const I = { user: id(1), customer: id(2) };
const email = "provider-reconciliation@local.invalid";
const customer = { id: I.user, email, role: "CUSTOMER" };
const config = {
  minAgeMs: 60_000,
  staleAfterMs: 12 * 3_600_000,
  batchSize: 500,
};
const quietMetrics = {
  providerAttempt() {},
  providerRetry() {},
  providerCircuitRejected() {},
  providerCircuitState() {},
};
const quietLogger = { info() {}, warn() {} };
const reconcileMetrics = {
  reconciliationRecord() {},
  reconciliationStale() {},
};

let nextOrder = 100;

async function clean() {
  await prisma.$transaction(async (tx) => {
    const orders = await tx.order.findMany({
      where: { customerId: I.customer },
      select: { id: true },
    });
    const orderIds = orders.map((order) => order.id);

    await tx.refund.deleteMany({
      where: { paymentAttempt: { orderId: { in: orderIds } } },
    });
    await tx.paymentAttempt.deleteMany({
      where: { orderId: { in: orderIds } },
    });
    await tx.orderStatusHistory.deleteMany({
      where: { orderId: { in: orderIds } },
    });
    await tx.order.deleteMany({ where: { id: { in: orderIds } } });
    await tx.customerProfile.deleteMany({ where: { id: I.customer } });
    await tx.user.deleteMany({ where: { id: I.user } });
  });
}

async function newOrder(status = "PENDING_PAYMENT") {
  nextOrder += 1;
  const orderId = id(nextOrder);

  await prisma.order.create({
    data: {
      id: orderId,
      customerId: I.customer,
      status,
      subtotalInCents: 1000,
      totalInCents: 1000,
      currency: "BRL",
    },
  });

  return orderId;
}

/** A captured payment attempt that refunds can draw from. */
async function capturedAttempt() {
  const orderId = await newOrder("CONFIRMED");
  nextOrder += 1;
  const attemptId = id(nextOrder);

  await prisma.paymentAttempt.create({
    data: {
      id: attemptId,
      orderId,
      provider: "DEV_SIMULATOR",
      providerReference: `dev_recon_${attemptId}`,
      method: "PIX",
      status: "CAPTURED",
      amountInCents: 1000,
      currency: "BRL",
      capturedAt: new Date("2026-12-01T00:00:00.000Z"),
    },
  });

  return attemptId;
}

function resilient(kind, scenario, ledger, overrides = {}) {
  const simulator =
    kind === "payment"
      ? new DevPaymentProvider({
          scenario,
          ledger,
          wait: () => new Promise(() => {}),
        })
      : new DevRefundProvider({
          scenario,
          ledger,
          wait: () => new Promise(() => {}),
        });
  const resilienceConfig = {
    ...providerResilienceConfig({}),
    timeoutMs: 100,
    ...overrides,
  };
  const Decorator =
    kind === "payment" ? ResilientPaymentProvider : ResilientRefundProvider;
  const provider = new Decorator(simulator, resilienceConfig, {
    wait: async () => {},
    metrics: quietMetrics,
    logger: quietLogger,
  });

  return { simulator, provider };
}

/** Creates the ambiguous record through the real service with a failing provider. */
async function ambiguousPayment(provider) {
  const orderId = await newOrder();

  await assert.rejects(() =>
    new PaymentService(new PaymentAttemptRepository(), provider).createAttempt(
      customer,
      orderId,
      { method: "PIX" },
    ),
  );

  const attempt = await prisma.paymentAttempt.findFirstOrThrow({
    where: { orderId },
  });

  assert.equal(attempt.status, "CREATED");
  assert.equal(attempt.providerReference, null);

  return { orderId, attemptId: attempt.id };
}

async function ambiguousRefund(provider) {
  const paymentAttemptId = await capturedAttempt();

  await assert.rejects(() =>
    new RefundService(new RefundRepository(), provider).requestRefund(
      customer,
      paymentAttemptId,
      { amountInCents: 400 },
    ),
  );

  const refund = await prisma.refund.findFirstOrThrow({
    where: { paymentAttemptId },
  });

  assert.equal(refund.status, "PROCESSING");

  return { paymentAttemptId, refundId: refund.id };
}

/**
 * A refund left in REQUESTED, as after a crash between its creation and the
 * move to PROCESSING: the provider was never called.
 */
async function requestedRefund() {
  const paymentAttemptId = await capturedAttempt();
  const refund = await new RefundRepository().createRequested(
    I.customer,
    paymentAttemptId,
    { amountInCents: 400, reason: null },
  );

  assert.equal(refund.status, "REQUESTED");

  return { paymentAttemptId, refundId: refund.id };
}

/** Moves records past the grace period, as if created and last changed minutes ago. */
async function age(kind, ids, minutes = 5) {
  const createdAt = new Date(Date.now() - minutes * 60_000);
  const table = kind === "payment" ? prisma.paymentAttempt : prisma.refund;

  // Both timestamps: a record changed within the grace period is skipped.
  await table.updateMany({
    where: { id: { in: ids } },
    data: { createdAt, updatedAt: createdAt },
  });
}

/**
 * Restricts discovery to this test's records, so other ambiguous rows in
 * marketplace_dev are never touched. The real repository query still runs.
 */
function scoped(target, ids) {
  const allowed = new Set(ids);

  return {
    ...target,
    source: {
      async findReconcilable(createdBefore, cursor, take) {
        const page = await target.source.findReconcilable(
          createdBefore,
          cursor,
          take,
        );

        return page.filter((candidate) => allowed.has(candidate.id));
      },
    },
  };
}

function reconcile(kind, ids, provider, runConfig = config) {
  const target =
    kind === "payment"
      ? paymentReconciliationTarget(
          new PaymentAttemptRepository(),
          new PaymentService(new PaymentAttemptRepository(), provider),
        )
      : refundReconciliationTarget(
          new RefundRepository(),
          new RefundService(new RefundRepository(), provider),
        );
  const other = { source: { findReconcilable: async () => [] } };

  return runProviderReconciliation({
    kinds: [kind],
    config: runConfig,
    targets: {
      payment: kind === "payment" ? scoped(target, ids) : other,
      refund: kind === "refund" ? scoped(target, ids) : other,
    },
    metrics: reconcileMetrics,
    logger: quietLogger,
  });
}

before(async () => {
  await clean();
  await prisma.user.create({
    data: {
      id: I.user,
      name: "Provider Reconciliation",
      email,
      normalizedEmail: email,
      password: "test",
      role: "CUSTOMER",
    },
  });
  await prisma.customerProfile.create({
    data: { id: I.customer, userId: I.user },
  });
});

after(async () => {
  await clean();
  await prisma.$disconnect();
});

test("repository discovery applies the grace period, status and missing reference", async () => {
  const ledger = new ProcessingLedger();
  const { provider } = resilient("payment", "unknown", ledger);
  const old = await ambiguousPayment(provider);
  const young = await ambiguousPayment(provider);
  const referenced = await ambiguousPayment(provider);
  const failed = await ambiguousPayment(provider);

  await age("payment", [old.attemptId, referenced.attemptId, failed.attemptId]);
  await prisma.paymentAttempt.update({
    where: { id: referenced.attemptId },
    data: { providerReference: `dev_set_${referenced.attemptId}` },
  });
  await prisma.paymentAttempt.update({
    where: { id: failed.attemptId },
    data: { status: "FAILED", failedAt: new Date() },
  });

  const found = await new PaymentAttemptRepository().findReconcilable(
    new Date(Date.now() - config.minAgeMs),
    null,
    500,
  );
  const ours = found
    .map((candidate) => candidate.id)
    .filter((candidateId) =>
      [old, young, referenced, failed]
        .map((record) => record.attemptId)
        .includes(candidateId),
    );

  assert.deepEqual(ours, [old.attemptId]);

  const refund = await ambiguousRefund(
    resilient("refund", "unknown", ledger).provider,
  );
  const refundsBefore = await new RefundRepository().findReconcilable(
    new Date(Date.now() - config.minAgeMs),
    null,
    500,
  );

  assert.ok(
    !refundsBefore.some((candidate) => candidate.id === refund.refundId),
  );
  await age("refund", [refund.refundId]);

  const refundsAfter = await new RefundRepository().findReconcilable(
    new Date(Date.now() - config.minAgeMs),
    null,
    500,
  );

  assert.ok(refundsAfter.some((candidate) => candidate.id === refund.refundId));
});

const ORIGINS = [
  ["unknown", "unknown", {}],
  ["unknown_after_processing", "unknown_after_processing", {}],
  ["hang beyond the timeout", "hang", {}],
  ["unavailable exhausted", "unavailable", {}],
];

for (const [label, scenario, overrides] of ORIGINS) {
  test(`payment from ${label} is reconciled with at most one processing`, async () => {
    const ledger = new ProcessingLedger();
    const failing = resilient("payment", scenario, ledger, overrides);
    const { attemptId } = await ambiguousPayment(failing.provider);
    const processedBefore = ledger.processedCount(attemptId);

    await age("payment", [attemptId]);

    const healthy = resilient("payment", "success", ledger);
    const summary = await reconcile("payment", [attemptId], healthy.provider);
    const stored = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: attemptId },
    });

    assert.equal(summary.counts.payment.reconciled, 1);
    assert.equal(stored.status, "CREATED");
    assert.equal(stored.providerReference, ledger.referenceFor(attemptId));
    assert.equal(ledger.processedCount(attemptId), 1);
    assert.equal(
      processedBefore,
      scenario === "unknown_after_processing" ? 1 : 0,
    );
  });

  test(`refund from ${label} is reconciled with at most one processing`, async () => {
    const ledger = new ProcessingLedger();
    const failing = resilient("refund", scenario, ledger, overrides);
    const { paymentAttemptId, refundId } = await ambiguousRefund(
      failing.provider,
    );

    await age("refund", [refundId]);

    const healthy = resilient("refund", "success", ledger);
    const summary = await reconcile("refund", [refundId], healthy.provider);
    const stored = await prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
    });
    const committed = await prisma.refund.aggregate({
      where: {
        paymentAttemptId,
        status: { in: ["REQUESTED", "PROCESSING", "COMPLETED"] },
      },
      _sum: { amountInCents: true },
    });

    assert.equal(summary.counts.refund.reconciled, 1);
    assert.equal(stored.status, "COMPLETED");
    assert.ok(stored.completedAt);
    assert.equal(stored.providerReference, ledger.referenceFor(refundId));
    assert.equal(ledger.processedCount(refundId), 1);
    assert.equal(committed._sum.amountInCents, 400);
  });
}

test("records rejected by an open breaker are reconciled after recovery", async () => {
  for (const kind of ["payment", "refund"]) {
    const ledger = new ProcessingLedger();
    const failing = resilient(kind, "unknown", ledger, {
      breaker: { failureThreshold: 1, openMs: 60_000 },
    });
    const create = kind === "payment" ? ambiguousPayment : ambiguousRefund;

    await create(failing.provider);

    const callsBefore = failing.simulator.callCount;
    const rejected = await create(failing.provider);
    const recordId =
      kind === "payment" ? rejected.attemptId : rejected.refundId;

    assert.equal(failing.provider.circuitState, "open");
    assert.equal(failing.simulator.callCount, callsBefore);
    assert.equal(ledger.processedCount(recordId), 0);

    await age(kind, [recordId]);

    const healthy = resilient(kind, "success", ledger);
    const summary = await reconcile(kind, [recordId], healthy.provider);

    assert.equal(summary.counts[kind].reconciled, 1);
    assert.equal(ledger.processedCount(recordId), 1);
  }
});

test("a provider that keeps failing leaves the record for the next run", async () => {
  const ledger = new ProcessingLedger();
  const { attemptId } = await ambiguousPayment(
    resilient("payment", "unknown", ledger).provider,
  );
  const { refundId } = await ambiguousRefund(
    resilient("refund", "unavailable", ledger).provider,
  );

  await age("payment", [attemptId]);
  await age("refund", [refundId]);

  const stillDown = await reconcile(
    "payment",
    [attemptId],
    resilient("payment", "unknown", ledger).provider,
  );
  const refundDown = await reconcile(
    "refund",
    [refundId],
    resilient("refund", "unavailable", ledger).provider,
  );

  assert.equal(stillDown.counts.payment.still_pending, 1);
  assert.equal(refundDown.counts.refund.still_pending, 1);
  assert.equal(
    (
      await prisma.paymentAttempt.findUniqueOrThrow({
        where: { id: attemptId },
      })
    ).providerReference,
    null,
  );
  assert.equal(
    (await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status,
    "PROCESSING",
  );

  const recovered = await reconcile(
    "payment",
    [attemptId],
    resilient("payment", "success", ledger).provider,
  );
  const refundRecovered = await reconcile(
    "refund",
    [refundId],
    resilient("refund", "success", ledger).provider,
  );

  assert.equal(recovered.counts.payment.reconciled, 1);
  assert.equal(refundRecovered.counts.refund.reconciled, 1);
  assert.equal(ledger.processedCount(attemptId), 1);
  assert.equal(ledger.processedCount(refundId), 1);
});

test("a definitive answer during reconciliation applies the existing transitions", async () => {
  const ledger = new ProcessingLedger();
  const { attemptId } = await ambiguousPayment(
    resilient("payment", "unknown", ledger).provider,
  );
  const { refundId } = await ambiguousRefund(
    resilient("refund", "unknown", ledger).provider,
  );

  await age("payment", [attemptId]);
  await age("refund", [refundId]);

  const payment = await reconcile(
    "payment",
    [attemptId],
    resilient("payment", "decline", ledger).provider,
  );
  const refund = await reconcile(
    "refund",
    [refundId],
    resilient("refund", "decline", ledger).provider,
  );

  assert.equal(payment.counts.payment.declined, 1);
  assert.equal(refund.counts.refund.declined, 1);
  assert.equal(
    (
      await prisma.paymentAttempt.findUniqueOrThrow({
        where: { id: attemptId },
      })
    ).status,
    "FAILED",
  );
  assert.equal(
    (await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status,
    "DECLINED",
  );
});

test("two simultaneous runs store one reference and complete each refund once", async () => {
  const ledger = new ProcessingLedger();
  const payments = [];
  const refunds = [];

  for (let index = 0; index < 3; index += 1) {
    payments.push(
      (
        await ambiguousPayment(
          resilient("payment", "unknown_after_processing", ledger).provider,
        )
      ).attemptId,
    );
    refunds.push(
      await ambiguousRefund(
        resilient("refund", "unknown_after_processing", ledger).provider,
      ),
    );
  }

  const refundIds = refunds.map((refund) => refund.refundId);

  await age("payment", payments);
  await age("refund", refundIds);

  const runs = await Promise.all([
    reconcile(
      "payment",
      payments,
      resilient("payment", "success", ledger).provider,
    ),
    reconcile(
      "payment",
      payments,
      resilient("payment", "success", ledger).provider,
    ),
    reconcile(
      "refund",
      refundIds,
      resilient("refund", "success", ledger).provider,
    ),
    reconcile(
      "refund",
      refundIds,
      resilient("refund", "success", ledger).provider,
    ),
  ]);

  for (const run of runs) {
    for (const kind of ["payment", "refund"]) {
      assert.equal(run.counts[kind].error, 0, JSON.stringify(run.counts));
      assert.equal(run.counts[kind].still_pending, 0);
    }
  }

  for (const attemptId of payments) {
    const stored = await prisma.paymentAttempt.findUniqueOrThrow({
      where: { id: attemptId },
    });

    assert.equal(stored.providerReference, ledger.referenceFor(attemptId));
    assert.equal(ledger.processedCount(attemptId), 1);
  }

  for (const { paymentAttemptId, refundId } of refunds) {
    const rows = await prisma.refund.findMany({ where: { paymentAttemptId } });

    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "COMPLETED");
    assert.equal(rows[0].providerReference, ledger.referenceFor(refundId));
    assert.equal(ledger.processedCount(refundId), 1);

    const committed = await prisma.refund.aggregate({
      where: {
        paymentAttemptId,
        status: { in: ["REQUESTED", "PROCESSING", "COMPLETED"] },
      },
      _sum: { amountInCents: true },
    });

    assert.equal(committed._sum.amountInCents, 400);
  }
});

test("reconciliation racing the request's own provisioning and a new HTTP attempt", async () => {
  const ledger = new ProcessingLedger();
  const { orderId, attemptId } = await ambiguousPayment(
    resilient("payment", "unknown_after_processing", ledger).provider,
  );

  await age("payment", [attemptId]);

  const server = app.listen(0);

  await new Promise((resolve) => server.once("listening", resolve));

  try {
    const token = jwt.sign({ sub: I.user }, process.env.JWT_SECRET);
    const healthy = resilient("payment", "success", ledger);
    const [job, request, http] = await Promise.all([
      reconcile("payment", [attemptId], healthy.provider),
      new PaymentService(new PaymentAttemptRepository(), healthy.provider)
        .provisionAttempt(attemptId)
        .then(
          (dto) => dto.providerReference,
          (error) => error,
        ),
      fetch(
        `http://127.0.0.1:${server.address().port}/orders/${orderId}/payment-attempts`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ method: "PIX" }),
        },
      ),
    ]);

    assert.equal(job.counts.payment.error, 0);
    assert.equal(request, ledger.referenceFor(attemptId));
    assert.equal(http.status, 409);

    const attempts = await prisma.paymentAttempt.findMany({
      where: { orderId },
    });

    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].providerReference, ledger.referenceFor(attemptId));
    assert.equal(ledger.processedCount(attemptId), 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("after reconciliation the order follows the normal payment flow", async () => {
  const ledger = new ProcessingLedger();
  const { orderId, attemptId } = await ambiguousPayment(
    resilient("payment", "unknown", ledger).provider,
  );

  await age("payment", [attemptId]);
  await reconcile(
    "payment",
    [attemptId],
    resilient("payment", "success", ledger).provider,
  );

  const service = new PaymentService();
  const stored = await prisma.paymentAttempt.findUniqueOrThrow({
    where: { id: attemptId },
  });

  await service.startProcessing(attemptId);
  await service.authorize(attemptId, stored.providerReference);
  const captured = await service.capture(attemptId);
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
  });

  assert.equal(captured.status, "CAPTURED");
  assert.equal(order.status, "CONFIRMED");
});

// --- 9.3b: refunds left in REQUESTED -----------------------------------------

test("a refund left in REQUESTED is discovered after the grace period and completed", async () => {
  const ledger = new ProcessingLedger();
  const { paymentAttemptId, refundId } = await requestedRefund();
  const repository = new RefundRepository();
  const young = await repository.findReconcilable(
    new Date(Date.now() - config.minAgeMs),
    null,
    500,
  );

  assert.ok(!young.some((candidate) => candidate.id === refundId));
  await age("refund", [refundId]);

  const old = await repository.findReconcilable(
    new Date(Date.now() - config.minAgeMs),
    null,
    500,
  );

  assert.ok(old.some((candidate) => candidate.id === refundId));

  const healthy = resilient("refund", "success", ledger);
  const run = await reconcile("refund", [refundId], healthy.provider);
  const stored = await prisma.refund.findUniqueOrThrow({
    where: { id: refundId },
  });

  assert.equal(run.counts.refund.reconciled, 1);
  assert.equal(stored.status, "COMPLETED");
  assert.equal(stored.providerReference, ledger.referenceFor(refundId));
  assert.equal(healthy.simulator.callCount, 1);
  assert.equal(ledger.processedCount(refundId), 1);

  const committed = await prisma.refund.aggregate({
    where: { paymentAttemptId, status: { in: ["COMPLETED"] } },
    _sum: { amountInCents: true },
  });

  assert.equal(committed._sum.amountInCents, 400);
});

test("a REQUESTED refund whose provider is still down stays for the next run", async () => {
  const ledger = new ProcessingLedger();
  const { refundId } = await requestedRefund();

  await age("refund", [refundId]);

  const down = await reconcile(
    "refund",
    [refundId],
    resilient("refund", "unknown", ledger).provider,
  );

  assert.equal(down.counts.refund.still_pending, 1);
  assert.equal(
    (await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status,
    "PROCESSING",
  );

  // The failed run moved it to PROCESSING just now: the same run, or one
  // inside the grace period, leaves it alone.
  const tooSoon = await reconcile(
    "refund",
    [refundId],
    resilient("refund", "success", ledger).provider,
  );

  assert.equal(tooSoon.counts.refund.skipped, 1);

  // The next run after the grace period picks it up as PROCESSING.
  await age("refund", [refundId]);

  const up = await reconcile(
    "refund",
    [refundId],
    resilient("refund", "success", ledger).provider,
  );

  assert.equal(up.counts.refund.reconciled, 1);
  assert.equal(
    (await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status,
    "COMPLETED",
  );
});

test("simultaneous resumes move each REQUESTED refund once and call the provider once", async () => {
  const ledger = new ProcessingLedger();
  const refunds = [];

  for (let index = 0; index < 3; index += 1) {
    refunds.push(await requestedRefund());
  }

  const refundIds = refunds.map((refund) => refund.refundId);

  await age("refund", refundIds);

  const providers = [0, 1, 2].map(() => resilient("refund", "success", ledger));
  const [first, second, direct] = await Promise.all([
    reconcile("refund", refundIds, providers[0].provider),
    reconcile("refund", refundIds, providers[1].provider),
    Promise.allSettled(
      refundIds.map((refundId) =>
        new RefundService(
          new RefundRepository(),
          providers[2].provider,
        ).resumeRequestedRefund(refundId),
      ),
    ),
  ]);

  for (const run of [first, second]) {
    assert.equal(run.counts.refund.error, 0, JSON.stringify(run.counts));
    assert.equal(run.counts.refund.still_pending, 0);
  }

  // Each refund was claimed by exactly one of the three callers.
  const winners =
    first.counts.refund.reconciled +
    second.counts.refund.reconciled +
    direct.filter((outcome) => outcome.status === "fulfilled").length;

  assert.equal(winners, refundIds.length);

  for (const outcome of direct) {
    if (outcome.status === "rejected") {
      assert.equal(outcome.reason.name, "ConflictError");
    }
  }

  const providerCalls = providers.reduce(
    (total, { simulator }) => total + simulator.callCount,
    0,
  );

  assert.equal(providerCalls, refundIds.length);

  for (const { paymentAttemptId, refundId } of refunds) {
    const rows = await prisma.refund.findMany({ where: { paymentAttemptId } });

    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "COMPLETED");
    assert.equal(rows[0].providerReference, ledger.referenceFor(refundId));
    assert.equal(ledger.requestedCount(refundId), 1);
    assert.equal(ledger.processedCount(refundId), 1);
  }
});

test("resuming a refund that already left REQUESTED never calls the provider", async () => {
  const ledger = new ProcessingLedger();
  const { refundId } = await ambiguousRefund(
    resilient("refund", "unknown", ledger).provider,
  );
  const healthy = resilient("refund", "success", ledger);

  await assert.rejects(
    () =>
      new RefundService(
        new RefundRepository(),
        healthy.provider,
      ).resumeRequestedRefund(refundId),
    { name: "ConflictError" },
  );
  assert.equal(healthy.simulator.callCount, 0);
  assert.equal(
    (await prisma.refund.findUniqueOrThrow({ where: { id: refundId } })).status,
    "PROCESSING",
  );
});

// --- 9.3b: records past the deadline -----------------------------------------

test("records past the deadline go to manual review without calling the provider", async () => {
  const ledger = new ProcessingLedger();
  const payment = await ambiguousPayment(
    resilient("payment", "unknown", ledger).provider,
  );
  const processing = await ambiguousRefund(
    resilient("refund", "unknown", ledger).provider,
  );
  const requested = await requestedRefund();
  const refundIds = [processing.refundId, requested.refundId];
  const pastDeadline = config.staleAfterMs / 60_000 + 60;

  await age("payment", [payment.attemptId], pastDeadline);
  await age("refund", refundIds, pastDeadline);

  const paymentProvider = resilient("payment", "success", ledger);
  const refundProvider = resilient("refund", "success", ledger);
  const paymentRun = await reconcile(
    "payment",
    [payment.attemptId],
    paymentProvider.provider,
  );
  const refundRun = await reconcile(
    "refund",
    refundIds,
    refundProvider.provider,
  );

  assert.equal(paymentRun.counts.payment.stale_manual_review, 1);
  assert.equal(refundRun.counts.refund.stale_manual_review, 2);
  assert.equal(paymentProvider.simulator.callCount, 0);
  assert.equal(refundProvider.simulator.callCount, 0);

  const attempt = await prisma.paymentAttempt.findUniqueOrThrow({
    where: { id: payment.attemptId },
  });

  assert.equal(attempt.status, "CREATED");
  assert.equal(attempt.providerReference, null);
  const untouched = await prisma.refund.findMany({
    where: { id: { in: refundIds } },
  });

  assert.deepEqual(untouched.map((refund) => refund.status).sort(), [
    "PROCESSING",
    "REQUESTED",
  ]);

  // Inside a wider deadline the same records follow the 9.3 flow.
  const wider = { ...config, staleAfterMs: 23 * 3_600_000 };
  const retry = await reconcile(
    "refund",
    refundIds,
    refundProvider.provider,
    wider,
  );

  assert.equal(retry.counts.refund.reconciled, 2);
  assert.equal(refundProvider.simulator.callCount, 2);
});
