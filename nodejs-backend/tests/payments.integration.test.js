const assert = require("node:assert/strict");
const { after, before, test: nodeTest } = require("node:test");
const { PrismaClient } = require("@prisma/client");
const jwt = require("jsonwebtoken");
const { PaymentService } = require("../dist/services/paymentService.js");
const { PaymentAttemptRepository } = require("../dist/repositories/paymentAttemptRepository.js");
const { DevPaymentProvider, PaymentProviderDefinitiveError, PaymentProviderUnknownResultError } = require("../dist/providers/paymentProvider.js");
const { ConflictError, ForbiddenError, ObjectNotFoundError, ValidationError } = require("../dist/utils/customErrors.js");
const { app } = require("../dist/server.js");
const url = new URL(process.env.TEST_DATABASE_URL || "postgresql://marketplace_dev:marketplace_dev_password@localhost:5433/marketplace_dev");
if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.port !== "5433" || url.pathname !== "/marketplace_dev") throw new Error("Payment tests require localhost:5433/marketplace_dev");
process.env.DATABASE_URL = url.toString(); process.env.JWT_SECRET = "payments-test-secret";
const prisma = new PrismaClient(); const test = (name, fn) => nodeTest(name, { concurrency: false }, fn);
const I = { u1: "92000000-0000-0000-0000-000000000001", c1: "92000000-0000-0000-0000-000000000002", u2: "92000000-0000-0000-0000-000000000003", c2: "92000000-0000-0000-0000-000000000004", su: "92000000-0000-0000-0000-000000000005", s: "92000000-0000-0000-0000-000000000006", o1: "92000000-0000-0000-0000-000000000007", o2: "92000000-0000-0000-0000-000000000008" };
const customer = { id: I.u1, email: "payment-customer@local.invalid", role: "CUSTOMER" }; const customer2 = { id: I.u2, email: "payment-customer2@local.invalid", role: "CUSTOMER" }; const seller = { id: I.su, email: "payment-seller@local.invalid", role: "SELLER" };
async function clean() { await prisma.$transaction(async (tx) => { await tx.paymentAttempt.deleteMany({ where: { orderId: { in: [I.o1, I.o2] } } }); await tx.orderStatusHistory.deleteMany({ where: { orderId: { in: [I.o1, I.o2] } } }); await tx.order.deleteMany({ where: { id: { in: [I.o1, I.o2] } } }); await tx.seller.deleteMany({ where: { id: I.s } }); await tx.customerProfile.deleteMany({ where: { id: { in: [I.c1, I.c2] } } }); await tx.user.deleteMany({ where: { id: { in: [I.u1, I.u2, I.su] } } }); }); }
async function fixtures() { await prisma.user.createMany({ data: [{ id: I.u1, name: "Payment Customer", email: customer.email, normalizedEmail: customer.email, password: "test", role: "CUSTOMER" }, { id: I.u2, name: "Payment Customer 2", email: customer2.email, normalizedEmail: customer2.email, password: "test", role: "CUSTOMER" }, { id: I.su, name: "Payment Seller", email: seller.email, normalizedEmail: seller.email, password: "test", role: "SELLER" }] }); await prisma.customerProfile.createMany({ data: [{ id: I.c1, userId: I.u1 }, { id: I.c2, userId: I.u2 }] }); await prisma.seller.create({ data: { id: I.s, userId: I.su, storeName: "Payment Store" } }); await prisma.order.createMany({ data: [{ id: I.o1, customerId: I.c1, status: "PENDING_PAYMENT", subtotalInCents: 1000, totalInCents: 1000, currency: "BRL" }, { id: I.o2, customerId: I.c2, status: "PENDING_PAYMENT", subtotalInCents: 1000, totalInCents: 1000, currency: "BRL" }] }); }
async function reset(orderId = I.o1) { await prisma.paymentAttempt.deleteMany({ where: { orderId } }); await prisma.orderStatusHistory.deleteMany({ where: { orderId } }); await prisma.order.update({ where: { id: orderId }, data: { status: "PENDING_PAYMENT", confirmedAt: null } }); }
async function create(amountIgnored, user = customer, orderId = I.o1, provider = new DevPaymentProvider(), repository = undefined) { return new PaymentService(repository, provider).createAttempt(user, orderId, { method: "PIX" }); }
async function authorize(id) { await new PaymentService().startProcessing(id); const stored = await prisma.paymentAttempt.findUnique({ where: { id } }); return new PaymentService().authorize(id, stored.providerReference); }
before(async () => { await clean(); await fixtures(); }); after(async () => { await clean(); await prisma.$disconnect(); });

