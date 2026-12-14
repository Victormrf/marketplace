const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { fork } = require("node:child_process");
const { randomBytes } = require("node:crypto");

const BACKEND = path.join(__dirname, "..");
const ENTRY = path.join(BACKEND, "load", "api-entry.js");

/**
 * Starts the load API entry with the production environment the harness uses
 * and resolves with "ready" or the exit code. No request is sent: this only
 * checks that the API boots. DATABASE_URL is never contacted at startup.
 */
function startEntry(extraEnv) {
  return new Promise((resolve) => {
    const child = fork(ENTRY, [], {
      cwd: BACKEND,
      silent: true,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        PORT: "8052",
        NODE_ENV: "production",
        LOG_LEVEL: "error",
        DATABASE_URL:
          "postgresql://unused:unused@127.0.0.1:5999/unused?connection_limit=5&pool_timeout=10",
        JWT_SECRET: randomBytes(48).toString("hex"),
        CLOUDINARY_CLOUD_NAME: "load-disabled",
        CLOUDINARY_API_KEY: "load-disabled",
        CLOUDINARY_API_SECRET: "load-disabled",
        ...extraEnv,
      },
    });
    let stderr = "";

    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("message", (message) => {
      if (message?.type === "ready") {
        child.kill("SIGINT");
        resolve({ result: "ready", stderr });
      }
    });
    child.on("exit", (code) => resolve({ result: code, stderr }));
  });
}

test("both harness launchers pass the simulator opt-in with NODE_ENV=production", () => {
  for (const file of ["control.js", "write-executor.js"]) {
    const source = fs.readFileSync(path.join(BACKEND, "load", file), "utf8");

    assert.match(
      source,
      /NODE_ENV: "production",\s+PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",/,
      file,
    );
  }
});

test("the load API entry boots in production only with the opt-in", async () => {
  const allowed = await startEntry({
    PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION: "true",
  });

  assert.equal(allowed.result, "ready", allowed.stderr);

  const refused = await startEntry({});

  assert.notEqual(refused.result, "ready");
  assert.match(refused.stderr, /PROVIDER_ALLOW_SIMULATOR_IN_PRODUCTION=true/);
});
