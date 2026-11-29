const test = require("node:test");
const { after, before } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");

const redisUrl = new URL(
  process.env.TEST_CACHE_REDIS_URL || "redis://127.0.0.1:6382/0",
);
const databaseUrl = new URL(
  process.env.TEST_CACHE_DATABASE_URL ||
    "postgresql://marketplace_dev:marketplace_dev_password@127.0.0.1:5433/marketplace_dev",
);
if (
  !["127.0.0.1", "localhost"].includes(redisUrl.hostname) ||
  redisUrl.port !== "6382"
) {
  throw new Error("Product cache integration requires the cache Redis on localhost:6382");
}
if (
  !["127.0.0.1", "localhost"].includes(databaseUrl.hostname) ||
  databaseUrl.port !== "5433" ||
  databaseUrl.pathname !== "/marketplace_dev" ||
  databaseUrl.username !== "marketplace_dev"
) {
  throw new Error(
    "Fixture requires localhost:5433/marketplace_dev as marketplace_dev",
  );
}
process.env.DATABASE_URL = databaseUrl.toString();

const Redis = require("ioredis").default;
const prisma = require("../dist/config/db").default;
const {
  createRedisProductDetailCache,
  productDetailCacheConfig,
  productDetailCacheKey,
} = require("../dist/cache/productDetailCache");
const { ProductRepository } = require("../dist/repositories/productRepository");
const { ProductService } = require("../dist/services/productService");
const { ReviewService } = require("../dist/services/reviewService");
const { createLogger } = require("../dist/utils/logger");

// Exclusive prefix: cleanup deletes only these keys, never FLUSHDB/FLUSHALL.
const PREFIX = `test-product-cache-${randomUUID()}`;
const quiet = createLogger({ sink() {} });
const ids = {
  sellerUser: randomUUID(),
  seller: randomUUID(),
  product: randomUUID(),
  customerUser: randomUUID(),
  review: randomUUID(),
};
const key = productDetailCacheKey(PREFIX, ids.product);
const config = productDetailCacheConfig({
  PRODUCT_DETAIL_CACHE_ENABLED: "true",
  CACHE_REDIS_URL: redisUrl.toString(),
  CACHE_KEY_PREFIX: PREFIX,
});
const clients = [];

function cacheClient(connection = config.connection) {
  const client = new Redis(connection);
  client.on("error", () => {});
  clients.push(client);
  return client;
}

// Without an offline queue, commands sent before "ready" are rejected.
async function readyClient() {
  const client = cacheClient();
  if (client.status !== "ready") {
    await once(client, "ready");
  }
  return client;
}

function countingRepository() {
  const repository = new ProductRepository();
  const calls = { findById: 0, averageRatings: 0, findInventoryByProductId: 0 };
  for (const method of Object.keys(calls)) {
    const original = repository[method].bind(repository);
    repository[method] = (...args) => {
      calls[method] += 1;
      return original(...args);
    };
  }
  return { repository, calls };
}

function services(client) {
  const cache = createRedisProductDetailCache({
    client,
    prefix: PREFIX,
    logger: quiet,
  });
  const { repository, calls } = countingRepository();
  return {
    calls,
    products: new ProductService(repository, cache),
    reviews: new ReviewService(undefined, cache),
  };
}

async function waitForKey(client, present = true) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (Boolean(await client.exists(key)) === present) {
      return;
    }
    await delay(10);
  }
  assert.fail(`cache key presence did not become ${present}`);
}

async function createFixtures() {
  const suffix = ids.product.slice(0, 8);
  await prisma.$transaction(async (tx) => {
    await tx.user.create({
      data: {
        id: ids.sellerUser,
        name: "Product Cache Seller",
        email: `product-cache-seller-${suffix}@local.invalid`,
        normalizedEmail: `product-cache-seller-${suffix}@local.invalid`,
        password: "not-a-real-password",
        role: "SELLER",
      },
    });
    await tx.seller.create({
      data: {
        id: ids.seller,
        userId: ids.sellerUser,
        storeName: "Product Cache Store",
      },
    });
    await tx.product.create({
      data: {
        id: ids.product,
        sellerId: ids.seller,
        name: "Product Cache Fixture",
        reference: `PRODUCT-CACHE-${suffix}`,
        priceInCents: 4321,
        currency: "BRL",
        category: "ELECTRONICS",
      },
    });
    await tx.inventory.create({
      data: {
        productId: ids.product,
        onHandQuantity: 5,
        reservedQuantity: 1,
      },
    });
    await tx.user.create({
      data: {
        id: ids.customerUser,
        name: "Product Cache Customer",
        email: `product-cache-customer-${suffix}@local.invalid`,
        normalizedEmail: `product-cache-customer-${suffix}@local.invalid`,
        password: "not-a-real-password",
        role: "CUSTOMER",
      },
    });
    await tx.review.create({
      data: {
        id: ids.review,
        userId: ids.customerUser,
        productId: ids.product,
        rating: 4,
      },
    });
  });
}

