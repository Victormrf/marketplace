// Step 10.3: instance failures, restarts and concurrent delivery workers.
//
// Requires, already running: PostgreSQL dev (localhost:5433/marketplace_dev),
// the delivery queue Redis (docker-compose.delivery-queue.yml, 6381, db 15)
// and nginx (docker-compose.api-lb.yml, 127.0.0.1:8060). The test starts,
// stops, kills and restarts the API instances and the workers itself.
// No load: the controlled traffic stays at 15 requests per second or less.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { fork, spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const jwt = require("jsonwebtoken");
const {
  PrismaClient,
  UserRole,
  ProductCategory,
  Currency,
} = require("@prisma/client");

const BASE_URL =
  process.env.TEST_DATABASE_URL ||
  "postgresql://marketplace_dev:marketplace_dev_password@localhost:5433/marketplace_dev";
const target = new URL(BASE_URL);

if (
  !["localhost", "127.0.0.1"].includes(target.hostname) ||
  target.port !== "5433" ||
  target.pathname !== "/marketplace_dev"
) {
  throw new Error(
    "test:instance-failures requires localhost:5433/marketplace_dev",
  );
}

// The in-process worker of the graceful-stop scenario uses dist's client.
process.env.DATABASE_URL = BASE_URL;

const {
  closeDeliveryWorker,
  createDeliveryQueue,
  createDeliveryWorker,
  deliveryQueueConfig,
  publishDeliveryJobs,
  DELIVERY_JOB,
  DELIVERY_JOB_OPTIONS,
} = require("../dist/jobs/deliveryQueue");
const {
  createDiscoveryQueue,
  DISCOVERY_JOB,
} = require("../dist/jobs/deliveryDiscovery");
const { createLogger } = require("../dist/utils/logger");
const distPrisma = require("../dist/config/db").default;
const {
  runTraffic,
  summarize,
  trafficConfig,
} = require("../scripts/controlled-traffic");

const BACKEND = path.join(__dirname, "..");
const LB = "http://127.0.0.1:8060";
const PORTS = [8061, 8062, 8063];
const DEADLINE_PORT = 8064;
const QUEUE_REDIS_URL = "redis://127.0.0.1:6381/15";
const RUN = randomBytes(4).toString("hex");
const APPLICATION_NAME = `mkt-fail-api-${RUN}`;
const JWT_SECRET = randomBytes(32).toString("hex");
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-failures-"));
const quiet = createLogger({ sink() {} });

const prisma = new PrismaClient({ datasourceUrl: BASE_URL });

const fixtureId = (number) =>
  `78400000-0000-0000-0000-${String(number).padStart(12, "0")}`;
const id = {
  seller: fixtureId(1),
  sellerUser: fixtureId(2),
  product: fixtureId(3),
  deliveryCustomer: fixtureId(4),
  deliveryCustomerUser: fixtureId(5),
};
// Traffic customers: c[0..2] for the generator, c[3] for the held requests.
const customers = [0, 1, 2, 3].map((index) => ({
  user: fixtureId(10 + index * 3),
  profile: fixtureId(11 + index * 3),
  address: fixtureId(12 + index * 3),
}));
const userIds = [
  id.sellerUser,
  id.deliveryCustomerUser,
  ...customers.map((customer) => customer.user),
];
const profileIds = [
  id.deliveryCustomer,
  ...customers.map((customer) => customer.profile),
];
const trafficProfiles = customers.map((customer) => customer.profile);
// Delivery fixtures: 8 for the concurrent workers, 1 crash, 1 graceful stop.
const deliveries = Array.from({ length: 10 }, (_, index) => ({
  order: fixtureId(100 + index * 4),
  sellerOrder: fixtureId(101 + index * 4),
  delivery: fixtureId(102 + index * 4),
  history: fixtureId(103 + index * 4),
}));
const deliveryIds = deliveries.map((record) => record.delivery);
const concurrentDeliveries = deliveries.slice(0, 8);
const crashDelivery = deliveries[8];
const gracefulDelivery = deliveries[9];

const allRecords = [];
const measurements = {};
const children = new Set();
let supervisor;

// --- Fixtures -----------------------------------------------------------------

