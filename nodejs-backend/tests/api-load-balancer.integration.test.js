// Step 10.2: three API instances behind the local nginx load balancer.
//
// Requires, already running: PostgreSQL dev (localhost:5433/marketplace_dev),
// the cache Redis (docker-compose.cache.yml, 127.0.0.1:6382) and nginx
// (docker-compose.api-lb.yml, 127.0.0.1:8060). The test starts and stops the
// instances itself, and briefly stops the cache Redis to check fail-open.
// No load: every request here is a single call or a handful in parallel.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, fork } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const Redis = require("ioredis");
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
    "test:api-load-balancer requires localhost:5433/marketplace_dev",
  );
}

const BACKEND = path.join(__dirname, "..");
const LB = "http://127.0.0.1:8060";
const PORTS = [8061, 8062, 8063];
const POOL_PORT = 8064;
const CACHE_REDIS_URL = "redis://127.0.0.1:6382/0";
const CACHE_CONTAINER = "marketplace-product-cache-redis-1";
const NGINX_CONTAINER = "marketplace-api-lb-nginx-1";
// One name per run: connections left by an earlier run are never counted.
const APPLICATION_NAME = `mkt-lb-test-${randomBytes(4).toString("hex")}`;
const CONNECTION_LIMIT = 4;
const LOGIN_MAX = 5;
const REGISTER_MAX = 3;
const WINDOW_MS = 60_000;
const JWT_SECRET = randomBytes(32).toString("hex");
const RATE_LIMIT_PREFIX = `test:rl:${randomBytes(4).toString("hex")}`;
const PASSWORD = "lb-test-password";
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "mkt-api-lb-"));

const prisma = new PrismaClient({ datasourceUrl: BASE_URL });

const id = {
  a: "78200000-0000-0000-0000-000000000001",
  ap: "78200000-0000-0000-0000-000000000002",
  aa: "78200000-0000-0000-0000-000000000003",
  b: "78200000-0000-0000-0000-000000000004",
  bp: "78200000-0000-0000-0000-000000000005",
  ba: "78200000-0000-0000-0000-000000000006",
  su: "78200000-0000-0000-0000-000000000007",
  s: "78200000-0000-0000-0000-000000000008",
  p1: "78200000-0000-0000-0000-000000000009",
  p2: "78200000-0000-0000-0000-000000000010",
  ca: "78200000-0000-0000-0000-000000000011",
  cb: "78200000-0000-0000-0000-000000000012",
};
const emailA = "step10-lb-a@local.invalid";
const userIds = [id.a, id.b, id.su];
const profileIds = [id.ap, id.bp];
const productIds = [id.p1, id.p2];

let supervisor;

// --- Fixtures -----------------------------------------------------------------

async function removeOrders() {
  await prisma.idempotencyKey.deleteMany({
    where: { userId: { in: userIds } },
  });

  const orders = await prisma.order.findMany({
    where: { customerId: { in: profileIds } },
    select: { id: true },
  });
  const orderIds = orders.map((order) => order.id);

  if (orderIds.length === 0) {
    return;
  }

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
  await removeOrders();
  await prisma.cartItem.deleteMany({
    where: { cart: { customerId: { in: profileIds } } },
  });
  await prisma.cart.deleteMany({ where: { customerId: { in: profileIds } } });
  await prisma.inventoryMovement.deleteMany({
    where: { inventory: { productId: { in: productIds } } },
  });
  await prisma.inventoryReservation.deleteMany({
    where: { inventory: { productId: { in: productIds } } },
  });
  await prisma.inventory.deleteMany({
    where: { productId: { in: productIds } },
  });
  await prisma.customerAddress.deleteMany({
    where: { customerId: { in: profileIds } },
  });
  await prisma.product.deleteMany({ where: { id: { in: productIds } } });
  await prisma.seller.deleteMany({ where: { id: id.s } });
  await prisma.customerProfile.deleteMany({
    where: { id: { in: profileIds } },
  });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
}

