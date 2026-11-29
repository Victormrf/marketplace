const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");

const {
  CACHE_COMMAND_TIMEOUT_MS,
  CACHE_MAX_RECONNECT_DELAY_MS,
  cacheReconnectDelayMs,
  createPassthroughProductDetailCache,
  createProductDetailCacheRuntime,
  createRedisProductDetailCache,
  cacheableProductId,
  parseProductShowcase,
  productDetailCacheConfig,
  productDetailCacheKey,
  productDetailTtlMs,
} = require("../dist/cache/productDetailCache");
const { createMetrics } = require("../dist/observability/metrics");
const { ProductService } = require("../dist/services/productService");
const { ReviewService } = require("../dist/services/reviewService");
const {
  customerRepository,
} = require("../dist/repositories/customerRepository");
const { ObjectNotFoundError } = require("../dist/utils/customErrors");
const { createLogger } = require("../dist/utils/logger");

const PRODUCT_ID = "3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b";
const SELLER_ID = "8a7b6c5d-4e3f-4a1b-9c8d-7e6f5a4b3c2d";
const PREFIX = "unit-test";
const KEY = productDetailCacheKey(PREFIX, PRODUCT_ID);
const STOCK_FIELDS = [
  "inventory",
  "onHandQuantity",
  "reservedQuantity",
  "availableQuantity",
  "isAvailable",
];

function productRecord(overrides = {}) {
  return {
    id: PRODUCT_ID,
    sellerId: SELLER_ID,
    name: "Cache Unit Product",
    reference: "CACHE-UNIT-1",
    description: "Unit test product",
    priceInCents: 12990,
    currency: "BRL",
    category: "ELECTRONICS",
    image: null,
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    seller: { storeName: "Cache Unit Store" },
    inventory: { onHandQuantity: 10, reservedQuantity: 3 },
    ...overrides,
  };
}

function fakeRepository(state = {}) {
  const calls = [];
  const data = {
    product: productRecord(),
    inventory: { onHandQuantity: 10, reservedQuantity: 3 },
    rating: 4.5,
    ...state,
  };
  return {
    calls,
    data,
    async findById(id) {
      calls.push("findById");
      // Snapshot at query time, like a database read that started before a write.
      const product = data.product;
      const inventory = data.inventory;
      const before = data.beforeFindById;
      if (before) {
        await before();
      }
      if (data.failFindById) {
        throw new Error("database unavailable");
      }
      if (!product || product.id !== id) {
        return null;
      }
      return { ...product, inventory };
    },
    async averageRatings(ids) {
      calls.push("averageRatings");
      return new Map(
        data.rating === null ? [] : ids.map((id) => [id, data.rating]),
      );
    },
    async findInventoryByProductId() {
      calls.push("findInventoryByProductId");
      return data.inventory;
    },
    async findForAuthorization(id) {
      calls.push("findForAuthorization");
      return { id, sellerId: SELLER_ID, isActive: true };
    },
    async findActiveSellerByUserId() {
      return { id: SELLER_ID };
    },
    async updateProduct(id, update) {
      calls.push("updateProduct");
      data.product = { ...data.product, ...update };
      return { id };
    },
    async deactivateProduct(id) {
      calls.push("deactivateProduct");
      return { id };
    },
  };
}

function fakeClient(options = {}) {
  const store = new Map();
  const calls = [];
  return {
    store,
    calls,
    async get(key) {
      calls.push(["get", key]);
      if (options.get) {
        return options.get(key);
      }
      return store.has(key) ? store.get(key) : null;
    },
    async set(key, value, mode, ttl) {
      calls.push(["set", key, value, mode, ttl]);
      if (options.set) {
        return options.set(key, value);
      }
      store.set(key, value);
      return "OK";
    },
    async del(key) {
      calls.push(["del", key]);
      if (options.del) {
        return options.del(key);
      }
      return store.delete(key) ? 1 : 0;
    },
  };
}

