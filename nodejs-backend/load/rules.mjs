export function selectRun(plan, scenario, stage) {
  const entry = plan.scenarios[scenario];
  // comparisonStages (step 10.4) are only reachable through a read ticket.
  const limits =
    stage === "reference"
      ? plan.reducedBaseline.read
      : (plan.stages[stage] ?? plan.comparisonStages?.[stage]);

  if (!entry || !limits) {
    throw new Error("Unknown scenario or stage");
  }
  if (entry.mode !== "read") {
    throw new Error(
      "Write scenarios are blocked until controlled fixtures/recovery in 5.2",
    );
  }
  return {
    ...limits,
    maxRequests:
      stage === "reference"
        ? limits.operations
        : limits.operations * entry.requestsPerOperation,
  };
}

// Accepted load destinations: the dedicated harness API and, since step 10.4,
// the local Nginx in front of the API instances (docker-compose.api-lb.yml).
export const LOAD_TARGETS = ["http://127.0.0.1:8051", "http://127.0.0.1:8060"];

/**
 * Returns the named ticket from currentAuthorization.tickets (step 10.4).
 * A ticket authorizes exactly one round; its consumed marker is checked by
 * the runner. The ids of the 5.2 single reads can never be used as tickets.
 */
export function findTicket(plan, id) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9.-]+$/.test(id)) {
    throw new Error("Invalid authorization ticket identifier");
  }
  const allowed = plan.currentAuthorization;
  const reserved = (allowed?.singleReads ?? []).some((item) => item.id === id);
  const matches = (allowed?.tickets ?? []).filter((item) => item.id === id);
  if (reserved || matches.length !== 1) {
    throw new Error("Unknown authorization ticket; new approval required");
  }
  const [ticket] = matches;
  if (
    !["read", "write"].includes(ticket.kind) ||
    ticket.memory !== "readSmoke"
  ) {
    throw new Error("Authorization ticket is incomplete");
  }
  assertApiUrl(ticket.target);
  return ticket;
}

export function assertAuthorizedRead(
  plan,
  scenario,
  variant,
  stage,
  endpoint,
  ticketId,
) {
  const allowed = plan.currentAuthorization;
  if (ticketId !== undefined) {
    const ticket = findTicket(plan, ticketId);
    if (
      allowed.automaticAdvance !== false ||
      ticket.kind !== "read" ||
      ticket.scenario !== scenario ||
      ticket.variant !== variant ||
      ticket.stage !== stage ||
      ticket.endpoint !== endpoint
    ) {
      throw new Error("Authorization ticket does not match this round");
    }
    return ticket.id;
  }
  const single = allowed?.singleReads?.find(
    (item) =>
      item.scenario === scenario &&
      item.variant === variant &&
      item.stage === stage &&
      item.endpoint === endpoint,
  );
  if (
    allowed?.automaticAdvance === false &&
    single?.scenario === scenario &&
    single.variant === variant &&
    single.stage === stage &&
    (stage !== "reference" || plan.reducedBaseline.enabled) &&
    /^[a-zA-Z0-9.-]+$/.test(single.id)
  ) {
    return single.id;
  }
  if (
    !allowed ||
    allowed.automaticAdvance !== false ||
    !allowed.readScenarios.includes(scenario) ||
    !allowed.stages.includes(stage)
  ) {
    throw new Error(
      "Read round is not explicitly authorized; no automatic advance is allowed",
    );
  }
}

export function assertApiUrl(value) {
  if (!LOAD_TARGETS.includes(value)) {
    throw new Error(
      "Only the dedicated load API on 127.0.0.1:8051 or the local Nginx on 127.0.0.1:8060 is allowed",
    );
  }
  return value;
}

export function memoryPolicy(plan, scenario, stage, ticket) {
  if (ticket?.memory === "readSmoke") {
    return { ...plan.stopPolicy, ...plan.readSmokeMemory };
  }
  if (
    stage === "reference" &&
    plan.reducedBaseline.enabled &&
    ["product", "dashboard", ...plan.reducedBaseline.writeScenarios].includes(
      scenario,
    )
  ) {
    return {
      ...plan.stopPolicy,
      minimumStartAvailableMemoryBytes:
        plan.reducedBaseline.minimumStartAvailableMemoryBytes,
      minimumAvailableMemoryBytes:
        plan.reducedBaseline.minimumAvailableMemoryBytes,
    };
  }
  if (stage === "smoke" && plan.scenarios[scenario]?.mode === "read") {
    return { ...plan.stopPolicy, ...plan.readSmokeMemory };
  }
  return { ...plan.stopPolicy };
}

export function classifyResult(plan, scenario, status, body) {
  const rule = plan.scenarios[scenario];
  if (!rule) {
    return "unexpected";
  }
  if (rule.successStatuses.includes(status)) {
    return "success";
  }
  if (status === 409 && rule.expectedConflicts?.includes(body?.error)) {
    return "expected_conflict";
  }
  return "unexpected";
}

export function assertManifest(manifest, now = Date.now()) {
  assertApiUrl(manifest.apiUrl);
  if (
    manifest.profile !== "small" ||
    manifest.database !== "marketplace_scale" ||
    !manifest.runId ||
    !Array.isArray(manifest.products) ||
    manifest.products.length !== 5 ||
    manifest.products.some((p) => !p.id || !p.sellerId || !p.category) ||
    !Array.isArray(manifest.sellers) ||
    manifest.sellers.length !== 2 ||
    manifest.sellers.some((s) => !s.id || !/^token=[^;\s]+$/.test(s.cookie)) ||
    !Number.isFinite(Date.parse(manifest.createdAt)) ||
    now < Date.parse(manifest.createdAt) ||
    now - Date.parse(manifest.createdAt) > 45 * 60 * 1000
  ) {
    throw new Error(
      "Missing, invalid or expired read/session manifest; prepare it again",
    );
  }
}

// SQL oracles specify the relevant public fields; unexpected extra DTO fields
// are not performance failures, but every expected field and array position is checked.
export function containsExpected(actual, expected) {
  if (expected === null || typeof expected !== "object") {
    return actual === expected;
  }
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((value, index) => containsExpected(actual[index], value))
    );
  }
  return (
    actual !== null &&
    typeof actual === "object" &&
    Object.entries(expected).every(([key, value]) =>
      containsExpected(actual[key], value),
    )
  );
}