test("attempt charges exactly the Order total and uses its currency", async () => { await reset(); const result = await create(); assert.equal(result.amountInCents, 1000); assert.equal(result.currency, "BRL"); assert.equal(result.status, "CREATED"); });
test("provider runs after the local transaction commits", async () => { await reset(); let observed; const provider = { createAttempt: async (input) => { observed = await prisma.paymentAttempt.findUnique({ where: { id: input.paymentAttemptId }, select: { status: true, providerReference: true, amountInCents: true } }); return new DevPaymentProvider().createAttempt(input); } }; const result = await create(undefined, customer, I.o1, provider); assert.deepEqual(observed, { status: "CREATED", providerReference: null, amountInCents: 1000 }); assert.ok(result.providerReference); });
test("definitive provider failure marks CREATED as FAILED and permits an integral retry", async () => { await reset(); const cause = new Error("decline detail"); const original = new PaymentProviderDefinitiveError("declined", "CARD_DECLINED", cause); const provider = { createAttempt: async () => { throw original; } }; await assert.rejects(() => create(undefined, customer, I.o1, provider), (error) => error === original && error.cause === cause); const failed = await prisma.paymentAttempt.findFirst({ where: { orderId: I.o1 }, orderBy: { createdAt: "desc" } }); assert.equal(failed.status, "FAILED"); assert.equal(failed.failureCode, "CARD_DECLINED"); assert.equal(failed.failureMessage, "Payment provider rejected the payment"); assert.ok(failed.failedAt); const retry = await create(); assert.equal(retry.amountInCents, 1000); });
test("unknown and unclassified provider errors keep CREATED blocked and can be reconciled", async () => { await reset(); const unknown = new PaymentProviderUnknownResultError("timeout", new Error("socket closed")); await assert.rejects(() => create(undefined, customer, I.o1, { createAttempt: async () => { throw unknown; } }), (error) => error === unknown && error.cause instanceof Error); let current = await prisma.paymentAttempt.findFirst({ where: { orderId: I.o1 }, orderBy: { createdAt: "desc" } }); assert.equal(current.status, "CREATED"); assert.equal(current.failedAt, null); assert.equal(current.failureCode, null); assert.equal(current.failureMessage, null); await assert.rejects(() => create(), ConflictError); const reconciled = await new PaymentService(new PaymentAttemptRepository(), new DevPaymentProvider()).provisionAttempt(current.id); current = await prisma.paymentAttempt.findUnique({ where: { id: current.id } }); assert.equal(reconciled.providerReference, current.providerReference); await reset(); const generic = new Error("unexpected provider failure"); await assert.rejects(() => create(undefined, customer, I.o1, { createAttempt: async () => { throw generic; } }), (error) => error === generic); current = await prisma.paymentAttempt.findFirst({ where: { orderId: I.o1 }, orderBy: { createdAt: "desc" } }); assert.equal(current.status, "CREATED"); assert.equal(current.failedAt, null); });
test("reference persistence failure leaves the attempt recoverable and reconciliation reuses its provider identity", async () => { await reset(); let calls = 0; const logicalCharges = new Set(); const provider = { createAttempt: async (input) => { calls += 1; logicalCharges.add(input.paymentAttemptId); return new DevPaymentProvider().createAttempt(input); } }; const firstRepository = new PaymentAttemptRepository(); const failingRepository = Object.create(firstRepository); failingRepository.setProviderReference = async () => { throw new Error("database unavailable"); }; await assert.rejects(() => create(undefined, customer, I.o1, provider, failingRepository), /database unavailable/); const pending = await prisma.paymentAttempt.findFirst({ where: { orderId: I.o1 }, orderBy: { createdAt: "desc" } }); assert.equal(pending.status, "CREATED"); const service = new PaymentService(firstRepository, provider); const recovered = await service.provisionAttempt(pending.id); assert.equal(calls, 2); assert.equal(logicalCharges.size, 1); assert.equal(recovered.providerReference, `dev_${require("crypto").createHash("sha256").update(pending.id).digest("hex").slice(0, 24)}`); const persisted = await prisma.paymentAttempt.findUnique({ where: { id: pending.id } }); assert.equal(persisted.providerReference, recovered.providerReference); });
test("amountInCents and other protected fields are rejected by HTTP", async () => { const listener = await new Promise((resolve) => { const server = app.listen(0, () => resolve(server)); }); const port = listener.address().port; const token = jwt.sign({ sub: I.u1 }, process.env.JWT_SECRET); const response = await fetch(`http://127.0.0.1:${port}/orders/${I.o1}/payment-attempts`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ method: "PIX", amountInCents: 1000 }) }); assert.equal(response.status, 400); await new Promise((resolve, reject) => listener.close((e) => e ? reject(e) : resolve())); });
test("active or captured attempts block new attempts, while failed/cancelled retries are integral", async () => { await reset(); const active = await create(); await assert.rejects(() => create(), ConflictError); await authorize(active.id); await new PaymentService().fail(active.id, { failureCode: "DECLINED" }); const retry = await create(); assert.equal(retry.amountInCents, 1000); await new PaymentService().cancel(retry.id); const retryAgain = await create(); assert.notEqual(retry.id, retryAgain.id); });
test("retry gets a new stable provider reference", async () => { await reset(); const first = await create(); const firstStored = await prisma.paymentAttempt.findUnique({ where: { id: first.id } }); await new PaymentService().startProcessing(first.id); await new PaymentService().fail(first.id, { failureCode: "FAILED" }); const second = await create(); assert.notEqual(first.id, second.id); assert.notEqual(firstStored.providerReference, second.providerReference); const provider = new DevPaymentProvider(); const a = await provider.createAttempt({ paymentAttemptId: first.id, orderId: I.o1, method: "PIX", amountInCents: 1000 }); const b = await provider.createAttempt({ paymentAttemptId: first.id, orderId: I.o1, method: "PIX", amountInCents: 1000 }); assert.equal(a.providerReference, b.providerReference); });
test("concurrent creation permits only one active attempt", async () => { await reset(); const results = await Promise.allSettled([create(), create()]); assert.equal(results.filter((r) => r.status === "fulfilled").length, 1); assert.equal(results.filter((r) => r.status === "rejected").length, 1); assert.equal(await prisma.paymentAttempt.count({ where: { orderId: I.o1, status: { in: ["CREATED", "PROCESSING", "AUTHORIZED"] } } }), 1); });
test("valid state transitions and repeated callbacks are idempotent", async () => { await reset(); const attempt = await create(); await new PaymentService().startProcessing(attempt.id); const stored = await prisma.paymentAttempt.findUnique({ where: { id: attempt.id } }); const authorized = await new PaymentService().authorize(attempt.id, stored.providerReference); const repeated = await new PaymentService().authorize(attempt.id, stored.providerReference); assert.equal(repeated.authorizedAt.getTime(), authorized.authorizedAt.getTime()); await assert.rejects(() => new PaymentService().startProcessing(attempt.id), ConflictError); });
test("full capture confirms the Order once and concurrent captures have one effect", async () => { await reset(); const attempt = await create(); await authorize(attempt.id); const results = await Promise.allSettled([new PaymentService().capture(attempt.id), new PaymentService().capture(attempt.id)]); assert.equal(results.filter((r) => r.status === "fulfilled").length, 2); assert.equal((await prisma.paymentAttempt.findUnique({ where: { id: attempt.id } })).status, "CAPTURED"); assert.equal((await prisma.order.findUnique({ where: { id: I.o1 } })).status, "CONFIRMED"); assert.equal(await prisma.orderStatusHistory.count({ where: { orderId: I.o1, toStatus: "CONFIRMED" } }), 1); await assert.rejects(() => create(), ConflictError); });
test("capture rejects a divergent amount and rollback restores all state", async () => { await reset(); const invalid = await create(); await prisma.paymentAttempt.update({ where: { id: invalid.id }, data: { amountInCents: 999 } }); await authorize(invalid.id); await assert.rejects(() => new PaymentService().capture(invalid.id), ConflictError); await reset(); const attempt = await create(); await authorize(attempt.id); const failing = new PaymentAttemptRepository({ beforeOrderConfirmation: async () => { throw new Error("controlled confirmation failure"); } }); await assert.rejects(() => new PaymentService(failing).capture(attempt.id)); const stored = await prisma.paymentAttempt.findUnique({ where: { id: attempt.id } }); const order = await prisma.order.findUnique({ where: { id: I.o1 } }); assert.equal(stored.status, "AUTHORIZED"); assert.equal(stored.capturedAt, null); assert.equal(order.status, "PENDING_PAYMENT"); assert.equal(order.confirmedAt, null); assert.equal(await prisma.orderStatusHistory.count({ where: { orderId: I.o1 } }), 0); });
test("customer ownership, seller denial, filters and empty collections are enforced", async () => { await reset(); const attempt = await create(); const customerService = new PaymentService(); await assert.rejects(() => customerService.getAttempt(customer2, attempt.id), ObjectNotFoundError); await assert.rejects(() => customerService.listAttempts(seller, I.o1, {}, 1, 20), ForbiddenError); const list = await customerService.listAttempts(customer, I.o1, { status: "CREATED", method: "PIX" }, 1, 1); assert.equal(list.pagination.total, 1); const empty = await customerService.listAttempts(customer, I.o1, { status: "FAILED" }, 1, 20); assert.deepEqual(empty.data, []); });
test("HTTP exposes empty collections and hides legacy refund routes", async () => { await reset(); const listener = await new Promise((resolve) => { const server = app.listen(0, () => resolve(server)); }); const port = listener.address().port; const token = jwt.sign({ sub: I.u1 }, process.env.JWT_SECRET); const headers = { Authorization: `Bearer ${token}` }; assert.equal((await fetch(`http://127.0.0.1:${port}/orders/${I.o1}/payment-attempts`, { headers })).status, 200); assert.equal((await fetch(`http://127.0.0.1:${port}/refund`, { headers })).status, 404); await new Promise((resolve, reject) => listener.close((e) => e ? reject(e) : resolve())); });