function recordingMetrics() {
  const events = [];
  return {
    events,
    cacheRequest: (cache, result) => events.push(["request", cache, result]),
    cacheOperation: (operation, outcome) =>
      events.push(["operation", operation, outcome]),
    cacheInvalidation: (reason, outcome) =>
      events.push(["invalidation", reason, outcome]),
    cacheSingleflightShared: (cache) => events.push(["shared", cache]),
    count(...expected) {
      return events.filter((event) =>
        expected.every((value, index) => event[index] === value),
      ).length;
    },
  };
}

function cacheWith(client, extra = {}) {
  const metrics = recordingMetrics();
  const lines = [];
  const cache = createRedisProductDetailCache({
    client,
    prefix: PREFIX,
    metrics,
    logger: createLogger({ sink: (line) => lines.push(line) }),
    ...extra,
  });
  return { cache, metrics, lines };
}

async function flushWrites() {
  // Cache writes after a miss are deliberately not awaited by the response.
  await delay(5);
}

test("configuration keeps the cache disabled unless the flag is exactly true", () => {
  assert.deepEqual(productDetailCacheConfig({}), { enabled: false });
  assert.deepEqual(
    productDetailCacheConfig({ PRODUCT_DETAIL_CACHE_ENABLED: "TRUE" }),
    { enabled: false },
  );
  assert.deepEqual(
    productDetailCacheConfig({
      PRODUCT_DETAIL_CACHE_ENABLED: "false",
      CACHE_REDIS_URL: "not a url",
    }),
    { enabled: false },
  );
});

test("configuration requires a valid Redis URL and prefix only when enabled", () => {
  assert.throws(
    () => productDetailCacheConfig({ PRODUCT_DETAIL_CACHE_ENABLED: "true" }),
    /CACHE_REDIS_URL is required/,
  );
  for (const env of [
    { CACHE_REDIS_URL: "http://127.0.0.1:6382" },
    { CACHE_REDIS_URL: "redis://127.0.0.1:6382/16" },
    { CACHE_REDIS_URL: "redis://127.0.0.1:6382", CACHE_KEY_PREFIX: "Bad Prefix" },
    { CACHE_REDIS_URL: "redis://127.0.0.1:6382", CACHE_KEY_PREFIX: "trailing:" },
  ]) {
    assert.throws(
      () =>
        productDetailCacheConfig({ PRODUCT_DETAIL_CACHE_ENABLED: "true", ...env }),
      /Invalid product detail cache configuration/,
    );
  }

  const config = productDetailCacheConfig({
    PRODUCT_DETAIL_CACHE_ENABLED: "true",
    CACHE_REDIS_URL: "redis://127.0.0.1:6382/2",
  });
  assert.equal(config.enabled, true);
  assert.equal(config.prefix, "mkt:cache");
  assert.equal(config.connection.port, 6382);
  assert.equal(config.connection.db, 2);
  assert.equal(config.connection.commandTimeout, CACHE_COMMAND_TIMEOUT_MS);
  assert.equal(config.connection.enableOfflineQueue, false);
  assert.equal(config.connection.maxRetriesPerRequest, 0);
  assert.equal(config.connection.retryStrategy, cacheReconnectDelayMs);
});

test("reconnection never gives up and backs off up to 30 seconds", () => {
  assert.equal(CACHE_MAX_RECONNECT_DELAY_MS, 30000);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 9].map(cacheReconnectDelayMs),
    [200, 400, 800, 1600, 3200, 6400, 12800, 25600, 30000],
  );
  for (const attempt of [10, 100, 10_000, Number.MAX_SAFE_INTEGER]) {
    assert.equal(cacheReconnectDelayMs(attempt), 30000);
  }
  let previous = 0;
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const wait = cacheReconnectDelayMs(attempt);
    assert.equal(typeof wait, "number");
    assert.ok(wait >= previous && wait <= 30000);
    previous = wait;
  }
});

test("flag off uses a passthrough cache that always loads from the database", async () => {
  const runtime = createProductDetailCacheRuntime({ enabled: false });
  const repository = fakeRepository();
  const service = new ProductService(repository, runtime.cache);

  await service.getProductReadById(PRODUCT_ID);
  await service.getProductReadById(PRODUCT_ID);
  await service.updateProduct(
    PRODUCT_ID,
    { id: "seller-user", role: "SELLER" },
    { name: "Renamed" },
  );
  await runtime.close();

  assert.deepEqual(repository.calls, [
    "findById",
    "averageRatings",
    "findById",
    "averageRatings",
    "findForAuthorization",
    "updateProduct",
    "findById",
    "averageRatings",
  ]);
});

