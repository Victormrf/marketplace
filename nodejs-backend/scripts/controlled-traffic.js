// Controlled traffic for the step 10.3 failure scenarios. This is not a load
// test: at most 20 requests per second for at most 60 s, only against the
// local load balancer or a local instance (ports 8060-8069).
//
//   node scripts/controlled-traffic.js --config <file.json>
//
// The JSON file holds the options validated by trafficConfig(); customers
// carry a bearer token, an address id and a product id. Every response is
// recorded with its status, the instance that answered (X-Instance-Id) and
// its duration. A checkout that receives 502 or loses its connection is
// repeated with the SAME Idempotency-Key (decision G6).
const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

const MAX_RATE = 20;
const MAX_DURATION_S = 60;
const OPERATIONS = ["catalog", "cart", "checkout"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function integerIn(name, value, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }

  return value;
}

/** Validates and completes the options; throws on anything outside the limits. */
function trafficConfig(options = {}) {
  let url;

  try {
    url = new URL(options.baseUrl ?? "");
  } catch {
    throw new Error("baseUrl must be a URL");
  }

  const port = Number(url.port);

  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost"].includes(url.hostname) ||
    !Number.isInteger(port) ||
    port < 8060 ||
    port > 8069 ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search
  ) {
    throw new Error(
      "baseUrl must be the local load balancer or instance (http://127.0.0.1:8060-8069)",
    );
  }

  const mix = options.mix ?? { catalog: 2, cart: 2, checkout: 1 };

  if (
    typeof mix !== "object" ||
    Object.keys(mix).some((key) => !OPERATIONS.includes(key))
  ) {
    throw new Error(`mix accepts only ${OPERATIONS.join(", ")}`);
  }

  for (const operation of OPERATIONS) {
    integerIn(`mix.${operation}`, mix[operation] ?? 0, 0, 10);
  }

  if (OPERATIONS.every((operation) => !mix[operation])) {
    throw new Error("mix needs at least one operation");
  }

  const customers = options.customers ?? [];

  if (
    !Array.isArray(customers) ||
    customers.length > 20 ||
    customers.some(
      (customer) =>
        typeof customer?.token !== "string" ||
        customer.token.length < 20 ||
        !UUID.test(customer.addressId ?? "") ||
        !UUID.test(customer.productId ?? ""),
    )
  ) {
    throw new Error(
      "customers must be up to 20 entries with token, addressId and productId",
    );
  }

  if ((mix.cart || mix.checkout) && customers.length === 0) {
    throw new Error("cart and checkout traffic need customers");
  }

  if (!UUID.test(options.productId ?? customers[0]?.productId ?? "")) {
    throw new Error("productId must be a UUID");
  }

  return {
    baseUrl: `${url.protocol}//${url.host}`,
    rate: integerIn("rate", options.rate ?? 10, 1, MAX_RATE),
    durationS: integerIn(
      "durationS",
      options.durationS ?? 30,
      1,
      MAX_DURATION_S,
    ),
    mix: {
      catalog: mix.catalog ?? 0,
      cart: mix.cart ?? 0,
      checkout: mix.checkout ?? 0,
    },
    customers,
    productId: options.productId ?? customers[0].productId,
    checkoutRetries: integerIn(
      "checkoutRetries",
      options.checkoutRetries ?? 3,
      0,
      5,
    ),
    retryDelayMs: integerIn(
      "retryDelayMs",
      options.retryDelayMs ?? 500,
      100,
      5_000,
    ),
    timeoutMs: integerIn(
      "timeoutMs",
      options.timeoutMs ?? 20_000,
      1_000,
      30_000,
    ),
  };
}

/** Operation sequence from the weights, e.g. {catalog: 2, checkout: 1} -> [catalog, catalog, checkout]. */
function operationCycle(mix) {
  return OPERATIONS.flatMap((operation) =>
    Array.from({ length: mix[operation] }, () => operation),
  );
}

/** A 502 or a lost connection may hide a committed checkout: repeat it with the same key. */
function shouldRepeatCheckout(record) {
  return record.status === 502 || record.status === null;
}

