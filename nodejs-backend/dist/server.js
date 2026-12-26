"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.rateLimits = exports.app = exports.SHUTDOWN_TIMEOUT_EXIT_CODE = exports.shutdownTimeoutMs = exports.DEFAULT_SHUTDOWN_TIMEOUT_MS = void 0;
exports.drainServer = drainServer;
exports.shutdown = shutdown;
exports.listen = listen;
// First import: loads .env and validates the environment before any other module reads it.
require("./config/bootstrap");
const tracing_1 = require("./observability/tracing");
const express_1 = __importDefault(require("express"));
const db_1 = __importStar(require("./config/db"));
const path_1 = __importDefault(require("path"));
const userController_1 = require("./controllers/userController");
const authController_1 = require("./controllers/authController");
const customerController_1 = require("./controllers/customerController");
const sellerController_1 = require("./controllers/sellerController");
const productController_1 = require("./controllers/productController");
const orderController_1 = require("./controllers/orderController");
const paymentController_1 = require("./controllers/paymentController");
const reviewController_1 = require("./controllers/reviewController");
const dashboardController_1 = require("./controllers/dashboardController");
const cors_1 = __importDefault(require("cors"));
const cartController_1 = require("./controllers/cartController");
const cookie_parser_1 = __importDefault(require("cookie-parser"));
const deliveryController_1 = require("./controllers/deliveryController");
const inventoryController_1 = require("./controllers/inventoryController");
const customerAddressController_1 = require("./controllers/customerAddressController");
const checkoutController_1 = require("./controllers/checkoutController");
const refundController_1 = require("./controllers/refundController");
const requestLogging_1 = require("./middlewares/requestLogging");
const logger_1 = require("./utils/logger");
const productDetailCache_1 = require("./cache/productDetailCache");
const metrics_1 = require("./observability/metrics");
const postgresMetrics_1 = require("./observability/postgresMetrics");
const health_1 = require("./observability/health");
const cors_2 = require("./config/cors");
const instance_1 = require("./config/instance");
const shutdown_1 = require("./config/shutdown");
const rateLimit_1 = require("./middlewares/rateLimit");
const errorHandler_1 = require("./middlewares/errorHandler");
const securityHeaders_1 = require("./middlewares/securityHeaders");
var shutdown_2 = require("./config/shutdown");
Object.defineProperty(exports, "DEFAULT_SHUTDOWN_TIMEOUT_MS", { enumerable: true, get: function () { return shutdown_2.DEFAULT_SHUTDOWN_TIMEOUT_MS; } });
Object.defineProperty(exports, "shutdownTimeoutMs", { enumerable: true, get: function () { return shutdown_2.shutdownTimeoutMs; } });
/** Exit code when in-flight requests outlived SHUTDOWN_TIMEOUT_MS. */
exports.SHUTDOWN_TIMEOUT_EXIT_CODE = 3;
const RESOURCE_CLOSE_TIMEOUT_MS = 5000;
/** After the deadline the stuck requests are abandoned: close resources quickly. */
const RESOURCE_CLOSE_AFTER_TIMEOUT_MS = 1000;
/**
 * Stops accepting connections and waits for the open ones to finish, up to
 * `timeoutMs`. Keep-alive sockets are closed as soon as they become idle.
 * Resolves true when every connection ended, false when the deadline won.
 */
