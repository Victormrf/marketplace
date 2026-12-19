// Step 10.4: authorization tickets chosen by id and the Nginx destination.
// Pure tests: no database, API or HTTP.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const target = require("../load/fixture-db");
const { planFixture } = require("../load/fixture-manager");
const { assertMode } = require("../load/write-scenarios");
const { limitsFor, transportFor } = require("../load/write-executor");
const { consumeReadAuthorization, k6Environment } = require("../load/run-read");
const { parseProcessMetrics, aggregateInstances } = require("../load/control");

const GIB = 1024 ** 3;
const NGINX = "http://127.0.0.1:8060";
const rules = import("../load/rules.mjs");

function plan() {
  return structuredClone(require("../load/plan.json"));
}

test("a read ticket is chosen by its id and must match scenario, variant and stage", async () => {
  const { assertAuthorizedRead, findTicket } = await rules;
  const current = plan();

  assert.equal(
    assertAuthorizedRead(
      current,
      "product",
      "popular-one",
      "scale-5vu",
      undefined,
      "10.4-product-3x-5vu",
    ),
    "10.4-product-3x-5vu",
  );
  assert.equal(findTicket(current, "10.4-product-3x-5vu").target, NGINX);
  assert.equal(
    findTicket(current, "10.4-catalog-1x-2vu").target,
    "http://127.0.0.1:8051",
  );

  for (const values of [
    ["catalog", "all", "scale-5vu"],
    ["product", "popular", "scale-5vu"],
    ["product", "popular-one", "scale-10vu"],
    ["product", "popular-one", "scale-5vu", "/dashboard/seller/summary"],
  ]) {
    assert.throws(
      () =>
        assertAuthorizedRead(
          current,
          ...[...values, undefined].slice(0, 4),
          "10.4-product-3x-5vu",
        ),
      /does not match/,
    );
  }

  // A write ticket never authorizes a read.
  assert.throws(
    () =>
      assertAuthorizedRead(
        current,
        "checkout-shared",
        undefined,
        "reference",
        undefined,
        "10.4-checkout-shared-1x",
      ),
    /does not match/,
  );
});

test("unknown, malformed and 5.2 identifiers are refused as tickets", async () => {
  const { assertAuthorizedRead, findTicket } = await rules;
  const current = plan();

  for (const id of [
    "5.2-minimal-product-2026-10-26",
    "5.2-minimal-dashboard-2026-10-26",
    "10.4-product-9x-5vu",
    "../10.4-product-1x-2vu",
    "",
  ]) {
    assert.throws(() => findTicket(current, id), /ticket/);
  }

  // Automatic advance invalidates every ticket.
  const automatic = plan();
  automatic.currentAuthorization.automaticAdvance = true;
  assert.throws(
    () =>
      assertAuthorizedRead(
        automatic,
        "product",
        "popular-one",
        "scale-2vu",
        undefined,
        "10.4-product-1x-2vu",
      ),
    /does not match/,
  );

  // A duplicated id is ambiguous and refused.
  const duplicated = plan();
  duplicated.currentAuthorization.tickets.push(
    duplicated.currentAuthorization.tickets[0],
  );
  assert.throws(
    () => findTicket(duplicated, duplicated.currentAuthorization.tickets[0].id),
    /Unknown/,
  );
});

test("a consumed read ticket cannot be consumed again", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "load-ticket-"));

  try {
    consumeReadAuthorization(directory, "10.4-product-1x-2vu", "run-1");
    assert.throws(
      () => consumeReadAuthorization(directory, "10.4-product-1x-2vu", "run-2"),
      /EEXIST/,
    );
    assert.throws(
      () => consumeReadAuthorization(directory, "../escape", "run-3"),
      /Invalid/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a consumed write ticket cannot be claimed again", async () => {
  const db = target.client({
    mode: "scale",
    confirmation: target.SCALE_CONFIRMATION,
    reference: true,
    ticket: "10.4-idempotency-3x",
  });

  try {
    const executed = [];
    const consumed = {
      $executeRaw: async (strings, ...values) => {
        executed.push(values);
        return strings.join("").includes("INSERT") ? 0 : 0;
      },
    };
    await assert.rejects(
      target.claimReference(db, consumed, {
        scenario: "idempotency",
        namespace: "load-x",
      }),
      /already consumed/,
    );
    // The claim is keyed by the ticket id, not by the 5.2 reference id.
    assert.deepEqual(executed.at(-1), ["10.4-idempotency-3x", "load-x"]);
  } finally {
    await db.$disconnect();
  }
});

