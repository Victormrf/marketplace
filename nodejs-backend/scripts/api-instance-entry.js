// One API instance behind the local load balancer (steps 10.2 and 10.3).
// Started by scripts/api-instances.js with IPC; never run it by hand.
//
// Stopping: the IPC message { type: "stop" } runs the graceful shutdown of
// src/server.ts (readiness 503, no new connections, in-flight requests get
// SHUTDOWN_TIMEOUT_MS). On Windows this is the only graceful path: SIGTERM
// sent by another process ends the process without running any handler.
const { listen, shutdown } = require("../dist/server");
const { logDatabasePool } = require("../dist/config/db");

const port = Number(process.env.PORT);
const host = process.env.API_INSTANCE_HOST || "127.0.0.1";

if (!Number.isInteger(port) || port < 8061 || port > 8069) {
  throw new Error("API instances use the dedicated ports 8061-8069");
}

listen(port, host, () => {
  logDatabasePool();
  process.send?.({ type: "ready", port, pid: process.pid });
});

process.on("message", (message) => {
  if (message?.type === "stop") {
    void shutdown();
  }
});
// The supervisor went away: never leave an orphan instance behind.
process.on("disconnect", () => void shutdown());
