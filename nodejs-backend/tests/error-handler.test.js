const { randomBytes } = require("node:crypto");

process.env.JWT_SECRET = randomBytes(32).toString("hex");

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { Prisma } = require("@prisma/client");

const { app } = require("../dist/server.js");
const { errorHandler } = require("../dist/middlewares/errorHandler.js");
const { requestLogging } = require("../dist/middlewares/requestLogging.js");
const { createLogger } = require("../dist/utils/logger.js");

const SECRET = "private-detail";

async function listen(t, target) {
  const server = target.listen(0, "127.0.0.1");

  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });

  return `http://127.0.0.1:${server.address().port}`;
}

/** Everything the process prints while `action` runs, plus the logger lines. */
async function captureOutput(t, action) {
  const printed = [];
  const record = (...args) => {
    printed.push(args.map(String).join(" "));
    return true;
  };
  const mocks = [
    t.mock.method(console, "error", record),
    t.mock.method(process.stderr, "write", record),
  ];

  try {
    return { result: await action(), printed };
  } finally {
    mocks.forEach((mock) => mock.mock.restore());
  }
}

/** App whose only route fails with `error`, in the same order as server.ts. */
function failingApp(error, lines, beforeError) {
  const failing = express();
  const log = createLogger({ sink: (line) => lines.push(JSON.parse(line)) });

  // Express prints unhandled errors unless its env is "test".
  failing.set("env", "development");
  failing.use(requestLogging(log));
  failing.get("/", (_req, res, next) => {
    beforeError?.(res);
    next(error);
  });
  failing.use(errorHandler(log));

  return failing;
}

async function answerTo(t, error) {
  const lines = [];
  const base = await listen(t, failingApp(error, lines));
  const { result, printed } = await captureOutput(t, async () => {
    const response = await fetch(base);

    return {
      status: response.status,
      retryAfter: response.headers.get("retry-after"),
      type: response.headers.get("content-type"),
      text: await response.text(),
    };
  });

  assert.match(result.type, /^application\/json/);
  assert.doesNotMatch(result.text, new RegExp(`${SECRET}|stack|at .*\\.js`));
  assert.doesNotMatch(JSON.stringify(lines), new RegExp(SECRET));
  assert.deepEqual(printed, []);

  const events = lines.filter(({ event }) => event === "http.error.unhandled");

  assert.equal(events.length, 1);

  return {
    status: result.status,
    retryAfter: result.retryAfter,
    body: JSON.parse(result.text),
    log: events[0],
  };
}

const httpError = (fields) => Object.assign(new Error(SECRET), fields);

test("malformed and oversized JSON answer 400 and 413 in the real app", async (t) => {
  const base = await listen(t, app);
  const { result, printed } = await captureOutput(t, async () => {
    const answers = [];

    for (const body of [
      `{"password":"${SECRET}"`,
      JSON.stringify({ value: SECRET.repeat(10_000) }),
    ]) {
      const response = await fetch(`${base}/users/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });

      answers.push([response.status, await response.json()]);
    }

    return answers;
  });

  assert.deepEqual(result, [
    [400, { error: "Invalid JSON body" }],
    [413, { error: "Request body too large" }],
  ]);
  assert.doesNotMatch(printed.join("\n"), new RegExp(`${SECRET}|SyntaxError`));
});

test("an unknown route of the real app keeps the default 404", async (t) => {
  const response = await fetch(`${await listen(t, app)}/no-such-route`);

  assert.equal(response.status, 404);
  assert.match(response.headers.get("content-type"), /^text\/html/);
});

test("another 4xx error keeps its status with a generic message", async (t) => {
  for (const fields of [{ status: 415 }, { statusCode: 422 }]) {
    const answer = await answerTo(t, httpError(fields));

    assert.equal(answer.status, fields.status ?? fields.statusCode);
    assert.deepEqual(answer.body, { error: "Invalid request" });
    assert.equal(answer.log.level, "warn");
    assert.equal(answer.log.context.code, "HTTP_CLIENT_ERROR");
  }
});

test("an exhausted pool answers the retryable 503", async (t) => {
  const answer = await answerTo(
    t,
    new Prisma.PrismaClientKnownRequestError(SECRET, {
      code: "P2024",
      clientVersion: "test",
    }),
  );

  assert.equal(answer.status, 503);
  assert.equal(answer.retryAfter, "2");
  assert.deepEqual(answer.body, { error: "Service temporarily unavailable" });
  assert.equal(answer.log.context.code, "DATABASE_TIMEOUT");
});

test("anything else answers a generic 500", async (t) => {
  for (const error of [
    new Error(SECRET),
    SECRET,
    { message: SECRET, http_code: 400 },
    httpError({ status: 502 }),
    httpError({ status: "400" }),
    httpError({ status: 200 }),
  ]) {
    const answer = await answerTo(t, error);

    assert.equal(answer.status, 500);
    assert.deepEqual(answer.body, { message: "Internal Server Error" });
    assert.equal(answer.log.level, "error");
  }
});

test("the log has only safe fields and the request id", async (t) => {
  const { log } = await answerTo(t, httpError({ status: 400, body: SECRET }));

  assert.deepEqual(Object.keys(log.context).sort(), [
    "code",
    "method",
    "requestId",
    "status",
  ]);
  assert.equal(log.context.method, "GET");
  assert.equal(log.context.status, 400);
});

test("after the headers were sent the connection is closed, without details", async (t) => {
  const lines = [];
  const base = await listen(
    t,
    failingApp(new Error(SECRET), lines, (res) => {
      res.status(200).write("partial");
    }),
  );
  const { printed } = await captureOutput(t, async () => {
    const response = await fetch(base);

    assert.equal(response.status, 200);
    await assert.rejects(response.text());
  });

  assert.equal(
    lines.filter(({ event }) => event === "http.error.unhandled").length,
    1,
  );
  assert.doesNotMatch(JSON.stringify([lines, printed]), new RegExp(SECRET));
});
