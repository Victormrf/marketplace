// One API instance behind the local load balancer (step 10.2). Started by
// scripts/api-instances.js with IPC; never run it by hand.
const { app, rateLimits } = require("../dist/server");
const { default: prisma, logDatabasePool } = require("../dist/config/db");
const {
  productDetailCacheRuntime,
} = require("../dist/cache/productDetailCache");

const port = Number(process.env.PORT);
const host = process.env.API_INSTANCE_HOST || "127.0.0.1";

if (!Number.isInteger(port) || port < 8061 || port > 8069) {
  throw new Error("API instances use the dedicated ports 8061-8069");
}

let stopping = false;

const server = app.listen(port, host, () => {
  logDatabasePool();
  process.send?.({ type: "ready", port });
});

/** Closes the listener and the shared clients; in-flight requests finish first. */
async function stop() {
  if (stopping) {
    return;
  }

  stopping = true;

  await new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections();
  });
  await rateLimits.close();
  await productDetailCacheRuntime.close();
  await prisma.$disconnect();
  process.exit(0);
}

process.on("message", (message) => {
  if (message?.type === "stop") {
    void stop();
  }
});
// The supervisor went away: never leave an orphan instance behind.
process.on("disconnect", () => void stop());
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