async function removeTrafficOrders() {
  await prisma.idempotencyKey.deleteMany({
    where: { userId: { in: userIds } },
  });

  const orders = await prisma.order.findMany({
    where: { customerId: { in: trafficProfiles } },
    select: { id: true },
  });
  const orderIds = orders.map((order) => order.id);
  const sellerOrders = await prisma.sellerOrder.findMany({
    where: { orderId: { in: orderIds } },
    select: { id: true },
  });
  const sellerOrderIds = sellerOrders.map((sellerOrder) => sellerOrder.id);
  const items = await prisma.orderItem.findMany({
    where: { sellerOrderId: { in: sellerOrderIds } },
    select: { id: true },
  });
  const itemIds = items.map((item) => item.id);

  await prisma.inventoryMovement.deleteMany({
    where: { orderItemId: { in: itemIds } },
  });
  await prisma.inventoryReservation.deleteMany({
    where: { orderItemId: { in: itemIds } },
  });
  await prisma.orderAddress.deleteMany({
    where: { orderId: { in: orderIds } },
  });
  await prisma.orderStatusHistory.deleteMany({
    where: { orderId: { in: orderIds } },
  });
  await prisma.paymentAttempt.deleteMany({
    where: { orderId: { in: orderIds } },
  });
  await prisma.sellerOrderStatusHistory.deleteMany({
    where: { sellerOrderId: { in: sellerOrderIds } },
  });
  await prisma.orderItem.deleteMany({
    where: { sellerOrderId: { in: sellerOrderIds } },
  });
  await prisma.sellerOrder.deleteMany({
    where: { id: { in: sellerOrderIds } },
  });
  await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
}

async function cleanup() {
  await removeTrafficOrders();
  await prisma.deliveryStatusHistory.deleteMany({
    where: { deliveryId: { in: deliveryIds } },
  });
  await prisma.delivery.deleteMany({ where: { id: { in: deliveryIds } } });
  await prisma.sellerOrder.deleteMany({
    where: { id: { in: deliveries.map((record) => record.sellerOrder) } },
  });
  await prisma.order.deleteMany({
    where: { id: { in: deliveries.map((record) => record.order) } },
  });
  await prisma.cartItem.deleteMany({
    where: { cart: { customerId: { in: profileIds } } },
  });
  await prisma.cart.deleteMany({ where: { customerId: { in: profileIds } } });
  await prisma.inventoryMovement.deleteMany({
    where: { inventory: { productId: id.product } },
  });
  await prisma.inventoryReservation.deleteMany({
    where: { inventory: { productId: id.product } },
  });
  await prisma.inventory.deleteMany({ where: { productId: id.product } });
  await prisma.customerAddress.deleteMany({
    where: { customerId: { in: profileIds } },
  });
  await prisma.product.deleteMany({ where: { id: id.product } });
  await prisma.seller.deleteMany({ where: { id: id.seller } });
  await prisma.customerProfile.deleteMany({
    where: { id: { in: profileIds } },
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

async function setup() {
  await cleanup();

  const user = (userId, label, role) => ({
    id: userId,
    name: `Failures ${label}`,
    email: `step10-fail-${label}@local.invalid`,
    normalizedEmail: `step10-fail-${label}@local.invalid`,
    password: "not-a-login-password",
    role,
  });

  await prisma.user.createMany({
    data: [
      user(id.sellerUser, "seller", UserRole.SELLER),
      user(id.deliveryCustomerUser, "deliveries", UserRole.CUSTOMER),
      ...customers.map((customer, index) =>
        user(customer.user, `c${index}`, UserRole.CUSTOMER),
      ),
    ],
  });
  await prisma.customerProfile.createMany({
    data: [
      { id: id.deliveryCustomer, userId: id.deliveryCustomerUser },
      ...customers.map((customer) => ({
        id: customer.profile,
        userId: customer.user,
      })),
    ],
  });
  await prisma.customerAddress.createMany({
    data: customers.map((customer) => ({
      id: customer.address,
      customerId: customer.profile,
      recipientName: "Failures Recipient",
      postalCode: "01311000",
      street: "Paulista",
      number: "100",
      neighborhood: "Bela Vista",
      city: "Sao Paulo",
      state: "SP",
      countryCode: "BR",
      isDefault: true,
    })),
  });
  await prisma.seller.create({
    data: { id: id.seller, userId: id.sellerUser, storeName: "Failures Store" },
  });
  await prisma.product.create({
    data: {
      id: id.product,
      sellerId: id.seller,
      name: "Failures Product",
      reference: "FAIL-ONE",
      priceInCents: 1000,
      currency: Currency.BRL,
      category: ProductCategory.OFFICE,
    },
  });
  await prisma.inventory.create({
    data: { productId: id.product, onHandQuantity: 5000, reservedQuantity: 0 },
  });

  // SEPARATED for 5 h: eligible for one automatic step (to PROCESSING). The
  // crash and graceful fixtures start fresh (not eligible) and are made
  // eligible by their own scenarios, so the concurrent workers skip them.
  const createdAt = new Date(Date.now() - 6 * 3_600_000);

  for (const record of deliveries) {
    const separatedAt = concurrentDeliveries.includes(record)
      ? new Date(Date.now() - 5 * 3_600_000)
      : new Date();

    await prisma.order.create({
      data: {
        id: record.order,
        customerId: id.deliveryCustomer,
        status: "CONFIRMED",
        subtotalInCents: 0,
        totalInCents: 0,
        currency: "BRL",
        createdAt,
        confirmedAt: separatedAt,
      },
    });
    await prisma.sellerOrder.create({
      data: {
        id: record.sellerOrder,
        orderId: record.order,
        sellerId: id.seller,
        status: "CONFIRMED",
        subtotalInCents: 0,
        totalInCents: 0,
        currency: "BRL",
        createdAt,
        confirmedAt: separatedAt,
      },
    });
    await prisma.delivery.create({
      data: {
        id: record.delivery,
        sellerOrderId: record.sellerOrder,
        status: "SEPARATED",
        createdAt: separatedAt,
        updatedAt: separatedAt,
      },
    });
    await prisma.deliveryStatusHistory.create({
      data: {
        id: record.history,
        deliveryId: record.delivery,
        toStatus: "SEPARATED",
        changedAt: separatedAt,
      },
    });
  }
}

/** Backdates a fixture delivery so it becomes eligible for one step. */
async function makeEligible(record) {
  const separatedAt = new Date(Date.now() - 5 * 3_600_000);

  await prisma.deliveryStatusHistory.update({
    where: { id: record.history },
    data: { changedAt: separatedAt },
  });
  await prisma.delivery.update({
    where: { id: record.delivery },
    data: { updatedAt: separatedAt },
  });
}

// --- Helpers ------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function token(userId) {
  return jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: "30m" });
}

