// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  rm,
  readdir,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { baseline } from "./e2e-baseline.mjs";
import { inventoryWithChecks } from "./e2e-infrastructure.mjs";
import { classify, scenarios, timers, verifyBudgets } from "./e2e-budgets.mjs";
import { declarations } from "./e2e-test-declarations.mjs";
import { launchPlan, selectScenarios, childEnvironment } from "./e2e-plan.mjs";
import Reporter from "./e2e-reporter.mjs";
import { selectionFor } from "./e2e-x100.mjs";

const frontend = fileURLToPath(new URL("../", import.meta.url));
let root, inventory, classification;
const flag = "--diagnostic-x1";
// Never import the module body that starts the stand.
const { diagnosticPlan, diagnosticSelection } = await declarations(
  "./e2e.mjs",
  ["diagnosticPlan", "diagnosticSelection"],
  { launchPlan, selectScenarios, childEnvironment },
  "({diagnosticPlan, diagnosticSelection})",
);
const choose = (...args) =>
  diagnosticSelection(diagnosticPlan([flag, ...args], {}), inventory, classify)
    .selection;
before(async () => {
  const base = join(frontend, "../backend/.test-data");
  await mkdir(base, { recursive: true });
  root = await mkdtemp(join(base, "budget-unit-"));
  const report = join(root, "list.json");
  execFileSync(
    process.execPath,
    ["node_modules/@playwright/test/cli.js", "test", "--workers=1", "--list"],
    {
      cwd: frontend,
      env: {
        ...childEnvironment(process.env),
        HOLOTES_E2E_DISCOVERY: "1",
        HOLOTES_E2E_URL: "https://localhost:1",
        HOLOTES_E2E_PASSWORD: "synthetic-list-only",
        HOLOTES_E2E_PLAYWRIGHT_REPORT: report,
      },
    },
  );
  const { status, tests } = JSON.parse(await readFile(report, "utf8"));
  assert.equal(status, "passed");
  assert.ok(tests.every((t) => !t.attempts.length));
  inventory = inventoryWithChecks(tests);
  classification = classify(inventory);
});
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