// --- 11.2B: capture and stock ------------------------------------------------

const { randomUUID } = require("node:crypto");
const {
  createPaymentProvider,
} = require("../dist/providers/providerFactories.js");
const {
  providerScenarioConfig,
} = require("../dist/providers/simulatedScenarios.js");
const {
  reconcileRecord,
} = require("../dist/reconciliation/providerReconciliation.js");
const {
  paymentReconciliationTarget,
} = require("../dist/reconciliation/reconciliationTargets.js");

const stockUser = {
  id: "92100000-0000-0000-0000-000000000001",
  email: "payment-stock@local.invalid",
  role: "CUSTOMER",
};
const stockCustomerId = "92100000-0000-0000-0000-000000000002";
const stockSellers = ["a", "b"].map((name, index) => ({
  id: `92100000-0000-0000-0000-00000000001${index}`,
  userId: `92100000-0000-0000-0000-00000000002${index}`,
  email: `payment-stock-${name}@local.invalid`,
}));
// Two products in the first store and one in the second.
const stockProducts = [0, 0, 1].map((store, index) => ({
  id: `92100000-0000-0000-0000-00000000003${index}`,
  inventoryId: `92100000-0000-0000-0000-00000000004${index}`,
  sellerId: stockSellers[store].id,
}));
const stockProductIds = stockProducts.map((product) => product.id);
const PRICE = 500;
const ON_HAND = 10;