async function setup() {
  await cleanup();

  const password = await bcrypt.hash(PASSWORD, 10);

  await prisma.user.createMany({
    data: [
      {
        id: id.a,
        name: "LB Customer A",
        email: emailA,
        normalizedEmail: emailA,
        password,
        role: UserRole.CUSTOMER,
      },
      {
        id: id.b,
        name: "LB Customer B",
        email: "step10-lb-b@local.invalid",
        normalizedEmail: "step10-lb-b@local.invalid",
        password,
        role: UserRole.CUSTOMER,
      },
      {
        id: id.su,
        name: "LB Seller",
        email: "step10-lb-s@local.invalid",
        normalizedEmail: "step10-lb-s@local.invalid",
        password,
        role: UserRole.SELLER,
      },
    ],
  });
  await prisma.customerProfile.createMany({
    data: [
      { id: id.ap, userId: id.a },
      { id: id.bp, userId: id.b },
    ],
  });
  await prisma.customerAddress.createMany({
    data: [id.aa, id.ba].map((addressId, index) => ({
      id: addressId,
      customerId: profileIds[index],
      recipientName: "LB Recipient",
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
    data: { id: id.s, userId: id.su, storeName: "LB Seller Store" },
  });
  await prisma.product.createMany({
    data: [
      {
        id: id.p1,
        sellerId: id.s,
        name: "LB Product",
        reference: "LB-ONE",
        priceInCents: 1000,
        currency: Currency.BRL,
        category: ProductCategory.OFFICE,
      },
      {
        id: id.p2,
        sellerId: id.s,
        name: "LB Last Unit",
        reference: "LB-LAST",
        priceInCents: 500,
        currency: Currency.BRL,
        category: ProductCategory.BOOKS,
      },
    ],
  });
  await prisma.inventory.createMany({
    data: [
      { productId: id.p1, onHandQuantity: 10, reservedQuantity: 0 },
      { productId: id.p2, onHandQuantity: 1, reservedQuantity: 0 },
    ],
  });
}

/** Empties orders and carts, then gives each listed customer a cart with one item. */
async function freshCarts(entries) {
  await removeOrders();
  await prisma.cartItem.deleteMany({
    where: { cart: { customerId: { in: profileIds } } },
  });
  await prisma.cart.deleteMany({ where: { customerId: { in: profileIds } } });
  await prisma.inventoryMovement.deleteMany({
    where: { inventory: { productId: { in: productIds } } },
  });
  await prisma.inventoryReservation.deleteMany({
    where: { inventory: { productId: { in: productIds } } },
  });
  await prisma.inventory.update({
    where: { productId: id.p1 },
    data: { onHandQuantity: 10, reservedQuantity: 0 },
  });
  await prisma.inventory.update({
    where: { productId: id.p2 },
    data: { onHandQuantity: 1, reservedQuantity: 0 },
  });

  for (const { profileId, cartId, productId } of entries) {
    await prisma.cart.create({
      data: { id: cartId, customerId: profileId, status: "ACTIVE" },
    });
    await prisma.cartItem.create({ data: { cartId, productId, quantity: 1 } });
  }
}

// --- Processes and helpers ------------------------------------------------------

function instanceEnvironment(extra = {}) {
  const url = new URL(BASE_URL);

  url.searchParams.set("application_name", APPLICATION_NAME);

  const env = {
    ...process.env,
    DATABASE_URL: url.toString(),
    DATABASE_CONNECTION_LIMIT: String(CONNECTION_LIMIT),
    JWT_SECRET,
    NODE_ENV: "development",
    LOG_LEVEL: "info",
    METRICS_ENABLED: "true",
    TRUST_PROXY_HOPS: "1",
    RATE_LIMIT_ENABLED: "true",
    CACHE_REDIS_URL,
    RATE_LIMIT_KEY_PREFIX: RATE_LIMIT_PREFIX,
    RATE_LIMIT_WINDOW_MS: String(WINDOW_MS),
    RATE_LIMIT_LOGIN_MAX: String(LOGIN_MAX),
    RATE_LIMIT_REGISTER_MAX: String(REGISTER_MAX),
    ...extra,
  };

  delete env.DELIVERY_REDIS_URL;
  delete env.PRODUCT_DETAIL_CACHE_ENABLED;

  return env;
}

/** Waits for the IPC "ready" message, or fails if the process exits first. */
function waitReady(child, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} not ready in time`)),
      30_000,
    );

    child.on("message", (message) => {
      if (message?.type === "ready") {
        clearTimeout(timer);
        resolve(message);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited with code ${code}`));
    });
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) {
    return;
  }

  const exited = new Promise((resolve) => child.once("exit", resolve));

  child.send({ type: "stop" });
  await exited;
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

