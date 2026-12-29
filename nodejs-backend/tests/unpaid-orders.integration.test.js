const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const path = require("node:path");
const { after, before, beforeEach, test } = require("node:test");
const { PrismaClient } = require("@prisma/client");
const jwt = require("jsonwebtoken");
const {
  createDisposableDatabase,
} = require("./helpers/disposable-database.js");

const JOB = path.join(__dirname, "../dist/jobs/unpaidOrderCancellationJob.js");
const PRICE = 500;
const ON_HAND = 20;
const BLOCKING = ["CREATED", "PROCESSING", "AUTHORIZED", "CAPTURED"];

let database;
let prisma;
let modules;
let stores;
/** Two products in the first store and one in the second, by inventory id. */
let products;

before(async () => {
  database = await createDisposableDatabase("unpaid_orders");
  process.env.DATABASE_URL = database.url;
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  // Loaded only now: the client reads DATABASE_URL while it loads.
  modules = {
    ...require("../dist/repositories/checkoutRepository.js"),
    ...require("../dist/repositories/paymentAttemptRepository.js"),
    ...require("../dist/repositories/unpaidOrderRepository.js"),
    ...require("../dist/services/paymentService.js"),
    ...require("../dist/providers/paymentProvider.js"),
    ...require("../dist/jobs/unpaidOrderCancellationJob.js"),
    ...require("../dist/utils/customErrors.js"),
    app: require("../dist/server.js").app,
    client: require("../dist/config/db.js").default,
  };
  prisma = new PrismaClient({ datasourceUrl: database.url });

  stores = [];
  for (const name of ["one", "two"]) {
    const user = await createUser("SELLER");

    stores.push(
      await prisma.seller.create({
        data: { userId: user.id, storeName: `Store ${name}` },
      }),
    );
  }

  products = [];
  for (const store of [0, 0, 1]) {
    const product = await prisma.product.create({
      data: {
        sellerId: stores[store].id,
        name: "Unpaid order product",
        priceInCents: PRICE,
        category: "OFFICE",
        inventory: { create: { onHandQuantity: ON_HAND } },
      },
      include: { inventory: true },
    });

    products.push({ id: product.id, inventoryId: product.inventory.id });
  }
});

after(async () => {
  await modules?.client.$disconnect();
  await prisma?.$disconnect();
  await database?.remove();
});

beforeEach(async () => {
  await prisma.$executeRaw`TRUNCATE "order", "cart", "inventory_movement" CASCADE`;
  await prisma.inventory.updateMany({
    data: { onHandQuantity: ON_HAND, reservedQuantity: 0 },
  });
});

function createUser(role) {
  const email = `${randomUUID()}@unpaid.invalid`;

  return prisma.user.create({
    data: {
      name: "Unpaid order user",
      email,
      normalizedEmail: email,
      password: "test",
      role,
    },
  });
}

/** Fills a cart; `quantities` follows `products` and zero leaves one out. */
async function cartFor(quantities) {
  const user = await createUser("CUSTOMER");
  const customer = await prisma.customerProfile.create({
    data: { userId: user.id },
  });
  const address = await prisma.customerAddress.create({
    data: {
      customerId: customer.id,
      recipientName: "Unpaid order customer",
      postalCode: "01310-100",
      street: "Rua de Teste",
      number: "1",
      neighborhood: "Centro",
      city: "São Paulo",
      state: "SP",
      countryCode: "BR",
    },
  });

  await prisma.cart.create({
    data: {
      customerId: customer.id,
      items: {
        create: quantities.flatMap((quantity, index) =>
          quantity > 0 ? [{ productId: products[index].id, quantity }] : [],
        ),
      },
    },
  });

  return { user, customer, address };
}

function checkout({ customer, address }) {
  return modules.checkoutRepository.createFromActiveCart(
    customer.id,
    address.id,
  );
}

/** An order made by the real checkout, with the deadline already past. */
async function placeOrder(quantities, { expired = true } = {}) {
  const buyer = await cartFor(quantities);
  const order = await checkout(buyer);

  if (expired) {
    await expire(order.id);
  }

  return { id: order.id, user: buyer.user, total: order.totalInCents };
}

