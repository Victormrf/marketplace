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
exports.parseReconciliationArguments = parseReconciliationArguments;
exports.formatReconciliationSummary = formatReconciliationSummary;
exports.runReconciliationJob = runReconciliationJob;
// First import: loads .env and validates the environment before any other module reads it.
require("../config/bootstrap");
const db_1 = __importStar(require("../config/db"));
const providerReconciliation_1 = require("../reconciliation/providerReconciliation");
const reconciliationConfig_1 = require("../reconciliation/reconciliationConfig");
const reconciliationTargets_1 = require("../reconciliation/reconciliationTargets");
const customErrors_1 = require("../utils/customErrors");
const databaseFailure_1 = require("../utils/databaseFailure");
const logger_1 = require("../utils/logger");
/** `--payments`, `--refunds` (both when neither is given) and `--dry-run`. */
function parseReconciliationArguments(args) {
    const allowed = new Set(["--payments", "--refunds", "--dry-run"]);
    for (const arg of args) {
        if (!allowed.has(arg)) {
            throw new customErrors_1.ValidationError(`Unknown argument ${arg}; use --payments, --refunds or --dry-run`);
        }
    }
    const kinds = [];
    if (args.includes("--payments")) {
        kinds.push("payment");
    }
    if (args.includes("--refunds")) {
        kinds.push("refund");
    }
    return {
        kinds: kinds.length > 0 ? kinds : providerReconciliation_1.RECONCILIATION_KINDS,
        dryRun: args.includes("--dry-run"),
    };
}
/** Counts by kind and result, plus the ids that need attention. */
function formatReconciliationSummary(summary) {
    return JSON.stringify({
        dryRun: summary.dryRun,
        durationMs: summary.durationMs,
        counts: summary.counts,
        stale: summary.stale,
        pending: summary.records
            .filter((record) => record.result === "still_pending" ||
            record.result === "error" ||
            record.result === "stale_manual_review" ||
            record.result === "would_reconcile")
            .map((record) => ({
            kind: record.kind,
            id: record.id,
            result: record.result,
            stale: record.stale,
        })),
    }, null, 2);
}
function runReconciliationJob() {
    return __awaiter(this, arguments, void 0, function* (args = process.argv.slice(2)) {
        const parsed = parseReconciliationArguments(args);
        return (0, providerReconciliation_1.runProviderReconciliation)({
            kinds: parsed.kinds,
            dryRun: parsed.dryRun,
            config: (0, reconciliationConfig_1.reconciliationConfig)(),
            targets: (0, reconciliationTargets_1.defaultReconciliationTargets)(),
        });
    });
}
function main() {
    return __awaiter(this, void 0, void 0, function* () {
        let exitCode = 0;
        try {
            (0, db_1.logDatabasePool)();
            const summary = yield runReconciliationJob();
            yield new Promise((resolve) => {
                process.stdout.write(`${formatReconciliationSummary(summary)}\n`, () => resolve());
            });
        }
        catch (error) {
            if (error instanceof customErrors_1.ValidationError) {
                // Written by this application about its own arguments and settings.
                console.error("Provider reconciliation job failed:", error.message);
            }
            else {
                // Only the code: the original may name the host, the query or its data.
                logger_1.logger.error("reconciliation.run.failed", {
                    code: (0, databaseFailure_1.jobFailureCode)(error, "UNEXPECTED_RECONCILIATION_ERROR"),
                });
            }
            // The caller exits right away, which could cut a line still in the pipe.
            yield new Promise((resolve) => {
                process.stderr.write("", () => resolve());
            });
            exitCode = 1;
        }
        finally {
            yield db_1.default.$disconnect().catch(() => undefined);
        }
        return exitCode;
    });
}
if (require.main === module) {
    // Exit explicitly: a provider call abandoned by the timeout may still hold a
    // timer, and a one-shot job must not wait for it.
    void main().then((exitCode) => process.exit(exitCode));
}
