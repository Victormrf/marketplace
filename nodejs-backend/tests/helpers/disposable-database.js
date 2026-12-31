const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { PrismaClient } = require("@prisma/client");

const BACKEND = path.join(__dirname, "../..");

/**
 * An empty database, with the migrations applied, in the local development
 * PostgreSQL. The jobs under test scan whole tables, so they never run in
 * marketplace_dev, where they would reach rows that are not fixtures.
 */
async function createDisposableDatabase(purpose) {
  const url = new URL(
    process.env.TEST_DATABASE_URL ||
      "postgresql://marketplace_dev:marketplace_dev_password@localhost:5433/marketplace_dev",
  );

  if (
    !["localhost", "127.0.0.1"].includes(url.hostname) ||
    url.port !== "5433" ||
    url.pathname !== "/marketplace_dev"
  ) {
    throw new Error(
      "Disposable databases require localhost:5433/marketplace_dev",
    );
  }

  const name = `marketplace_test_${purpose}_${process.pid}`;

  if (!/^marketplace_test_[a-z_]+_\d+$/.test(name)) {
    throw new Error("Invalid disposable database name");
  }

  const admin = new PrismaClient({ datasourceUrl: url.toString() });
  const drop = () =>
    admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);

  await drop();
  await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
  url.pathname = `/${name}`;

  const remove = async () => {
    await drop();
    await admin.$disconnect();
  };

  try {
    execFileSync(
      process.execPath,
      [
        path.join(BACKEND, "node_modules/prisma/build/index.js"),
        "migrate",
        "deploy",
      ],
      {
        cwd: BACKEND,
        env: { ...process.env, DATABASE_URL: url.toString() },
        stdio: "pipe",
      },
    );
  } catch (error) {
    await remove();
    throw error;
  }

  return { url: url.toString(), remove };
}

module.exports = { createDisposableDatabase };