function reachable(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");

    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function until(check, description, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const result = await check();

    if (result) {
      return result;
    }

    await sleep(100);
  }

  throw new Error(`Timed out: ${description}`);
}

function databaseUrl(applicationName) {
  const url = new URL(BASE_URL);

  url.searchParams.set("application_name", applicationName);

  return url.toString();
}

function apiEnvironment(extra = {}) {
  const env = {
    ...process.env,
    DATABASE_URL: databaseUrl(APPLICATION_NAME),
    DATABASE_CONNECTION_LIMIT: "5",
    JWT_SECRET,
    NODE_ENV: "development",
    LOG_LEVEL: "info",
    TRUST_PROXY_HOPS: "1",
    RATE_LIMIT_ENABLED: "false",
    ...extra,
  };

  delete env.DELIVERY_REDIS_URL;
  delete env.PRODUCT_DETAIL_CACHE_ENABLED;
  delete env.SHUTDOWN_TIMEOUT_MS;

  return { ...env, ...extra };
}

/** Sends a command to the supervisor and waits for the matching reply. */
function control(message, replyType) {
  return new Promise((resolve, reject) => {
    const onMessage = (reply) => {
      if (reply?.type === "instance-error") {
        supervisor.off("message", onMessage);
        reject(new Error(reply.error));
      } else if (
        reply?.type === replyType &&
        (message.index === undefined || reply.index === message.index)
      ) {
        supervisor.off("message", onMessage);
        resolve(reply);
      }
    };

    supervisor.on("message", onMessage);
    supervisor.send(message);
  });
}

/** Waits until nginx answers 200 from every running instance in a row. */
async function waitForBalancer(expected) {
  // A failed instance is retried by nginx only after fail_timeout (10 s).
  const deadline = Date.now() + 30_000;
  let streak = 0;
  const seen = new Set();

  while (Date.now() < deadline && (streak < 9 || seen.size < expected.length)) {
    const response = await fetch(`${LB}/health/live`).catch(() => null);

    if (response?.status === 200) {
      streak += 1;
      seen.add(response.headers.get("x-instance-id"));
      await sleep(50);
    } else {
      streak = 0;
      seen.clear();
      await sleep(250);
    }
  }

  assert.deepEqual([...seen].sort(), [...expected].sort());
}

function traffic(overrides = {}) {
  return trafficConfig({
    baseUrl: LB,
    rate: 15,
    durationS: 14,
    mix: { catalog: 2, cart: 2, checkout: 2 },
    customers: customers.slice(0, 3).map((customer) => ({
      token: token(customer.user),
      addressId: customer.address,
      productId: id.product,
    })),
    productId: id.product,
    ...overrides,
  });
}

/** Holds customer[3]'s row lock, which checkout takes first, until released. */
async function holdCustomer() {
  let release;
  let taken;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const locked = new Promise((resolve) => {
    taken = resolve;
  });
  const done = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "customer" WHERE "id" = ${customers[3].profile} FOR UPDATE`;
      taken();
      await released;
    },
    { timeout: 60_000 },
  );

  await locked;

  return {
    release: async () => {
      release();
      await done;
    },
  };
}

/**
 * Gives customer[3] a fresh cart. Must run before holdCustomer(): inserting a
 * cart takes a key-share lock on the same customer row.
 */
async function prepareHeldCart() {
  await prisma.cartItem.deleteMany({
    where: { cart: { customerId: customers[3].profile, status: "ACTIVE" } },
  });
  await prisma.cart.deleteMany({
    where: { customerId: customers[3].profile, status: "ACTIVE" },
  });
  await prisma.cart.create({
    data: {
      customerId: customers[3].profile,
      status: "ACTIVE",
      items: { create: { productId: id.product, quantity: 1 } },
    },
  });
}

/** Sends customer[3]'s checkout; with holdCustomer() active it waits in the database. */
function heldCheckout(baseUrl, key) {
  return fetch(`${baseUrl}/checkout`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token(customers[3].user)}`,
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    },
    body: JSON.stringify({ addressId: customers[3].address }),
  }).then(
    async (response) => ({
      status: response.status,
      instance: response.headers.get("x-instance-id"),
      body: await response.json().catch(() => null),
    }),
    () => ({ status: null }),
  );
}