async function removeFixtures() {
  await prisma.$transaction(async (tx) => {
    await tx.review.deleteMany({ where: { id: ids.review } });
    await tx.inventory.deleteMany({ where: { productId: ids.product } });
    await tx.product.deleteMany({ where: { id: ids.product } });
    await tx.seller.deleteMany({ where: { id: ids.seller } });
    await tx.user.deleteMany({
      where: { id: { in: [ids.sellerUser, ids.customerUser] } },
    });
  });
}

let admin;

before(async () => {
  admin = await readyClient();
  await removeFixtures();
  await createFixtures();
});

after(async () => {
  try {
    await removeFixtures();
    if (admin) {
      const leftovers = await admin.keys(`${PREFIX}:*`);
      if (leftovers.length > 0) {
        await admin.del(...leftovers);
      }
      assert.equal((await admin.keys(`${PREFIX}:*`)).length, 0);
    }
  } finally {
    for (const client of clients) {
      client.disconnect();
    }
    await prisma.$disconnect();
  }
});

test("miss stores the showcase in Redis and the next read is a hit", async () => {
  const { products, calls } = services(await readyClient());

  const miss = await products.getProductReadById(ids.product);
  await waitForKey(admin);
  const ttl = await admin.pttl(key);
  const stored = JSON.parse(await admin.get(key));

  assert.ok(ttl > 50000 && ttl <= 66000, `ttl ${ttl}`);
  assert.equal(stored.name, "Product Cache Fixture");
  assert.equal(stored.averageRating, 4);
  assert.equal("inventory" in stored, false);
  assert.deepEqual(calls, {
    findById: 1,
    averageRatings: 1,
    findInventoryByProductId: 0,
  });

  await prisma.inventory.update({
    where: { productId: ids.product },
    data: { reservedQuantity: 5 },
  });
  const hit = await products.getProductReadById(ids.product);

  assert.deepEqual(calls, {
    findById: 1,
    averageRatings: 1,
    findInventoryByProductId: 1,
  });
  assert.equal(hit.name, miss.name);
  assert.deepEqual(hit.inventory, {
    onHandQuantity: 5,
    reservedQuantity: 5,
    availableQuantity: 0,
  });
  assert.equal(hit.isAvailable, false);
  await admin.del(key);
});

test("editing the product invalidates the cached showcase", async () => {
  const { products } = services(await readyClient());

  await products.getProductReadById(ids.product);
  await waitForKey(admin);
  const updated = await products.updateProduct(
    ids.product,
    { id: ids.sellerUser, role: "SELLER" },
    { name: "Product Cache Renamed" },
  );
  await waitForKey(admin);
  const reread = await products.getProductReadById(ids.product);

  assert.equal(updated.name, "Product Cache Renamed");
  assert.equal(reread.name, "Product Cache Renamed");
  assert.equal(JSON.parse(await admin.get(key)).name, "Product Cache Renamed");
  await admin.del(key);
});

test("updating a product review invalidates the cached average rating", async () => {
  const { products, reviews, calls } = services(await readyClient());

  const before = await products.getProductReadById(ids.product);
  await waitForKey(admin);
  await reviews.update(
    { id: ids.customerUser, role: "CUSTOMER" },
    ids.review,
    { rating: 2 },
  );

  assert.equal(await admin.exists(key), 0);
  const after = await products.getProductReadById(ids.product);

  assert.equal(before.averageRating, 4);
  assert.equal(after.averageRating, 2);
  assert.equal(calls.findById, 2);
  await waitForKey(admin);
  await admin.del(key);
});

test("a stopped Redis fails open to PostgreSQL during a read", async () => {
  const live = await readyClient();
  const { products: before } = services(live);
  const expected = await before.getProductReadById(ids.product);
  await waitForKey(admin);
  await admin.del(key);

  live.disconnect();
  const { products: disconnected, calls } = services(live);
  const fromDisconnected = await disconnected.getProductReadById(ids.product);

  const unreachable = cacheClient({
    ...config.connection,
    port: 6399,
    retryStrategy: () => null,
  });
  const { products: down } = services(unreachable);
  const started = Date.now();
  const fromUnreachable = await down.getProductReadById(ids.product);

  assert.equal(JSON.stringify(fromDisconnected), JSON.stringify(expected));
  assert.equal(JSON.stringify(fromUnreachable), JSON.stringify(expected));
  assert.equal(calls.findById, 1);
  assert.ok(Date.now() - started < 2000);
  assert.equal(await admin.exists(key), 0);
});