async function cleanStock() {
  const orders = { customerId: stockCustomerId };
  const sellerOrders = { order: orders };

  await prisma.inventoryMovement.deleteMany({
    where: { inventory: { productId: { in: stockProductIds } } },
  });
  await prisma.inventoryReservation.deleteMany({
    where: { inventory: { productId: { in: stockProductIds } } },
  });
  await prisma.orderItem.deleteMany({ where: { sellerOrder: sellerOrders } });
  await prisma.sellerOrder.deleteMany({ where: sellerOrders });
  await prisma.paymentAttempt.deleteMany({ where: { order: orders } });
  await prisma.orderStatusHistory.deleteMany({ where: { order: orders } });
  await prisma.order.deleteMany({ where: orders });
  await prisma.inventory.updateMany({
    where: { productId: { in: stockProductIds } },
    data: { onHandQuantity: ON_HAND, reservedQuantity: 0 },
  });
}

async function removeStockFixtures() {
  await cleanStock();
  await prisma.inventory.deleteMany({
    where: { productId: { in: stockProductIds } },
  });
  await prisma.product.deleteMany({ where: { id: { in: stockProductIds } } });
  await prisma.seller.deleteMany({
    where: { id: { in: stockSellers.map((store) => store.id) } },
  });
  await prisma.customerProfile.deleteMany({ where: { id: stockCustomerId } });
  await prisma.user.deleteMany({
    where: {
      id: { in: [stockUser.id, ...stockSellers.map((store) => store.userId)] },
    },
  });
}

