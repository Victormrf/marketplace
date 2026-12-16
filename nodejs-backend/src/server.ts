import { catalogTracing, stopTracing } from "./observability/tracing";
import express from "express";
import type { Server } from "node:http";
import prisma, { logDatabasePool } from "./config/db";
import path from "path";
import { userRoutes } from "./controllers/userController";
import { authRoutes } from "./controllers/authController";
import { customerRoutes } from "./controllers/customerController";
import { sellerRoutes } from "./controllers/sellerController";
import { productRoutes } from "./controllers/productController";
import { orderRoutes, sellerOrderRoutes } from "./controllers/orderController";
import { paymentRoutes } from "./controllers/paymentController";
import { reviewRoutes } from "./controllers/reviewController";
import { dashboardRoutes } from "./controllers/dashboardController";
import cors from "cors";
import { cartRoutes } from "./controllers/cartController";
import cookieParser from "cookie-parser";
import { deliveryRoutes } from "./controllers/deliveryController";
import { inventoryRoutes } from "./controllers/inventoryController";
import { customerAddressRoutes } from "./controllers/customerAddressController";
import { checkoutRoutes } from "./controllers/checkoutController";
import { refundRoutes } from "./controllers/refundController";
import { requestLogging } from "./middlewares/requestLogging";
import { logger } from "./utils/logger";
import { productDetailCacheRuntime } from "./cache/productDetailCache";
import { metrics, metricsHandler } from "./observability/metrics";
import {
  createPostgresCollector,
  readPostgresSnapshot,
} from "./observability/postgresMetrics";

import { liveness, readiness, checkDatabase } from "./observability/health";
import { instanceId, trustProxyHops } from "./config/instance";
import { createRateLimitRuntime } from "./middlewares/rateLimit";
import { ValidationError } from "./utils/customErrors";

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;
/** Exit code when in-flight requests outlived SHUTDOWN_TIMEOUT_MS. */
export const SHUTDOWN_TIMEOUT_EXIT_CODE = 3;
const RESOURCE_CLOSE_TIMEOUT_MS = 5_000;
/** After the deadline the stuck requests are abandoned: close resources quickly. */
const RESOURCE_CLOSE_AFTER_TIMEOUT_MS = 1_000;

/**
 * SHUTDOWN_TIMEOUT_MS: how long a stopping instance waits for in-flight
 * requests. The default (15 s) is above the 9.6 s worst case of a request
 * that calls a provider.
 */
export function shutdownTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.SHUTDOWN_TIMEOUT_MS;

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_SHUTDOWN_TIMEOUT_MS;
  }

  const value = Number(raw);

  if (!/^\d+$/.test(raw.trim()) || value < 1_000 || value > 120_000) {
    throw new ValidationError(
      "SHUTDOWN_TIMEOUT_MS must be an integer between 1000 and 120000",
    );
  }

  return value;
}

/**
 * Stops accepting connections and waits for the open ones to finish, up to
 * `timeoutMs`. Keep-alive sockets are closed as soon as they become idle.
 * Resolves true when every connection ended, false when the deadline won.
 */
export function drainServer(
  server: Server,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (drained: boolean) => {
      if (settled) {
        return;
      }

      settled = true;
      clearInterval(idleSweep);
      clearTimeout(deadline);
      resolve(drained);
    };
    const idleSweep = setInterval(() => server.closeIdleConnections(), 250);
    const deadline = setTimeout(() => finish(false), timeoutMs);

    server.close(() => finish(true));
    server.closeIdleConnections();
  });
}

const app = express();
const shutdownDeadlineMs = shutdownTimeoutMs();
let draining = false;
let inFlight = 0;
const proxyHops = trustProxyHops();
const currentInstance = instanceId();
// Off by default; with RATE_LIMIT_ENABLED=true it counts in the cache Redis.
const rateLimits = createRateLimitRuntime();

if (proxyHops > 0) {
  // req.ip becomes the client address from X-Forwarded-For, behind that many proxies.
  app.set("trust proxy", proxyHops);
}
app.use((_req, res, next) => {
  inFlight += 1;
  res.once("close", () => {
    inFlight -= 1;
  });
  if (draining) {
    // The client (or nginx) must not reuse this connection to reach us again.
    res.setHeader("Connection", "close");
  }
  next();
});
if (currentInstance) {
  app.use((_req, res, next) => {
    res.setHeader("X-Instance-Id", currentInstance);
    next();
  });
}
app.use(catalogTracing);
app.use(requestLogging());
if (metrics.enabled) {
  app.get("/metrics", metricsHandler());
}
app.get("/health/live", liveness);
app.get(
  "/health/ready",
  readiness(
    () => checkDatabase(prisma),
    1500,
    1000,
    () => draining,
  ),
);
app.use(express.json());