function drainServer(server, timeoutMs) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (drained) => {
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
const app = (0, express_1.default)();
exports.app = app;
const docsEnabled = process.env.NODE_ENV !== "production";
app.disable("x-powered-by");
app.use((0, securityHeaders_1.securityHeaders)({ docsEnabled }));
const shutdownDeadlineMs = (0, shutdown_1.shutdownTimeoutMs)();
let draining = false;
let inFlight = 0;
const proxyHops = (0, instance_1.trustProxyHops)();
const currentInstance = (0, instance_1.instanceId)();
// Off by default; with RATE_LIMIT_ENABLED=true it counts in the cache Redis.
const rateLimits = (0, rateLimit_1.createRateLimitRuntime)();
exports.rateLimits = rateLimits;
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
app.use(tracing_1.catalogTracing);
app.use((0, requestLogging_1.requestLogging)());
if (metrics_1.metrics.enabled) {
    app.get("/metrics", (0, metrics_1.metricsHandler)());
}
app.get("/health/live", health_1.liveness);
app.get("/health/ready", (0, health_1.readiness)(() => (0, health_1.checkDatabase)(db_1.default), 1500, 1000, () => draining));
app.use(express_1.default.json());
const PORT = process.env.PORT || 8000;
app.get("/", (req, res) => {
    res.send("Server running on port 8000");
});
if (docsEnabled) {
    const docsDirectory = path_1.default.resolve(__dirname, "../docs");
    app.get("/docs", (_req, res) => {
        res.sendFile(path_1.default.join(docsDirectory, "index.html"));
    });
    app.get("/docs/", (_req, res) => {
        res.sendFile(path_1.default.join(docsDirectory, "index.html"));
    });
    app.get("/docs/openapi.yaml", (_req, res) => {
        res.type("application/yaml; charset=utf-8");
        res.sendFile(path_1.default.join(docsDirectory, "openapi.yaml"));
    });
}
const allowedOrigins = (0, cors_2.corsAllowedOrigins)();
if (allowedOrigins.length > 0) {
    app.use((0, cors_1.default)({ origin: allowedOrigins, credentials: true }));
}
app.use((0, cookie_parser_1.default)());
if (rateLimits.enabled) {
    // Before the routers, so a blocked request never reaches the handler.
    app.post("/users/login", rateLimits.login);
    app.post("/users/register", rateLimits.register);
    app.post("/checkout", rateLimits.checkout);
    app.post("/orders/:orderId/payment-attempts", rateLimits.paymentAttempt);
}
app.use("/users", authController_1.authRoutes);
app.use("/users", userController_1.userRoutes);
app.use("/customers/addresses", customerAddressController_1.customerAddressRoutes);
app.use("/customers", customerController_1.customerRoutes);
app.use("/sellers", sellerController_1.sellerRoutes);
app.use("/cart", cartController_1.cartRoutes);
app.use("/products", productController_1.productRoutes);
app.use("/orders", orderController_1.orderRoutes);
app.use("/seller-orders", orderController_1.sellerOrderRoutes);
app.use("/", paymentController_1.paymentRoutes);
app.use("/", refundController_1.refundRoutes);
app.use("/", reviewController_1.reviewRoutes);
app.use("/dashboard", dashboardController_1.dashboardRoutes);
app.use("/", deliveryController_1.deliveryRoutes);
app.use("/inventory", inventoryController_1.inventoryRoutes);
app.use("/checkout", checkoutController_1.checkoutRoutes);
// After every route: whatever they did not handle ends here.
app.use((0, errorHandler_1.errorHandler)());
const postgresCollector = (0, postgresMetrics_1.createPostgresCollector)(() => (0, postgresMetrics_1.readPostgresSnapshot)(db_1.default));
let httpServer;
let shuttingDown = false;
function closeResources() {
    return __awaiter(this, void 0, void 0, function* () {
        // Stop collection before closing Prisma; importing app does not start a poller.
        yield postgresCollector.stop();
        yield (0, tracing_1.stopTracing)();
        yield productDetailCache_1.productDetailCacheRuntime.close();
        yield rateLimits.close();
        yield db_1.default.$disconnect();
    });
}
/**
 * Graceful stop: readiness turns 503, no new connections are accepted, and
 * in-flight requests get up to SHUTDOWN_TIMEOUT_MS to finish. Past the
 * deadline the process exits anyway, with SHUTDOWN_TIMEOUT_EXIT_CODE.
 */
function shutdown() {
    return __awaiter(this, void 0, void 0, function* () {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        draining = true;
        const started = Date.now();
        logger_1.logger.info("server.stopping", { count: inFlight });
        const drained = httpServer
            ? yield drainServer(httpServer, shutdownDeadlineMs)
            : true;
        if (!drained) {
            logger_1.logger.error("server.shutdown.timeout", {
                code: "SHUTDOWN_TIMEOUT",
                count: inFlight,
                durationMs: Date.now() - started,
            });
            httpServer === null || httpServer === void 0 ? void 0 : httpServer.closeAllConnections();
        }
        let deadline;
        yield Promise.race([
            closeResources().catch(() => undefined),
            new Promise((resolve) => {
                deadline = setTimeout(resolve, drained ? RESOURCE_CLOSE_TIMEOUT_MS : RESOURCE_CLOSE_AFTER_TIMEOUT_MS);
            }),
        ]);
        clearTimeout(deadline);
        if (drained) {
            logger_1.logger.info("server.stopped", { durationMs: Date.now() - started });
        }
        process.exit(drained ? 0 : exports.SHUTDOWN_TIMEOUT_EXIT_CODE);
    });
}
/** Starts the HTTP listener used by shutdown(); `host` defaults to all interfaces. */
function listen(port, host, onListening) {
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
        (0, db_1.logDatabasePool)();
        logger_1.logger.info("server.started", { port: Number(PORT) });
    });
}