function reservationsOf(orderId) {
  return { orderItem: { sellerOrder: { orderId } } };
}

function expire(orderId, expiresAt = new Date(Date.now() - 1000)) {
  return prisma.inventoryReservation.updateMany({
    where: reservationsOf(orderId),
    data: { expiresAt },
  });
}

function addAttempt(order, status) {
  return prisma.paymentAttempt.create({
    data: {
      orderId: order.id,
      provider: "DEV_SIMULATOR",
      method: "PIX",
      status,
      amountInCents: order.total,
      currency: "BRL",
    },
  });
}

function capturingProvider(options = {}) {
  return new modules.DevPaymentProvider({
    captureStatus: "captured",
    ...options,
  });
}

function pay(order, provider = capturingProvider(), repository) {
  return new modules.PaymentService(repository, provider).createAttempt(
    order.user,
    order.id,
    { method: "PIX" },
  );
}

function cancelAll(repository, pageSize) {
  return modules.cancelUnpaidOrders(repository, pageSize);
}

/** Everything a cancellation may change, across the whole database. */
async function snapshot() {
  const byId = { orderBy: { id: "asc" } };

  return JSON.stringify([
    await prisma.order.findMany(byId),
    await prisma.sellerOrder.findMany(byId),
    await prisma.orderStatusHistory.findMany(byId),
    await prisma.sellerOrderStatusHistory.findMany(byId),
    await prisma.inventoryReservation.findMany(byId),
    await prisma.inventoryMovement.findMany(byId),
    await prisma.inventory.findMany(byId),
    await prisma.paymentAttempt.findMany(byId),
  ]);
}

function movementsOf(orderId, movementType) {
  return prisma.inventoryMovement.findMany({
    where: { ...reservationsOf(orderId), movementType },
  });
}

/**
 * Checks one order against the only two outcomes: paid with one exit per
 * item, or cancelled with one release per item. Returns its status.
 */
async function assertSettledOnce(orderId) {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: {
      statusHistory: true,
      paymentAttempts: true,
      sellerOrders: { include: { items: true, statusHistory: true } },
    },
  });
  const items = order.sellerOrders.flatMap((sellerOrder) => sellerOrder.items);
  const reservations = await prisma.inventoryReservation.findMany({
    where: reservationsOf(orderId),
  });
  const sales = await movementsOf(orderId, "SALE_COMMIT");
  const releases = await movementsOf(orderId, "RELEASE");
  const cancelled = order.status === "CANCELLED";

  assert.ok(["CANCELLED", "CONFIRMED"].includes(order.status), order.status);
  assert.equal(
    order.statusHistory.filter((row) => row.toStatus === order.status).length,
    1,
  );
  assert.equal(order.statusHistory.length, 2);
  assert.equal(releases.length, cancelled ? items.length : 0);
  assert.equal(sales.length, cancelled ? 0 : items.length);
  assert.equal(
    order.paymentAttempts.filter((row) => row.status === "CAPTURED").length,
    cancelled ? 0 : 1,
  );
  assert.ok(
    reservations.every(
      (row) => row.status === (cancelled ? "EXPIRED" : "COMMITTED"),
    ),
  );
  assert.ok(
    order.sellerOrders.every(
      (row) =>
        row.status === (cancelled ? "CANCELLED" : "PENDING") &&
        row.statusHistory.length === (cancelled ? 2 : 1),
    ),
  );

  return order.status;
}

/** Balances equal the open reservations and the sum of every movement. */
async function assertStockConsistent() {
  for (const { inventoryId } of products) {
    const inventory = await prisma.inventory.findUniqueOrThrow({
      where: { id: inventoryId },
    });
    const active = await prisma.inventoryReservation.aggregate({
      where: { inventoryId, status: "ACTIVE" },
      _sum: { quantity: true },
    });
    const moved = await prisma.inventoryMovement.aggregate({
      where: { inventoryId },
      _sum: { onHandDelta: true, reservedDelta: true },
    });

    assert.equal(inventory.reservedQuantity, active._sum.quantity ?? 0);
    assert.equal(inventory.reservedQuantity, moved._sum.reservedDelta ?? 0);
    assert.equal(
      inventory.onHandQuantity,
      ON_HAND + (moved._sum.onHandDelta ?? 0),
    );
  }
}

