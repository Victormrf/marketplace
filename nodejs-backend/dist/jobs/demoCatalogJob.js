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
exports.createDemoCatalog = createDemoCatalog;
// First import: loads .env and validates the environment before any other module reads it.
require("../config/bootstrap");
const bcrypt_1 = __importDefault(require("bcrypt"));
const db_1 = __importStar(require("../config/db"));
const demoSellerPassword_1 = require("../config/demoSellerPassword");
const demoCatalog_1 = require("../demo/demoCatalog");
const demoCatalogRepository_1 = require("../repositories/demoCatalogRepository");
const databaseFailure_1 = require("../utils/databaseFailure");
const logger_1 = require("../utils/logger");
/** The same cost as the registration in userService. */
const PASSWORD_HASH_COST = 10;
function createDemoCatalog() {
    return __awaiter(this, arguments, void 0, function* (password = (0, demoSellerPassword_1.demoSellerPassword)()) {
        return new demoCatalogRepository_1.DemoCatalogRepository().createMissing(demoCatalog_1.DEMO_STORES, yield bcrypt_1.default.hash(password, PASSWORD_HASH_COST));
    });
}
function main() {
    return __awaiter(this, void 0, void 0, function* () {
        try {
            (0, db_1.logDatabasePool)();
            const created = yield createDemoCatalog();
            process.stdout.write(`${JSON.stringify({ created })}\n`);
        }
        catch (error) {
            // Only the code: the original may name the host, the query or its data.
            logger_1.logger.error("demo.catalog.failed", {
                code: error instanceof demoCatalogRepository_1.DemoEmailConflictError
                    ? "DEMO_CATALOG_EMAIL_CONFLICT"
                    : (0, databaseFailure_1.jobFailureCode)(error, "UNEXPECTED_DEMO_CATALOG_ERROR"),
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