/**
 * An unpaid order as the checkout leaves it. `quantities` follows
 * `stockProducts`; zero leaves the product out. `reservation` overrides the
 * reservation of each item, and null creates the item without one.
 */
async function stockOrder(quantities, reservation = () => ({})) {
  const orderId = randomUUID();
  const total = PRICE * quantities.reduce((sum, value) => sum + value, 0);
  const items = [];

  await prisma.order.create({
    data: {
      id: orderId,
      customerId: stockCustomerId,
      status: "PENDING_PAYMENT",
      subtotalInCents: total,
      totalInCents: total,
      currency: "BRL",
    },
  });

  for (const store of stockSellers) {
    const products = stockProducts.filter(
      (product, index) =>
        product.sellerId === store.id && quantities[index] > 0,
    );

    if (products.length === 0) {
      continue;
    }

    const sellerOrder = await prisma.sellerOrder.create({
      data: {
        orderId,
        sellerId: store.id,
        status: "PENDING",
        subtotalInCents: 0,
        totalInCents: 0,
        currency: "BRL",
      },
    });

    for (const product of products) {
      const quantity = quantities[stockProducts.indexOf(product)];
      const item = await prisma.orderItem.create({
        data: {
          sellerOrderId: sellerOrder.id,
          productId: product.id,
          quantity,
          unitPriceInCents: PRICE,
          lineTotalInCents: PRICE * quantity,
          currency: "BRL",
          productNameSnapshot: "Stock product",
          sellerNameSnapshot: "Stock store",
        },
      });
      const overrides = reservation(product);

      items.push({ id: item.id, quantity, inventoryId: product.inventoryId });

      if (overrides === null) {
        continue;
      }

      const created = await prisma.inventoryReservation.create({
        data: {
          inventoryId: product.inventoryId,
          orderItemId: item.id,
          quantity,
          ...overrides,
        },
      });

      if (created.status === "ACTIVE") {
        await prisma.inventory.update({
          where: { id: product.inventoryId },
          data: { reservedQuantity: { increment: quantity } },
        });
      }
    }
  }

  return { orderId, items };
}

function payStock(orderId, provider, repository) {
  return new PaymentService(repository, provider).createAttempt(
    stockUser,
    orderId,
    { method: "PIX" },
  );
}

function capturing() {
  return new DevPaymentProvider({ captureStatus: "captured" });
}

