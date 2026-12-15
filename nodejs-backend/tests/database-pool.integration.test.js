const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const url = new URL(
  process.env.TEST_DATABASE_URL ||
    "postgresql://marketplace_dev:marketplace_dev_password@localhost:5433/marketplace_dev",
);

if (
  !["localhost", "127.0.0.1"].includes(url.hostname) ||
  url.port !== "5433" ||
  url.pathname !== "/marketplace_dev"
) {
  throw new Error("Database pool tests require localhost:5433/marketplace_dev");
}

const BACKEND = path.join(__dirname, "..");

/**
 * Runs 12 concurrent pg_sleep queries through the real Prisma client of
 * src/config/db.ts and reports the most connections it ever held, counted by
 * a separate client through pg_stat_activity and the application name.
 */
function peakConnections(env, applicationName, urlParams = {}) {
  const script = `
    const prisma = require("./dist/config/db.js").default;
    const { PrismaClient } = require("@prisma/client");
    const observer = new PrismaClient({ datasourceUrl: process.env.OBSERVER_URL });
    (async () => {
      let peak = 0;
      let running = true;
      const watch = (async () => {
        while (running) {
          const [row] = await observer.$queryRaw\`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE application_name = \${process.env.POOL_APPLICATION_NAME}\`;
          peak = Math.max(peak, row.n);
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      })();
      await Promise.all(
        Array.from({ length: 12 }, () => prisma.$queryRaw\`SELECT 1 AS ok FROM pg_sleep(0.3)\`),
      );
      running = false;
      await watch;
      await prisma.$disconnect();
      await observer.$disconnect();
      console.log(JSON.stringify({ peak }));
    })().catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
  `;
  const base = new URL(url);

  base.searchParams.set("application_name", applicationName);

  for (const [name, value] of Object.entries(urlParams)) {
    base.searchParams.set(name, value);
  }

  const observer = new URL(url);

  observer.searchParams.set("application_name", "pool-test-observer");
  observer.searchParams.set("connection_limit", "1");

  const run = spawnSync(process.execPath, ["-e", script], {
    cwd: BACKEND,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      LOG_LEVEL: "error",
      DATABASE_URL: base.toString(),
      OBSERVER_URL: observer.toString(),
      POOL_APPLICATION_NAME: applicationName,
      ...env,
    },
    encoding: "utf8",
    timeout: 60_000,
  });

  assert.equal(run.status, 0, run.stderr);

  return JSON.parse(run.stdout.trim().split("\n").pop()).peak;
}

test("the configured limit caps the connections a process opens", (t) => {
  const peak = peakConnections(
    { DATABASE_CONNECTION_LIMIT: "3" },
    "pool-test-env-3",
  );

  t.diagnostic(`peak ${peak}`);
  assert.ok(peak >= 1 && peak <= 3, `peak ${peak}`);
});

test("a limit in the URL wins over the variable", (t) => {
  const peak = peakConnections(
    { DATABASE_CONNECTION_LIMIT: "8" },
    "pool-test-url-2",
    { connection_limit: "2" },
  );

  t.diagnostic(`peak ${peak}`);
  assert.ok(peak >= 1 && peak <= 2, `peak ${peak}`);
});

test("without settings the default of 10 applies, above the capped runs", (t) => {
  // Control: the same load opens more than 3 connections when not capped,
  // so the limits above are what kept the peak low.
  const peak = peakConnections({}, "pool-test-default");

  t.diagnostic(`peak ${peak}`);
  assert.ok(peak > 3 && peak <= 10, `peak ${peak}`);
});
