const assert = require("node:assert/strict");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { after, before, test: nodeTest } = require("node:test");
const { PrismaClient } = require("@prisma/client");

const url = new URL(
  process.env.TEST_DATABASE_URL ||
    "postgresql://marketplace_dev:marketplace_dev_password@localhost:5433/marketplace_dev",
);

if (
  !["localhost", "127.0.0.1"].includes(url.hostname) ||
  url.port !== "5433" ||
  url.pathname !== "/marketplace_dev"
) {
  throw new Error("Provider HTTP tests require localhost:5433/marketplace_dev");
}

process.env.DATABASE_URL = url.toString();

const prisma = new PrismaClient();
const test = (name, fn) => nodeTest(name, { concurrency: false }, fn);
const JWT_SECRET = "provider-resilience-http-secret";

const id = (suffix) =>
  `95000000-0000-0000-0000-${String(suffix).padStart(12, "0")}`;
const I = { user: id(1), customer: id(2) };
const email = "provider-resilience-http@local.invalid";
const paymentOrders = [11, 12, 13, 14, 15].map(id);
const refundOrders = [21, 22, 23, 24, 25, 26, 27].map(id);
const refundAttempts = [31, 32, 33, 34, 35, 36, 37].map(id);

async function clean() {
  const orders = [...paymentOrders, ...refundOrders];

  await prisma.$transaction(async (tx) => {
    await tx.refund.deleteMany({
      where: { paymentAttemptId: { in: refundAttempts } },
    });
    await tx.paymentAttempt.deleteMany({ where: { orderId: { in: orders } } });
    await tx.orderStatusHistory.deleteMany({
      where: { orderId: { in: orders } },
    });
    await tx.order.deleteMany({ where: { id: { in: orders } } });
    await tx.customerProfile.deleteMany({ where: { id: I.customer } });
    await tx.user.deleteMany({ where: { id: I.user } });
  });
}

async function fixtures() {
  await prisma.user.create({
    data: {
      id: I.user,
      name: "Provider Resilience HTTP",
      email,
      normalizedEmail: email,
      password: "test",
      role: "CUSTOMER",
    },
  });
  await prisma.customerProfile.create({
    data: { id: I.customer, userId: I.user },
  });
  await prisma.order.createMany({
    data: [
      ...paymentOrders.map((orderId) => ({
        id: orderId,
        customerId: I.customer,
        status: "PENDING_PAYMENT",
        subtotalInCents: 1000,
        totalInCents: 1000,
        currency: "BRL",
      })),
      ...refundOrders.map((orderId) => ({
        id: orderId,
        customerId: I.customer,
        status: "CONFIRMED",
        subtotalInCents: 1000,
        totalInCents: 1000,
        currency: "BRL",
      })),
    ],
  });
  await prisma.paymentAttempt.createMany({
    data: refundAttempts.map((attemptId, index) => ({
      id: attemptId,
      orderId: refundOrders[index],
      provider: "DEV_SIMULATOR",
      providerReference: `dev_http_${attemptId}`,
      method: "PIX",
      status: "CAPTURED",
      amountInCents: 1000,
      currency: "BRL",
      capturedAt: new Date("2026-12-01T00:00:00.000Z"),
    })),
  });
}

/** Runs the requests in a fresh API process configured only by environment. */
function requestInChild(kind, targets, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(__dirname, "helpers", "provider-http-request.js")],
      {
        cwd: path.join(__dirname, ".."),
        env: {
          ...process.env,
          NODE_ENV: "development",
          LOG_LEVEL: "error",
          JWT_SECRET,
          DATABASE_URL: url.toString(),
          PROVIDER_HTTP_KIND: kind,
          PROVIDER_HTTP_TARGETS: targets.join(","),
          PROVIDER_HTTP_USER_ID: I.user,
          PROVIDER_RETRY_BASE_DELAY_MS: "0",
          PROVIDER_RETRY_MAX_DELAY_MS: "0",
          ...env,
        },
      },
    );
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`child exited with ${code}: ${stderr.slice(-500)}`));
        return;
      }

      resolve(JSON.parse(stdout.trim().split("\n").pop()));
    });
  });
}

