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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseReconciliationArguments = parseReconciliationArguments;
exports.formatReconciliationSummary = formatReconciliationSummary;
exports.runReconciliationJob = runReconciliationJob;
const db_1 = __importDefault(require("../config/db"));
const providerReconciliation_1 = require("../reconciliation/providerReconciliation");
const reconciliationConfig_1 = require("../reconciliation/reconciliationConfig");
const reconciliationTargets_1 = require("../reconciliation/reconciliationTargets");
const customErrors_1 = require("../utils/customErrors");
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
            const summary = yield runReconciliationJob();
            yield new Promise((resolve) => {
                process.stdout.write(`${formatReconciliationSummary(summary)}\n`, () => resolve());
            });
        }
        catch (error) {
            console.error("Provider reconciliation job failed:", error instanceof Error ? error.message : "unknown error");
            exitCode = 1;
        }
        finally {
            yield db_1.default.$disconnect();
        }
        return exitCode;
    });
}
if (require.main === module) {
    // Exit explicitly: a provider call abandoned by the timeout may still hold a
    // timer, and a one-shot job must not wait for it.
    void main().then((exitCode) => process.exit(exitCode));
}
