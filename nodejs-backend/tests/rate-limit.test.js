const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const { Prisma } = require("@prisma/client");

process.env.JWT_SECRET = process.env.JWT_SECRET || "rate-limit-test-secret";

const {
  clientAddressIdentity,
  createRateLimiter,
  createRateLimitRuntime,
  rateLimitConfig,
  rateLimitKey,
  tokenSubjectIdentity,
  visitorAddressIdentity,
  RATE_LIMIT_FAILURE_LOG_INTERVAL_MS,
} = require("../dist/middlewares/rateLimit.js");
const {
  isPoolExhausted,
  respondPoolExhausted,
  POOL_EXHAUSTED_RETRY_AFTER_S,
} = require("../dist/controllers/databaseErrorResponse.js");
const { instanceId, trustProxyHops } = require("../dist/config/instance.js");
const { ValidationError } = require("../dist/utils/customErrors.js");
const { createLogger } = require("../dist/utils/logger.js");

const CACHE = "redis://127.0.0.1:6382/0";

/** In-memory store with the same contract as the Redis one. */
function memoryStore() {
  const counters = new Map();

  return {
    counters,
    calls: [],
    async hit(key, ttlMs) {
      this.calls.push({ key, ttlMs });
      counters.set(key, (counters.get(key) ?? 0) + 1);
      return counters.get(key);
    },
    async close() {},
  };
}

function failingStore(message = "Connection is closed.") {
  return {
    async hit() {
      throw new Error(message);
    },
    async close() {},
  };
}

function recordingMetrics() {
  const events = [];

  return {
    events,
    rateLimit: (route, outcome) => events.push([route, outcome]),
  };
}

function recordingLogger() {
  const lines = [];

  return {
    lines,
    logger: createLogger({
      level: "debug",
      sink: (line) => lines.push(JSON.parse(line)),
    }),
  };
}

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

/** Runs the middleware once and reports whether it let the request through. */
async function run(middleware, req) {
  const res = fakeResponse();
  let passed = false;

  await middleware(req, res, () => {
    passed = true;
  });

  return { passed, res };
}

function request(ip = "198.51.100.7", headers = {}) {
  return {
    ip,
    cookies: {},
    header: (name) => headers[name.toLowerCase()],
  };
}

// --- Configuration ------------------------------------------------------------

test("rate limiting is off by default and with false", () => {
  assert.deepEqual(rateLimitConfig({}), { enabled: false });
  assert.deepEqual(rateLimitConfig({ RATE_LIMIT_ENABLED: "false" }), {
    enabled: false,
  });

  const runtime = createRateLimitRuntime({ enabled: false });

  assert.equal(runtime.enabled, false);
});

test("an enabled configuration uses the cache Redis with defaults", () => {
  const config = rateLimitConfig({
    RATE_LIMIT_ENABLED: "true",
    CACHE_REDIS_URL: CACHE,
    DELIVERY_REDIS_URL: "redis://127.0.0.1:6381/0",
  });

  assert.equal(config.enabled, true);
  assert.equal(config.prefix, "mkt:rl");
  assert.equal(config.windowMs, 60_000);
  assert.deepEqual(config.limits, {
    login: 10,
    register: 10,
    checkout: 20,
    payment_attempt: 20,
  });
  assert.equal(config.connection.port, 6382);
  assert.equal(config.connection.enableOfflineQueue, false);
});

test("invalid configuration is refused", () => {
  const base = { RATE_LIMIT_ENABLED: "true", CACHE_REDIS_URL: CACHE };
  const invalid = [
    { RATE_LIMIT_ENABLED: "yes" },
    { RATE_LIMIT_ENABLED: "true" },
    { ...base, CACHE_REDIS_URL: "http://127.0.0.1:6382" },
    { ...base, RATE_LIMIT_KEY_PREFIX: "Bad Prefix" },
    { ...base, RATE_LIMIT_WINDOW_MS: "999" },
    { ...base, RATE_LIMIT_WINDOW_MS: "3600001" },
    { ...base, RATE_LIMIT_LOGIN_MAX: "0" },
    { ...base, RATE_LIMIT_REGISTER_MAX: "0" },
    { ...base, RATE_LIMIT_REGISTER_MAX: "10001" },
    { ...base, RATE_LIMIT_REGISTER_MAX: "ten" },
    { ...base, RATE_LIMIT_CHECKOUT_MAX: "abc" },
    { ...base, RATE_LIMIT_PAYMENT_MAX: "10001" },
    // The delivery queue Redis is never used for rate limiting.
    { ...base, DELIVERY_REDIS_URL: "redis://127.0.0.1:6382/1" },
  ];

  for (const env of invalid) {
    assert.throws(
      () => rateLimitConfig(env),
      ValidationError,
      JSON.stringify(env),
    );
  }
});

