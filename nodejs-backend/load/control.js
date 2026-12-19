const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomBytes } = require("node:crypto");
const { spawn, fork } = require("node:child_process");
const database = require("../scripts/scale/database");
const {
  DEFAULT_URL,
  assertTarget,
  inspectContainer,
  measureStorage,
  assertBudget,
} = require("../scripts/scale/environment");
const { config } = require("../scripts/scale/planner");
const plan = require("./plan.json");
const { assertMemory, processSample } = require("./supervisor");
const BACKEND = path.resolve(__dirname, "..");

function machine() {
  return {
    node: process.version,
    platform: os.platform(),
    architecture: os.arch(),
    cpu: os.cpus()[0]?.model,
    logicalCpus: os.cpus().length,
    availableParallelism: os.availableParallelism(),
    totalMemoryBytes: os.totalmem(),
    freeMemoryBytes: os.freemem(),
  };
}

function assertBaseline(control) {
  if (
    control.state !== "completed" ||
    control.report?.profile !== "small" ||
    control.report?.insertedTotal !== config.profiles.small.totalRows
  ) {
    throw new Error(
      "A completed small baseline is required; do not generate/purge automatically",
    );
  }
}

async function preflight(db, policy) {
  assertMemory(undefined, policy);
  inspectContainer();
  const control = await database.identify(db);
  assertBaseline(control);
  const counts = await database.countRows(db);
  for (const [table, expected] of Object.entries(control.report.inserted)) {
    if (counts[table] !== expected) {
      throw new Error(
        `Baseline has changed: ${table}; stop and review before any experiment`,
      );
    }
  }
  const storageSnapshot = await measureStorage(db);
  assertBudget(
    storageSnapshot,
    config.executionPolicy,
    config.profiles.small.limits,
    0,
    0,
    0,
  );
  assertMemory(undefined, policy);
  return { ...control, storageSnapshot };
}

async function prepareReadManifest(db, control, target = plan.apiUrl) {
  const discovered = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const products = await tx.$queryRaw`
      SELECT p.id, p.name, p."sellerId", p.category, count(oi.id)::integer AS "historicalLines"
      FROM product p LEFT JOIN order_item oi ON oi."productId"=p.id
      WHERE p."isActive"=true
      GROUP BY p.id ORDER BY count(oi.id) DESC,p.id ASC LIMIT 5
    `;
    const ranked = await tx.$queryRaw`
      SELECT s.id,u.id AS "userId",u.email,count(so.id)::integer AS sales
      FROM seller s JOIN "user" u ON u.id=s."userId"
      LEFT JOIN seller_order so ON so."sellerId"=s.id
      WHERE u."isActive"=true
      GROUP BY s.id,u.id,u.email ORDER BY count(so.id) DESC,s.id ASC
    `;
    if (products.length !== 5 || ranked.length < 2) {
      throw new Error("Insufficient baseline products/sellers");
    }
    return { products, sellers: [ranked[0], ranked.at(-1)] };
  });

  const sellers = [];
  for (const seller of discovered.sellers) {
    const response = await fetch(`${target}/users/login`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: seller.email,
        password: "scale-local-only",
      }),
    });
    const match = response.headers
      .get("set-cookie")
      ?.match(/(?:^|,\s*)token=([^;]+)/);
    if (response.status !== 200 || !match) {
      throw new Error("Scale session preparation failed; no automatic retry");
    }
    const cookie = `token=${match[1]}`;
    const identity = await fetch(`${target}/users/me`, {
      headers: { Cookie: cookie },
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    const user = identity.status === 200 ? await identity.json() : null;
    if (user?.id !== seller.userId || user?.role !== "SELLER") {
      throw new Error("Authenticated identity differs from the scale database");
    }
    sellers.push({ ...seller, cookie });
  }

  const manifest = {
    apiUrl: target,
    database: "marketplace_scale",
    profile: "small",
    runId: control.run_id,
    createdAt: new Date().toISOString(),
    products: discovered.products,
    sellers,
    machine: machine(),
  };
  const { assertManifest } = await import("./rules.mjs");
  assertManifest(manifest);
  const directory = path.join(__dirname, ".local");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "read-manifest.json"),
    JSON.stringify(manifest, null, 2),
    { mode: 0o600 },
  );
  console.log(
    "Read manifest prepared locally; cookies omitted from output. Valid for 45 minutes.",
  );
}