test("miss stores only showcase fields with a jittered TTL, then hit reads stock live", async () => {
  const client = fakeClient();
  const { cache, metrics } = cacheWith(client);
  const repository = fakeRepository();
  const service = new ProductService(repository, cache);

  const first = await service.getProductReadById(PRODUCT_ID);
  await flushWrites();
  assert.deepEqual(repository.calls, ["findById", "averageRatings"]);

  const write = client.calls.find((call) => call[0] === "set");
  assert.equal(write[1], `unit-test:v1:product-detail:${PRODUCT_ID}`);
  assert.equal(write[3], "PX");
  assert.ok(write[4] >= 54000 && write[4] <= 66000);
  const stored = JSON.parse(write[2]);
  assert.deepEqual(Object.keys(stored).sort(), [
    "averageRating",
    "category",
    "currency",
    "description",
    "id",
    "image",
    "name",
    "priceInCents",
    "reference",
    "sellerId",
    "sellerName",
  ]);
  for (const field of STOCK_FIELDS) {
    assert.equal(field in stored, false, `${field} must not be cached`);
  }

  repository.data.inventory = { onHandQuantity: 2, reservedQuantity: 2 };
  const second = await service.getProductReadById(PRODUCT_ID);

  assert.deepEqual(repository.calls, [
    "findById",
    "averageRatings",
    "findInventoryByProductId",
  ]);
  assert.deepEqual(first.inventory, {
    onHandQuantity: 10,
    reservedQuantity: 3,
    availableQuantity: 7,
  });
  assert.deepEqual(second.inventory, {
    onHandQuantity: 2,
    reservedQuantity: 2,
    availableQuantity: 0,
  });
  assert.equal(second.isAvailable, false);
  assert.equal(second.name, first.name);
  assert.equal(metrics.count("request", "product_detail", "miss"), 1);
  assert.equal(metrics.count("request", "product_detail", "hit"), 1);
});

test("responses are identical with the flag on (miss and hit) and off", async () => {
  for (const state of [
    {},
    { rating: null },
    { inventory: null },
    {
      product: productRecord({
        reference: null,
        description: null,
        image: "x.png",
      }),
    },
  ]) {
    const plain = new ProductService(
      fakeRepository(state),
      createPassthroughProductDetailCache(),
    );
    const cached = new ProductService(
      fakeRepository(state),
      cacheWith(fakeClient()).cache,
    );

    const expected = await plain.getProductReadById(PRODUCT_ID);
    const miss = await cached.getProductReadById(PRODUCT_ID);
    await flushWrites();
    const hit = await cached.getProductReadById(PRODUCT_ID);

    assert.equal(JSON.stringify(miss), JSON.stringify(expected));
    assert.equal(JSON.stringify(hit), JSON.stringify(expected));
  }
});

test("only lowercase UUIDs become keys; anything else bypasses the cache", async () => {
  const client = fakeClient();
  const { cache, metrics } = cacheWith(client);
  let loads = 0;
  const load = async () => {
    loads += 1;
    return null;
  };

  for (const id of [
    "not-a-uuid",
    `${PRODUCT_ID}x`,
    PRODUCT_ID.toUpperCase(),
    ` ${PRODUCT_ID}`,
  ]) {
    assert.equal(await cache.getOrLoad(id, load), null);
  }
  assert.equal(loads, 4);
  assert.equal(client.calls.length, 0);
  assert.equal(metrics.count("request", "product_detail", "bypass"), 4);
  assert.equal(cacheableProductId(PRODUCT_ID), PRODUCT_ID);
  assert.equal(cacheableProductId(PRODUCT_ID.toUpperCase()), null);
});