/** Waits until an instance's transaction is blocked on the held row lock. */
async function waitForLockWait(applicationName) {
  await until(
    async () => {
      const [row] = await prisma.$queryRaw`
        SELECT count(*)::int AS waiting
        FROM pg_stat_activity
        WHERE application_name = ${applicationName}
          AND wait_event_type = 'Lock'
      `;

      return row.waiting > 0;
    },
    `${applicationName} waiting on the held lock`,
    10_000,
  );
}

/** Starts the listed instances that are not running (after an earlier failure). */
async function ensureRunning(indices) {
  for (const index of indices) {
    await control({ type: "start-instance", index }, "instance-ready").catch(
      (error) => {
        if (!/already running/.test(error.message)) {
          throw error;
        }
      },
    );
  }

  await waitForBalancer(indices.map((index) => `api-${index + 1}`));
}

function collect(records) {
  allRecords.push(...records);

  return summarize(records);
}

function spawnJob(script, args, env, label) {
  const child = spawn(
    process.execPath,
    [path.join(BACKEND, "dist", "jobs", script), ...args],
    {
      cwd: BACKEND,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const file = fs.createWriteStream(path.join(logDir, `${label}.log`));
  const lines = [];

  child.stdout.on("data", (chunk) => {
    lines.push(...chunk.toString().split("\n").filter(Boolean));
  });
  child.stdout.pipe(file);
  child.stderr.pipe(file);
  child.lines = lines;
  child.exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  children.add(child);
  child.exited.then(() => children.delete(child));

  return child;
}

function workerEnvironment(prefix) {
  return {
    ...process.env,
    DATABASE_URL: databaseUrl(`mkt-fail-worker-${RUN}`),
    DATABASE_CONNECTION_LIMIT: "3",
    DELIVERY_REDIS_URL: QUEUE_REDIS_URL,
    DELIVERY_QUEUE_PREFIX: prefix,
    DELIVERY_WORKER_CONCURRENCY: "2",
    LOG_LEVEL: "info",
  };
}

async function startProgressionWorker(prefix, label) {
  const child = spawnJob(
    "deliveryQueueWorker.js",
    [],
    workerEnvironment(prefix),
    label,
  );

  await until(
    () =>
      child.lines.some((line) => line.includes('"delivery.worker.started"')),
    `${label} ready`,
  );

  return child;
}

async function startDiscoveryWorker(prefix, label) {
  const child = spawnJob(
    "deliveryDiscoveryRunner.js",
    ["worker"],
    workerEnvironment(prefix),
    label,
  );

  await until(
    () =>
      child.lines.some((line) => line.includes('"database.pool.configured"')),
    `${label} ready`,
  );

  return child;
}

/** Progression jobs for chosen fixture deliveries, as discovery would publish them. */
async function* jobsFor(records) {
  const rows = await prisma.delivery.findMany({
    where: { id: { in: records.map((record) => record.delivery) } },
    select: {
      id: true,
      status: true,
      statusHistory: {
        orderBy: [{ changedAt: "desc" }, { id: "desc" }],
        take: 1,
        select: { id: true },
      },
    },
  });

  for (const row of rows) {
    yield {
      version: 1,
      deliveryId: row.id,
      expectedStatus: row.status,
      expectedHistoryId: row.statusHistory[0].id,
      eligibleBefore: new Date(Date.now() - 4 * 3_600_000).toISOString(),
    };
  }
}

async function deliveryState(record) {
  const delivery = await prisma.delivery.findUnique({
    where: { id: record.delivery },
    select: { status: true },
  });
  const history = await prisma.deliveryStatusHistory.findMany({
    where: { deliveryId: record.delivery },
    orderBy: { changedAt: "asc" },
    select: { toStatus: true },
  });

  return {
    status: delivery.status,
    history: history.map((entry) => entry.toStatus),
  };
}

/** Holds a delivery row lock, which the progression transaction takes first. */
async function holdDelivery(record) {
  let release;
  let taken;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const locked = new Promise((resolve) => {
    taken = resolve;
  });
  const done = prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT "id" FROM "delivery" WHERE "id" = ${record.delivery} FOR UPDATE`;
      taken();
      await released;
    },
    { timeout: 120_000 },
  );

  await locked;

  return {
    release: async () => {
      release();
      await done;
    },
  };
}

async function obliterate(prefix) {
  const config = deliveryQueueConfig({
    DELIVERY_REDIS_URL: QUEUE_REDIS_URL,
    DELIVERY_QUEUE_PREFIX: prefix,
  });
  const progression = createDeliveryQueue(config, quiet);
  const discovery = createDiscoveryQueue(config, quiet);

  await progression.obliterate({ force: true });
  await discovery.obliterate({ force: true });
  await Promise.all([progression.close(), discovery.close()]);
}

// --- Lifecycle ------------------------------------------------------------------

test.before(async () => {
  assert.ok(await reachable(8060), "start docker-compose.api-lb.yml first");
  assert.ok(
    await reachable(6381),
    "start docker-compose.delivery-queue.yml first",
  );

  for (const port of [...PORTS, DEADLINE_PORT]) {
    assert.equal(
      await reachable(port),
      false,
      `port ${port} is already in use`,
    );
  }

  await setup();

  supervisor = fork(
    path.join(BACKEND, "scripts", "api-instances.js"),
    ["--count", "3", "--log-dir", logDir],
    {
      cwd: BACKEND,
      env: apiEnvironment(),
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );

  await new Promise((resolve, reject) => {
    supervisor.on(
      "message",
      (message) => message?.type === "ready" && resolve(),
    );
    supervisor.once("exit", (code) =>
      reject(new Error(`api-instances exited with code ${code}`)),
    );
  });
  await waitForBalancer(["api-1", "api-2", "api-3"]);
});

test.after(async () => {
  if (supervisor && supervisor.exitCode === null) {
    const exited = new Promise((resolve) => supervisor.once("exit", resolve));

    supervisor.send({ type: "stop" });
    await exited;
  }

  for (const child of children) {
    // On Windows a signal ends a worker at once; by now the queues are idle.
    child.kill("SIGKILL");
    await child.exited;
  }

  await cleanup();
  assert.equal(await prisma.user.count({ where: { id: { in: userIds } } }), 0);
  assert.equal(
    await prisma.delivery.count({ where: { id: { in: deliveryIds } } }),
    0,
  );

  console.log(
    `[instance-failures] measurements ${JSON.stringify(measurements)}`,
  );
  await prisma.$disconnect();
  await distPrisma.$disconnect();
  fs.rmSync(logDir, { recursive: true, force: true });
});

// --- API scenarios --------------------------------------------------------------

test("a graceful stop finishes in-flight requests and moves traffic to the others", async () => {
  await ensureRunning([0, 1, 2]);
  await prepareHeldCart();

  const run = runTraffic(traffic());

  await sleep(2_000);

  // A checkout held on api-2 (its transaction waits for a row lock), so the
  // stop starts with a request in flight. Prisma's interactive transactions
  // time out after 5 s, so the hold stays well below that.
  const lock = await holdCustomer();
  const held = heldCheckout(
    `http://127.0.0.1:${PORTS[1]}`,
    `held-graceful-${RUN}`,
  );

  await waitForLockWait(APPLICATION_NAME);

  const stopRequestedAt = Date.now();
  const stopping = control(
    { type: "stop-instance", index: 1, mode: "graceful" },
    "instance-stopped",
  );

  await sleep(1_000);
  await lock.release();

  const stopped = await stopping;
  const heldResult = await held;
  const stoppedAt = stopRequestedAt + stopped.durationMs;
  const records = await run;
  const summary = collect(records);
  const servedAfterStop = records.filter(
    (record) => record.instance === "api-2" && record.startedAt > stoppedAt,
  ).length;

  measurements.graceful = {
    stopMs: stopped.durationMs,
    exitCode: stopped.code,
    heldStatus: heldResult.status,
    servedAfterStop,
    summary,
  };

  assert.equal(stopped.code, 0, JSON.stringify(stopped));
  assert.equal(heldResult.status, 201, JSON.stringify(heldResult));
  assert.equal(heldResult.instance, "api-2");
  assert.equal(servedAfterStop, 0);
  assert.equal(summary.serverErrors, 0, JSON.stringify(summary));
  assert.equal(summary.connectionErrors, 0, JSON.stringify(summary));
  assert.equal(summary.keysWithSeveralOrders, 0);
  assert.ok(summary.byInstance["api-1"] > 0 && summary.byInstance["api-3"] > 0);

  const restarted = await control(
    { type: "start-instance", index: 1 },
    "instance-ready",
  );

  measurements.graceful.restartStartupMs = restarted.startupMs;
  await waitForBalancer(["api-1", "api-2", "api-3"]);
});