// --- Counting, window and 429 ---------------------------------------------------

test("requests are counted per identity and the excess gets 429 with Retry-After", async () => {
  const store = memoryStore();
  const metrics = recordingMetrics();
  const limiter = createRateLimiter({
    route: "login",
    limit: 3,
    windowMs: 60_000,
    prefix: "test:rl",
    identity: clientAddressIdentity,
    store,
    now: () => 1_200_000_000_000 + 15_000,
    metrics,
  });
  const results = [];

  for (let index = 0; index < 5; index += 1) {
    results.push(await run(limiter, request()));
  }

  assert.deepEqual(
    results.map(({ passed }) => passed),
    [true, true, true, false, false],
  );
  assert.equal(results[3].res.statusCode, 429);
  assert.deepEqual(results[3].res.body, { error: "Too many requests" });
  // 15 s into a 60 s window: 45 s left.
  assert.equal(results[3].res.headers["Retry-After"], "45");
  assert.deepEqual(
    metrics.events.map(([, outcome]) => outcome),
    ["allowed", "allowed", "allowed", "blocked", "blocked"],
  );

  // Another identity has its own counter.
  assert.equal((await run(limiter, request("198.51.100.8"))).passed, true);
  // The counter expires at the end of the window.
  assert.equal(store.calls[0].ttlMs, 45_000);
});

test("a new window starts a new counter", async () => {
  let clock = 1_000_000_000_000;
  const limiter = createRateLimiter({
    route: "checkout",
    limit: 1,
    windowMs: 10_000,
    prefix: "test:rl",
    identity: clientAddressIdentity,
    store: memoryStore(),
    now: () => clock,
    metrics: recordingMetrics(),
  });

  assert.equal((await run(limiter, request())).passed, true);
  assert.equal((await run(limiter, request())).passed, false);
  clock += 10_000;
  assert.equal((await run(limiter, request())).passed, true);
});

test("keys hash the identity and never store it raw", () => {
  const key = rateLimitKey("mkt:rl", "login", "ip:198.51.100.7", 42);

  assert.match(key, /^mkt:rl:v1:login:[0-9a-f]{32}:42$/);
  assert.doesNotMatch(key, /198\.51/);
});

// --- Identities ---------------------------------------------------------------

test("authenticated routes count by token subject without a database lookup", () => {
  const token = jwt.sign({ sub: "user-1" }, process.env.JWT_SECRET);

  assert.equal(
    tokenSubjectIdentity(
      request(undefined, { authorization: `Bearer ${token}` }),
    ),
    "user:user-1",
  );
  assert.equal(
    tokenSubjectIdentity({ ...request(), cookies: { token } }),
    "user:user-1",
  );
  // No or invalid token: not counted, the route's own auth answers 401.
  assert.equal(tokenSubjectIdentity(request()), null);
  assert.equal(
    tokenSubjectIdentity(
      request(undefined, { authorization: "Bearer forged" }),
    ),
    null,
  );
  assert.equal(clientAddressIdentity(request("203.0.113.5")), "ip:203.0.113.5");
});

test("a request without an identity passes without counting", async () => {
  const store = memoryStore();
  const limiter = createRateLimiter({
    route: "payment_attempt",
    limit: 1,
    windowMs: 60_000,
    prefix: "test:rl",
    identity: tokenSubjectIdentity,
    store,
    metrics: recordingMetrics(),
  });

  assert.equal((await run(limiter, request())).passed, true);
  assert.equal((await run(limiter, request())).passed, true);
  assert.equal(store.calls.length, 0);
});

// --- Fail open ------------------------------------------------------------------