/** Everything a capture may change, to prove that a failure changed nothing. */
async function stockState(orderId) {
  const item = { sellerOrder: { orderId } };

  return {
    order: await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true, confirmedAt: true },
    }),
    history: await prisma.orderStatusHistory.findMany({
      where: { orderId },
      select: { fromStatus: true, toStatus: true, reason: true },
    }),
    attempts: await prisma.paymentAttempt.findMany({
      where: { orderId },
      select: {
        id: true,
        status: true,
        providerReference: true,
        authorizedAt: true,
        capturedAt: true,
      },
    }),
    reservations: await prisma.inventoryReservation.findMany({
      where: { orderItem: item },
      select: { orderItemId: true, status: true, committedAt: true },
      orderBy: { inventoryId: "asc" },
    }),
    movements: await prisma.inventoryMovement.findMany({
      where: { orderItem: item },
      select: {
        inventoryId: true,
        orderItemId: true,
        movementType: true,
        onHandDelta: true,
        reservedDelta: true,
        onHandAfter: true,
        reservedAfter: true,
      },
      orderBy: { inventoryId: "asc" },
    }),
    balances: (
      await prisma.inventory.findMany({
        where: { productId: { in: stockProductIds } },
        orderBy: { id: "asc" },
      })
    ).map((row) => [row.onHandQuantity, row.reservedQuantity]),
  };
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/** The order was sold exactly once: one history row and one exit per item. */
function assertSoldOnce(state, items, balances) {
  assert.equal(state.order.status, "CONFIRMED");
  assert.ok(state.order.confirmedAt);
  assert.deepEqual(plain(state.history), [
    {
      fromStatus: "PENDING_PAYMENT",
      toStatus: "CONFIRMED",
      reason: "Payment captured in full",
    },
  ]);
  assert.equal(state.attempts.length, 1);
  assert.equal(state.attempts[0].status, "CAPTURED");
  assert.ok(state.attempts[0].providerReference);
  assert.ok(state.attempts[0].authorizedAt);
  assert.ok(state.attempts[0].capturedAt);
  assert.ok(state.reservations.every((row) => row.status === "COMMITTED"));
  assert.ok(state.reservations.every((row) => row.committedAt));
  assert.deepEqual(
    plain(state.movements),
    items.map((item) => {
      const index = stockProducts.findIndex(
        (product) => product.inventoryId === item.inventoryId,
      );

      return {
        inventoryId: item.inventoryId,
        orderItemId: item.id,
        movementType: "SALE_COMMIT",
        onHandDelta: -item.quantity,
        reservedDelta: -item.quantity,
        onHandAfter: balances[index][0],
        reservedAfter: balances[index][1],
      };
    }),
  );
  assert.deepEqual(state.balances, balances);
}

async function reconcileStock(attemptId, provider) {
  const past = new Date(Date.now() - 5 * 60_000);

  await prisma.paymentAttempt.update({
    where: { id: attemptId },
    data: { createdAt: past, updatedAt: past },
  });

  const repository = new PaymentAttemptRepository();
  const cutoff = new Date(Date.now() - 60_000);
  const found = await repository.findReconcilable(cutoff, null, 500);

  assert.ok(found.some((candidate) => candidate.id === attemptId));

  return reconcileRecord(
    attemptId,
    paymentReconciliationTarget(
      repository,
      new PaymentService(repository, provider),
    ),
    cutoff,
  );
}

before(async () => {
  await removeStockFixtures();
  await prisma.user.createMany({
    data: [
      { id: stockUser.id, email: stockUser.email, role: "CUSTOMER" },
      ...stockSellers.map((store) => ({
        id: store.userId,
        email: store.email,
        role: "SELLER",
      })),
    ].map((user) => ({
      ...user,
      name: "Payment Stock",
      normalizedEmail: user.email,
      password: "test",
    })),
  });
  await prisma.customerProfile.create({
    data: { id: stockCustomerId, userId: stockUser.id },
  });
  await prisma.seller.createMany({
    data: stockSellers.map((store) => ({
      id: store.id,
      userId: store.userId,
      storeName: store.email,
    })),
  });
  await prisma.product.createMany({
    data: stockProducts.map((product) => ({
      id: product.id,
      sellerId: product.sellerId,
      name: "Stock product",
      priceInCents: PRICE,
      currency: "BRL",
      category: "OFFICE",
    })),
  });
  await prisma.inventory.createMany({
    data: stockProducts.map((product) => ({
      id: product.inventoryId,
      productId: product.id,
      onHandQuantity: ON_HAND,
    })),
  });
});

after(async () => {
  await removeStockFixtures();
  await prisma.$disconnect();
});