test("an abrupt kill fails only in-flight requests and a repeat with the same key makes one order", async () => {
  const key = `held-kill-${RUN}`;
  await ensureRunning([0, 1, 2]);

  const ordersBefore = await prisma.order.count({
    where: { customerId: customers[3].profile },
  });

  await prepareHeldCart();
  const run = runTraffic(traffic());

  await sleep(2_000);

  const lock = await holdCustomer();
  const held = heldCheckout(`http://127.0.0.1:${PORTS[2]}`, key);

  await waitForLockWait(APPLICATION_NAME);

  const killedAt = Date.now();
  const killed = await control(
    { type: "stop-instance", index: 2, mode: "kill" },
    "instance-stopped",
  );
  const heldResult = await held;

  await lock.release();

  // The client repeats the lost checkout with the same key, through nginx.
  const repeat = await until(async () => {
    const response = await fetch(`${LB}/checkout`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token(customers[3].user)}`,
        "Content-Type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({ addressId: customers[3].address }),
    });

    // 409 "processing" while the killed transaction is being rolled back.
    return response.status === 409 ? null : response;
  }, "repeat of the killed checkout");
  const records = await run;
  const summary = collect(records);
  const servedAfterKill = records.filter(
    (record) =>
      record.instance === "api-3" && record.startedAt > killedAt + 100,
  ).length;
  const lateErrors = records.filter(
    (record) =>
      (record.status === 502 || record.status === null) &&
      record.startedAt > killedAt + 100,
  ).length;

  measurements.kill = {
    heldStatus: heldResult.status,
    repeatStatus: repeat.status,
    servedAfterKill,
    errorsStartedAfterKill: lateErrors,
    summary,
  };

  assert.equal(killed.signal, "SIGKILL");
  assert.equal(
    heldResult.status,
    null,
    "the held request must lose its connection",
  );
  assert.ok([200, 201].includes(repeat.status), String(repeat.status));
  assert.equal(
    await prisma.order.count({ where: { customerId: customers[3].profile } }),
    ordersBefore + 1,
  );
  assert.equal(servedAfterKill, 0);
  assert.equal(lateErrors, 0, JSON.stringify(summary));
  assert.equal(summary.keysWithSeveralOrders, 0);

  // Every checkout that met a 502 or a lost connection was repeated and ended.
  const keys = new Map();

  for (const record of records.filter(
    (entry) => entry.operation === "checkout",
  )) {
    keys.set(record.key, record);
  }

  for (const last of keys.values()) {
    assert.ok([200, 201].includes(last.status), JSON.stringify(last));
  }
});

test("a restarted instance returns to the rotation", async () => {
  await ensureRunning([0, 1]);

  const run = runTraffic(traffic({ durationS: 20 }));

  await sleep(2_000);

  const restartAt = Date.now();
  const ready = await control(
    { type: "start-instance", index: 2 },
    "instance-ready",
  );
  const records = await run;
  const summary = collect(records);
  const first = records
    .filter(
      (record) => record.instance === "api-3" && record.startedAt >= restartAt,
    )
    .sort((left, right) => left.startedAt - right.startedAt)[0];
  const errorsDuringReturn = records.filter(
    (record) =>
      record.startedAt >= restartAt &&
      (!first || record.startedAt <= first.startedAt) &&
      (record.status >= 500 || record.status === null),
  ).length;

  measurements.restart = {
    startupMs: ready.startupMs,
    backInRotationMs: first ? first.startedAt - restartAt : null,
    errorsDuringReturn,
    summary,
  };

  assert.ok(first, "api-3 never served traffic after the restart");
  assert.equal(summary.serverErrors, 0, JSON.stringify(summary));
  assert.equal(summary.connectionErrors, 0, JSON.stringify(summary));
});

test("a request stuck past SHUTDOWN_TIMEOUT_MS does not keep the process alive", async () => {
  const child = fork(
    path.join(BACKEND, "scripts", "api-instance-entry.js"),
    [],
    {
      cwd: BACKEND,
      env: apiEnvironment({
        PORT: String(DEADLINE_PORT),
        INSTANCE_ID: "api-deadline",
        DATABASE_URL: databaseUrl(`mkt-fail-deadline-${RUN}`),
        SHUTDOWN_TIMEOUT_MS: "2000",
      }),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  const lines = [];

  // Errors (server.shutdown.timeout) are written to stderr.
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk) => {
      lines.push(...chunk.toString().split("\n").filter(Boolean));
    });
  }

  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );

  await new Promise((resolve, reject) => {
    child.on("message", (message) => message?.type === "ready" && resolve());
    exited.then(() => reject(new Error("deadline instance exited early")));
  });

  await prepareHeldCart();

  const lock = await holdCustomer();

  try {
    const stuck = heldCheckout(
      `http://127.0.0.1:${DEADLINE_PORT}`,
      `held-deadline-${RUN}`,
    );

    await waitForLockWait(`mkt-fail-deadline-${RUN}`);

    const started = Date.now();

    child.send({ type: "stop" });

    const { code } = await exited;
    const elapsed = Date.now() - started;

    measurements.deadline = { exitCode: code, exitAfterMs: elapsed };

    assert.equal(code, 3);
    assert.ok(elapsed >= 1_900 && elapsed < 4_500, `${elapsed} ms`);
    assert.equal((await stuck).status, null);
    assert.ok(lines.some((line) => line.includes('"server.stopping"')));

    const timeout = lines.find((line) =>
      line.includes('"server.shutdown.timeout"'),
    );

    assert.ok(timeout, lines.join("\n"));
    assert.equal(JSON.parse(timeout).context.code, "SHUTDOWN_TIMEOUT");
    assert.equal(JSON.parse(timeout).context.count, 1);
  } finally {
    await lock.release();
  }
});

