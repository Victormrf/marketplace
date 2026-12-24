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
Object.defineProperty(exports, "__esModule", { value: true });
// First import: loads .env and validates the environment before any other module reads it.
require("../config/bootstrap");
const db_1 = __importStar(require("../config/db"));
const deliveryQueue_1 = require("./deliveryQueue");
const deliveryDiscovery_1 = require("./deliveryDiscovery");
const logger_1 = require("../utils/logger");
function main() {
    return __awaiter(this, void 0, void 0, function* () {
        const action = process.argv[2];
        if (!["configure", "status", "remove", "worker"].includes(action)) {
            throw new Error("Explicit discovery action required");
        }
        const interval = action === "configure" ? (0, deliveryDiscovery_1.discoveryInterval)() : undefined;
        if (action === "worker" && !process.env.DATABASE_URL) {
            throw new Error("Explicit database configuration required");
        }
        const config = (0, deliveryQueue_1.deliveryQueueConfig)();
        const queue = (0, deliveryDiscovery_1.createDiscoveryQueue)(config);
        let progression;
        let worker;
        let stopping = false;
        const disconnect = () => __awaiter(this, void 0, void 0, function* () {
            const queues = progression ? [queue, progression] : [queue];
            const results = yield Promise.allSettled(queues.map((connection) => __awaiter(this, void 0, void 0, function* () {
                try {
                    yield (0, deliveryQueue_1.queueDeadline)(connection.close(), 4000);
                }
                catch (error) {
                    yield connection.disconnect();
                    throw error;
                }
            })));
            yield db_1.default.$disconnect();
            if (results.some((result) => result.status === "rejected")) {
                throw new Error("Discovery shutdown incomplete");
            }
        });
        const stop = () => __awaiter(this, void 0, void 0, function* () {
            if (stopping) {
                return;
            }
            stopping = true;
            const normal = worker
                ? yield (0, deliveryQueue_1.closeDeliveryWorker)(worker, disconnect)
                : yield (0, deliveryQueue_1.queueDeadline)(disconnect(), 5000).then(() => true, () => false);
            if (!normal) {
                logger_1.logger.error("delivery.discovery.stopped", {
                    code: "WORKER_SHUTDOWN_INCOMPLETE",
                });
                yield Promise.allSettled([queue.disconnect(), progression === null || progression === void 0 ? void 0 : progression.disconnect()]);
            }
            if (normal) {
                logger_1.logger.info("delivery.discovery.stopped");
            }
            process.exit(normal ? 0 : 1);
        });
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        try {
            yield (0, deliveryQueue_1.queueDeadline)(queue.waitUntilReady(), 5000);
            if (action === "configure") {
                yield (0, deliveryDiscovery_1.configureDiscoveryScheduler)(queue, interval);
            }
            else if (action === "remove") {
                yield (0, deliveryDiscovery_1.removeDiscoveryScheduler)(queue);
            }
            else if (action === "status") {
                const scheduler = yield queue.getJobScheduler(deliveryDiscovery_1.DISCOVERY_SCHEDULER);
                console.log(JSON.stringify({
                    scheduler: scheduler
                        ? {
                            id: deliveryDiscovery_1.DISCOVERY_SCHEDULER,
                            every: scheduler.every,
                            next: scheduler.next,
                        }
                        : null,
                    globalConcurrency: yield queue.getGlobalConcurrency(),
                    counts: yield queue.getJobCounts("waiting", "active", "delayed", "completed", "failed"),
                }));
            }
            else {
                progression = (0, deliveryQueue_1.createDeliveryQueue)(config);
                yield (0, deliveryQueue_1.queueDeadline)(progression.waitUntilReady(), 5000);
                (0, db_1.logDatabasePool)();
                worker = yield (0, deliveryDiscovery_1.createDiscoveryWorker)(config, queue, progression);
                yield (0, deliveryQueue_1.queueDeadline)(worker.waitUntilReady(), 5000);
                yield worker.run();
            }
        }
        finally {
            process.off("SIGINT", stop);
            process.off("SIGTERM", stop);
            if (worker) {
                const closed = yield (0, deliveryQueue_1.closeDeliveryWorker)(worker, disconnect);
                if (!closed) {
                    logger_1.logger.error("delivery.discovery.stopped", {
                        code: "WORKER_SHUTDOWN_INCOMPLETE",
                    });
                    yield Promise.allSettled([
                        queue.disconnect(),
                        progression === null || progression === void 0 ? void 0 : progression.disconnect(),
                    ]);
                    process.exit(1);
                }
            }
            else {
                yield (0, deliveryQueue_1.queueDeadline)(disconnect(), 5000);
            }
        }
    });
}
if (require.main === module) {
    main().catch(() => __awaiter(void 0, void 0, void 0, function* () {
        logger_1.logger.error("delivery.discovery.failed", { code: "QUEUE_UNAVAILABLE" });
        yield db_1.default.$disconnect();
        process.exitCode = 1;
    }));
}
