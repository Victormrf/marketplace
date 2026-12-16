// Starts N API instances from dist/ on ports 8061.. for the local load
// balancer (docker-compose.api-lb.yml), and stops, kills or restarts them one
// at a time. Steps 10.2 and 10.3.
//
//   node scripts/api-instances.js --count 3 [--log-dir <folder>]
//
// Every instance gets the same environment (JWT_SECRET, DATABASE_URL, Redis,
// flags); only PORT and INSTANCE_ID differ.
//
// Control, by IPC message (when started with fork) or by a line on stdin:
//   { type: "stop-instance", index, mode: "graceful" }   stdin: stop <index>
//   { type: "stop-instance", index, mode: "kill" }       stdin: kill <index>
//   { type: "start-instance", index }                    stdin: start <index>
//   { type: "stop" }                                     stdin: quit (or Ctrl+C)
// `index` starts at 0 (api-1 on 8061). "graceful" asks the instance to drain
// over IPC; "kill" ends it at once, like a crash. Replies (IPC only):
// instance-ready, instance-stopped, instance-exited, instance-error.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { fork } = require("node:child_process");
const { randomBytes } = require("node:crypto");

const BACKEND = path.join(__dirname, "..");
const ENTRY = path.join(__dirname, "api-instance-entry.js");
const FIRST_PORT = 8061;
const MAX_INSTANCES = 3;
const READY_TIMEOUT_MS = 20_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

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

/** A graceful stop gets the instance's own deadline plus a margin, then a kill. */
function stopTimeoutMs(env) {
  const configured = Number(env.SHUTDOWN_TIMEOUT_MS);
  const deadline =
    Number.isInteger(configured) && configured > 0
      ? configured
      : DEFAULT_SHUTDOWN_TIMEOUT_MS;

  return deadline + 5_000;
}

function main() {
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
  const graceMs = stopTimeoutMs(shared);
  const instances = new Array(count).fill(null);
  let stopping = false;

  const notify = (message) => process.send?.(message);

  function startInstance(index) {
    const port = FIRST_PORT + index;
    const id = `api-${index + 1}`;
    const startedAt = Date.now();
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

    const instance = { index, id, port, child, expected: false };

    instance.exited = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    instance.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`${id} not ready in time`)),
        READY_TIMEOUT_MS,
      );

      child.on("message", (message) => {
        if (message?.type === "ready") {
          clearTimeout(timer);
          resolve(Date.now() - startedAt);
        }
      });
      instance.exited.then(({ code }) => {
        clearTimeout(timer);
        reject(new Error(`${id} exited with code ${code}`));
      });
    });
    instance.exited.then(({ code, signal }) => {
      if (instances[index] === instance) {
        instances[index] = null;
      }

      // A crash is reported, never fatal: the other instances keep serving.
      if (!instance.expected && !stopping) {
        console.error(`${id} exited unexpectedly (code ${code})`);
        notify({ type: "instance-exited", index, id, code, signal });
      }
    });

    instances[index] = instance;

    return instance;
  }

  async function stopInstance(index, mode) {
    const instance = instances[index];

    if (!instance) {
      throw new Error(`instance ${index} is not running`);
    }

    const startedAt = Date.now();

    instance.expected = true;

    if (mode === "kill") {
      instance.child.kill("SIGKILL");
    } else {
      instance.child.send({ type: "stop" });

      const timer = setTimeout(() => instance.child.kill("SIGKILL"), graceMs);

      instance.exited.finally(() => clearTimeout(timer));
    }

    const { code, signal } = await instance.exited;

    return {
      index,
      id: instance.id,
      mode,
      code,
      signal,
      durationMs: Date.now() - startedAt,
    };
  }

  async function command(message) {
    const index = Number(message.index);

    if (
      ["stop-instance", "start-instance"].includes(message.type) &&
      (!Number.isInteger(index) || index < 0 || index >= count)
    ) {
      throw new Error(`index must be between 0 and ${count - 1}`);
    }

    if (message.type === "stop-instance") {
      if (!["graceful", "kill"].includes(message.mode)) {
        throw new Error('mode must be "graceful" or "kill"');
      }

      notify({
        type: "instance-stopped",
        ...(await stopInstance(index, message.mode)),
      });
    } else if (message.type === "start-instance") {
      if (instances[index]) {
        throw new Error(`instance ${index} is already running`);
      }

      const instance = startInstance(index);
      const startupMs = await instance.ready;

      notify({
        type: "instance-ready",
        index,
        id: instance.id,
        port: instance.port,
        startupMs,
      });
    } else if (message.type === "stop") {
      await stopAll(0);
    }
  }

  function handle(message) {
    command(message).catch((error) => {
      console.error(error.message);
      notify({
        type: "instance-error",
        request: message.type,
        error: error.message,
      });
    });
  }

  async function stopAll(code) {
    if (stopping) {
      return;
    }

    stopping = true;
    await Promise.all(
      instances
        .filter(Boolean)
        .map((instance) => stopInstance(instance.index, "graceful")),
    );
    notify({ type: "stopped" });
    process.exit(code);
  }

  process.once("SIGINT", () => void stopAll(0));
  process.once("SIGTERM", () => void stopAll(0));
  process.on("message", (message) => {
    if (message && typeof message === "object") {
      handle(message);
    }
  });

  if (process.stdin.readable && !process.send) {
    const lines = readline.createInterface({ input: process.stdin });

    lines.on("line", (line) => {
      const [verb, raw] = line.trim().split(/\s+/);
      const index = Number(raw);

      if (verb === "stop" || verb === "kill") {
        handle({
          type: "stop-instance",
          index,
          mode: verb === "kill" ? "kill" : "graceful",
        });
      } else if (verb === "start") {
        handle({ type: "start-instance", index });
      } else if (verb === "quit") {
        void stopAll(0);
      }
    });
  }

  for (let index = 0; index < count; index += 1) {
    startInstance(index);
  }

  Promise.all(instances.map((instance) => instance.ready)).then(
    () => {
      const summary = instances.map(({ id, port }) => ({ id, port }));

      console.log(JSON.stringify({ ready: summary }));
      notify({ type: "ready", instances: summary });
    },
    (error) => {
      console.error(error.message);
      void stopAll(1);
    },
  );
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
