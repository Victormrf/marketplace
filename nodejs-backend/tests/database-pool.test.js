const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  databasePoolConfig,
  DEFAULT_DATABASE_CONNECTION_LIMIT,
  DEFAULT_DATABASE_POOL_TIMEOUT_S,
} = require("../dist/config/databasePool.js");
const { ValidationError } = require("../dist/utils/customErrors.js");

const BASE = "postgresql://pool_user:pool_secret_pw@localhost:5433/pool_db";
const BACKEND = path.join(__dirname, "..");

function params(url) {
  return new URL(url).searchParams;
}

test("without variables the default pool is added to the URL", () => {
  const config = databasePoolConfig({ DATABASE_URL: BASE });

  assert.equal(DEFAULT_DATABASE_CONNECTION_LIMIT, 10);
  assert.equal(DEFAULT_DATABASE_POOL_TIMEOUT_S, 10);
  assert.equal(config.connectionLimit, 10);
  assert.equal(config.poolTimeoutS, 10);
  assert.equal(config.connectionLimitSource, "default");
  assert.equal(config.poolTimeoutSource, "default");
  assert.equal(params(config.url).get("connection_limit"), "10");
  assert.equal(params(config.url).get("pool_timeout"), "10");
});

test("variables set the pool and keep the other URL parameters", () => {
  const config = databasePoolConfig({
    DATABASE_URL: `${BASE}?schema=public&application_name=api`,
    DATABASE_CONNECTION_LIMIT: "4",
    DATABASE_POOL_TIMEOUT_S: "20",
  });

  assert.equal(config.connectionLimit, 4);
  assert.equal(config.poolTimeoutS, 20);
  assert.equal(config.connectionLimitSource, "env");
  assert.equal(config.poolTimeoutSource, "env");
  assert.equal(params(config.url).get("connection_limit"), "4");
  assert.equal(params(config.url).get("pool_timeout"), "20");
  assert.equal(params(config.url).get("schema"), "public");
  assert.equal(params(config.url).get("application_name"), "api");
});

test("parameters already in the URL take priority, as the load harness needs", () => {
  const harness = `${BASE}?connection_limit=5&pool_timeout=10&application_name=load-fixture-api`;
  const config = databasePoolConfig({
    DATABASE_URL: harness,
    DATABASE_CONNECTION_LIMIT: "30",
    DATABASE_POOL_TIMEOUT_S: "60",
  });

  assert.equal(config.connectionLimit, 5);
  assert.equal(config.poolTimeoutS, 10);
  assert.equal(config.connectionLimitSource, "url");
  assert.equal(config.poolTimeoutSource, "url");
  assert.equal(params(config.url).get("connection_limit"), "5");
  assert.equal(params(config.url).get("pool_timeout"), "10");

  // One parameter in the URL, the other from the variable.
  const mixed = databasePoolConfig({
    DATABASE_URL: `${BASE}?connection_limit=3`,
    DATABASE_POOL_TIMEOUT_S: "15",
  });

  assert.equal(mixed.connectionLimit, 3);
  assert.equal(mixed.connectionLimitSource, "url");
  assert.equal(mixed.poolTimeoutS, 15);
  assert.equal(mixed.poolTimeoutSource, "env");
});

test("invalid values are refused without echoing the URL", () => {
  const invalid = [
    { DATABASE_CONNECTION_LIMIT: "0" },
    { DATABASE_CONNECTION_LIMIT: "101" },
    { DATABASE_CONNECTION_LIMIT: "ten" },
    { DATABASE_CONNECTION_LIMIT: "2.5" },
    { DATABASE_POOL_TIMEOUT_S: "0" },
    { DATABASE_POOL_TIMEOUT_S: "121" },
    { DATABASE_POOL_TIMEOUT_S: "-1" },
    { DATABASE_URL: `${BASE}?connection_limit=0` },
    { DATABASE_URL: `${BASE}?connection_limit=abc` },
    { DATABASE_URL: `${BASE}?pool_timeout=999` },
    { DATABASE_URL: "not a url pool_secret_pw" },
  ];

  for (const env of invalid) {
    assert.throws(
      () => databasePoolConfig({ DATABASE_URL: BASE, ...env }),
      (error) =>
        error instanceof ValidationError &&
        !error.message.includes("pool_secret_pw"),
      JSON.stringify(env),
    );
  }

  // Prisma accepts pool_timeout=0 (wait forever) when the URL asks for it.
  assert.equal(
    databasePoolConfig({ DATABASE_URL: `${BASE}?pool_timeout=0` }).poolTimeoutS,
    0,
  );
});

test("without DATABASE_URL nothing is built, but the variables are still checked", () => {
  const config = databasePoolConfig({});

  assert.equal(config.url, undefined);
  assert.equal(config.connectionLimit, 10);
  assert.throws(
    () => databasePoolConfig({ DATABASE_CONNECTION_LIMIT: "0" }),
    ValidationError,
  );
});

test("the startup log shows the pool and never the credentials", () => {
  const script = [
    'const { logDatabasePool } = require("./dist/config/db.js");',
    "logDatabasePool();",
  ].join("\n");
  const run = spawnSync(process.execPath, ["-e", script], {
    cwd: BACKEND,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      DATABASE_URL: `${BASE}?pool_timeout=7`,
      DATABASE_CONNECTION_LIMIT: "6",
    },
    encoding: "utf8",
  });

  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /pool_secret_pw|pool_user|localhost|5433/);

  const line = JSON.parse(run.stdout.trim().split("\n").pop());

  assert.equal(line.event, "database.pool.configured");
  assert.deepEqual(line.context, {
    connectionLimit: 6,
    poolTimeoutS: 7,
    connectionLimitSource: "env",
    poolTimeoutSource: "url",
  });
});

test("an invalid pool stops the process at load", () => {
  const run = spawnSync(
    process.execPath,
    ["-e", 'require("./dist/config/db.js")'],
    {
      cwd: BACKEND,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        DATABASE_URL: BASE,
        DATABASE_CONNECTION_LIMIT: "500",
      },
      encoding: "utf8",
    },
  );

  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /DATABASE_CONNECTION_LIMIT must be an integer/);
  assert.doesNotMatch(run.stderr, /pool_secret_pw/);
});