test("an upper-case UUID gets the flag-off response even with the cache filled", async () => {
  const upper = PRODUCT_ID.toUpperCase();
  const plain = new ProductService(
    fakeRepository(),
    createPassthroughProductDetailCache(),
  );
  const client = fakeClient();
  const { cache, metrics } = cacheWith(client);
  const repository = fakeRepository();
  const cached = new ProductService(repository, cache);

  await cached.getProductReadById(PRODUCT_ID);
  await flushWrites();
  assert.equal(client.store.has(KEY), true);

  await assert.rejects(plain.getProductReadById(upper), ObjectNotFoundError);
  await assert.rejects(cached.getProductReadById(upper), ObjectNotFoundError);
  assert.equal(metrics.count("request", "product_detail", "bypass"), 1);
  assert.equal(repository.calls.filter((call) => call === "findById").length, 2);
});

test("404 is not cached and keeps going to the database", async () => {
  const client = fakeClient();
  const { cache } = cacheWith(client);
  const repository = fakeRepository({ product: null });
  const service = new ProductService(repository, cache);

  await assert.rejects(service.getProductReadById(PRODUCT_ID), ObjectNotFoundError);
  await flushWrites();
  await assert.rejects(service.getProductReadById(PRODUCT_ID), ObjectNotFoundError);

  assert.equal(client.calls.filter((call) => call[0] === "set").length, 0);
  assert.equal(repository.calls.filter((call) => call === "findById").length, 2);
});

test("Redis errors fail open to PostgreSQL without caching or 5xx", async () => {
  const client = fakeClient({
    get: async () => {
      throw new Error("Connection is closed.");
    },
  });
  const { cache, metrics, lines } = cacheWith(client);
  const repository = fakeRepository();
  const service = new ProductService(repository, cache);

  const result = await service.getProductReadById(PRODUCT_ID);
  await flushWrites();

  assert.equal(result.id, PRODUCT_ID);
  assert.deepEqual(repository.calls, ["findById", "averageRatings"]);
  assert.equal(client.calls.filter((call) => call[0] === "set").length, 0);
  assert.equal(metrics.count("request", "product_detail", "error"), 1);
  assert.equal(metrics.count("operation", "get", "error"), 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /cache\.operation\.failed/);
  assert.match(lines[0], /CACHE_UNAVAILABLE/);
  assert.doesNotMatch(lines[0], new RegExp(PRODUCT_ID));
});

test("a failed cache write does not change the response", async () => {
  const client = fakeClient({
    set: async () => {
      throw new Error("OOM command not allowed");
    },
  });
  const { cache, metrics } = cacheWith(client);
  const service = new ProductService(fakeRepository(), cache);

  const result = await service.getProductReadById(PRODUCT_ID);
  await flushWrites();

  assert.equal(result.id, PRODUCT_ID);
  assert.equal(metrics.count("operation", "set", "error"), 1);
});

test("Redis timeouts fail open within the command timeout", async () => {
  const client = fakeClient({
    get: () => new Promise(() => {}),
  });
  const { cache, metrics, lines } = cacheWith(client, { timeoutMs: 20 });
  const service = new ProductService(fakeRepository(), cache);

  const started = Date.now();
  const result = await service.getProductReadById(PRODUCT_ID);

  assert.equal(result.id, PRODUCT_ID);
  assert.ok(Date.now() - started < 1000);
  assert.equal(metrics.count("request", "product_detail", "error"), 1);
  assert.equal(metrics.count("operation", "get", "timeout"), 1);
  assert.match(lines[0], /CACHE_TIMEOUT/);
});

test("invalid cached values are ignored and reloaded", async () => {
  const client = fakeClient();
  client.store.set(KEY, JSON.stringify({ id: PRODUCT_ID, inventory: {} }));
  const { cache, metrics } = cacheWith(client);
  const repository = fakeRepository();
  const service = new ProductService(repository, cache);

  const result = await service.getProductReadById(PRODUCT_ID);

  assert.equal(result.name, "Cache Unit Product");
  assert.deepEqual(repository.calls, ["findById", "averageRatings"]);
  assert.equal(metrics.count("request", "product_detail", "miss"), 1);
  assert.equal(parseProductShowcase("{"), null);
  assert.equal(parseProductShowcase("[]"), null);
});