test("full functional inventory, no execution, policy and current sources", async () => {
  assert.equal(inventory.length, Object.keys(scenarios).length);
  assert.equal(
    classification.baseline.length,
    Object.values(scenarios).filter(({ kind }) => kind !== "temporal").length,
  );
  assert.equal(
    classification.temporal.length,
    Object.values(scenarios).filter(({ kind }) => kind !== "baseline").length,
  );
  assert.equal(
    Object.values(scenarios).filter((x) => x.kind === "mixed").length,
    20,
  );
  for (const { id, phase } of inventory) {
    const policy = scenarios[id];
    assert.equal(policy.phase, phase);
    assert.equal(
      classification.baseline.includes(id),
      policy.kind !== "temporal",
    );
    assert.equal(
      classification.temporal.includes(id),
      policy.kind !== "baseline",
    );
    assert.ok(timers[policy.body]);
  }
  for (const changed of [
    inventory.slice(1),
    [...inventory, inventory[0]],
    [...inventory, { id: "unknown", phase: "clear" }],
    [{ ...inventory[0], phase: "unknown" }, ...inventory.slice(1)],
  ])
    assert.throws(() => classify(changed));
  await verifyBudgets();
  assert.deepEqual(
    [
      "clearRequest",
      "terminal",
      "importRequest",
      "profile",
      "observerDrain",
      "read",
      "bank",
      "statement",
      "acquire",
      "benchmark",
    ].map((k) => timers[k].originalMs),
    [5000, 100000, 100000, 10000, 10000, 8000, 90000, 3000, 500, 480000],
  );
  assert.equal(timers.clearRequest.comparison, "<");
});
test("every ID, phase, prerequisites and ordinary default", () => {
  for (const { id, phase } of inventory) {
    if (scenarios[id].kind === "temporal") {
      assert.throws(() => choose("--scenario=" + id));
      continue;
    }
    const s = choose("--scenario=" + id);
    assert.deepEqual(s.requested, [id]);
    assert.deepEqual(
      s.prerequisites,
      phase === "setup"
        ? []
        : phase === "auth-prep"
          ? ["setup"]
          : ["setup", "auth-prep"],
    );
    assert.deepEqual(Object.values(s.phases).flat(), [...s.prerequisites, id]);
  }
  for (const phase of new Set(inventory.map((x) => x.phase))) {
    const s = choose("--phase=" + phase);
    assert.deepEqual(
      s.requested,
      inventory
        .filter((x) => x.phase === phase && scenarios[x.id].kind !== "temporal")
        .map((x) => x.id),
    );
    assert.deepEqual(Object.values(s.phases).flat(), [
      ...s.prerequisites,
      ...s.requested,
    ]);
  }
  const plan = launchPlan([], {});
  const functional = inventory
    .filter((x) => x.phase === "functional")
    .map((x) => x.id);
  assert.deepEqual(selectScenarios(plan, inventory).requested, functional);
  const x1 = choose().requested;
  assert.deepEqual(
    x1,
    functional.filter((id) => scenarios[id].kind !== "temporal"),
  );
  const x100 = selectionFor(plan, inventory).selection.requested;
  for (const id of ["jobs-post-409", "jobs-poll-404", "jobs-terminal"]) {
    assert.ok(functional.includes(id));
    assert.equal(x1.includes(id), id === "jobs-terminal");
    assert.ok(!x100.includes(id));
  }
  assert.equal(
    childEnvironment({ HOLOTES_E2E_X1_EVENTS: "ignored" })
      .HOLOTES_E2E_X1_EVENTS,
    undefined,
  );
});
test("diagnostic flag is explicit, never heavy, upgrade, CI or acceptance", async () => {
  for (const args of [
    [],
    [flag, flag],
    ["--diagnostic-x2"],
    [flag, "--unknown"],
    [flag, "--preflight"],
    [flag, "--prepare=web"],
    [flag, "--phase=clear", "--scenario=setup"],
  ])
    assert.throws(() => diagnosticPlan(args, {}));
  for (const env of [
    { CI: "1" },
    { GITHUB_ACTIONS: "true" },
    { HOLOTES_BANK_BENCH: "heavy" },
    {
      HOLOTES_E2E_BACKEND_IMAGE: "sha256:" + "a".repeat(64),
      HOLOTES_E2E_PREVIOUS_BACKEND_IMAGE: "sha256:" + "b".repeat(64),
      HOLOTES_E2E_PREVIOUS_SOURCE_SET: "c".repeat(64),
    },
  ]) {
    assert.doesNotThrow(() => launchPlan([], env));
    assert.throws(() => diagnosticPlan([flag], env), /local standard/);
  }
  for (const arg of [
    "--phase=heavy",
    "--phase=upgrade",
    "--phase=unknown",
    "--scenario=unknown",
  ])
    assert.throws(() => choose(arg));
  const runner = await readFile(join(frontend, "scripts/e2e.mjs"), "utf8");
  assert.match(
    runner,
    /const reportName = x1 \? "baseline.json" : "acceptance.json"/,
  );
  assert.equal(runner.match(/acceptance\.json/g)?.length, 1);
  assert.match(runner, /x1 && !discovery \? \{ HOLOTES_E2E_X1_EVENTS/);
});

const clear = "clear-unclassified",
  imp = "import-measurements",
  generation = "11111111-1111-4111-8111-111111111111",
  jobId = "22222222-2222-4222-8222-222222222222";
const lines = (items) => items.map((x) => JSON.stringify(x) + "\n").join("");
function fixture(id = clear) {
  const s = choose("--scenario=" + id),
    selected = Object.values(s.phases).flat();
  const d = {
    scenarios: { ...s, selected },
    results: {},
    checks: {},
    status: "passed",
    cleanup: "passed",
    exitCode: 0,
    node: process.version,
    lifecycle: [],
  };
  const events = [],
    processes = [];
  for (const phase of ["all", ...Object.keys(s.phases)])
    processes.push({
      runId: "unit",
      phase: "Playwright list " + phase,
      closed: true,
      code: 0,
      durationMs: 3,
      outcome: "passed",
    });
  let seq = 0;
  const emit = (operation, detail = {}) =>
    events.push({
      scenario: id,
      operation,
      durationMs: 10,
      retry: 0,
      ...detail,
    });
  const http = (op, status, detail = {}) => {
    const requestId = (++seq).toString(16).padStart(32, "0");
    emit(op, { http: status, requestId, ...detail });
    return requestId;
  };
  for (const scenario of selected) {
    d.results[scenario] = { executed: true, status: "passed" };
    emit("scenario", {
      scenario,
      outcome: "passed",
      lost: false,
      assertion: false,
      performanceAssertion: false,
    });
    processes.push({
      runId: "unit",
      phase: "Playwright run " + scenarios[scenario].phase,
      closed: true,
      code: 0,
      durationMs: 20,
      outcome: "passed",
    });
  }
  for (const op of ["open", "contexts", "close"])
    emit("fixture-" + op, { generation, outcome: "passed" });
  for (const phase of ["setup", "close"])
    d.lifecycle.push({
      phase,
      generation,
      state: "passed",
      budgetMs: 35000,
      durationMs: 2,
    });
  if (id === imp) {
    for (const series of [1, 2, 3, 4]) {
      const rows = series === 1 ? 10000 : 100000;
      const preview = http("preview", 201, { series, rows });
      const requestId = http("confirm", 200, { series, attempt: 1, rows });
      events.push({
        requestId: preview,
        operation: "elapsed_ms",
        durationMs: 4,
        outcome: "completed",
        http: 201,
      });
      for (const operation of ["elapsed_ms", "chunk-facts", "commit_ms"])
        events.push({
          requestId,
          operation,
          durationMs: 3,
          outcome: "completed",
          ...(operation === "chunk-facts"
            ? { chunk: 1, rows, bytes: 400 }
            : {}),
        });
      emit("profile", { series });
      events.push({
        scenario: id,
        operation: "profileCount",
        retry: 0,
        series,
        reads: 1,
      });
      emit("importCleanup", { series });
    }
  } else if (["rules", "clear"].includes(scenarios[id].phase)) {
    const phase = scenarios[id].phase;
    http(phase + "Enqueue", 202);
    http(phase + "Poll", 200, { jobId, parentMs: 90000 });
    if (phase === "clear")
      events.push({
        scenario: id,
        operation: "clearRequestCount",
        retry: 0,
        reads: 2,
      });
    emit("terminal", { jobId, state: "succeeded", lowerMs: 2 });
    emit(phase + "Total", { jobId, state: "succeeded" });
    emit("observerDrain", { outcome: "passed", reads: 1 });
    emit("read");
  }
  const get = (op) =>
    events.find((e) => e.scenario === id && e.operation === op);
  function fail(assertion = true) {
    Object.assign(get("scenario"), { assertion, outcome: "failed" });
    d.results[id].status = "failed";
    d.status = "failed";
    d.exitCode = 1;
    Object.assign(processes.at(-1), { outcome: "failed", code: 1 });
  }
  return { id, d, events, processes, get, emit, http, fail };
}
async function run({ d, events, processes, extended = false }, extra = "") {
  const outputDirectory = await mkdtemp(join(root, "case-"));
  const eventFile = join(outputDirectory, "observations.jsonl");
  await writeFile(eventFile, lines(events) + extra);
  await writeFile(join(outputDirectory, "processes.jsonl"), lines(processes));
  const report = await baseline({
    outputDirectory,
    eventFile,
    diagnostic: d,
    extended,
    runId: "unit",
    classification,
    images: {},
  });
  assert.equal(report.diagnostic, true);
  assert.equal(report.acceptance, false);
  assert.equal(report.multiplier, 1);
  assert.ok(!(await readdir(outputDirectory)).includes("acceptance.json"));
  const data = await readFile(join(outputDirectory, "durations.jsonl"), "utf8");
  assert.doesNotMatch(data + JSON.stringify(report), /PRIVATE_SENTINEL/);
  const raw = data
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
  return {
    ...report,
    raw,
    group: (op) => report.groups.find((e) => e.operation === op),
  };
}

function directFixture() {
  const f = fixture("c2-acl");
  f.events = f.events.filter((e) =>
    ["scenario", "fixture-open", "fixture-close"].includes(e.operation),
  );
  f.processes = f.processes.filter((p) => !p.phase.endsWith(" functional"));
  return f;
}

test("direct checks require a real attempt and lifecycle without browser events", async () => {
  const f = directFixture();
  assert.equal((await run(f)).completeness, "COMPLETE");
  f.d.lifecycle.pop();
  assert.equal((await run(f)).completeness, "INCOMPLETE");
});

test("direct execution failures differ from assertions at both baseline scales", async () => {
  for (const extended of [false, true]) {
    const f = directFixture();
    f.extended = extended;
    assert.equal((await run(f)).infrastructure, "PASS");
    f.d.failedCheckId = f.id;
    f.d.status = "failed";
    f.d.results[f.id].status = "failed";
    f.get("scenario").outcome = "failed";
    f.d.exitCode = 1;
    assert.equal((await run(f)).infrastructure, "FAIL");
    f.get("scenario").assertion = f.d.results[f.id].assertion = true;
    const report = await run(f);
    assert.equal(report.correctness, "FAIL");
    assert.equal(report.infrastructure, "PASS");
  }
});

test("isolated ×1 needs both the browser attempt and confirmed installation", async () => {
  const f = fixture("jobs-two-tabs");
  f.events = f.events.filter((e) => e.operation === "scenario");
  f.d.lifecycle = [];
  f.processes.at(-1).phase = "Playwright run jobs";
  assert.notEqual((await run(f)).correctness, "PASS");
  f.d.jobs = "passed";
  assert.equal((await run(f)).completeness, "COMPLETE");
  f.events.pop();
  assert.notEqual((await run(f)).correctness, "PASS");
});

test("client rule diagnostics require functional evidence and reject live fixture events", async () => {
  const live = "identity-admin";
  for (const [id, extended] of [
    ["jobs-submit-forbidden", false],
    ["jobs-poll-forbidden", false],
    ["jobs-submit-forbidden", true],
  ]) {
    function withLiveNeighbor() {
      const f = fixture(id);
      const neighbor = fixture(live);
      f.extended = extended;
      f.events = f.events.filter((e) => e.operation === "scenario");
      f.events.push(...neighbor.events.filter((e) => e.scenario === live));
      f.d.scenarios.selected.push(live);
      f.d.scenarios.requested.push(live);
      f.d.results[live] = neighbor.d.results[live];
      return f;
    }
    const report = await run(withLiveNeighbor());
    assert.deepEqual(
      [
        report.correctness,
        report.completeness,
        report.collector,
        report.performance,
      ],
      ["PASS", "COMPLETE", "PASS", "WITHIN"],
    );
    const mutations = {
      "missing attempt": (f) =>
        f.events.splice(f.events.indexOf(f.get("scenario")), 1),
      "missing functional process": (f) =>
        (f.processes = f.processes.filter(
          (p) => p.phase !== "Playwright run functional",
        )),
      "missing functional list": (f) =>
        (f.processes = f.processes.filter(
          (p) => p.phase !== "Playwright list functional",
        )),
      "duplicate attempt": (f) => f.events.push({ ...f.get("scenario") }),
      "skipped attempt": (f) =>
        Object.assign(f.d.results[id], { executed: false, status: "skipped" }),
      "wrong ID": (f) => (f.get("scenario").scenario = live),
      "fixture for the browser-only path": (f) =>
        f.events.push({
          scenario: id,
          operation: "fixture-open",
          generation: jobId,
          durationMs: 10,
          retry: 0,
          outcome: "passed",
        }),
      "missing event for the live neighbor": (f) =>
        (f.events = f.events.filter(
          (e) => e.scenario !== live || e.operation !== "fixture-contexts",
        )),
    };
    for (const [name, damage] of Object.entries(mutations)) {
      const f = withLiveNeighbor();
      damage(f);
      const rejected = await run(f);
      assert.equal(rejected.completeness, "INCOMPLETE", name);
      assert.equal(rejected.performance, "INCOMPLETE", name);
    }
  }
});

test("banking producers correlate client and server using only safe fields", async () => {
  const events = [];
  const requestId = "a".repeat(32);
  const payload = {
    message: "http response",
    status: 200,
    elapsed_ms: 4,
    body: "PRIVATE_SENTINEL",
  };
  const { observe, logFor } = await declarations(
    "../e2e/banking.spec.ts",
    ["eventFile", "saveMeasurements", "observe", "logFor"],
    {
      process: { env: { HOLOTES_E2E_X1_EVENTS: "synthetic" } },
      test: { info: () => ({ tags: ["@case-" + imp], retry: 0 }) },
      appendFileSync: (_, text) =>
        events.push(
          ...text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ),
      disposableDocker: async () =>
        lines([
          { span: { request_id: requestId }, fields: payload },
          { span: { request_id: "b".repeat(32) }, fields: payload },
        ]),
    },
    "({observe,logFor})",
  );
  observe(
    "confirm",
    7,
    {
      headers: () => ({
        "x-request-id": requestId,
        authorization: "PRIVATE_SENTINEL",
      }),
      status: () => 200,
    },
    { series: 1, attempt: 1, rows: 10000 },
  );
  await logFor(requestId);
  assert.equal(events.length, 2);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_SENTINEL/);
  const f = fixture(imp);
  const existing = f.get("confirm").requestId;
  f.events = f.events.filter(
    (e) =>
      e.requestId !== existing ||
      (e.operation !== "elapsed_ms" && e.operation !== "confirm"),
  );
  for (const e of f.events)
    if (e.requestId === existing) e.requestId = requestId;
  f.events.push(...events);
  const r = await run(f);
  assert.equal(r.completeness, "COMPLETE");
  assert.ok(
    r.raw.some(
      (e) =>
        e.requestId === requestId &&
        e.operation === "confirm.elapsed_ms" &&
        e.series === 1 &&
        e.attempt === 1 &&
        e.durationMs === 4,
    ),
  );
  f.events.find((e) => e.operation === "chunk-facts").rows--;
  assert.equal((await run(f)).completeness, "INCOMPLETE");
});
test("diagnostic process logging omits captured output, ordinary recording stays enabled", async () => {
  for (const x1 of [true, false]) {
    const writes = [];
    const record = await declarations(
      "./e2e.mjs",
      ["recordProcess"],
      {
        x1,
        join,
        id: "unit",
        outputDirectory: "synthetic",
        appendFile: async (path, data) => writes.push({ path, data }),
        diagnostic: {},
        redact: (value) => value,
        delay: () => new Promise(() => {}),
      },
      "recordProcess",
    );
    await record({
      phase: "Playwright run import",
      outcome: "passed",
      stdout: "PRIVATE_SENTINEL",
      stderr: "PRIVATE_SENTINEL",
    });
    assert.equal(writes.length, x1 ? 1 : 3);
    assert.doesNotMatch(writes[0].data, /PRIVATE_SENTINEL/);
  }
});
test("source manifest and both build contexts agree on diagnostic files", async () => {
  const files = await Promise.all(
    [
      "SOURCE_FILES.txt",
      "backend/Dockerfile.dockerignore",
      "frontend/Dockerfile.dockerignore",
    ].map((name) => readFile(join(frontend, "..", name), "utf8")),
  );
  for (const suffix of [
    "baseline",
    "baseline.test",
    "budget6-financial.test",
    "budget6-idempotency.test",
    "budget6-mixed.test",
    "budget6-discovery.test",
    "infrastructure",
    "budget6-profile.test",
    "budget6-isolation.test",
    "budget6-postgres.test",
    "budget6-watchdog.test",
    "budget6-report.test",
    "test-declarations",
    "budgets",
    "reporter",
  ]) {
    for (const [index, text] of files.entries()) {
      const path =
        (index ? "!" : "") + "frontend/scripts/e2e-" + suffix + ".mjs";
      assert.equal(
        text.split(/\r?\n/).filter((line) => line === path).length,
        1,
        path,
      );
    }
  }
});