/** Runs the compiled job as its own process. */
function runJob(databaseUrl = database.url) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [JOB], {
      env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl },
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function summaryOf({ stdout }) {
  return JSON.parse(stdout.trim().split("\n").at(-1));
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
}

function gate() {
  let open;
  const opened = new Promise((resolve) => (open = resolve));

  return { open, opened };
}

// --- Effects ------------------------------------------------------------------

test("an expired order of two stores is cancelled and releases every item", async () => {
  const other = await placeOrder([1, 0, 0], { expired: false });
  const order = await placeOrder([2, 1, 3]);
  const start = new Date();

  assert.deepEqual(await cancelAll(), { cancelled: 1, skipped: 0, failed: 0 });

  const stored = await prisma.order.findUniqueOrThrow({
    where: { id: order.id },
    include: {
      statusHistory: { orderBy: { createdAt: "asc" } },
      sellerOrders: {
        include: { statusHistory: { orderBy: { createdAt: "asc" } } },
      },
    },
  });

  assert.equal(stored.status, "CANCELLED");
  assert.ok(stored.cancelledAt >= start);
  assert.equal(stored.confirmedAt, null);
  assert.deepEqual(
    stored.statusHistory.map((row) => [row.fromStatus, row.toStatus]),
    [
      [null, "PENDING_PAYMENT"],
      ["PENDING_PAYMENT", "CANCELLED"],
    ],
  );
  assert.equal(stored.sellerOrders.length, 2);

  for (const sellerOrder of stored.sellerOrders) {
    assert.equal(sellerOrder.status, "CANCELLED");
    assert.ok(sellerOrder.cancelledAt >= start);
    assert.deepEqual(
      sellerOrder.statusHistory.map((row) => [row.fromStatus, row.toStatus]),
      [
        [null, "PENDING"],
        ["PENDING", "CANCELLED"],
      ],
    );
  }

  const reservations = await prisma.inventoryReservation.findMany({
    where: reservationsOf(order.id),
  });

  assert.equal(reservations.length, 3);
  assert.ok(
    reservations.every(
      (row) =>
        row.status === "EXPIRED" &&
        row.releasedAt >= start &&
        row.committedAt === null,
    ),
  );

  const releases = await movementsOf(order.id, "RELEASE");

  assert.equal(releases.length, 3);
  // The other order still reserves one unit of the first product.
  for (const [index, quantity, reservedAfter] of [
    [0, 2, 1],
    [1, 1, 0],
    [2, 3, 0],
  ]) {
    const { inventoryId } = products[index];
    const release = releases.find((row) => row.inventoryId === inventoryId);
    const inventory = await prisma.inventory.findUniqueOrThrow({
      where: { id: inventoryId },
    });

    assert.deepEqual(
      [
        release.onHandDelta,
        release.reservedDelta,
        release.onHandAfter,
        release.reservedAfter,
      ],
      [0, -quantity, ON_HAND, reservedAfter],
    );
    assert.equal(inventory.onHandQuantity, ON_HAND);
    assert.equal(inventory.reservedQuantity, reservedAfter);
  }

  assert.equal(
    (await prisma.order.findUniqueOrThrow({ where: { id: other.id } })).status,
    "PENDING_PAYMENT",
  );
  await assertStockConsistent();

  // Running again finds nothing to do.
  const settled = await snapshot();

  assert.deepEqual(await cancelAll(), { cancelled: 0, skipped: 0, failed: 0 });
  assert.equal(await snapshot(), settled);
});

// --- Who is not cancelled -----------------------------------------------------