async function request(config, records, details) {
  const started = Date.now();
  const record = {
    operation: details.operation,
    method: details.method,
    path: details.path,
    key: details.key,
    attempt: details.attempt,
    startedAt: started,
    status: null,
    instance: null,
    ms: 0,
  };

  try {
    const response = await fetch(`${config.baseUrl}${details.path}`, {
      method: details.method,
      headers: {
        ...(details.token ? { Authorization: `Bearer ${details.token}` } : {}),
        ...(details.body ? { "Content-Type": "application/json" } : {}),
        ...(details.key ? { "Idempotency-Key": details.key } : {}),
      },
      body: details.body ? JSON.stringify(details.body) : undefined,
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    const text = await response.text();

    record.status = response.status;
    record.instance = response.headers.get("x-instance-id");
    record.replayed = response.headers.get("idempotency-replayed") === "true";

    if (details.operation === "checkout" && response.ok) {
      record.orderId = JSON.parse(text).id;
    }
  } catch (error) {
    record.error = error?.name === "TimeoutError" ? "timeout" : "connection";
  }

  record.ms = Date.now() - started;
  records.push(record);

  return record;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function checkout(config, records, customer) {
  const added = await request(config, records, {
    operation: "cart-add",
    method: "POST",
    path: "/cart/items",
    token: customer.token,
    body: { productId: customer.productId, quantity: 1 },
  });

  if (added.status !== 200 && added.status !== 201) {
    return;
  }

  const key = `traffic-${randomUUID()}`;

  for (let attempt = 1; attempt <= config.checkoutRetries + 1; attempt += 1) {
    const result = await request(config, records, {
      operation: "checkout",
      method: "POST",
      path: "/checkout",
      token: customer.token,
      body: { addressId: customer.addressId },
      key,
      attempt,
    });

    if (!shouldRepeatCheckout(result)) {
      return;
    }

    await sleep(config.retryDelayMs);
  }
}

/**
 * Sends the traffic and resolves with every record once the last request
 * ended. A customer runs one checkout at a time; when all are busy the slot
 * becomes a cart read.
 */
async function runTraffic(config, options = {}) {
  const records = [];
  const pending = new Set();
  const busy = new Set();
  const cycle = operationCycle(config.mix);
  const intervalMs = 1000 / config.rate;
  const total = config.rate * config.durationS;
  const started = Date.now();
  let customerTurn = 0;

  const nextCustomer = (free) => {
    for (let step = 0; step < config.customers.length; step += 1) {
      const index = (customerTurn + step) % config.customers.length;

      if (!free || !busy.has(index)) {
        customerTurn = index + 1;
        return index;
      }
    }

    return null;
  };

  for (let slot = 0; slot < total; slot += 1) {
    if (options.signal?.aborted) {
      break;
    }

    const wait = started + slot * intervalMs - Date.now();

    if (wait > 0) {
      await sleep(wait);
    }

    let operation = cycle[slot % cycle.length];
    let task;

    if (operation === "checkout") {
      const index = nextCustomer(true);

      if (index === null) {
        operation = "cart";
      } else {
        busy.add(index);
        task = checkout(config, records, config.customers[index]).finally(() =>
          busy.delete(index),
        );
      }
    }

    if (operation === "catalog") {
      task = request(config, records, {
        operation,
        method: "GET",
        path: `/products/${config.productId}`,
      });
    } else if (operation === "cart") {
      task = request(config, records, {
        operation,
        method: "GET",
        path: "/cart",
        token: config.customers[nextCustomer(false)].token,
      });
    }

    pending.add(task);
    task.finally(() => pending.delete(task));
  }

  await Promise.all(pending);

  return records;
}

/** Counts by operation and status, by instance, and the checkout keys. */
function summarize(records) {
  const byStatus = {};
  const byInstance = {};
  const keys = new Map();

  for (const record of records) {
    const status = record.status ?? record.error;
    const name = `${record.operation} ${status}`;

    byStatus[name] = (byStatus[name] ?? 0) + 1;

    if (record.instance) {
      byInstance[record.instance] = (byInstance[record.instance] ?? 0) + 1;
    }

    if (record.operation === "checkout") {
      const entry = keys.get(record.key) ?? {
        attempts: 0,
        orderIds: new Set(),
      };

      entry.attempts += 1;

      if (record.orderId) {
        entry.orderIds.add(record.orderId);
      }

      keys.set(record.key, entry);
    }
  }

  const entries = [...keys.values()];

  return {
    requests: records.length,
    serverErrors: records.filter((record) => record.status >= 500).length,
    connectionErrors: records.filter((record) => record.status === null).length,
    byStatus,
    byInstance,
    checkoutKeys: keys.size,
    repeatedKeys: entries.filter((entry) => entry.attempts > 1).length,
    keysWithOrder: entries.filter((entry) => entry.orderIds.size === 1).length,
    keysWithSeveralOrders: entries.filter((entry) => entry.orderIds.size > 1)
      .length,
  };
}

module.exports = {
  MAX_DURATION_S,
  MAX_RATE,
  operationCycle,
  runTraffic,
  shouldRepeatCheckout,
  summarize,
  trafficConfig,
};

if (require.main === module) {
  const index = process.argv.indexOf("--config");
  const file = index >= 0 ? process.argv[index + 1] : undefined;

  try {
    if (!file) {
      throw new Error("--config <file.json> is required");
    }

    const config = trafficConfig(JSON.parse(fs.readFileSync(file, "utf8")));

    runTraffic(config).then((records) => {
      console.log(JSON.stringify(summarize(records), null, 2));
    });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
