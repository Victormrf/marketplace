// Starts N API instances from dist/ on ports 8061.. for the local load
// balancer (docker-compose.api-lb.yml), and stops them together. Step 10.2.
//
//   node scripts/api-instances.js --count 3 [--log-dir <folder>]
//
// Every instance gets the same environment (JWT_SECRET, DATABASE_URL, Redis,
// flags); only PORT and INSTANCE_ID differ. Ctrl+C, SIGTERM or an IPC
// { type: "stop" } message stops them all.
const fs = require("node:fs");
const path = require("node:path");
const { fork } = require("node:child_process");
const { randomBytes } = require("node:crypto");

const BACKEND = path.join(__dirname, "..");
const ENTRY = path.join(__dirname, "api-instance-entry.js");
const FIRST_PORT = 8061;
const MAX_INSTANCES = 3;
const READY_TIMEOUT_MS = 20_000;
const STOP_TIMEOUT_MS = 10_000;

function argument(name) {
  const index = process.argv.indexOf(name);

  return index >= 0 ? process.argv[index + 1] : undefined;
}

function sharedEnvironment() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required");
  }

  return {
    ...process.env,
    // One secret for every instance, so a token from one is valid on all.
    JWT_SECRET: process.env.JWT_SECRET || randomBytes(48).toString("hex"),
  };
}

function startInstance(index, shared, logDir) {
  const port = FIRST_PORT + index;
  const id = `api-${index + 1}`;
  const child = fork(ENTRY, [], {
    cwd: BACKEND,
    env: { ...shared, PORT: String(port), INSTANCE_ID: id },
    stdio: logDir ? ["ignore", "pipe", "pipe", "ipc"] : "inherit",
    windowsHide: true,
  });

  if (logDir) {
    const file = fs.createWriteStream(path.join(logDir, `${id}.log`), {
      flags: "a",
    });

    child.stdout.pipe(file);
    child.stderr.pipe(file);
  }

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${id} not ready in time`)),
      READY_TIMEOUT_MS,
    );

    child.on("message", (message) => {
      if (message?.type === "ready") {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${id} exited with code ${code}`));
    });
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));

  return { id, port, child, ready, exited };
}

async function stopAll(instances) {
  await Promise.all(
    instances.map(async (instance) => {
      if (instance.child.exitCode !== null) {
        return;
      }

      instance.child.send?.({ type: "stop" });

      const timer = setTimeout(
        () => instance.child.kill("SIGKILL"),
        STOP_TIMEOUT_MS,
      );

      await instance.exited;
      clearTimeout(timer);
    }),
  );
}

async function main() {
  const count = Number(argument("--count") ?? MAX_INSTANCES);

  if (!Number.isInteger(count) || count < 1 || count > MAX_INSTANCES) {
    throw new Error(`--count must be between 1 and ${MAX_INSTANCES}`);
  }

  if (!fs.existsSync(path.join(BACKEND, "dist", "server.js"))) {
    throw new Error("Compiled backend missing; run npm run build first");
  }

  const logDir = argument("--log-dir");

  if (logDir) {
    fs.mkdirSync(logDir, { recursive: true });
  }

  const shared = sharedEnvironment();
  const instances = [];
  let stopping = false;

  const stop = async (code) => {
    if (stopping) {
      return;
    }

    stopping = true;
    await stopAll(instances);
    process.send?.({ type: "stopped" });
    process.exit(code);
  };

  process.once("SIGINT", () => void stop(0));
  process.once("SIGTERM", () => void stop(0));
  process.on("message", (message) => {
    if (message?.type === "stop") {
      void stop(0);
    }
  });

  for (let index = 0; index < count; index += 1) {
    instances.push(startInstance(index, shared, logDir));
  }

  try {
    await Promise.all(instances.map((instance) => instance.ready));
  } catch (error) {
    console.error(error.message);
    await stop(1);
    return;
  }

  const summary = instances.map(({ id, port }) => ({ id, port }));

  console.log(JSON.stringify({ ready: summary }));
  process.send?.({ type: "ready", instances: summary });

  // One instance dying takes the group down; restarts are step 10.3.
  for (const instance of instances) {
    instance.exited.then(() => {
      if (!stopping) {
        console.error(`${instance.id} exited; stopping all instances`);
        void stop(1);
      }
    });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
