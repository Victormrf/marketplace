const { spawnSync } = require("node:child_process");

const testFiles = [
  "tests/request-logging.test.js",
  "tests/metrics.test.js",
  "tests/tracing-health.test.js",
  "tests/catalog-read.integration.test.js",
  "tests/catalog-write.integration.test.js",
  "tests/product-cache.test.js",
  "tests/inventory.integration.test.js",
  "tests/auth.integration.test.js",
  "tests/customer-address.integration.test.js",
  "tests/cart.integration.test.js",
  "tests/checkout.integration.test.js",
  "tests/orders.integration.test.js",
  "tests/provider-scenarios.test.js",
  "tests/provider-resilience.test.js",
  "tests/provider-resilience-http.integration.test.js",
  "tests/provider-reconciliation.test.js",
  "tests/provider-reconciliation.integration.test.js",
  "tests/database-pool.test.js",
  "tests/database-pool.integration.test.js",
  "tests/load-api-start.test.js",
  "tests/rate-limit.test.js",
  "tests/instance-shutdown.test.js",
  "tests/payments.integration.test.js",
  "tests/refunds.integration.test.js",
  "tests/unpaid-orders.integration.test.js",
  "tests/demo-catalog.integration.test.js",
  "tests/delivery-progression.test.js",
  "tests/delivery-queue.test.js",
  "tests/delivery-discovery.test.js",
  "tests/deliveries.integration.test.js",
  "tests/reviews.integration.test.js",
  "tests/dashboard.integration.test.js",
];

for (const testFile of testFiles) {
  const result = spawnSync(process.execPath, ["--test", testFile], {
    stdio: "inherit",
    env: process.env,
  });

  if (result.error) {
    console.error(`Failed to start ${testFile}:`, result.error);
    process.exit(1);
  }

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