test("a failing store lets requests through with a metric and a throttled log", async () => {
  let clock = 1_000_000_000_000;
  const metrics = recordingMetrics();
  const log = recordingLogger();
  const limiter = createRateLimiter({
    route: "login",
    limit: 1,
    windowMs: 60_000,
    prefix: "test:rl",
    identity: clientAddressIdentity,
    store: failingStore(),
    now: () => clock,
    metrics,
    logger: log.logger,
  });

  for (let index = 0; index < 3; index += 1) {
    assert.equal((await run(limiter, request())).passed, true);
  }

  clock += RATE_LIMIT_FAILURE_LOG_INTERVAL_MS;
  assert.equal((await run(limiter, request())).passed, true);

  assert.deepEqual(metrics.events, [
    ["login", "error"],
    ["login", "error"],
    ["login", "error"],
    ["login", "error"],
  ]);
  assert.equal(log.lines.length, 2);
  assert.equal(log.lines[0].event, "rate_limit.store.failed");
  assert.equal(log.lines[0].level, "warn");
  assert.equal(log.lines[0].context.code, "RATE_LIMIT_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(log.lines), /198\.51/);

  const timeouts = recordingLogger();
  const slow = createRateLimiter({
    route: "login",
    limit: 1,
    windowMs: 60_000,
    prefix: "test:rl",
    identity: clientAddressIdentity,
    store: failingStore("Command timed out"),
    metrics: recordingMetrics(),
    logger: timeouts.logger,
  });

  await run(slow, request());
  assert.equal(timeouts.lines[0].context.code, "RATE_LIMIT_TIMEOUT");
});

test("the runtime builds the limiters on one shared store", async () => {
  const store = memoryStore();
  const runtime = createRateLimitRuntime(
    rateLimitConfig({
      RATE_LIMIT_ENABLED: "true",
      CACHE_REDIS_URL: CACHE,
      RATE_LIMIT_LOGIN_MAX: "1",
    }),
    store,
  );

  assert.equal(runtime.enabled, true);
  assert.equal((await run(runtime.login, request())).passed, true);
  assert.equal((await run(runtime.login, request())).res.statusCode, 429);
  assert.match(store.calls[0].key, /^mkt:rl:v1:login:/);
  await runtime.close();
});

test("registration is counted by address, apart from the login", async () => {
  const store = memoryStore();
  const runtime = createRateLimitRuntime(
    rateLimitConfig({
      RATE_LIMIT_ENABLED: "true",
      CACHE_REDIS_URL: CACHE,
      RATE_LIMIT_LOGIN_MAX: "1",
      RATE_LIMIT_REGISTER_MAX: "2",
    }),
    store,
  );

  assert.equal((await run(runtime.login, request())).passed, true);
  assert.equal((await run(runtime.login, request())).res.statusCode, 429);

  assert.equal((await run(runtime.register, request())).passed, true);
  assert.equal((await run(runtime.register, request())).passed, true);

  const { passed, res } = await run(runtime.register, request());

  assert.equal(passed, false);
  assert.equal(res.statusCode, 429);
  assert.deepEqual(res.body, { error: "Too many requests" });
  assert.ok(Number(res.headers["Retry-After"]) >= 1);
  assert.match(store.calls.at(-1).key, /^mkt:rl:v1:register:/);

  // Another address is not affected.
  assert.equal(
    (await run(runtime.register, request("198.51.100.8"))).passed,
    true,
  );
  await runtime.close();
});

test("registration passes while the store is unavailable", async () => {
  const runtime = createRateLimitRuntime(
    rateLimitConfig({
      RATE_LIMIT_ENABLED: "true",
      CACHE_REDIS_URL: CACHE,
      RATE_LIMIT_REGISTER_MAX: "1",
    }),
    failingStore(),
  );

  assert.equal((await run(runtime.register, request())).passed, true);
  assert.equal((await run(runtime.register, request())).passed, true);
});

// --- Visitor address sent by the frontend ---------------------------------------

const PROXY_SECRET = "s".repeat(32);

function proxied(address, secret = PROXY_SECRET, ip = "203.0.113.10") {
  return request(ip, {
    ...(address === undefined ? {} : { "x-client-ip": address }),
    ...(secret === undefined ? {} : { "x-proxy-secret": secret }),
  });
}

test("the visitor address is believed only with the right secret and a valid IP", () => {
  const identity = visitorAddressIdentity(PROXY_SECRET);

  assert.equal(identity(proxied("198.51.100.1")), "ip:198.51.100.1");
  assert.equal(identity(proxied("2001:db8::1")), "ip:2001:db8::1");

  for (const secret of ["", "wrong", "t".repeat(32), `${PROXY_SECRET}s`]) {
    assert.equal(
      identity(proxied("198.51.100.1", secret)),
      "ip:203.0.113.10",
      secret,
    );
  }

  // Forged by a client that calls the API directly.
  assert.equal(
    identity(request("203.0.113.10", { "x-client-ip": "198.51.100.1" })),
    "ip:203.0.113.10",
  );

  for (const address of [
    undefined,
    "",
    "not-an-ip",
    "198.51.100.1, 198.51.100.2",
    "198.51.100.1:443",
    "999.1.1.1",
  ]) {
    assert.equal(identity(proxied(address)), "ip:203.0.113.10", address);
  }
});

test("without a configured secret the headers mean nothing", () => {
  for (const secret of [undefined, ""]) {
    const identity = visitorAddressIdentity(secret);

    assert.equal(identity(proxied("198.51.100.1", "")), "ip:203.0.113.10");
    assert.equal(identity(proxied("198.51.100.1")), "ip:203.0.113.10");
  }
});

test("two visitors behind the same frontend have separate login and register quotas", async () => {
  const store = memoryStore();
  const runtime = createRateLimitRuntime(
    rateLimitConfig({
      RATE_LIMIT_ENABLED: "true",
      CACHE_REDIS_URL: CACHE,
      RATE_LIMIT_LOGIN_MAX: "1",
      RATE_LIMIT_REGISTER_MAX: "1",
    }),
    store,
    PROXY_SECRET,
  );

  for (const limiter of [runtime.login, runtime.register]) {
    const status = async (req) => (await run(limiter, req)).res.statusCode;

    assert.equal(await status(proxied("198.51.100.1")), 200);
    assert.equal(await status(proxied("198.51.100.1")), 429);
    assert.equal(await status(proxied("198.51.100.2")), 200);

    // A forged address does not buy a new quota.
    assert.equal(await status(proxied("198.51.100.3", "forged")), 200);
    assert.equal(await status(proxied("198.51.100.4", "forged")), 429);
  }

  await runtime.close();
});

// --- Pool exhausted (P2024) -----------------------------------------------------

test("P2024 becomes 503 with Retry-After; other errors are left to the 500", () => {
  const exhausted = new Prisma.PrismaClientKnownRequestError(
    "Timed out fetching a new connection from the connection pool.",
    { code: "P2024", clientVersion: "test" },
  );
  const other = new Prisma.PrismaClientKnownRequestError("Unique", {
    code: "P2002",
    clientVersion: "test",
  });

  assert.equal(isPoolExhausted(exhausted), true);
  assert.equal(isPoolExhausted(other), false);
  assert.equal(isPoolExhausted(new Error("P2024")), false);

  const res = fakeResponse();

  assert.equal(respondPoolExhausted(exhausted, res), true);
  assert.equal(res.statusCode, 503);
  assert.equal(
    res.headers["Retry-After"],
    String(POOL_EXHAUSTED_RETRY_AFTER_S),
  );
  assert.deepEqual(res.body, { error: "Service temporarily unavailable" });

  const untouched = fakeResponse();

  assert.equal(respondPoolExhausted(other, untouched), false);
  assert.equal(untouched.statusCode, 200);
  assert.deepEqual(untouched.headers, {});
});

// --- Proxy hops and instance id ---------------------------------------------------

test("TRUST_PROXY_HOPS defaults to 0 and is validated", () => {
  assert.equal(trustProxyHops({}), 0);
  assert.equal(trustProxyHops({ TRUST_PROXY_HOPS: "1" }), 1);
  assert.equal(trustProxyHops({ TRUST_PROXY_HOPS: "5" }), 5);

  for (const raw of ["-1", "6", "one", "1.5", "true"]) {
    assert.throws(
      () => trustProxyHops({ TRUST_PROXY_HOPS: raw }),
      ValidationError,
      raw,
    );
  }
});

test("INSTANCE_ID is optional and limited to a short slug", () => {
  assert.equal(instanceId({}), undefined);
  assert.equal(instanceId({ INSTANCE_ID: "api-2" }), "api-2");

  for (const raw of ["API-2", "api 2", "-api", "a".repeat(33), "api/2"]) {
    assert.throws(() => instanceId({ INSTANCE_ID: raw }), ValidationError, raw);
  }
});