for (const failed of [false, true])
  for (const exceeded of [false, true])
    test(
      "independent verdicts failed=" + failed + " exceeded=" + exceeded,
      async () => {
        const f = fixture();
        if (failed) f.fail();
        f.get("clearPoll").durationMs = exceeded ? 5000 : 4999.99;
        const r = await run(f);
        assert.deepEqual(
          [
            r.correctness,
            r.performance,
            r.completeness,
            r.collector,
            r.cleanup,
          ],
          [
            failed ? "FAIL" : "PASS",
            exceeded ? "EXCEEDED" : "WITHIN",
            "COMPLETE",
            "PASS",
            "passed",
          ],
        );
        assert.equal(r.group("clearPoll").exceeded, Number(exceeded));
        assert.equal(r.group("terminal").n, 1);
        assert.equal(
          r.raw.find((e) => e.operation === "clearPoll").effectiveMs,
          30000,
        );
      },
    );
test("nearest ranks, homogeneous groups, ratios and clock domains", async () => {
  const f = fixture("rules-boundary");
  f.events.splice(f.events.indexOf(f.get("read")), 1);
  for (let i = 101; i > 0; i--) f.emit("read", { durationMs: i * 100 });
  f.get("observerDrain").reads = 101;
  f.d.lifecycle[0].startedMs = 999999999;
  f.processes[0].startedMs = 1;
  const r = await run(f),
    g = r.group("read");
  assert.deepEqual(
    [g.n, g.p50, g.p95, g.p99, g.max, g.unstableTail, g.exceeded, g.share],
    [101, 5100, 9600, 10000, 10100, false, 21, 21 / 101],
  );
  assert.ok(
    r.raw.some(
      (e) =>
        e.operation === "read" && e.multiple === 1.25 && e.excessMs === 2000,
    ),
  );
  assert.equal(r.group("setup").max, 2);
  assert.equal(r.group("rulesEnqueue").unstableTail, true);
  assert.equal(r.group("rulesPoll").originalMs, null);
  assert.equal(r.group("rulesPoll").share, null);
  assert.equal(r.groups.filter((e) => e.operation === "run").length, 3);
  assert.equal(r.group("fixture-close").n, 1);
});
test("lost observation has lower bound, no completion rank, proven vs unknown", async () => {
  for (const durationMs of [5, 100001]) {
    const f = fixture();
    Object.assign(f.get("terminal"), {
      lost: true,
      state: "running",
      durationMs,
    });
    const r = await run(f),
      g = r.group("terminal");
    assert.deepEqual(
      [
        g.n,
        g.p50,
        g.p95,
        g.p99,
        g.max,
        g.share,
        g.censored,
        g.proven,
        g.unknown,
      ],
      [
        0,
        null,
        null,
        null,
        null,
        null,
        1,
        Number(durationMs > 100000),
        Number(durationMs < 100000),
      ],
    );
    assert.equal(
      r.raw.find((e) => e.operation === "terminal").observationLowerBoundMs,
      durationMs,
    );
    assert.deepEqual(
      [r.correctness, r.performance, r.completeness, r.collector],
      [
        "PASS",
        durationMs > 100000 ? "EXCEEDED" : "INCOMPLETE",
        "INCOMPLETE",
        "PASS",
      ],
    );
  }
});
test("lost client confirm and missing profile sample cannot certify an import", async () => {
  const f = fixture(imp);
  const req = f.get("confirm");
  f.events = f.events.filter((e) => e === req || e.requestId !== req.requestId);
  delete req.http;
  delete req.requestId;
  Object.assign(req, {
    lost: true,
    cancellation: "unknown",
    durationMs: 100001,
  });
  const r = await run(f);
  assert.deepEqual(
    [r.correctness, r.performance, r.completeness],
    ["INCONCLUSIVE", "EXCEEDED", "INCOMPLETE"],
  );
  const g = fixture(imp);
  g.get("profileCount").reads = 2;
  assert.ok((await run(g)).gaps.includes(imp + ":1:profile-count"));
});
test("commit timeout remains unconfirmed and does not erase completed series", async () => {
  const f = fixture(imp);
  const healthy = await run(f);
  assert.equal(healthy.performance, "WITHIN");
  assert.deepEqual(
    healthy.groups
      .filter((g) => g.operation === "confirm")
      .map((g) => g.series),
    [1, 2, 3, 4],
  );
  const commit = f.events.find((e) => e.operation === "commit_ms");
  Object.assign(commit, { lost: true, cancellation: "unknown" });
  const r = await run(f);
  assert.equal(r.correctness, "INCONCLUSIVE");
  assert.equal(r.group("confirm.commit_ms").n, 0);
  assert.equal(r.group("confirm.chunk-facts").n, 1);
  assert.equal(r.completeness, "INCOMPLETE");
});
test("completed 503 and SQLSTATE do not identify a cause, retry stays separate", async () => {
  const f = fixture(imp);
  const req = f.get("confirm");
  req.attempt = 2;
  const requestId = f.http("confirm", 503, {
    series: 1,
    attempt: 1,
    durationMs: 42,
  });
  f.events.push(
    { operation: "sqlFailure", sqlstate: "57014", requestId },
    {
      operation: "elapsed_ms",
      requestId,
      http: 503,
      durationMs: 38,
      outcome: "completed",
    },
  );
  f.fail(false);
  const r = await run(f);
  assert.equal(r.correctness, "INCONCLUSIVE");
  assert.equal(r.performance, "WITHIN");
  assert.ok(
    r.raw.some(
      (e) =>
        e.operation === "sqlFailure" &&
        e.cause === "unknown" &&
        e.series === 1 &&
        e.attempt === 1,
    ),
  );
  assert.ok(
    r.groups.some(
      (e) =>
        e.operation === "confirm" &&
        e.outcome === "error" &&
        e.max === 42 &&
        e.n === 1,
    ),
  );
  assert.ok(
    r.groups.some(
      (e) => e.operation === "confirm" && e.attempt === 2 && e.max === 10,
    ),
  );
});
test("collector, cleanup, incomplete execution and timing-only failure", async () => {
  const f = fixture();
  f.d.cleanup = "failed";
  f.d.status = "failed";
  let r = await run(f);
  assert.deepEqual(
    [r.cleanup, r.infrastructure, r.performance, r.collector, r.completeness],
    ["failed", "FAIL", "WITHIN", "PASS", "COMPLETE"],
  );
  f.d.cleanup = "passed";
  f.d.collectionFailed = true;
  f.get("clearEnqueue").durationMs = 6000;
  f.fail(false);
  f.get("scenario").performanceAssertion = true;
  r = await run(f);
  assert.deepEqual(
    [r.correctness, r.performance, r.collector, r.completeness, r.cleanup],
    ["INCONCLUSIVE", "EXCEEDED", "FAIL", "INCOMPLETE", "passed"],
  );
  f.d.collectionFailed = false;
  delete f.d.results[clear];
  r = await run(f);
  assert.equal(r.results[clear].status, "NOT RUN");
  assert.equal(r.correctness, "INCONCLUSIVE");
  assert.equal(r.completeness, "INCOMPLETE");
  assert.equal(r.collector, "PASS");
});
test("invalid, duplicate, foreign, truncated and missing telemetry cannot pass", async () => {
  for (const damage of [
    (f) => f.events.push({ ...f.get("scenario") }),
    (f) => f.events.push({ ...f.get("clearPoll") }),
    (f) =>
      f.events.push({
        operation: "elapsed_ms",
        requestId: "a".repeat(32),
        durationMs: 1,
        outcome: "completed",
      }),
    (f) =>
      f.events.push({ scenario: "unknown", operation: "read", durationMs: 1 }),
    (f) =>
      f.events.push({
        scenario: clear,
        operation: "PRIVATE_SENTINEL",
        durationMs: 3,
      }),
    (f) =>
      f.events.push({
        ...f.get("read"),
        body: "PRIVATE_SENTINEL",
        sql: "PRIVATE_SENTINEL",
      }),
    (f) => f.events.push({ ...f.get("read"), stage: "warmup" }),
    (f) => (f.get("read").durationMs = null),
    (f) => (f.get("read").durationMs = -1),
    (f) => (f.get("observerDrain").outcome = "collector-error"),
    (f) => (f.processes.at(-1).runId = "other"),
    (f) => (f.d.processLogWriteFailed = true),
    (f) => f.events.push([]),
  ]) {
    const f = fixture();
    damage(f);
    const r = await run(f);
    assert.deepEqual(
      [r.performance, r.collector, r.completeness],
      ["INCOMPLETE", "FAIL", "INCOMPLETE"],
    );
  }
  assert.equal((await run(fixture(), "{")).collector, "FAIL");
  for (const damage of [
    (f) => (f.get("terminal").jobId = generation),
    (f) => (f.get("fixture-close").generation = jobId),
    (f) => f.d.lifecycle.pop(),
    (f) => (f.get("observerDrain").reads = 2),
    (f) => (f.get("clearRequestCount").reads = 3),
    (f) => f.d.scenarios.selected.pop(),
    (f) => f.processes.pop(),
    (f) => f.events.pop(),
  ]) {
    const f = fixture();
    damage(f);
    assert.equal((await run(f)).completeness, "INCOMPLETE");
  }
});
test("reporter emits only allowed telemetry, detects transport errors and simultaneous assertions", async () => {
  const folder = await mkdtemp(join(root, "reporter-"));
  const file = join(folder, "events"),
    report = join(folder, "report");
  const env = process.env;
  const old = { ...env };
  try {
    env.HOLOTES_E2E_X1_EVENTS = file;
    env.HOLOTES_E2E_PLAYWRIGHT_REPORT = report;
    const reporter = new Reporter();
    const t = { tags: ["@case-" + clear, "@phase-clear"], results: [] };
    const errors = [
      { message: "x1-clear-request-budget" },
      { message: "PRIVATE_SENTINEL" },
    ];
    const result = {
      errors,
      steps: errors.map((error) => ({ category: "expect", error, steps: [] })),
      duration: 15,
      retry: 0,
      workerIndex: 0,
      status: "failed",
    };
    t.results.push(result);
    reporter.onBegin({}, { allTests: () => [t] });
    const send = (data) => reporter.onStdOut(JSON.stringify(data), t, result);
    reporter.onStdOut(
      "Scenario fixture " +
        JSON.stringify({
          generation,
          phase: "open",
          durationMs: 2,
          state: "passed",
        }),
      t,
      result,
    );
    send({ kind: "observer_result", valid: true, drainMs: 1, reads: 2 });
    send({
      kind: "clear_benchmark_diagnostics",
      requests: [{ body: "PRIVATE_SENTINEL" }],
      profiles: [1, 2],
      job: "PRIVATE_SENTINEL",
      collectorErrors: [],
    });
    send({
      kind: "rules_benchmark_samples",
      reads: [3],
      sqlBefore: "PRIVATE_SENTINEL",
    });
    reporter.onTestEnd(t, result);
    assert.ok(!reporter.collectionFailed);
    const text = await readFile(file, "utf8");
    assert.doesNotMatch(text, /PRIVATE_SENTINEL/);
    const events = text
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    assert.deepEqual(
      events.map((x) => x.operation),
      [
        "fixture-open",
        "observerDrain",
        "clearRequestCount",
        "read",
        "read",
        "read",
        "scenario",
      ],
    );
    assert.ok(events.every((e) => e.scenario === clear && e.retry === 0));
    assert.equal(events.at(-1).assertion, true);
    assert.equal(events.at(-1).performanceAssertion, false);
    reporter.onStdOut('{"kind":', t, result);
    assert.equal(reporter.collectionFailed, true);
    reporter.collectionFailed = false;
    env.HOLOTES_E2E_X1_EVENTS = folder;
    reporter.onTestEnd(t, result);
    reporter.onEnd({ status: "failed" });
    const saved = await readFile(report, "utf8");
    assert.doesNotMatch(saved, /PRIVATE_SENTINEL/);
    assert.equal(JSON.parse(saved).collectionFailed, true);
  } finally {
    for (const key of [
      "HOLOTES_E2E_X1_EVENTS",
      "HOLOTES_E2E_PLAYWRIGHT_REPORT",
    ])
      if (old[key] === undefined) delete env[key];
      else env[key] = old[key];
  }
});