test("a captured answer confirms a two-store order and takes its stock out", async () => {
  await cleanStock();
  // The second reservation is past expiresAt but still ACTIVE: it is sold too.
  const { orderId, items } = await stockOrder([2, 1, 3], (product) =>
    product === stockProducts[1] ? { expiresAt: new Date(0) } : {},
  );
  const attempt = await payStock(orderId, capturing());

  assert.equal(attempt.status, "CAPTURED");
  assertSoldOnce(await stockState(orderId), items, [
    [8, 0],
    [9, 0],
    [7, 0],
  ]);
});

test("HTTP creation still answers 201, now with the captured attempt", async () => {
  await cleanStock();
  const { orderId, items } = await stockOrder([1, 0, 0]);
  const listener = await new Promise((resolve) => {
    const server = app.listen(0, () => resolve(server));
  });

  try {
    const token = jwt.sign({ sub: stockUser.id }, process.env.JWT_SECRET);
    const response = await fetch(
      `http://127.0.0.1:${listener.address().port}/orders/${orderId}/payment-attempts`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ method: "PIX" }),
      },
    );

    assert.equal(response.status, 201);
    assert.equal((await response.json()).status, "CAPTURED");
  } finally {
    await new Promise((resolve) => listener.close(resolve));
  }

  assertSoldOnce(await stockState(orderId), items, [
    [9, 0],
    [10, 0],
    [10, 0],
  ]);
});

test("a pending answer changes only the reference; the later capture takes the stock out", async () => {
  await cleanStock();
  const { orderId, items } = await stockOrder([1, 1, 1]);
  const attempt = await payStock(orderId, new DevPaymentProvider());
  const pending = await stockState(orderId);

  assert.equal(attempt.status, "CREATED");
  assert.ok(attempt.providerReference);
  assert.equal(pending.order.status, "PENDING_PAYMENT");
  assert.equal(pending.history.length, 0);
  assert.equal(pending.movements.length, 0);
  assert.ok(pending.reservations.every((row) => row.status === "ACTIVE"));
  assert.deepEqual(pending.balances, [
    [10, 1],
    [10, 1],
    [10, 1],
  ]);

  await authorize(attempt.id);
  await Promise.all([
    new PaymentService().capture(attempt.id),
    new PaymentService().capture(attempt.id),
  ]);
  assertSoldOnce(await stockState(orderId), items, [
    [9, 0],
    [9, 0],
    [9, 0],
  ]);
});

test("a failure inside the capture writes nothing and reconciliation finishes it once", async () => {
  await cleanStock();
  const { orderId, items } = await stockOrder([2, 0, 1]);
  const provider = capturing();
  const seen = [];
  const failing = new PaymentAttemptRepository({
    // Runs after the attempt and the stock were written in the transaction.
    beforeOrderConfirmation: () => {
      seen.push("stock written");
      throw new Error("controlled capture failure");
    },
  });
  const before = await stockState(orderId);

  await assert.rejects(
    () => payStock(orderId, provider, failing),
    /controlled capture failure/,
  );

  const { attempts, ...after } = await stockState(orderId);

  assert.equal(seen.length, 1);
  assert.deepEqual(plain({ ...after, attempts: [] }), plain(before));
  assert.equal(attempts[0].status, "CREATED");
  assert.equal(attempts[0].providerReference, null);
  assert.equal(attempts[0].authorizedAt, null);
  assert.equal(attempts[0].capturedAt, null);

  assert.equal(await reconcileStock(attempts[0].id, provider), "reconciled");
  assert.equal(provider.processedCount(attempts[0].id), 1);
  assertSoldOnce(await stockState(orderId), items, [
    [8, 0],
    [10, 0],
    [9, 0],
  ]);
});

test("reconciliation captures an answer lost after processing, through the factory", async () => {
  await cleanStock();
  const { orderId, items } = await stockOrder([1, 0, 2]);
  const provider = createPaymentProvider({
    scenarios: providerScenarioConfig({
      PAYMENT_PROVIDER_SCENARIO: "unknown_after_processing,success",
    }),
  });

  await assert.rejects(
    () => payStock(orderId, provider),
    PaymentProviderUnknownResultError,
  );

  const lost = await stockState(orderId);

  assert.equal(lost.attempts[0].status, "CREATED");
  assert.equal(lost.movements.length, 0);
  assert.equal(
    await reconcileStock(lost.attempts[0].id, provider),
    "reconciled",
  );
  assert.equal(provider.inner.processedCount(lost.attempts[0].id), 1);
  assertSoldOnce(await stockState(orderId), items, [
    [9, 0],
    [10, 0],
    [8, 0],
  ]);
});