// --- Worker scenarios -----------------------------------------------------------

test("three progression and two discovery workers advance each delivery once", async () => {
  // Discovery reads every delivery in the database; never run it next to
  // somebody else's open deliveries.
  assert.equal(
    await prisma.delivery.count({
      where: {
        id: { notIn: deliveryIds },
        status: { notIn: ["DELIVERED", "RETURNED"] },
      },
    }),
    0,
    "marketplace_dev has open deliveries outside the fixtures",
  );

  const prefix = `failures-${RUN}-concurrent`;
  const config = deliveryQueueConfig({
    DELIVERY_REDIS_URL: QUEUE_REDIS_URL,
    DELIVERY_QUEUE_PREFIX: prefix,
  });
  const progression = createDeliveryQueue(config, quiet);
  const discovery = createDiscoveryQueue(config, quiet);
  const workers = [];

  // The crash and graceful fixtures are not eligible yet.
  const reserved = [crashDelivery, gracefulDelivery];

  try {
    for (let index = 0; index < 3; index += 1) {
      workers.push(
        await startProgressionWorker(prefix, `progression-${index + 1}`),
      );
    }

    for (let index = 0; index < 2; index += 1) {
      workers.push(
        await startDiscoveryWorker(prefix, `discovery-${index + 1}`),
      );
    }

    const started = Date.now();

    // Three discovery runs at once, plus duplicate progression jobs with their
    // own ids, so several workers race for the same deliveries.
    await Promise.all(
      [1, 2, 3].map(() =>
        discovery.add(DISCOVERY_JOB, { version: 1 }, DELIVERY_JOB_OPTIONS),
      ),
    );

    for await (const payload of jobsFor(concurrentDeliveries)) {
      await progression.add(DELIVERY_JOB, payload, {
        ...DELIVERY_JOB_OPTIONS,
        jobId: `duplicate-${randomUUID()}`,
      });
    }

    await until(
      async () => {
        const states = await Promise.all(
          concurrentDeliveries.map(deliveryState),
        );

        return states.every((state) => state.status === "PROCESSING");
      },
      "concurrent deliveries advanced",
      60_000,
    );

    // Wait for the duplicates and the discovery runs to drain.
    await until(
      async () => {
        const progress = await progression.getJobCounts(
          "waiting",
          "active",
          "delayed",
        );
        const runs = await discovery.getJobCounts(
          "waiting",
          "active",
          "delayed",
        );

        return [...Object.values(progress), ...Object.values(runs)].every(
          (count) => count === 0,
        );
      },
      "queues drained",
      60_000,
    );

    const counts = await progression.getJobCounts(
      "waiting",
      "active",
      "delayed",
      "completed",
      "failed",
    );

    measurements.concurrent = {
      advancedInMs: Date.now() - started,
      counts,
    };

    for (const record of concurrentDeliveries) {
      assert.deepEqual(await deliveryState(record), {
        status: "PROCESSING",
        history: ["SEPARATED", "PROCESSING"],
      });
    }
  } finally {
    for (const worker of workers) {
      worker.kill("SIGKILL");
      await worker.exited;
    }

    await Promise.all([progression.close(), discovery.close()]);
    await obliterate(prefix);
  }

  // The held fixtures were never advanced by the concurrent workers.
  for (const record of reserved) {
    assert.deepEqual(await deliveryState(record), {
      status: "SEPARATED",
      history: ["SEPARATED"],
    });
  }
});

