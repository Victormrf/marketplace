"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
var _a;
Object.defineProperty(exports, "__esModule", { value: true });
exports.processKind = processKind;
exports.loadEnvFile = loadEnvFile;
const node_fs_1 = require("node:fs");
const node_path_1 = __importDefault(require("node:path"));
const dotenv_1 = __importDefault(require("dotenv"));
const env_1 = require("./env");
/** src/ under ts-node, dist/ after the build. */
const APPLICATION_ROOT = node_path_1.default.resolve(__dirname, "..");
const ENV_FILE = node_path_1.default.resolve(APPLICATION_ROOT, "../.env");
const STDERR = 2;
/**
 * Which application process `mainFile` starts, or undefined when it is not one
 * of the entrypoints (a test, or a launcher that imports the app).
 */
function processKind(mainFile, args, root = APPLICATION_ROOT) {
    if (!mainFile) {
        return undefined;
    }
    const entry = node_path_1.default
        .relative(root, mainFile)
        .replace(/\\/g, "/")
        .replace(/\.[jt]s$/, "");
    switch (entry) {
        case "server":
            return "api";
        case "jobs/deliveryQueueWorker":
            return "delivery-worker";
        case "jobs/deliveryDiscoveryRunner":
            if (args[0] === "worker") {
                return "delivery-discovery-worker";
            }
            return args[0] === "configure"
                ? "delivery-discovery-configure"
                : "delivery-queue-admin";
        case "jobs/deliveryQueuePublisher":
            return args.includes("--status")
                ? "delivery-queue-admin"
                : "delivery-publisher";
        case "jobs/deliveryStatusUpdater":
            return "delivery-status-updater";
        case "jobs/providerReconciliationJob":
            return "provider-reconciliation";
        case "jobs/unpaidOrderCancellationJob":
            return "unpaid-order-cancellation";
        case "jobs/demoCatalogJob":
            return "demo-catalog";
        default:
            return undefined;
    }
}
/** Loads the .env file, if there is one; variables already set always win. */
function loadEnvFile(file = ENV_FILE, env = process.env) {
    dotenv_1.default.config({
        path: file,
        processEnv: env,
    });
}
/**
 * Written straight to stderr: the logger only accepts its fixed list of
 * events, and process.exit() right after would cut an asynchronous write.
 */
function printLines(lines) {
    (0, node_fs_1.writeSync)(STDERR, `${lines.join("\n")}\n`);
}
const kind = processKind((_a = require.main) === null || _a === void 0 ? void 0 : _a.filename, process.argv.slice(2));
if (kind) {
    loadEnvFile();
    const { errors, warnings } = (0, env_1.validateEnvironment)(kind);
    if (warnings.length > 0) {
        printLines(warnings.map((warning) => `[env] warning: ${warning}`));
    }
    if (errors.length > 0) {
        printLines([
            `[env] ${kind} not started: ${errors.length} configuration problem(s)`,
            ...errors.map((error) => `[env] - ${error}`),
            "[env] See docs/ENVIRONMENT.md. Values are never printed.",
        ]);
        process.exit(1);
    }
}