test("single-flight shares one database load and frees the entry after failure", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const client = fakeClient();
  const { cache, metrics } = cacheWith(client);
  const repository = fakeRepository({ beforeFindById: () => gate });
  const service = new ProductService(repository, cache);

  const pending = Array.from({ length: 5 }, () =>
    service.getProductReadById(PRODUCT_ID),
  );
  await delay(5);
  release();
  const results = await Promise.all(pending);

  assert.equal(repository.calls.filter((call) => call === "findById").length, 1);
  assert.equal(
    repository.calls.filter((call) => call === "findInventoryByProductId").length,
    4,
  );
  assert.equal(metrics.count("shared", "product_detail"), 4);
  for (const result of results) {
    assert.equal(JSON.stringify(result), JSON.stringify(results[0]));
  }

  const failing = fakeRepository({ failFindById: true });
  const failingService = new ProductService(failing, cacheWith(fakeClient()).cache);
  const failures = await Promise.allSettled(
    Array.from({ length: 3 }, () => failingService.getProductReadById(PRODUCT_ID)),
  );
  assert.ok(failures.every((outcome) => outcome.status === "rejected"));
  assert.equal(failing.calls.filter((call) => call === "findById").length, 1);

  failing.data.failFindById = false;
  const recovered = await failingService.getProductReadById(PRODUCT_ID);
  assert.equal(recovered.id, PRODUCT_ID);
  assert.equal(failing.calls.filter((call) => call === "findById").length, 2);
});

test("invalidation during a pending load forces a new load and drops the old write", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const client = fakeClient();
  const { cache } = cacheWith(client);
  const repository = fakeRepository({ beforeFindById: () => gate });
  const service = new ProductService(repository, cache);

  const stale = service.getProductReadById(PRODUCT_ID);
  await delay(5);
  repository.data.beforeFindById = null;
  repository.data.product = productRecord({ name: "Fresh Name" });
  await cache.invalidate(PRODUCT_ID, "product");

  const fresh = await service.getProductReadById(PRODUCT_ID);
  await flushWrites();
  release();
  const staleResult = await stale;
  await flushWrites();

  assert.equal(repository.calls.filter((call) => call === "findById").length, 2);
  assert.equal(fresh.name, "Fresh Name");
  assert.equal(staleResult.name, "Cache Unit Product");
  const writes = client.calls.filter((call) => call[0] === "set");
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0][2]).name, "Fresh Name");
  assert.equal(JSON.parse(client.store.get(KEY)).name, "Fresh Name");

  const hit = await service.getProductReadById(PRODUCT_ID);
  assert.equal(hit.name, "Fresh Name");
  assert.equal(repository.calls.filter((call) => call === "findById").length, 2);
});

test("product writes invalidate after the repository write returns", async () => {
  const order = [];
  const client = fakeClient({
    del: async () => {
      order.push("del");
      return 1;
    },
  });
  const { cache, metrics } = cacheWith(client);
  const repository = fakeRepository();
  const originalUpdate = repository.updateProduct;
  repository.updateProduct = async (...args) => {
    const result = await originalUpdate(...args);
    order.push("updateProduct");
    return result;
  };
  repository.deactivateProduct = async (id) => {
    order.push("deactivateProduct");
    return { id };
  };
  const service = new ProductService(repository, cache);
  const actor = { id: "seller-user", role: "SELLER" };

  const updated = await service.updateProduct(PRODUCT_ID, actor, {
    name: "Renamed",
  });
  await service.deactivateProduct(PRODUCT_ID, actor);

  assert.equal(updated.name, "Renamed");
  assert.deepEqual(order, ["updateProduct", "del", "deactivateProduct", "del"]);
  assert.equal(metrics.count("invalidation", "product", "success"), 2);
});

test("invalidation failures never change the write result", async () => {
  const client = fakeClient({
    del: async () => {
      throw new Error("Connection is closed.");
    },
  });
  const { cache, metrics, lines } = cacheWith(client);
  const service = new ProductService(fakeRepository(), cache);

  const updated = await service.updateProduct(
    PRODUCT_ID,
    { id: "seller-user", role: "SELLER" },
    { name: "Renamed anyway" },
  );
  await assert.doesNotReject(cache.invalidate(PRODUCT_ID, "review"));

  assert.equal(updated.name, "Renamed anyway");
  assert.equal(metrics.count("invalidation", "product", "error"), 1);
  assert.equal(metrics.count("invalidation", "review", "error"), 1);
  assert.ok(lines.some((line) => /cache\.invalidation\.failed/.test(line)));
  assert.ok(lines.every((line) => !line.includes(PRODUCT_ID)));
});