test("a worker killed in the middle of a job leaves it to be reprocessed once", async () => {
  const prefix = `failures-${RUN}-crash`;
  const config = deliveryQueueConfig({
    DELIVERY_REDIS_URL: QUEUE_REDIS_URL,
    DELIVERY_QUEUE_PREFIX: prefix,
  });
  const progression = createDeliveryQueue(config, quiet);
  let replacement;

  try {
    await makeEligible(crashDelivery);

    const first = await startProgressionWorker(prefix, "crash-first");
    const lock = await holdDelivery(crashDelivery);

    await publishDeliveryJobs(progression, jobsFor([crashDelivery]), quiet);
    await until(
      async () => (await progression.getJobCounts("active")).active === 1,
      "job active on the first worker",
    );
    // The worker is now inside its transaction, waiting for the row lock.
    await sleep(300);

    const killedAt = Date.now();

    first.kill("SIGKILL");
    await first.exited;
    await lock.release();

    replacement = await startProgressionWorker(prefix, "crash-replacement");

    // The job lock (30 s) expires and the stalled check hands it over.
    await until(
      async () => (await progression.getJobCounts("completed")).completed === 1,
      "stalled job reprocessed",
      90_000,
    );

    const [job] = await progression.getJobs(["completed"]);

    measurements.crash = {
      reprocessedAfterMs: Date.now() - killedAt,
      attemptsStarted: job.attemptsStarted,
      stalledCounter: job.stalledCounter,
      result: job.returnvalue,
    };

    assert.deepEqual(await deliveryState(crashDelivery), {
      status: "PROCESSING",
      history: ["SEPARATED", "PROCESSING"],
    });
    assert.equal(job.returnvalue.outcome, "applied");
  } finally {
    if (replacement) {
      replacement.kill("SIGKILL");
      await replacement.exited;
    }

    await progression.close();
    await obliterate(prefix);
  }
});

