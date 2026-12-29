import { writeSync } from "node:fs";
import path from "node:path";
import dotenv from "dotenv";
import { validateEnvironment } from "./env";
import type { ProcessKind } from "./env";

/** src/ under ts-node, dist/ after the build. */
const APPLICATION_ROOT = path.resolve(__dirname, "..");
const ENV_FILE = path.resolve(APPLICATION_ROOT, "../.env");
const STDERR = 2;

/**
 * Which application process `mainFile` starts, or undefined when it is not one
 * of the entrypoints (a test, or a launcher that imports the app).
 */
export function processKind(
  mainFile: string | undefined,
  args: readonly string[],
  root = APPLICATION_ROOT,
): ProcessKind | undefined {
  if (!mainFile) {
    return undefined;
  }

  const entry = path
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
export function loadEnvFile(
  file = ENV_FILE,
  env: NodeJS.ProcessEnv = process.env,
): void {
  dotenv.config({
    path: file,
    processEnv: env as Record<string, string>,
  });
}

/**
 * Written straight to stderr: the logger only accepts its fixed list of
 * events, and process.exit() right after would cut an asynchronous write.
 */
function printLines(lines: readonly string[]): void {
  writeSync(STDERR, `${lines.join("\n")}\n`);
}

const kind = processKind(require.main?.filename, process.argv.slice(2));

if (kind) {
  loadEnvFile();

  const { errors, warnings } = validateEnvironment(kind);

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