test("an order that does not qualify stays as it was, even past the discovery", async () => {
  const waiting = await placeOrder([1, 0, 0], { expired: false });
  const endless = await placeOrder([1, 0, 0]);
  const oneWaiting = await placeOrder([1, 1, 0]);
  const oneEndless = await placeOrder([1, 1, 0]);
  const paid = await placeOrder([1, 0, 0]);
  const withoutReservation = await placeOrder([1, 0, 0]);
  const firstItem = async (order, data) => {
    const [reservation] = await prisma.inventoryReservation.findMany({
      where: reservationsOf(order.id),
      take: 1,
    });

    await prisma.inventoryReservation.update({
      where: { id: reservation.id },
      data,
    });
  };

  await expire(endless.id, null);
  await firstItem(oneWaiting, { expiresAt: new Date(Date.now() + 60_000) });
  await firstItem(oneEndless, { expiresAt: null });
  await pay(paid);
  await firstItem(withoutReservation, { status: "RELEASED" });

  const orders = [
    waiting,
    endless,
    oneWaiting,
    oneEndless,
    paid,
    withoutReservation,
  ];

  for (const status of BLOCKING) {
    const order = await placeOrder([1, 0, 0]);

    await addAttempt(order, status);
    orders.push(order);
  }

  const before = await snapshot();

  assert.deepEqual(await cancelAll(), { cancelled: 0, skipped: 0, failed: 0 });

  // The check under the lock refuses them as well, not only the discovery.
  const repository = new modules.UnpaidOrderRepository();

  for (const order of orders) {
    assert.equal(await repository.cancelExpired(order.id, new Date()), false);
  }

  assert.equal(await repository.cancelExpired(randomUUID(), new Date()), false);
  assert.equal(await snapshot(), before);
});

test("FAILED and CANCELLED attempts do not keep the order", async () => {
  const order = await placeOrder([1, 0, 1]);

  await assert.rejects(
    pay(order, capturingProvider({ scenario: "decline" })),
    modules.PaymentProviderDefinitiveError,
  );
  await addAttempt(order, "CANCELLED");

  assert.deepEqual(await cancelAll(), { cancelled: 1, skipped: 0, failed: 0 });
  assert.equal(await assertSettledOnce(order.id), "CANCELLED");
  assert.deepEqual(
    (await prisma.paymentAttempt.findMany({ where: { orderId: order.id } }))
      .map((row) => row.status)
      .sort(),
    ["CANCELLED", "FAILED"],
  );
  await assertStockConsistent();
});

// --- Concurrency --------------------------------------------------------------

test("the attempt and the cancellation exclude each other in both orders", async () => {
  const first = await placeOrder([1, 1, 1]);
  const discovered = new modules.UnpaidOrderRepository();
  // The payment starts between the discovery and the lock.
  const summary = await cancelAll({
    findExpired: (...args) => discovered.findExpired(...args),
    cancelExpired: async (...args) => {
      await pay(first);
      return discovered.cancelExpired(...args);
    },
  });

  assert.deepEqual(summary, { cancelled: 0, skipped: 1, failed: 0 });
  assert.equal(await assertSettledOnce(first.id), "CONFIRMED");

  // The attempt waits for the lock of a cancellation already in progress.
  const second = await placeOrder([1, 1, 1]);
  const inside = gate();
  const finish = gate();
  const cancelling = new modules.UnpaidOrderRepository({
    beforeOrderHistory: async () => {
      inside.open();
      await finish.opened;
    },
  }).cancelExpired(second.id, new Date());

  await inside.opened;

  const provider = capturingProvider();
  const payment = assert.rejects(pay(second, provider), modules.ConflictError);

  await wait(200);
  finish.open();
  assert.equal(await cancelling, true);
  await payment;
  assert.equal(provider.callCount, 0);
  assert.equal(await assertSettledOnce(second.id), "CANCELLED");
  await assertStockConsistent();
});

test("simultaneous rounds end paid or cancelled, never both", async () => {
  const outcomes = new Set();

  for (let round = 0; round <= 12; round += 1) {
    const order = await placeOrder([1, 0, 1]);
    // From the cancellation well ahead to the payment well ahead, passing
    // through the rounds where both reach the lock together.
    const lead = (round - 6) * 15;
    const results = await Promise.allSettled([
      wait(-lead)
        .then(() => pay(order))
        .then(() => "CONFIRMED"),
      wait(lead)
        .then(() =>
          new modules.UnpaidOrderRepository().cancelExpired(
            order.id,
            new Date(),
          ),
        )
        .then((done) => done && "CANCELLED"),
    ]);
    const status = await assertSettledOnce(order.id);

    assert.deepEqual(
      results
        .filter((row) => row.status === "fulfilled" && row.value)
        .map((row) => row.value),
      [status],
    );
    assert.ok(
      results.every(
        (row) =>
          row.status === "fulfilled" ||
          row.reason instanceof modules.ConflictError,
      ),
    );
    outcomes.add(status);
    await assertStockConsistent();
  }

  assert.deepEqual([...outcomes].sort(), ["CANCELLED", "CONFIRMED"]);
});