test("a worker stopped with care finishes its job before closing", async () => {
  const prefix = `failures-${RUN}-graceful`;
  const config = deliveryQueueConfig({
    DELIVERY_REDIS_URL: QUEUE_REDIS_URL,
    DELIVERY_QUEUE_PREFIX: prefix,
  });
  const progression = createDeliveryQueue(config, quiet);
  // The same close path the worker process runs on SIGINT/SIGTERM.
  const worker = createDeliveryWorker(config, undefined, quiet);

  try {
    await makeEligible(gracefulDelivery);
    void worker.run();
    await worker.waitUntilReady();

    const lock = await holdDelivery(gracefulDelivery);

    await publishDeliveryJobs(progression, jobsFor([gracefulDelivery]), quiet);
    await until(
      async () => (await progression.getJobCounts("active")).active === 1,
      "job active",
    );

    let closed = false;
    const closing = closeDeliveryWorker(
      worker,
      async () => {},
      15_000,
      quiet,
    ).then((result) => {
      closed = true;
      return result;
    });

    await sleep(800);
    assert.equal(closed, false, "close must wait for the job in progress");

    await lock.release();

    assert.equal(await closing, true);
    assert.equal((await progression.getJobCounts("completed")).completed, 1);
    assert.deepEqual(await deliveryState(gracefulDelivery), {
      status: "PROCESSING",
      history: ["SEPARATED", "PROCESSING"],
    });
  } finally {
    await progression.close();
    await obliterate(prefix);
  }
});

// --- Integrity --------------------------------------------------------------------

test("orders, reservations and histories match what the traffic recorded", async () => {
  const checkouts = allRecords.filter(
    (record) => record.operation === "checkout",
  );
  const acknowledged = new Map();

  for (const record of checkouts) {
    if (record.orderId) {
      const known = acknowledged.get(record.key);

      assert.ok(
        !known || known === record.orderId,
        `key ${record.key} has two orders`,
      );
      acknowledged.set(record.key, record.orderId);
    }
  }

  const trafficCustomers = customers
    .slice(0, 3)
    .map((customer) => customer.profile);
  const orders = await prisma.order.findMany({
    where: { customerId: { in: trafficCustomers } },
    select: {
      id: true,
      statusHistory: { select: { id: true } },
      sellerOrders: {
        select: {
          items: {
            select: {
              quantity: true,
              inventoryReservation: { select: { status: true } },
            },
          },
        },
      },
    },
  });
  const orderIds = new Set(orders.map((order) => order.id));
  const observed = new Set(acknowledged.values());

  measurements.integrity = {
    checkoutKeys: new Set(checkouts.map((record) => record.key)).size,
    ordersInDatabase: orders.length,
    ordersAcknowledged: observed.size,
  };

  // Nothing duplicated, nothing lost: one order per acknowledged key.
  assert.deepEqual([...orderIds].sort(), [...observed].sort());
  assert.ok(orders.every((order) => order.statusHistory.length === 1));

  const items = orders.flatMap((order) =>
    order.sellerOrders.flatMap((sellerOrder) => sellerOrder.items),
  );

  assert.ok(
    items.every((item) => item.inventoryReservation?.status === "ACTIVE"),
  );

  const reserved = items.reduce((total, item) => total + item.quantity, 0);
  const heldOrders = await prisma.order.findMany({
    where: { customerId: customers[3].profile },
    select: {
      sellerOrders: { select: { items: { select: { quantity: true } } } },
    },
  });
  const heldQuantity = heldOrders
    .flatMap((order) =>
      order.sellerOrders.flatMap((sellerOrder) => sellerOrder.items),
    )
    .reduce((total, item) => total + item.quantity, 0);
  const inventory = await prisma.inventory.findUnique({
    where: { productId: id.product },
  });

  assert.equal(inventory.reservedQuantity, reserved + heldQuantity);
  assert.equal(
    await prisma.inventoryReservation.count({
      where: { inventoryId: inventory.id },
    }),
    items.length + heldOrders.length,
  );
});