test("only product reviews invalidate, after create or update returns", async (t) => {
  const originalFindByUserId = customerRepository.findByUserId;
  customerRepository.findByUserId = async () => ({ id: "customer-record" });
  t.after(() => {
    customerRepository.findByUserId = originalFindByUserId;
  });

  const order = [];
  const client = fakeClient({
    del: async (key) => {
      order.push(["del", key]);
      return 1;
    },
  });
  const { cache, metrics } = cacheWith(client);
  const now = new Date("2026-11-29T00:00:00.000Z");
  const review = (data) => ({
    id: "review-id",
    userId: "customer-user",
    productId: null,
    sellerId: null,
    rating: 5,
    comment: null,
    createdAt: now,
    updatedAt: now,
    ...data,
  });
  const repository = {
    productExists: async () => true,
    sellerExists: async () => true,
    hasDeliveredProductPurchase: async () => true,
    hasDeliveredSellerPurchase: async () => true,
    async create(data) {
      order.push(["create", data.productId ?? data.sellerId]);
      return review(data);
    },
    async findById() {
      return review({ productId: PRODUCT_ID });
    },
    async update(id, userId, data) {
      order.push(["update"]);
      return review({ productId: PRODUCT_ID, ...data });
    },
  };
  const service = new ReviewService(repository, cache);
  const user = { id: "customer-user", role: "CUSTOMER" };

  await service.createProductReview(user, PRODUCT_ID, { rating: 5 });
  await service.createSellerReview(user, SELLER_ID, { rating: 4 });
  await service.update(user, "review-id", { rating: 2 });

  assert.deepEqual(order, [
    ["create", PRODUCT_ID],
    ["del", KEY],
    ["create", SELLER_ID],
    ["update"],
    ["del", KEY],
  ]);
  assert.equal(metrics.count("invalidation", "review", "success"), 2);
});

test("TTL jitter stays within plus or minus ten percent of 60 seconds", () => {
  assert.equal(productDetailTtlMs(() => 0), 54000);
  assert.equal(productDetailTtlMs(() => 0.5), 60000);
  assert.equal(productDetailTtlMs(() => 0.999999), 66000);
  for (let index = 0; index < 1000; index += 1) {
    const ttl = productDetailTtlMs();
    assert.ok(ttl >= 54000 && ttl <= 66000, `ttl ${ttl}`);
  }
});

test("cache metrics use bounded labels and stay unregistered when disabled", async () => {
  const enabled = createMetrics(true, false);
  enabled.cacheRequest("product_detail", "hit");
  enabled.cacheRequest("product_detail", PRODUCT_ID);
  enabled.cacheRequest(PRODUCT_ID, "hit");
  enabled.cacheOperation("get", "success", 0.001);
  enabled.cacheOperation("get", "success", -1);
  enabled.cacheInvalidation("review", "timeout");
  enabled.cacheInvalidation("seller", "success");
  enabled.cacheSingleflightShared("product_detail");

  const text = await enabled.registry.metrics();
  assert.match(
    text,
    /marketplace_cache_requests_total\{cache="product_detail",result="hit"\} 1/,
  );
  assert.match(
    text,
    /marketplace_cache_operation_duration_seconds_count\{operation="get",outcome="success"\} 1/,
  );
  assert.match(
    text,
    /marketplace_cache_invalidations_total\{reason="review",outcome="timeout"\} 1/,
  );
  assert.match(
    text,
    /marketplace_cache_singleflight_shared_total\{cache="product_detail"\} 1/,
  );
  assert.doesNotMatch(text, new RegExp(PRODUCT_ID));
  assert.doesNotMatch(text, /reason="seller"/);

  const disabled = createMetrics(false, false);
  disabled.cacheRequest("product_detail", "hit");
  assert.equal((await disabled.registry.getMetricsAsJSON()).length, 0);
});
