// Child process for provider HTTP tests: the provider instances are built at
// module load from environment variables, so each configuration needs its own
// process. Sends the requests in order and prints one JSON line with the answers.
const jwt = require("jsonwebtoken");
const { app } = require("../../dist/server.js");

async function main() {
  const kind = process.env.PROVIDER_HTTP_KIND;
  const targets = process.env.PROVIDER_HTTP_TARGETS.split(",");
  const token = jwt.sign(
    { sub: process.env.PROVIDER_HTTP_USER_ID },
    process.env.JWT_SECRET,
  );
  const server = app.listen(0);

  await new Promise((resolve) => server.once("listening", resolve));

  const port = server.address().port;
  const answers = [];

  try {
    for (const target of targets) {
      const url =
        kind === "payment"
          ? `http://127.0.0.1:${port}/orders/${target}/payment-attempts`
          : `http://127.0.0.1:${port}/payment-attempts/${target}/refunds`;
      const body =
        kind === "payment" ? { method: "PIX" } : { amountInCents: 500 };
      const startedAt = performance.now();
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });

      answers.push({
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
        body: await response.json(),
        ms: Math.round(performance.now() - startedAt),
      });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  process.stdout.write(`${JSON.stringify(answers)}\n`);
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