async function cachePing() {
  const client = new Redis(CACHE_REDIS_URL, {
    lazyConnect: true,
    connectTimeout: 1000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });

  try {
    await client.connect();
    return (await client.ping()) === "PONG";
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
}

async function removeRateLimitKeys() {
  const client = new Redis(CACHE_REDIS_URL, { maxRetriesPerRequest: 1 });
  let cursor = "0";

  do {
    const [next, keys] = await client.scan(
      cursor,
      "MATCH",
      `${RATE_LIMIT_PREFIX}:*`,
      "COUNT",
      100,
    );

    cursor = next;

    if (keys.length > 0) {
      await client.del(...keys);
    }
  } while (cursor !== "0");

  client.disconnect();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function bearer(userId) {
  return {
    Authorization: `Bearer ${jwt.sign({ sub: userId }, JWT_SECRET, { expiresIn: "10m" })}`,
  };
}

function login(base, password, headers = {}) {
  return fetch(`${base}/users/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ email: emailA, password }),
  });
}

function checkout(port, userId, addressId, key) {
  return fetch(`http://127.0.0.1:${port}/checkout`, {
    method: "POST",
    headers: {
      ...bearer(userId),
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    },
    body: JSON.stringify({ addressId }),
  });
}

/** Sum of one rate limit counter scraped directly from an instance. */
async function rateLimitCount(port, route, outcome) {
  const body = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
  const line = body
    .split("\n")
    .find((entry) =>
      entry.startsWith(
        `marketplace_rate_limit_requests_total{route="${route}",outcome="${outcome}"}`,
      ),
    );

  return line ? Number(line.split(" ").pop()) : 0;
}

function instanceLogLines() {
  return fs
    .readdirSync(logDir)
    .filter((name) => name.endsWith(".log"))
    .flatMap((name) =>
      fs.readFileSync(path.join(logDir, name), "utf8").split("\n"),
    )
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line));
}

/** Waits until the fixed window has at least `marginMs` left, so a test never straddles two. */
async function avoidWindowEdge(marginMs = 15_000) {
  const left = WINDOW_MS - (Date.now() % WINDOW_MS);

  if (left < marginMs) {
    await sleep(left + 50);
  }
}

/**
 * nginx may still hold keepalive connections or failure marks from instances
 * of an earlier run (fail_timeout 10 s). Waits until every instance answers
 * through it several times in a row.
 */
async function waitForBalancer() {
  let streak = 0;
  const seen = new Set();

  for (
    let attempt = 0;
    attempt < 80 && (streak < 9 || seen.size < 3);
    attempt += 1
  ) {
    const response = await fetch(`${LB}/health/live`);

    if (response.status === 200) {
      streak += 1;
      seen.add(response.headers.get("x-instance-id"));
    } else {
      streak = 0;
      seen.clear();
      await sleep(500);
    }
  }

  assert.ok(
    streak >= 9 && seen.size === 3,
    `nginx did not settle: streak ${streak}, instances ${[...seen].join(",")}`,
  );
}

async function connectionsOfThisRun() {
  const [row] = await prisma.$queryRaw`
    SELECT count(*)::int AS connections
    FROM pg_stat_activity
    WHERE application_name = ${APPLICATION_NAME}
  `;

  return row.connections;
}

// --- Lifecycle ------------------------------------------------------------------

test.before(async () => {
  assert.ok(await reachable(8060), "start docker-compose.api-lb.yml first");
  assert.ok(await cachePing(), "start docker-compose.cache.yml first");

  for (const port of [...PORTS, POOL_PORT]) {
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
      env: instanceEnvironment(),
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    },
  );

  const ready = await waitReady(supervisor, "api-instances");

  assert.deepEqual(
    ready.instances.map((instance) => instance.port),
    PORTS,
  );
  await waitForBalancer();
});

test.after(async () => {
  await stopChild(supervisor);

  if (await cachePing()) {
    await removeRateLimitKeys();
  }

  await cleanup();
  assert.equal(await prisma.user.count({ where: { id: { in: userIds } } }), 0);
  assert.equal(
    await prisma.product.count({ where: { id: { in: productIds } } }),
    0,
  );
  await prisma.$disconnect();
  fs.rmSync(logDir, { recursive: true, force: true });
});