test("only the two load destinations are accepted", async () => {
  const { assertApiUrl, findTicket } = await rules;

  assert.equal(assertApiUrl(NGINX), NGINX);
  for (const value of [
    "http://127.0.0.1:8061",
    "http://127.0.0.1:8080",
    "http://localhost:8060",
    `${NGINX}/products`,
    "https://127.0.0.1:8060",
  ]) {
    assert.throws(() => assertApiUrl(value), /Only the dedicated/);
  }

  const forged = plan();
  forged.currentAuthorization.tickets[0].target = "http://127.0.0.1:8061";
  assert.throws(
    () => findTicket(forged, forged.currentAuthorization.tickets[0].id),
    /Only the dedicated/,
  );

  assert.throws(() =>
    transportFor({ customers: [] }, "http://127.0.0.1:8061", new Map()),
  );
  assert.doesNotThrow(() => transportFor({ customers: [] }, NGINX, new Map()));
  assert.equal(k6Environment("product", "scale-2vu", NGINX).API_URL, NGINX);
});

test("write tickets carry the destination, memory floors and scenario binding", async () => {
  const current = require("../load/plan.json");
  assert.equal(current.reducedBaseline.enabled, false);

  assert.throws(
    () =>
      target.client({
        mode: "scale",
        confirmation: target.SCALE_CONFIRMATION,
        reference: true,
        ticket: "10.4-product-3x-2vu",
      }),
    /scale reference checkouts/,
  );
  assert.throws(
    () =>
      target.client({
        mode: "scale",
        confirmation: target.SCALE_CONFIRMATION,
        ticket: "10.4-checkout-shared-3x",
      }),
    /scale reference checkouts/,
  );

  const db = target.client({
    mode: "scale",
    confirmation: target.SCALE_CONFIRMATION,
    reference: true,
    ticket: "10.4-checkout-shared-3x",
  });

  try {
    const descriptor = target.descriptor(db);
    assert.equal(descriptor.apiUrl, NGINX);
    assert.equal(descriptor.ticket, "10.4-checkout-shared-3x");
    assert.equal(
      target.policy(db).minimumStartAvailableMemoryBytes,
      1.25 * GIB,
    );
    assert.equal(target.policy(db).minimumAvailableMemoryBytes, 1 * GIB);
    assert.doesNotThrow(() =>
      target.assertReference(db, "checkout-shared", 2, true),
    );
    assert.throws(() => target.assertReference(db, "idempotency", 2, true));
    assert.throws(() => target.assertReference(db, "checkout-shared", 3, true));

    const manifest = planFixture("checkout-shared", 2, true);
    const approval = `${manifest.namespace}:checkout-shared:reference`;
    assert.throws(
      () => limitsFor("reference", manifest, approval, "scale", descriptor),
      /another write ticket/,
    );
    manifest.ticket = descriptor.ticket;
    assert.equal(
      limitsFor("reference", manifest, approval, "scale", descriptor).vus,
      2,
    );
    assert.doesNotThrow(() =>
      assertMode("scale", NGINX, approval, manifest, "reference"),
    );
  } finally {
    await db.$disconnect();
  }
});

