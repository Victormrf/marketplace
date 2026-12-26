"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __asyncValues = (this && this.__asyncValues) || function (o) {
    if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
    var m = o[Symbol.asyncIterator], i;
    return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function () { return this; }, i);
    function verb(n) { i[n] = o[n] && function (v) { return new Promise(function (resolve, reject) { v = o[n](v), settle(resolve, reject, v.done, v.value); }); }; }
    function settle(resolve, reject, d, v) { Promise.resolve(v).then(function(v) { resolve({ value: v, done: d }); }, reject); }
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.updateDeliveryStatuses = updateDeliveryStatuses;
// First import: loads .env and validates the environment before any other module reads it.
require("../config/bootstrap");
const client_1 = require("@prisma/client");
const db_1 = __importDefault(require("../config/db"));
const deliveryRepository_1 = require("../repositories/deliveryRepository");
const deliveryService_1 = require("../services/deliveryService");
const logger_1 = require("../utils/logger");
const deliveryProgression_1 = require("./deliveryProgression");
const deliveryQueue_1 = require("./deliveryQueue");
function updateDeliveryStatuses() {
    return __awaiter(this, arguments, void 0, function* (repository = new deliveryRepository_1.DeliveryRepository(), service = new deliveryService_1.DeliveryService(), now = () => new Date()) {
        var _a, e_1, _b, _c;
        try {
            for (var _d = true, _e = __asyncValues((0, deliveryProgression_1.discoverDeliveryProgressionJobs)(repository, now)), _f; _f = yield _e.next(), _a = _f.done, !_a; _d = true) {
                _c = _f.value;
                _d = false;
                const job = _c;
                yield (0, deliveryProgression_1.processDeliveryProgressionJob)(job, service, now());
            }
        }
        catch (e_1_1) { e_1 = { error: e_1_1 }; }
        finally {
            try {
                if (!_d && !_a && (_b = _e.return)) yield _b.call(_e);
            }
            finally { if (e_1) throw e_1.error; }
        }
    });
}
function failureCode(error) {
    // Outside a transaction Prisma reports an unreachable database without a code.
    if (error instanceof client_1.Prisma.PrismaClientInitializationError &&
        !error.errorCode) {
        return "DATABASE_UNAVAILABLE";
    }
    return (0, deliveryQueue_1.classifyDeliveryFailure)(error).code;
}
function main() {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            yield updateDeliveryStatuses();
        }
        catch (error) {
            // Only the code: the original may name the host, the query or its data.
            logger_1.logger.error("delivery.status_job.failed", { code: failureCode(error) });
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