function assertAnswer(answer, status, code, retryAfter = null) {
  assert.equal(answer.status, status, JSON.stringify(answer));
  assert.equal(answer.body.code, code);
  assert.equal(answer.retryAfter, retryAfter);
  assert.deepEqual(Object.keys(answer.body).sort(), ["code", "error"]);
}

before(async () => {
  await clean();
  await fixtures();
});

after(async () => {
  await clean();
  await prisma.$disconnect();
});

test("payment decline answers 402 and fails the attempt", async () => {
  const [answer] = await requestInChild("payment", [paymentOrders[0]], {
    PAYMENT_PROVIDER_SCENARIO: "decline",
  });

  assertAnswer(answer, 402, "PAYMENT_DECLINED");

  const stored = await prisma.paymentAttempt.findFirst({
    where: { orderId: paymentOrders[0] },
  });

  assert.equal(stored.status, "FAILED");
});

test("payment unavailable after the attempts answers 503 with Retry-After", async () => {
  const [answer] = await requestInChild("payment", [paymentOrders[1]], {
    PAYMENT_PROVIDER_SCENARIO: "unavailable",
  });

  assertAnswer(answer, 503, "PAYMENT_PROVIDER_UNAVAILABLE", "5");
});

test("payment unknown answers 504, then the open breaker answers 503", async () => {
  const answers = await requestInChild(
    "payment",
    [paymentOrders[2], paymentOrders[3]],
    {
      PAYMENT_PROVIDER_SCENARIO: "unknown",
      PROVIDER_BREAKER_FAILURE_THRESHOLD: "1",
    },
  );

  assertAnswer(answers[0], 504, "PAYMENT_AWAITING_CONFIRMATION");
  assert.match(answers[0].body.error, /awaiting confirmation/);
  assertAnswer(answers[1], 503, "PAYMENT_PROVIDER_UNAVAILABLE", "30");
});

test("payment timeout answers 504 at the configured timeout", async () => {
  const [answer] = await requestInChild("payment", [paymentOrders[4]], {
    PAYMENT_PROVIDER_SCENARIO: "hang",
    PROVIDER_TIMEOUT_MS: "200",
  });

  assertAnswer(answer, 504, "PAYMENT_AWAITING_CONFIRMATION");
  assert.ok(answer.ms >= 200 && answer.ms < 5000, `${answer.ms} ms`);
});

test("refund decline and definitive failure answer 422", async () => {
  const [declined] = await requestInChild("refund", [refundAttempts[0]], {
    REFUND_PROVIDER_SCENARIO: "decline",
  });
  const [failed] = await requestInChild("refund", [refundAttempts[1]], {
    REFUND_PROVIDER_SCENARIO: "definitive_failure",
  });

  assertAnswer(declined, 422, "REFUND_DECLINED");
  assertAnswer(failed, 422, "REFUND_FAILED");
});

test("refund unavailable, open breaker and timeout answer 503 and 504", async () => {
  const [unavailable] = await requestInChild("refund", [refundAttempts[2]], {
    REFUND_PROVIDER_SCENARIO: "unavailable",
  });
  const breaker = await requestInChild(
    "refund",
    [refundAttempts[3], refundAttempts[4]],
    {
      REFUND_PROVIDER_SCENARIO: "unknown",
      PROVIDER_BREAKER_FAILURE_THRESHOLD: "1",
      PROVIDER_BREAKER_OPEN_MS: "5000",
    },
  );
  const [timeout] = await requestInChild("refund", [refundAttempts[5]], {
    REFUND_PROVIDER_SCENARIO: "hang",
    PROVIDER_TIMEOUT_MS: "200",
  });

  assertAnswer(unavailable, 503, "REFUND_PROVIDER_UNAVAILABLE", "5");
  assertAnswer(breaker[0], 504, "REFUND_AWAITING_CONFIRMATION");
  assertAnswer(breaker[1], 503, "REFUND_PROVIDER_UNAVAILABLE", "5");
  assertAnswer(timeout, 504, "REFUND_AWAITING_CONFIRMATION");
});

test("success still answers 201 through the decorator", async () => {
  const [answer] = await requestInChild("refund", [refundAttempts[6]], {});

  assert.equal(answer.status, 201);
  assert.equal(answer.body.status, "COMPLETED");
});