function scaleApiEnvironment() {
  const entry = path.join(BACKEND, "dist/server.js");
  if (!fs.existsSync(entry)) {
    throw new Error("Compiled backend missing; execute npm run build first");
  }
  return {
    ...process.env,
    NODE_ENV: "production",
    PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
    DATABASE_URL: `${assertTarget(process.env.SCALE_DATABASE_URL || DEFAULT_URL)}?connection_limit=5&pool_timeout=10`,
    JWT_SECRET: randomBytes(48).toString("hex"),
    CLOUDINARY_CLOUD_NAME: "scale-disabled",
    CLOUDINARY_API_KEY: "scale-disabled",
    CLOUDINARY_API_SECRET: "scale-disabled",
  };
}

function serve() {
  const env = { ...scaleApiEnvironment(), PORT: "8051" };
  const child = spawn(
    process.execPath,
    [path.join(__dirname, "api-entry.js")],
    {
      cwd: BACKEND,
      env,
      stdio: ["inherit", "inherit", "inherit", "ipc"],
      windowsHide: true,
    },
  );
  const stop = () => child.kill("SIGINT");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("message", (message) => {
    try {
      if (
        !["ready", "metrics"].includes(message.type) ||
        message.metrics?.pid !== child.pid
      ) {
        return;
      }
      const directory = path.join(__dirname, ".local");
      fs.mkdirSync(directory, { recursive: true });
      const temporary = path.join(directory, "api-metrics.tmp");
      fs.writeFileSync(temporary, JSON.stringify(message.metrics));
      fs.renameSync(temporary, path.join(directory, "api-metrics.json"));
      if (message.type !== "ready") {
        return;
      }
      const identity = processSample(child.pid);
      const memoryPhases = process.argv.includes("--reference")
        ? require("./minimal").recordMemory("scale", "api")
        : undefined;
      fs.writeFileSync(
        path.join(directory, "api-process.json"),
        JSON.stringify({
          pid: identity.pid,
          startedAt: identity.startedAt,
          memoryPhases,
        }),
      );
      console.log(
        "Dedicated compiled API ready on 127.0.0.1:8051; IPC metrics active.",
      );
    } catch (error) {
      child.kill("SIGINT");
      console.error(error.message);
      process.exitCode = 1;
    }
  });
  child.on("exit", (code) => {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.exitCode = code ?? 1;
  });
  console.log(
    "Dedicated compiled API: http://127.0.0.1:8051. No data preparation or cleanup is automatic.",
  );
}

// Sums the process metrics of the API instances, read from their own
// /metrics on loopback (not through Nginx), as one telemetry record.
function parseProcessMetrics(text) {
  const value = (name) => {
    const match = new RegExp(`^marketplace_${name} ([0-9.e+-]+)$`, "m").exec(
      text,
    );
    return match ? Number(match[1]) : NaN;
  };
  const sample = {
    cpuMs: value("process_cpu_seconds_total") * 1000,
    workingSetBytes: value("process_resident_memory_bytes"),
    heapUsedBytes: value("nodejs_heap_size_used_bytes"),
    startedAtSeconds: value("process_start_time_seconds"),
  };
  if (Object.values(sample).some((item) => !Number.isFinite(item))) {
    throw new Error("Instance process metrics unavailable");
  }
  return sample;
}

function aggregateInstances(identity, samples, at = Date.now()) {
  return {
    pid: identity.pid,
    startedAt: identity.startedAt,
    at,
    cpuMs: samples.reduce((sum, item) => sum + item.cpuMs, 0),
    workingSetBytes: samples.reduce(
      (sum, item) => sum + item.workingSetBytes,
      0,
    ),
    heapUsedBytes: samples.reduce((sum, item) => sum + item.heapUsedBytes, 0),
    instances: samples.map((item) => ({
      port: item.port,
      cpuMs: item.cpuMs,
      workingSetBytes: item.workingSetBytes,
    })),
  };
}