test("concurrent provisions of one attempt have one effect; another reference conflicts", async () => {
  await cleanStock();
  const { orderId, items } = await stockOrder([1, 2, 1]);
  const repository = new PaymentAttemptRepository();
  const local = await repository.createLocalForCustomer(
    stockCustomerId,
    orderId,
    { method: "PIX" },
  );
  const provider = capturing();
  let arrivals = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  // Both calls get the provider answer before either one writes.
  const together = {
    async createAttempt(input) {
      const answer = await provider.createAttempt(input);

      arrivals += 1;

      if (arrivals === 2) {
        release();
      }

      await gate;

      return answer;
    },
  };
  const results = await Promise.all([
    new PaymentService(repository, together).provisionAttempt(local.id),
    new PaymentService(repository, together).provisionAttempt(local.id),
  ]);

  assert.deepEqual(plain(results[0]), plain(results[1]));
  assertSoldOnce(await stockState(orderId), items, [
    [9, 0],
    [8, 0],
    [9, 0],
  ]);

  await assert.rejects(
    () => repository.captureProvisioned(local.id, "dev_another_reference"),
    ConflictError,
  );
  assertSoldOnce(await stockState(orderId), items, [
    [9, 0],
    [8, 0],
    [9, 0],
  ]);
});

test("orders that share products are captured at the same time without deadlock", async () => {
  await cleanStock();
  const orders = [];

  for (let index = 0; index < 5; index += 1) {
    orders.push(await stockOrder([1, 1, 1]));
  }

  const paid = await Promise.all(
    orders.map(({ orderId }) => payStock(orderId, capturing())),
  );

  assert.ok(paid.every((attempt) => attempt.status === "CAPTURED"));
  assert.deepEqual((await stockState(orders[0].orderId)).balances, [
    [5, 0],
    [5, 0],
    [5, 0],
  ]);
});

test("an order that cannot be captured keeps the attempt and the stock as they were", async () => {
  const changes = [
    (orderId) =>
      prisma.order.update({
        where: { id: orderId },
        data: { status: "CANCELLED" },
      }),
    (orderId) =>
      prisma.order.update({
        where: { id: orderId },
        data: {
          subtotalInCents: { increment: 1 },
          totalInCents: { increment: 1 },
        },
      }),
  ];

  for (const change of changes) {
    await cleanStock();
    const { orderId } = await stockOrder([1, 0, 1]);
    const provider = {
      // The order changes while the provider is answering.
      async createAttempt(input) {
        await change(orderId);

        return capturing().createAttempt(input);
      },
    };

    await assert.rejects(() => payStock(orderId, provider), ConflictError);

    const state = await stockState(orderId);

    assert.equal(state.attempts[0].status, "CREATED");
    assert.equal(state.attempts[0].providerReference, null);
    assert.equal(state.history.length, 0);
    assert.equal(state.movements.length, 0);
    assert.ok(state.reservations.every((row) => row.status === "ACTIVE"));
    assert.deepEqual(state.balances, [
      [10, 1],
      [10, 0],
      [10, 1],
    ]);
  }
});

test("items without an ACTIVE reservation do not stop the capture or move stock", async () => {
  await cleanStock();
  const { orderId, items } = await stockOrder([1, 2, 3], (product) => {
    if (product === stockProducts[0]) {
      return null;
    }

    return product === stockProducts[1] ? { status: "RELEASED" } : {};
  });
  const attempt = await payStock(orderId, capturing());
  const state = await stockState(orderId);

  assert.equal(attempt.status, "CAPTURED");
  assert.equal(state.order.status, "CONFIRMED");
  assert.deepEqual(
    state.movements.map((movement) => movement.orderItemId),
    [items[2].id],
  );
  assert.deepEqual(
    state.reservations.map((row) => row.status),
    ["RELEASED", "COMMITTED"],
  );
  assert.deepEqual(state.balances, [
    [10, 0],
    [10, 0],
    [7, 0],
  ]);
});