test("without a ticket the previous behaviour is unchanged", async () => {
  const { assertAuthorizedRead, memoryPolicy } = await rules;
  const current = plan();

  assert.throws(
    () => assertAuthorizedRead(current, "product", "popular-one", "reference"),
    /not explicitly authorized/,
  );
  assert.throws(
    () => assertAuthorizedRead(current, "product", "popular-one", "scale-2vu"),
    /not explicitly authorized/,
  );
  assert.equal(
    memoryPolicy(current, "product", "scale-10vu")
      .minimumStartAvailableMemoryBytes,
    2 * GIB,
  );
  assert.equal(
    memoryPolicy(current, "catalog", "smoke").minimumStartAvailableMemoryBytes,
    1.25 * GIB,
  );

  const db = target.client({
    mode: "scale",
    confirmation: target.SCALE_CONFIRMATION,
    reference: true,
  });

  try {
    assert.equal(target.descriptor(db).apiUrl, "http://127.0.0.1:8051");
    assert.equal(target.descriptor(db).ticket, undefined);
    assert.throws(() => target.assertWrite(db), /suspended/);
    assert.throws(() => target.assertReference(db, "checkout-shared", 2, true));

    const manifest = planFixture("checkout-shared", 2, true);
    assert.throws(
      () =>
        limitsFor(
          "reference",
          manifest,
          `${manifest.namespace}:checkout-shared:reference`,
          "scale",
        ),
      /administratively disabled/,
    );
    // The Nginx destination is only reachable through a ticket.
    assert.throws(
      () =>
        limitsFor(
          "reference",
          manifest,
          `${manifest.namespace}:checkout-shared:reference`,
          "scale",
          { apiUrl: NGINX },
        ),
      /administratively disabled/,
    );
  } finally {
    await db.$disconnect();
  }
});

test("instance metrics are summed into one telemetry record", () => {
  const text = (cpu, rss, heap, start) =>
    [
      "# HELP marketplace_process_cpu_seconds_total x",
      `marketplace_process_cpu_seconds_total ${cpu}`,
      `marketplace_process_resident_memory_bytes ${rss}`,
      `marketplace_nodejs_heap_size_used_bytes ${heap}`,
      `marketplace_process_start_time_seconds ${start}`,
    ].join("\n");

  const first = {
    port: 8061,
    ...parseProcessMetrics(text(1.5, 100, 40, 1700)),
  };
  const second = {
    port: 8062,
    ...parseProcessMetrics(text(0.5, 50, 20, 1701)),
  };
  assert.equal(first.cpuMs, 1500);

  const record = aggregateInstances(
    { pid: 10, startedAt: "2026-12-16T00:00:00.000Z" },
    [first, second],
    123,
  );
  assert.equal(record.pid, 10);
  assert.equal(record.at, 123);
  assert.equal(record.cpuMs, 2000);
  assert.equal(record.workingSetBytes, 150);
  assert.equal(record.heapUsedBytes, 60);
  assert.equal(record.instances.length, 2);

  assert.throws(
    () => parseProcessMetrics("marketplace_process_cpu_seconds_total 1"),
    /unavailable/,
  );
});

test("plan stages for the comparison stay within 60 s and the 2/5/10 ramp", () => {
  const current = plan();
  const tickets = current.currentAuthorization.tickets;

  for (const [stage, vus] of [
    ["scale-2vu", 2],
    ["scale-5vu", 5],
    ["scale-10vu", 10],
  ]) {
    assert.equal(current.comparisonStages[stage].vus, vus);
    assert.ok(current.comparisonStages[stage].maxDurationSeconds <= 60);
    assert.equal(current.stages[stage], undefined);
  }

  // 12 ramp reads, 2 cache reads and 4 reference checkouts, all distinct.
  assert.equal(tickets.filter((item) => item.kind === "read").length, 14);
  assert.equal(tickets.filter((item) => item.kind === "write").length, 4);
  assert.equal(new Set(tickets.map((item) => item.id)).size, tickets.length);
  assert.ok(tickets.every((item) => item.memory === "readSmoke"));
  assert.equal(current.reducedBaseline.enabled, false);
  assert.equal(current.fixtures.writesEnabled, false);
});