// --- Scenarios ------------------------------------------------------------------

test("nginx spreads requests across the three instances", async () => {
  const seen = new Map();

  for (let index = 0; index < 12; index += 1) {
    const response = await fetch(`${LB}/health/live`);
    const instance = response.headers.get("x-instance-id");

    assert.equal(response.status, 200);
    seen.set(instance, (seen.get(instance) ?? 0) + 1);
  }

  assert.deepEqual([...seen.keys()].sort(), ["api-1", "api-2", "api-3"]);

  // Metrics are scraped per instance, never through the balancer.
  assert.equal((await fetch(`${LB}/metrics`)).status, 404);
});

test("the API logs the client address nginx saw, never a forged one", async () => {
  const requestId = randomUUID();
  const response = await fetch(`${LB}/health/live`, {
    headers: { "X-Request-ID": requestId, "X-Forwarded-For": "203.0.113.9" },
  });

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-request-id"), requestId);

  let entry;

  for (let attempt = 0; attempt < 20 && !entry; attempt += 1) {
    await sleep(100);
    entry = instanceLogLines().find(
      (line) =>
        line.event === "http.completed" && line.context.requestId === requestId,
    );
  }

  assert.ok(entry, "request not found in the instance logs");

  const access = execFileSync(
    "docker",
    ["logs", "--since", "2m", NGINX_CONTAINER],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  )
    .split("\n")
    .find((line) => line.includes(`request_id=${requestId}`));

  assert.ok(access, "request not found in the nginx access log");

  const nginxClient = access.split(" ")[0];

  assert.equal(entry.context.clientIp, nginxClient);
  assert.notEqual(entry.context.clientIp, "203.0.113.9");
});

test("a login on one instance authenticates on the others; logout clears the cookie", async () => {
  const response = await login(LB, PASSWORD);

  assert.equal(response.status, 200);

  const loginInstance = response.headers.get("x-instance-id");
  const token = /token=([^;]+)/.exec(response.headers.get("set-cookie"))?.[1];

  assert.ok(token);

  const cookie = { Cookie: `token=${token}` };
  const served = new Set();

  for (let index = 0; index < 6; index += 1) {
    const cart = await fetch(`${LB}/cart`, { headers: cookie });

    assert.equal(cart.status, 200);
    served.add(cart.headers.get("x-instance-id"));
  }

  assert.ok([...served].some((instance) => instance !== loginInstance));

  for (const port of PORTS) {
    const direct = await fetch(`http://127.0.0.1:${port}/cart`, {
      headers: cookie,
    });

    assert.equal(direct.status, 200, `instance on ${port}`);
  }

  const logout = await fetch(`${LB}/users/logout`, {
    method: "POST",
    headers: cookie,
  });

  assert.equal(logout.status, 200);
  assert.match(
    logout.headers.get("set-cookie"),
    /token=;.*Expires=Thu, 01 Jan 1970/,
  );
  assert.equal((await fetch(`${LB}/cart`)).status, 401);
});

test("one Idempotency-Key sent to three instances at once creates one order", async () => {
  await freshCarts([{ profileId: id.ap, cartId: id.ca, productId: id.p1 }]);

  const key = `lb-same-key-${randomUUID()}`;
  const responses = await Promise.all(
    PORTS.map((port) => checkout(port, id.a, id.aa, key)),
  );
  const statuses = responses.map((response) => response.status);

  assert.equal(
    statuses.filter((status) => status === 201).length,
    1,
    statuses.join(),
  );
  assert.ok(
    statuses.every((status) => [200, 201, 409].includes(status)),
    statuses.join(),
  );
  assert.equal(await prisma.order.count({ where: { customerId: id.ap } }), 1);

  // After the race, a replay on any instance returns the same order.
  const replay = await checkout(PORTS[2], id.a, id.aa, key);

  assert.equal(replay.status, 200);
  assert.equal(replay.headers.get("idempotency-replayed"), "true");
});

