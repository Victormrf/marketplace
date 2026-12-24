process.env.NODE_ENV = "test";
delete process.env.CORS_ALLOWED_ORIGINS;

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { app } = require("../dist/server.js");
const { corsAllowedOrigins } = require("../dist/config/cors.js");
const { validateEnvironment } = require("../dist/config/env.js");
const { ValidationError } = require("../dist/utils/customErrors.js");

const BACKEND = path.join(__dirname, "..");
const POLICY = "default-src 'none'; frame-ancestors 'none'";
let server;
let base;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => new Promise((resolve) => server.close(resolve)));

function assertCommonHeaders(response) {
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("x-powered-by"), null);
  assert.equal(response.headers.get("strict-transport-security"), null);
}

test("a JSON route sends the security headers and no X-Powered-By", async () => {
  const response = await fetch(`${base}/health/live`);

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /json/);
  assertCommonHeaders(response);
  assert.equal(response.headers.get("content-security-policy"), POLICY);
});

test("error responses keep the same headers", async () => {
  const missing = await fetch(`${base}/no-such-route`);
  const unauthenticated = await fetch(`${base}/cart`);
  const malformed = await fetch(`${base}/users/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });

  assert.deepEqual(
    [missing.status, unauthenticated.status, malformed.status],
    [404, 401, 400],
  );

  for (const response of [missing, unauthenticated, malformed]) {
    assertCommonHeaders(response);
    assert.equal(response.headers.get("content-security-policy"), POLICY);
  }
});

test("the /docs routes have no policy outside production", async () => {
  for (const route of ["/docs", "/docs/", "/docs/openapi.yaml"]) {
    const response = await fetch(base + route);

    assert.equal(response.status, 200, route);
    assertCommonHeaders(response);
    assert.equal(response.headers.get("content-security-policy"), null, route);
  }

  // Only the documentation is exempt, not every path with the same prefix.
  const similar = await fetch(`${base}/docs-other`);

  assert.equal(similar.headers.get("content-security-policy"), POLICY);
});

test("CORS answers the allowed origin and ignores the others", async () => {
  const allowed = await fetch(`${base}/health/live`);
  const preflight = (origin) =>
    fetch(`${base}/products`, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
  const accepted = await preflight("http://localhost:3000");

  assert.equal(allowed.status, 200);
  assert.equal(
    accepted.headers.get("access-control-allow-origin"),
    "http://localhost:3000",
  );
  assert.equal(
    accepted.headers.get("access-control-allow-credentials"),
    "true",
  );

  for (const origin of [
    "https://v-market-one.vercel.app",
    "http://localhost:3001",
    "https://evil.example",
    "null",
  ]) {
    const refused = await preflight(origin);

    assert.equal(refused.headers.get("access-control-allow-origin"), null);
  }
});

test("production has no allowed origin and no /docs", () => {
  const script = `
    const { app } = require("./dist/server.js");
    const server = app.listen(0, "127.0.0.1", async () => {
      const base = "http://127.0.0.1:" + server.address().port;
      const cors = await fetch(base + "/health/live", {
        headers: { Origin: "http://localhost:3000" },
      });
      const docs = await fetch(base + "/docs");
      process.stdout.write("RESULT" + JSON.stringify({
        origin: cors.headers.get("access-control-allow-origin"),
        credentials: cors.headers.get("access-control-allow-credentials"),
        docsStatus: docs.status,
        docsPolicy: docs.headers.get("content-security-policy"),
      }), () => process.exit(0));
    });`;
  const result = spawnSync(process.execPath, ["-e", script], {
    cwd: BACKEND,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      NODE_ENV: "production",
      LOG_LEVEL: "error",
      CORS_ALLOWED_ORIGINS: "",
      PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
      DATABASE_URL: "postgresql://unused:unused@127.0.0.1:5999/unused",
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.split("RESULT")[1]), {
    origin: null,
    credentials: null,
    docsStatus: 404,
    docsPolicy: POLICY,
  });
});

test("CORS_ALLOWED_ORIGINS accepts a list of exact origins", () => {
  assert.deepEqual(corsAllowedOrigins({}), ["http://localhost:3000"]);
  assert.deepEqual(corsAllowedOrigins({ NODE_ENV: "test" }), [
    "http://localhost:3000",
  ]);
  assert.deepEqual(corsAllowedOrigins({ NODE_ENV: "production" }), []);
  assert.deepEqual(
    corsAllowedOrigins({
      NODE_ENV: "production",
      CORS_ALLOWED_ORIGINS: "https://shop.example, http://10.0.0.2:8080",
    }),
    ["https://shop.example", "http://10.0.0.2:8080"],
  );
});

test("invalid CORS entries are refused at startup, without the value", () => {
  for (const entry of [
    "*",
    "https://*.shop.example",
    "https://shop.example/",
    "https://shop.example/path",
    "https://shop.example?x=1",
    "https://shop.example#x",
    "https://user:pass@shop.example",
    "shop.example",
    "ftp://shop.example",
    "null",
    "http://localhost:3000,",
  ]) {
    const env = { CORS_ALLOWED_ORIGINS: entry };

    assert.throws(() => corsAllowedOrigins(env), ValidationError, entry);

    const { errors } = validateEnvironment("api", env);

    assert.equal(errors.length, 1, entry);
    assert.match(errors[0], /^CORS_ALLOWED_ORIGINS entry \d is not/);
    assert.doesNotMatch(errors[0], /shop\.example|localhost/);
  }
});