test("a slow provider keeps the order: the capture finishes after the job", async () => {
  const order = await placeOrder([2, 0, 1]);
  const called = gate();
  const answer = gate();
  const provider = capturingProvider();
  const payment = pay(order, {
    createAttempt: async (input) => {
      called.open();
      await answer.opened;
      return provider.createAttempt(input);
    },
  });

  await called.opened;
  assert.deepEqual(await cancelAll(), { cancelled: 0, skipped: 0, failed: 0 });
  assert.equal(
    await new modules.UnpaidOrderRepository().cancelExpired(
      order.id,
      new Date(),
    ),
    false,
  );
  answer.open();
  assert.equal((await payment).status, "CAPTURED");
  assert.equal(await assertSettledOnce(order.id), "CONFIRMED");
  await assertStockConsistent();
});

test("two jobs at the same time cancel each order once", async () => {
  const orders = [];

  for (let index = 0; index < 8; index += 1) {
    orders.push(await placeOrder([1, index % 2, 1]));
  }

  const results = await Promise.all([runJob(), runJob()]);
  const summaries = results.map(summaryOf);

  assert.deepEqual(
    results.map((result) => result.code),
    [0, 0],
    JSON.stringify(results),
  );
  assert.equal(
    summaries.reduce((sum, summary) => sum + summary.cancelled, 0),
    orders.length,
  );
  assert.ok(summaries.every((summary) => summary.failed === 0));

  for (const order of orders) {
    assert.equal(await assertSettledOnce(order.id), "CANCELLED");
  }

  await assertStockConsistent();
});

test("cancellations, checkouts and captures share products without deadlock", async () => {
  for (let round = 0; round < 4; round += 1) {
    const expired = [];
    const paying = [];
    const buyers = [];

    for (let index = 0; index < 3; index += 1) {
      expired.push(await placeOrder([1, 1, 1]));
      paying.push(await placeOrder([1, 1, 1], { expired: false }));
      buyers.push(await cartFor([1, 1, 1]));
    }

    // Any deadlock would reject one of these.
    const [summary, ...others] = await Promise.all([
      cancelAll(),
      ...paying.map((order) => pay(order)),
      ...buyers.map((buyer) => checkout(buyer)),
    ]);

    assert.deepEqual(summary, { cancelled: 3, skipped: 0, failed: 0 });
    assert.equal(others.length, 6);

    for (const order of expired) {
      assert.equal(await assertSettledOnce(order.id), "CANCELLED");
    }
    for (const order of paying) {
      assert.equal(await assertSettledOnce(order.id), "CONFIRMED");
    }

    await assertStockConsistent();
    await prisma.inventory.updateMany({
      data: { onHandQuantity: ON_HAND, reservedQuantity: 0 },
    });
    await prisma.$executeRaw`TRUNCATE "order", "inventory_movement" CASCADE`;
  }
});

// --- Failures -----------------------------------------------------------------

test("a failure in the middle undoes everything and the next order goes on", async () => {
  const broken = await placeOrder([1, 1, 1]);
  const before = await snapshot();
  const failing = new modules.UnpaidOrderRepository({
    beforeOrderHistory: (orderId) => {
      if (orderId === broken.id) {
        throw new Error("controlled cancellation failure");
      }
    },
  });

  await assert.rejects(
    failing.cancelExpired(broken.id, new Date()),
    /controlled cancellation failure/,
  );
  assert.equal(await snapshot(), before);

  const next = await placeOrder([0, 1, 0]);

  assert.deepEqual(await cancelAll(failing), {
    cancelled: 1,
    skipped: 0,
    failed: 1,
  });
  assert.equal(
    (await prisma.order.findUniqueOrThrow({ where: { id: broken.id } })).status,
    "PENDING_PAYMENT",
  );
  assert.equal(await assertSettledOnce(next.id), "CANCELLED");
  await assertStockConsistent();
});