test("two instances competing for the last unit do not oversell", async () => {
  await freshCarts([
    { profileId: id.ap, cartId: id.ca, productId: id.p2 },
    { profileId: id.bp, cartId: id.cb, productId: id.p2 },
  ]);

  const responses = await Promise.all([
    checkout(PORTS[0], id.a, id.aa, `lb-last-a-${randomUUID()}`),
    checkout(PORTS[1], id.b, id.ba, `lb-last-b-${randomUUID()}`),
  ]);
  const statuses = responses.map((response) => response.status).sort();

  assert.deepEqual(statuses, [201, 409]);

  const inventory = await prisma.inventory.findUnique({
    where: { productId: id.p2 },
  });

  assert.equal(inventory.onHandQuantity, 1);
  assert.equal(inventory.reservedQuantity, 1);
  assert.equal(
    await prisma.inventoryReservation.count({
      where: { inventoryId: inventory.id },
    }),
    1,
  );
});

test("database connections stay within the per-instance budget", async () => {
  await waitForBalancer();

  const headers = bearer(id.a);
  const samples = [];
  const burst = Promise.all(
    Array.from({ length: 24 }, () =>
      fetch(`${LB}/cart`, { headers }).then(
        (response) => response.status,
        () => "connection",
      ),
    ),
  );

  for (let sample = 0; sample < 5; sample += 1) {
    samples.push(await connectionsOfThisRun());
    await sleep(40);
  }

  const statuses = await burst;

  samples.push(await connectionsOfThisRun());

  const peak = Math.max(...samples);
  const detail = `peak ${peak} (samples ${samples.join(",")}), statuses ${statuses.join(",")}`;

  assert.ok(
    statuses.every((status) => status === 200),
    detail,
  );
  assert.ok(peak >= 1, detail);
  assert.ok(peak <= PORTS.length * CONNECTION_LIMIT, detail);

  const configured = instanceLogLines().filter(
    (line) => line.event === "database.pool.configured",
  );

  assert.equal(configured.length, PORTS.length);
  assert.ok(
    configured.every(
      (line) => line.context.connectionLimit === CONNECTION_LIMIT,
    ),
  );
});

test("the login limit is one counter shared by every instance", async () => {
  await avoidWindowEdge();

  // Straight to the instances: with TRUST_PROXY_HOPS=1 they take the address
  // from X-Forwarded-For, so this identity is new and the same on all three.
  const client = {
    "X-Forwarded-For": `198.51.100.${10 + Math.floor(Math.random() * 200)}`,
  };
  const statuses = [];
  let blocked;

  for (let index = 0; index < LOGIN_MAX + 2; index += 1) {
    const port = PORTS[index % PORTS.length];
    const response = await login(
      `http://127.0.0.1:${port}`,
      "wrong-password",
      client,
    );

    statuses.push(response.status);
    blocked = response.status === 429 ? response : blocked;
  }

  assert.deepEqual(statuses, [...Array(LOGIN_MAX).fill(401), 429, 429]);

  const retryAfter = Number(blocked.headers.get("retry-after"));

  assert.ok(
    retryAfter >= 1 && retryAfter <= WINDOW_MS / 1000,
    String(retryAfter),
  );
  assert.deepEqual(await blocked.json(), { error: "Too many requests" });

  // Through nginx every request counts against the address nginx saw.
  const viaBalancer = [];

  for (let index = 0; index < LOGIN_MAX + 1; index += 1) {
    viaBalancer.push((await login(LB, "wrong-password")).status);
  }

  assert.equal(viaBalancer.at(-1), 429, viaBalancer.join());
});

