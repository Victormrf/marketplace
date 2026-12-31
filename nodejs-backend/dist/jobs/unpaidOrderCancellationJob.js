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
exports.cancelUnpaidOrders = cancelUnpaidOrders;
// First import: loads .env and validates the environment before any other module reads it.
require("../config/bootstrap");
const db_1 = __importStar(require("../config/db"));
const unpaidOrderRepository_1 = require("../repositories/unpaidOrderRepository");
const databaseFailure_1 = require("../utils/databaseFailure");
const logger_1 = require("../utils/logger");
const PAGE_SIZE = 100;
/**
 * Cancels every unpaid order whose reservations have expired, one at a time.
 * An order that fails is counted and logged, and the next ones go on.
 */
function cancelUnpaidOrders() {
    return __awaiter(this, arguments, void 0, function* (repository = new unpaidOrderRepository_1.UnpaidOrderRepository(), pageSize = PAGE_SIZE, now = new Date()) {
        const summary = { cancelled: 0, skipped: 0, failed: 0 };
        let cursor = null;
        while (true) {
            const page = yield repository.findExpired(now, cursor, pageSize);
            for (const { id } of page) {
                try {
                    const cancelled = yield repository.cancelExpired(id, now);
                    summary[cancelled ? "cancelled" : "skipped"] += 1;
                }
                catch (error) {
                    summary.failed += 1;
                    // Only the code: the original may name the host, the query or its data.
                    logger_1.logger.error("order.cancellation.failed", {
                        recordId: id,
                        code: (0, databaseFailure_1.jobFailureCode)(error, "UNEXPECTED_ORDER_CANCELLATION_ERROR"),
                    });
                }
            }
            if (page.length < pageSize) {
                return summary;
            }
            cursor = page[page.length - 1];
        }
    });
}
function main() {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            (0, db_1.logDatabasePool)();
            const summary = yield cancelUnpaidOrders();
            process.stdout.write(`${JSON.stringify(summary)}\n`);
            if (summary.failed > 0) {
                process.exitCode = 1;
            }
        }
        catch (error) {
            logger_1.logger.error("order.cancellation.run.failed", {
                code: (0, databaseFailure_1.jobFailureCode)(error, "UNEXPECTED_ORDER_CANCELLATION_ERROR"),
            });
            process.exitCode = 1;
        }
        finally {
            yield db_1.default.$disconnect().catch(() => undefined);
        }
    });
}
if (require.main === module) {
    void main();
}
