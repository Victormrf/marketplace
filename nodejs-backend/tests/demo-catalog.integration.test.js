const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { after, before, beforeEach, test } = require("node:test");
const { PrismaClient } = require("@prisma/client");
const bcrypt = require("bcrypt");
const dotenv = require("dotenv");
const {
  createDisposableDatabase,
} = require("./helpers/disposable-database.js");
const { DEMO_STORES } = require("../dist/demo/demoCatalog.js");

const BACKEND = path.join(__dirname, "..");
const JOB = path.join(BACKEND, "dist/jobs/demoCatalogJob.js");
const PASSWORD = randomBytes(12).toString("hex");
const CATALOG = DEMO_STORES.flatMap((store) => store.products);
const NOTHING = { users: 0, sellers: 0, products: 0, inventories: 0 };
const EVERYTHING = { users: 2, sellers: 2, products: 12, inventories: 12 };

let database;
let prisma;

before(async () => {
  database = await createDisposableDatabase("demo_catalog");
  process.env.DATABASE_URL = database.url;
  process.env.JWT_SECRET = randomBytes(32).toString("hex");
  prisma = new PrismaClient({ datasourceUrl: database.url });
});

after(async () => {
  await prisma?.$disconnect();
  await database?.remove();
});

beforeEach(async () => {
  await prisma.$executeRaw`TRUNCATE "user" CASCADE`;
});

/** Runs the compiled job as its own process, always outside development. */
function runJob({ password = PASSWORD, url = database.url } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [JOB], {
      env: {
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: url,
        DATABASE_CONNECTION_LIMIT: "2",
        DEMO_SELLER_PASSWORD: password,
      },
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function createdBy({ code, stdout, stderr }) {
  assert.equal(code, 0, stderr);
  assert.ok(!(stdout + stderr).includes(PASSWORD));

  return JSON.parse(stdout.trim().split("\n").at(-1)).created;
}

/** Rows of every table, so that nothing outside the catalog goes unnoticed. */
async function snapshot() {
  const tables = await prisma.$queryRaw`
    SELECT tablename::text AS name FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
    ORDER BY 1
  `;
  const rows = {};

  for (const { name } of tables) {
    const found = await prisma.$queryRawUnsafe(
      `SELECT to_jsonb(t) AS row FROM "${name}" t ORDER BY t."id"`,
    );

    if (found.length > 0) {
      rows[name] = found.map((record) => record.row);
    }
  }

  return rows;
}

test("the first run creates exactly the catalog and both stores can log in", async (t) => {
  assert.deepEqual(createdBy(await runJob()), EVERYTHING);

  const rows = await snapshot();

  assert.deepEqual(
    Object.fromEntries(
      Object.entries(rows).map(([name, found]) => [name, found.length]),
    ),
    { inventory: 12, inventory_movement: 12, product: 12, seller: 2, user: 2 },
  );

  for (const product of CATALOG) {
    const stored = await prisma.product.findUniqueOrThrow({
      where: { id: product.id },
      include: { inventory: { include: { movements: true } } },
    });
    const [movement] = stored.inventory.movements;

    assert.equal(stored.name, product.name);
    assert.equal(stored.priceInCents, product.priceInCents);
    assert.equal(stored.image, null);
    assert.equal(stored.isActive, true);
    assert.equal(stored.inventory.onHandQuantity, product.stock);
    assert.equal(stored.inventory.reservedQuantity, 0);
    assert.equal(stored.inventory.movements.length, 1);
    assert.deepEqual(
      [
        movement.movementType,
        movement.onHandDelta,
        movement.reservedDelta,
        movement.onHandAfter,
        movement.reservedAfter,
      ],
      ["RESTOCK", product.stock, 0, product.stock, 0],
    );
  }

  const { app } = require("../dist/server.js");
  const { UserService } = require("../dist/services/userService.js");
  const client = require("../dist/config/db.js").default;
  const listener = await new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });

  t.after(async () => {
    await new Promise((resolve) => listener.close(resolve));
    await client.$disconnect();
  });

  for (const store of DEMO_STORES) {
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: store.userId },
    });

    assert.match(store.email, /\.invalid$/);
    assert.equal(user.role, "SELLER");

    for (const [password, status] of [
      [PASSWORD, 200],
      [`${PASSWORD}x`, 401],
    ]) {
      const response = await fetch(
        `http://127.0.0.1:${listener.address().port}/users/login`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: store.email, password }),
        },
      );

      assert.equal(response.status, status);
    }
  }

  // The hash costs the same as the one of a common registration.
  const { id } = await new UserService().create({
    name: "Registered user",
    email: "registered@demo-test.invalid",
    password: PASSWORD,
    role: "CUSTOMER",
  });
  const costOf = async (userId) =>
    bcrypt.getRounds(
      (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).password,
    );

  assert.equal(await costOf(DEMO_STORES[0].userId), await costOf(id));
});