test("the registration limit is shared and apart from the login", async () => {
  await avoidWindowEdge();

  const client = {
    "X-Forwarded-For": `203.0.113.${10 + Math.floor(Math.random() * 200)}`,
  };
  const statuses = [];

  for (let index = 0; index < REGISTER_MAX + 1; index += 1) {
    const port = PORTS[index % PORTS.length];
    // An empty body is refused by the validation, so no account is created.
    const response = await fetch(`http://127.0.0.1:${port}/users/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...client },
      body: "{}",
    });

    statuses.push(response.status);
  }

  assert.deepEqual(statuses, [...Array(REGISTER_MAX).fill(400), 429]);

  const loginResponse = await login(
    `http://127.0.0.1:${PORTS[0]}`,
    "wrong-password",
    client,
  );

  assert.equal(loginResponse.status, 401);
});

test("rate limiting fails open while the cache Redis is down", async () => {
  await avoidWindowEdge();

  const client = { "X-Forwarded-For": "198.51.100.250" };

  for (let index = 0; index < LOGIN_MAX; index += 1) {
    await login(`http://127.0.0.1:${PORTS[0]}`, "wrong-password", client);
  }

  assert.equal(
    (await login(`http://127.0.0.1:${PORTS[1]}`, "wrong-password", client))
      .status,
    429,
  );

  const errorsBefore = await Promise.all(
    PORTS.map((port) => rateLimitCount(port, "login", "error")),
  );

  execFileSync("docker", ["stop", CACHE_CONTAINER], { stdio: "ignore" });

  try {
    for (const port of PORTS) {
      const response = await login(
        `http://127.0.0.1:${port}`,
        "wrong-password",
        client,
      );

      // Over the limit, but Redis cannot say so: the request passes.
      assert.equal(response.status, 401, `instance on ${port}`);
    }

    const errorsAfter = await Promise.all(
      PORTS.map((port) => rateLimitCount(port, "login", "error")),
    );

    errorsAfter.forEach((count, index) => {
      assert.ok(count > errorsBefore[index], `instance on ${PORTS[index]}`);
    });

    await sleep(200);
    assert.ok(
      instanceLogLines().some(
        (line) =>
          line.event === "rate_limit.store.failed" && line.level === "warn",
      ),
    );
  } finally {
    execFileSync("docker", ["start", CACHE_CONTAINER], { stdio: "ignore" });
  }

  // Once Redis is back the instances reconnect and count again.
  let counted = false;

  for (let attempt = 0; attempt < 60 && !counted; attempt += 1) {
    await sleep(500);

    const before = await rateLimitCount(PORTS[0], "login", "allowed");

    await login(`http://127.0.0.1:${PORTS[0]}`, "wrong-password", {
      "X-Forwarded-For": "198.51.100.251",
    });
    counted = (await rateLimitCount(PORTS[0], "login", "allowed")) > before;
  }

  assert.ok(counted, "rate limiting did not resume after Redis came back");
});

test("an exhausted pool answers 503 with Retry-After", async () => {
  await freshCarts([{ profileId: id.ap, cartId: id.ca, productId: id.p1 }]);

  const url = new URL(BASE_URL);

  url.searchParams.set("application_name", "mkt-lb-pool-test");

  const child = fork(
    path.join(BACKEND, "scripts", "api-instance-entry.js"),
    [],
    {
      cwd: BACKEND,
      env: instanceEnvironment({
        PORT: String(POOL_PORT),
        INSTANCE_ID: "api-pool",
        DATABASE_URL: url.toString(),
        DATABASE_CONNECTION_LIMIT: "1",
        DATABASE_POOL_TIMEOUT_S: "1",
        RATE_LIMIT_ENABLED: "false",
      }),
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );

  let release;
  let locked;
  const released = new Promise((resolve) => {
    release = resolve;
  });
  const lockTaken = new Promise((resolve) => {
    locked = resolve;
  });

  try {
    await waitReady(child, "pool instance");

    // Holds customer A's row, which checkout locks first, so the checkout
    // keeps the instance's only pooled connection while it waits.
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT "id" FROM "customer" WHERE "id" = ${id.ap} FOR UPDATE`;
        locked();
        await released;
      },
      { timeout: 20_000 },
    );

    await lockTaken;

    const pending = checkout(POOL_PORT, id.a, id.aa, `lb-pool-${randomUUID()}`);

    await sleep(300);

    const starved = await fetch(`http://127.0.0.1:${POOL_PORT}/cart`, {
      headers: bearer(id.b),
    });

    assert.equal(starved.status, 503);
    assert.equal(starved.headers.get("retry-after"), "2");
    assert.equal(starved.headers.get("x-instance-id"), "api-pool");
    assert.deepEqual(await starved.json(), {
      error: "Service temporarily unavailable",
    });

    // A public route answered by a controller error handler.
    const listing = await fetch(`http://127.0.0.1:${POOL_PORT}/products`);

    assert.equal(listing.status, 503);
    assert.equal(listing.headers.get("retry-after"), "2");

    release();
    await holder;
    assert.equal((await pending).status, 201);

    // With the pool free again the same call succeeds.
    const recovered = await fetch(`http://127.0.0.1:${POOL_PORT}/cart`, {
      headers: bearer(id.b),
    });

    assert.equal(recovered.status, 200);
  } finally {
    release();
    await stopChild(child);
  }
});