test("the real job reports a seller order in progress, goes on and exits with 1", async () => {
  const broken = await placeOrder([1, 0, 1]);

  await prisma.sellerOrder.updateMany({
    where: { orderId: broken.id, sellerId: stores[1].id },
    data: { status: "PROCESSING" },
  });

  const before = await snapshot();
  const failed = await runJob();

  assert.equal(failed.code, 1);
  assert.deepEqual(summaryOf(failed), { cancelled: 0, skipped: 0, failed: 1 });
  assert.equal(await snapshot(), before);

  const record = JSON.parse(failed.stderr.trim());

  assert.equal(record.event, "order.cancellation.failed");
  assert.equal(record.context.recordId, broken.id);
  assert.equal(record.context.code, "UNEXPECTED_ORDER_CANCELLATION_ERROR");
  assert.doesNotMatch(failed.stderr, /seller order in progress|localhost|5433/);

  const next = await placeOrder([1, 0, 1]);
  const partial = await runJob();

  assert.equal(partial.code, 1);
  assert.deepEqual(summaryOf(partial), { cancelled: 1, skipped: 0, failed: 1 });
  assert.equal(await assertSettledOnce(next.id), "CANCELLED");
});

test("the discovery walks every page, past the orders that fail", async () => {
  const orders = [];

  for (let index = 0; index < 7; index += 1) {
    orders.push(await placeOrder([1, 0, 0]));
  }

  // The same instant, so that only the id breaks the tie between pages.
  await prisma.order.updateMany({ data: { createdAt: new Date() } });

  const ids = orders.map((order) => order.id).sort();
  const pages = [];
  const failing = new modules.UnpaidOrderRepository({
    beforeOrderHistory: (orderId) => {
      if (orderId === ids[0]) {
        throw new Error("controlled cancellation failure");
      }
    },
  });
  const summary = await cancelAll(
    {
      findExpired: async (...args) => {
        const page = await failing.findExpired(...args);

        pages.push(page.map((row) => row.id));
        return page;
      },
      cancelExpired: (...args) => failing.cancelExpired(...args),
    },
    3,
  );

  assert.deepEqual(summary, { cancelled: 6, skipped: 0, failed: 1 });
  assert.deepEqual(pages, [ids.slice(0, 3), ids.slice(3, 6), ids.slice(6)]);
});

// --- After the cancellation ---------------------------------------------------

test("a cancelled order refuses payment with 409 and its stock can be bought", async (t) => {
  // This order takes every unit of the third product.
  const order = await placeOrder([0, 0, ON_HAND]);
  const buyer = await cartFor([0, 0, ON_HAND]);

  await assert.rejects(checkout(buyer), /stock is insufficient/);
  assert.deepEqual(await cancelAll(), { cancelled: 1, skipped: 0, failed: 0 });

  const listener = await new Promise((resolve) => {
    const server = modules.app.listen(0, "127.0.0.1", () => resolve(server));
  });

  t.after(() => new Promise((resolve) => listener.close(resolve)));

  const response = await fetch(
    `http://127.0.0.1:${listener.address().port}/orders/${order.id}/payment-attempts`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt.sign(
          { sub: order.user.id },
          process.env.JWT_SECRET,
        )}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ method: "PIX" }),
    },
  );

  assert.equal(response.status, 409);
  assert.equal(await prisma.paymentAttempt.count(), 0);
  assert.equal((await checkout(buyer)).status, "PENDING_PAYMENT");
  await assertStockConsistent();
});

test("the real job exits with 1 and only a code when the database is unreachable", async () => {
  const { code, stdout, stderr } = await runJob(
    "postgresql://user-marker:pass-marker@127.0.0.1:5999/database-marker?connection_limit=1&connect_timeout=2",
  );

  assert.equal(code, 1);
  assert.equal(JSON.parse(stderr).event, "order.cancellation.run.failed");
  assert.equal(JSON.parse(stderr).context.code, "DATABASE_UNAVAILABLE");
  assert.doesNotMatch(
    stdout + stderr,
    /marker|127\.0\.0\.1|5999|postgres|SELECT|prisma/i,
  );
});