test("a later run keeps every change and only adds what is missing", async () => {
  createdBy(await runJob());

  const [edited, removed] = CATALOG;

  await prisma.user.updateMany({ data: { password: "changed-hash" } });
  await prisma.user.update({
    where: { id: DEMO_STORES[0].userId },
    data: {
      email: "renamed@demo-test.invalid",
      normalizedEmail: "renamed@demo-test.invalid",
    },
  });
  await prisma.seller.updateMany({ data: { description: "Edited" } });
  await prisma.product.update({
    where: { id: edited.id },
    data: { priceInCents: 1, name: "Edited", isActive: false },
  });
  await prisma.inventory.update({
    where: { id: edited.inventoryId },
    data: { onHandQuantity: 1, reservedQuantity: 1 },
  });

  const before = await snapshot();

  // Another password does not change the accounts that already exist.
  assert.deepEqual(
    createdBy(await runJob({ password: randomBytes(12).toString("hex") })),
    NOTHING,
  );
  assert.deepEqual((await Promise.all([runJob(), runJob()])).map(createdBy), [
    NOTHING,
    NOTHING,
  ]);
  assert.deepEqual(await snapshot(), before);

  await prisma.inventoryMovement.delete({ where: { id: removed.movementId } });
  await prisma.inventory.delete({ where: { id: removed.inventoryId } });
  await prisma.product.delete({ where: { id: removed.id } });
  assert.deepEqual(createdBy(await runJob()), {
    ...NOTHING,
    products: 1,
    inventories: 1,
  });
  assert.equal(await prisma.inventoryMovement.count(), 12);
});

test("two first runs at the same time create one catalog", async () => {
  const results = (await Promise.all([runJob(), runJob()])).map(createdBy);

  for (const [name, total] of Object.entries(EVERYTHING)) {
    assert.equal(results[0][name] + results[1][name], total, name);
  }

  assert.equal(await prisma.user.count(), 2);
  assert.equal(await prisma.product.count(), 12);
  assert.equal(await prisma.inventoryMovement.count(), 12);

  for (const product of CATALOG) {
    const inventory = await prisma.inventory.findUniqueOrThrow({
      where: { id: product.inventoryId },
    });

    assert.equal(inventory.onHandQuantity, product.stock);
  }
});

test("an e-mail of another user fails with a safe code and writes nothing", async () => {
  const { email } = DEMO_STORES[1];

  await prisma.user.create({
    data: {
      name: "Another user",
      email,
      normalizedEmail: email,
      password: "test",
      role: "CUSTOMER",
    },
  });

  const before = await snapshot();
  const { code, stdout, stderr } = await runJob();

  assert.equal(code, 1);
  assert.equal(JSON.parse(stderr).event, "demo.catalog.failed");
  assert.equal(JSON.parse(stderr).context.code, "DEMO_CATALOG_EMAIL_CONFLICT");
  assert.ok(!(stdout + stderr).includes(email));
  assert.ok(!(stdout + stderr).includes(PASSWORD));
  assert.deepEqual(await snapshot(), before);
});

test("an unacceptable password stops the job before the database", async () => {
  const example = dotenv.parse(
    fs.readFileSync(path.join(BACKEND, ".env.example"), "utf8"),
  ).DEMO_SELLER_PASSWORD;
  // Nothing answers here: reaching the database would log another failure.
  const url = "postgresql://unused:unused@127.0.0.1:5999/unused";

  for (const [password, reason] of [
    ["", /DEMO_SELLER_PASSWORD is required/],
    ["short-value", /at least 12 characters/],
    ["long-value-".repeat(7), /at most 72 bytes/],
    ["dev-seed-password", /published in the repository/],
    [example, /published in the repository/],
  ]) {
    const { code, stdout, stderr } = await runJob({ password, url });

    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^\[env\] demo-catalog not started: 1 /);
    assert.match(stderr, reason);
    assert.doesNotMatch(stderr, /demo\.catalog\.failed/);
    assert.ok(password === "" || !stderr.includes(password));
  }

  const unreachable = await runJob({ url });

  assert.equal(unreachable.code, 1);
  assert.equal(
    JSON.parse(unreachable.stderr).context.code,
    "DATABASE_UNAVAILABLE",
  );
});