// Three API instances on 8061-8063 for the local Nginx on 8060 (step 10.4).
// Same scale environment and confirmations as serve; METRICS_ENABLED is
// required so the harness can sample each instance's CPU and memory.
function instances() {
  const env = { ...scaleApiEnvironment(), METRICS_ENABLED: "true" };
  delete env.PORT;
  const identity = {
    pid: process.pid,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  };
  const directory = path.join(__dirname, ".local");
  const ports = [8061, 8062, 8063];
  const child = fork(
    path.join(BACKEND, "scripts/api-instances.js"),
    ["--count", "3"],
    { cwd: BACKEND, env, stdio: "inherit", windowsHide: true },
  );
  let timer;
  let starts;
  const stop = () => child.send({ type: "stop" });
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // A slow or failed read skips one sample; the collector's freshness check
  // (4 s) still interrupts a round whose telemetry stops. Only a restarted
  // instance stops the group.
  const poll = async () => {
    let samples;
    try {
      samples = [];
      for (const port of ports) {
        const response = await fetch(`http://127.0.0.1:${port}/metrics`, {
          redirect: "error",
          signal: AbortSignal.timeout(2000),
        });
        if (response.status !== 200) {
          throw new Error("Instance metrics unavailable");
        }
        samples.push({ port, ...parseProcessMetrics(await response.text()) });
      }
    } catch (error) {
      console.error(`Instance metrics sample skipped: ${error.message}`);
      timer = setTimeout(poll, 1000);
      return;
    }
    const current = samples.map((item) => item.startedAtSeconds);
    starts ??= current;
    // A restarted instance is another process: stop publishing telemetry,
    // so the collector sees stale data and interrupts the round.
    if (current.some((value, index) => value !== starts[index])) {
      console.error("An API instance restarted; telemetry stopped");
      process.exitCode = 1;
      stop();
      return;
    }
    const temporary = path.join(directory, "api-metrics.tmp");
    fs.writeFileSync(
      temporary,
      JSON.stringify(aggregateInstances(identity, samples)),
    );
    fs.renameSync(temporary, path.join(directory, "api-metrics.json"));
    timer = setTimeout(poll, 1000);
  };
  child.on("message", (message) => {
    if (message?.type !== "ready") {
      return;
    }
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, "api-process.json"),
      JSON.stringify({ ...identity, instances: ports }),
    );
    void poll();
    console.log(
      "Three API instances ready on 8061-8063 behind http://127.0.0.1:8060; process metrics sampled every second.",
    );
  });
  child.on("exit", (code) => {
    clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.exitCode ||= code ?? 1;
  });
}

async function main() {
  const operation = process.argv[2] || "plan";
  if (operation === "plan") {
    console.log(
      JSON.stringify(
        { plan, machine: machine(), executedRequests: 0 },
        null,
        2,
      ),
    );
    return;
  }
  if (
    !["serve", "sessions", "instances"].includes(operation) ||
    process.argv[3] !== "--confirm-scale"
  ) {
    throw new Error(
      "Use plan, or serve/instances/sessions --confirm-scale with an explicit authorization",
    );
  }
  const targetIndex = process.argv.indexOf("--target");
  const { assertApiUrl } = await import("./rules.mjs");
  const target =
    targetIndex >= 0 ? assertApiUrl(process.argv[targetIndex + 1]) : undefined;
  assertTarget(process.env.SCALE_DATABASE_URL || DEFAULT_URL);
  const { memoryPolicy } = await import("./rules.mjs");
  const policy = process.argv.includes("--reference")
    ? memoryPolicy(plan, "product", "reference")
    : process.argv.includes("--read-smoke")
      ? memoryPolicy(plan, "catalog", "smoke")
      : plan.stopPolicy;
  assertMemory(undefined, policy);
  const db = database.client();
  try {
    const control = await preflight(db, policy);
    if (operation === "sessions") {
      await prepareReadManifest(db, control, target);
    }
  } finally {
    await db.$disconnect();
  }
  if (operation === "serve") {
    serve();
  }
  if (operation === "instances") {
    instances();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  assertBaseline,
  machine,
  preflight,
  parseProcessMetrics,
  aggregateInstances,
};
