const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  drainServer,
  shutdownTimeoutMs,
} = require("../dist/server.js");
const { readiness } = require("../dist/observability/health.js");
const { ValidationError } = require("../dist/utils/customErrors.js");
const {
  MAX_DURATION_S,
  MAX_RATE,
  operationCycle,
  shouldRepeatCheckout,
  summarize,
  trafficConfig,
} = require("../scripts/controlled-traffic.js");

const UUID_A = "78300000-0000-0000-0000-000000000001";
const UUID_B = "78300000-0000-0000-0000-000000000002";
const customer = {
  token: "x".repeat(40),
  addressId: UUID_A,
  productId: UUID_B,
};

function fakeResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

/** A real HTTP server whose handler waits for `hold` before answering. */
async function serverWith(hold) {
  const server = http.createServer(async (_req, res) => {
    await hold();
    res.end("done");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

// --- SHUTDOWN_TIMEOUT_MS ------------------------------------------------------

test("SHUTDOWN_TIMEOUT_MS defaults to 15 s and is validated", () => {
  assert.equal(DEFAULT_SHUTDOWN_TIMEOUT_MS, 15_000);
  assert.equal(shutdownTimeoutMs({}), 15_000);
  assert.equal(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: "1000" }), 1_000);
  assert.equal(shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: "120000" }), 120_000);

  for (const raw of ["999", "120001", "-1", "1.5", "15s", "abc"]) {
    assert.throws(
      () => shutdownTimeoutMs({ SHUTDOWN_TIMEOUT_MS: raw }),
      ValidationError,
      raw,
    );
  }
});

// --- Readiness while draining ---------------------------------------------------

test("readiness answers 503 at once while the instance is draining", async () => {
  let draining = false;
  let probes = 0;
  const handler = readiness(
    async () => {
      probes += 1;
    },
    1500,
    0,
    () => draining,
  );

  const ready = fakeResponse();

  await handler({}, ready);
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.body, { status: "ready" });

  draining = true;

  const stopping = fakeResponse();

  await handler({}, stopping);
  assert.equal(stopping.statusCode, 503);
  assert.deepEqual(stopping.body, { status: "draining" });
  assert.equal(stopping.headers["Cache-Control"], "no-store");
  // The database is not probed for an instance that is leaving.
  assert.equal(probes, 1);
});

// --- Draining the HTTP server ---------------------------------------------------

test("draining lets an in-flight request finish and refuses new connections", async () => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const { server, url } = await serverWith(() => held);
  const inFlight = fetch(url).then((response) => response.text());

  await new Promise((resolve) => setTimeout(resolve, 100));

  const drained = drainServer(server, 5_000);

  await assert.rejects(fetch(url), /fetch failed/);

  release();
  assert.equal(await inFlight, "done");
  assert.equal(await drained, true);
});

test("draining gives up at the deadline when a request never ends", async () => {
  const { server, url } = await serverWith(() => new Promise(() => {}));
  const stuck = fetch(url).catch(() => "aborted");

  await new Promise((resolve) => setTimeout(resolve, 100));

  const started = Date.now();
  const drained = await drainServer(server, 1_000);
  const elapsed = Date.now() - started;

  assert.equal(drained, false);
  assert.ok(elapsed >= 950 && elapsed < 2_000, `${elapsed} ms`);

  server.closeAllConnections();
  assert.equal(await stuck, "aborted");
});

// --- Controlled traffic generator -------------------------------------------------

test("the traffic generator accepts only local, bounded traffic", () => {
  const config = trafficConfig({
    baseUrl: "http://127.0.0.1:8060",
    customers: [customer],
  });

  assert.equal(config.baseUrl, "http://127.0.0.1:8060");
  assert.equal(config.rate, 10);
  assert.equal(config.durationS, 30);
  assert.deepEqual(config.mix, { catalog: 2, cart: 2, checkout: 1 });
  assert.equal(config.productId, UUID_B);
  assert.equal(MAX_RATE, 20);
  assert.equal(MAX_DURATION_S, 60);

  const base = { baseUrl: "http://127.0.0.1:8060", customers: [customer] };
  const invalid = [
    { ...base, rate: 21 },
    { ...base, rate: 0 },
    { ...base, durationS: 61 },
    { ...base, durationS: 2.5 },
    { ...base, baseUrl: "http://127.0.0.1:8000" },
    { ...base, baseUrl: "https://127.0.0.1:8060" },
    { ...base, baseUrl: "http://example.com:8060" },
    { ...base, baseUrl: "http://127.0.0.1:8060/api" },
    { ...base, mix: { catalog: 0, cart: 0, checkout: 0 } },
    { ...base, mix: { refund: 1 } },
    { ...base, mix: { catalog: 11 } },
    { baseUrl: "http://127.0.0.1:8060", mix: { checkout: 1 } },
    { ...base, customers: [{ ...customer, addressId: "not-a-uuid" }] },
    { ...base, customers: [{ ...customer, token: "short" }] },
    { ...base, checkoutRetries: 6 },
    { ...base, retryDelayMs: 50 },
  ];

  for (const options of invalid) {
    assert.throws(() => trafficConfig(options), Error, JSON.stringify(options));
  }

  // Catalog-only traffic needs a product but no customers.
  assert.equal(
    trafficConfig({
      baseUrl: "http://localhost:8061",
      mix: { catalog: 1 },
      productId: UUID_A,
    }).productId,
    UUID_A,
  );
});

test("the operation cycle follows the weights and only 502 or lost connections repeat", () => {
  assert.deepEqual(operationCycle({ catalog: 2, cart: 0, checkout: 1 }), [
    "catalog",
    "catalog",
    "checkout",
  ]);
  assert.equal(shouldRepeatCheckout({ status: 502 }), true);
  assert.equal(shouldRepeatCheckout({ status: null }), true);

  for (const status of [200, 201, 409, 429, 500, 503]) {
    assert.equal(shouldRepeatCheckout({ status }), false, String(status));
  }
});

test("the summary counts repeated keys and flags a key with two orders", () => {
  const summary = summarize([
    { operation: "catalog", status: 200, instance: "api-1" },
    { operation: "checkout", key: "k1", status: 502, instance: null },
    {
      operation: "checkout",
      key: "k1",
      status: 201,
      instance: "api-2",
      orderId: "o1",
    },
    { operation: "checkout", key: "k2", status: null, error: "connection" },
    {
      operation: "checkout",
      key: "k2",
      status: 200,
      instance: "api-1",
      orderId: "o2",
    },
    {
      operation: "checkout",
      key: "k3",
      status: 201,
      instance: "api-1",
      orderId: "o3",
    },
    {
      operation: "checkout",
      key: "k3",
      status: 201,
      instance: "api-3",
      orderId: "o4",
    },
  ]);

  assert.equal(summary.requests, 7);
  assert.equal(summary.serverErrors, 1);
  assert.equal(summary.connectionErrors, 1);
  assert.equal(summary.checkoutKeys, 3);
  assert.equal(summary.repeatedKeys, 3);
  assert.equal(summary.keysWithOrder, 2);
  assert.equal(summary.keysWithSeveralOrders, 1);
  assert.deepEqual(summary.byInstance, { "api-1": 3, "api-2": 1, "api-3": 1 });
  assert.equal(summary.byStatus["checkout connection"], 1);
});