const PORT = process.env.PORT || 8000;

app.get("/", (req, res) => {
  res.send("Server running on port 8000");
});

if (process.env.NODE_ENV !== "production") {
  const docsDirectory = path.resolve(__dirname, "../docs");

  app.get("/docs", (_req, res) => {
    res.sendFile(path.join(docsDirectory, "index.html"));
  });

  app.get("/docs/", (_req, res) => {
    res.sendFile(path.join(docsDirectory, "index.html"));
  });

  app.get("/docs/openapi.yaml", (_req, res) => {
    res.type("application/yaml; charset=utf-8");
    res.sendFile(path.join(docsDirectory, "openapi.yaml"));
  });
}

app.use(
  cors({
    origin: ["http://localhost:3000", "https://v-market-one.vercel.app"], // frontend Next.js
    credentials: true,
  }),
);

app.use(cookieParser());

if (rateLimits.enabled) {
  // Before the routers, so a blocked request never reaches the handler.
  app.post("/users/login", rateLimits.login);
  app.post("/checkout", rateLimits.checkout);
  app.post("/orders/:orderId/payment-attempts", rateLimits.paymentAttempt);
}

app.use("/users", authRoutes);
app.use("/users", userRoutes);
app.use("/customers/addresses", customerAddressRoutes);
app.use("/customers", customerRoutes);
app.use("/sellers", sellerRoutes);
app.use("/cart", cartRoutes);
app.use("/products", productRoutes);
app.use("/orders", orderRoutes);
app.use("/seller-orders", sellerOrderRoutes);
app.use("/", paymentRoutes);
app.use("/", refundRoutes);
app.use("/", reviewRoutes);
app.use("/dashboard", dashboardRoutes);
app.use("/", deliveryRoutes);
app.use("/inventory", inventoryRoutes);
app.use("/checkout", checkoutRoutes);

const postgresCollector = createPostgresCollector(() =>
  readPostgresSnapshot(prisma),
);
let httpServer: Server | undefined;
let shuttingDown = false;

async function closeResources() {
  // Stop collection before closing Prisma; importing app does not start a poller.
  await postgresCollector.stop();
  await stopTracing();
  await productDetailCacheRuntime.close();
  await rateLimits.close();
  await prisma.$disconnect();
}

/**
 * Graceful stop: readiness turns 503, no new connections are accepted, and
 * in-flight requests get up to SHUTDOWN_TIMEOUT_MS to finish. Past the
 * deadline the process exits anyway, with SHUTDOWN_TIMEOUT_EXIT_CODE.
 */
export async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  draining = true;

  const started = Date.now();

  logger.info("server.stopping", { count: inFlight });

  const drained = httpServer
    ? await drainServer(httpServer, shutdownDeadlineMs)
    : true;

  if (!drained) {
    logger.error("server.shutdown.timeout", {
      code: "SHUTDOWN_TIMEOUT",
      count: inFlight,
      durationMs: Date.now() - started,
    });
    httpServer?.closeAllConnections();
  }

  let deadline: ReturnType<typeof setTimeout> | undefined;

  await Promise.race([
    closeResources().catch(() => undefined),
    new Promise((resolve) => {
      deadline = setTimeout(
        resolve,
        drained ? RESOURCE_CLOSE_TIMEOUT_MS : RESOURCE_CLOSE_AFTER_TIMEOUT_MS,
      );
    }),
  ]);
  clearTimeout(deadline);

  if (drained) {
    logger.info("server.stopped", { durationMs: Date.now() - started });
  }

  process.exit(drained ? 0 : SHUTDOWN_TIMEOUT_EXIT_CODE);
}

/** Starts the HTTP listener used by shutdown(); `host` defaults to all interfaces. */
export function listen(
  port: number,
  host: string | undefined,
  onListening: () => void,
): Server {
  httpServer = host
    ? app.listen(port, host, onListening)
    : app.listen(port, onListening);

  return httpServer;
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

if (require.main === module) {
  listen(Number(PORT), undefined, () => {
    postgresCollector.start();
    logDatabasePool();
    logger.info("server.started", { port: Number(PORT) });
  });
}

export { app, rateLimits };
