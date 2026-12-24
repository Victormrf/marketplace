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
const logger_1 = require("../utils/logger");
function main() {
    return __awaiter(this, void 0, void 0, function* () {
        if (!process.env.DATABASE_URL) {
            throw new Error("Explicit database configuration required");
        }
        const worker = (0, deliveryQueue_1.createDeliveryWorker)((0, deliveryQueue_1.deliveryQueueConfig)());
        let stopping = false;
        const stop = (...args_1) => __awaiter(this, [...args_1], void 0, function* (failure = false) {
            if (stopping) {
                return;
            }
            stopping = true;
            const normal = yield (0, deliveryQueue_1.closeDeliveryWorker)(worker, () => db_1.default.$disconnect());
            process.exit(normal && !failure ? 0 : 1);
        });
        process.once("SIGINT", () => void stop());
        process.once("SIGTERM", () => void stop());
        try {
            yield (0, deliveryQueue_1.queueDeadline)(worker.waitUntilReady(), 5000);
            (0, db_1.logDatabasePool)();
            logger_1.logger.info("delivery.worker.started");
            yield worker.run();
        }
        catch (_a) {
            logger_1.logger.error("delivery.queue.failed", { code: "QUEUE_UNAVAILABLE" });
            yield stop(true);
        }
    });
}
if (require.main === module) {
    main().catch(() => __awaiter(void 0, void 0, void 0, function* () {
        logger_1.logger.error("delivery.queue.failed", { code: "QUEUE_UNAVAILABLE" });
        yield db_1.default.$disconnect();
        process.exitCode = 1;
    }));
}
