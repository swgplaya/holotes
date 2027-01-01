// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { requiredTestEvents } from "./ci-node-tests.mjs";
import AcceptanceReporter, { runBrowserPhase } from "./e2e-reporter.mjs";
import { ci9Fixtures, scenarioFixtures } from "../e2e/scenario.ts";
import { createScenarioLifecycle } from "./e2e-control.mjs";
import { waitReady } from "./e2e-platform.mjs";
import {
  finalizePublicDiagnostics,
  formatDiagnosticSummary,
  observedFailureIds,
  observedSteps,
  projectDiagnostic,
  projectFailure,
  readSourceSetId,
  savePublicDiagnostic,
  writeArtifactResult,
  validObservation,
  validateDiagnostic,
  writeDiagnostic,
} from "./e2e-diagnostics.mjs";
import { execute, stage } from "./e2e-process.mjs";

const run = promisify(execFile);
const diagnosticsCli = fileURLToPath(
  new URL("./e2e-diagnostics.mjs", import.meta.url),
);
const powershellRunner = fileURLToPath(
  new URL("../../backend/infra/test-compose.ps1", import.meta.url),
);
const root = fileURLToPath(new URL("../../", import.meta.url));
const workflowPath = join(root, ".github", "workflows", "tests.yml");
const digest = `sha256:${"a".repeat(64)}`;
const sha = "a".repeat(64);
const commit = "b".repeat(40);
const id = "case-fixture-01";
const sourceFile = "frontend/e2e/rules.spec.ts";

async function observeR3(id, exercise, status = "failed") {
  const previous = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = "true";
  try {
    return await observeFixture(id, exercise, status);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  }
}

async function observeFixture(id, exercise, status) {
  const listeners = {};
  const page = {
    context: () => context,
    on: (name, fn) => (listeners[name] = fn),
  };
  const bindings = {};
  let initScript;
  const context = {
    request: {},
    pages: () => [page],
    on() {},
    addInitScript(fn) {
      initScript = fn;
    },
    exposeBinding(name, fn) {
      bindings[name] = (item) => Promise.resolve(fn({ page }, item));
    },
  };
  let result;
  const browser = { on() {}, off() {} };
  await ci9Fixtures.ci9Observation[0](
    { browser, context },
    () => exercise(bindings, listeners, initScript),
    {
      tags: [`@case-${id}`],
      project: { use: {} },
      status,
      attach: (_, { body }) => (result = JSON.parse(body)),
    },
  );
  assert.equal(validObservation(result), true);
  return result;
}

test("CI9 R3 request mount ends on unmount or new document", async () => {
  const { events } = await observeR3("auth-prep", async (binding, page) => {
    const request = () => ({
      url: () => "https://example.test/api/v1/profile",
      method: () => "GET",
      allHeaders: async () => ({}),
    });
    binding.__ci9Document();
    binding.__ci9Emit({ t: "mount" });
    const old = request();
    await page.request(old);
    binding.__ci9Emit({ t: "unmount" });
    await page.request(request());
    binding.__ci9Emit({ t: "mount" });
    binding.__ci9Document();
    const current = request();
    await page.request(current);
    page.requestfinished(old);
    page.requestfinished(current);
  });
  assert.deepEqual(
    events
      .filter(({ s }) => s === "browser")
      .map(({ d, m, num }) => [d, m, num]),
    [
      [1, 2, undefined],
      [1, undefined, undefined],
      [2, undefined, undefined],
      [1, 2, 3],
      [2, undefined, 8],
    ],
  );
});

test("abort signal after JSON differs from a rejected fetch", async () => {
  const observation = await observeR3(
    "identity-rotate-storage-new",
    async (bindings, _, init) => {
      let count = 0;
      const window = {
        ...bindings,
        fetch: (_, options) =>
          ++count === 1
            ? Promise.resolve({ status: 200, json: () => Promise.resolve({}) })
            : new Promise((_, reject) =>
                options.signal.addEventListener("abort", () =>
                  reject(new DOMException("cancelled", "AbortError")),
                ),
              ),
      };
      runInNewContext(
        `(${init.toString()})({ expectedUser: null, detailed: false })`,
        {
          window,
          URL,
          Request,
          Headers,
          DOMException,
          performance,
          location: {
            href: "https://example.test/",
            origin: "https://example.test",
          },
          document: {},
          MutationObserver: class {
            observe() {}
          },
          addEventListener() {},
        },
      );
      const late = new AbortController();
      const response = await window.fetch("/api/v1/profile", {
        signal: late.signal,
      });
      await response.json();
      late.abort();
      const cancelled = new AbortController();
      const pending = window.fetch("/api/v1/profile", {
        signal: cancelled.signal,
      });
      cancelled.abort();
      await assert.rejects(pending);
      await new Promise((resolve) => setImmediate(resolve));
      for (let i = 0; i < 50; i++) await bindings.__ci9Emit({ t: "focus" });
    },
  );
  const outcomes = (call) =>
    observation.events
      .filter((e) => e.call === call && e.t === "fetch-result")
      .map((e) => e.c);
  assert.deepEqual(outcomes(1), ["response", "json-ok", "abort-signal"]);
  assert.deepEqual(outcomes(2), ["abort-signal", "abort"]);
  assert.ok(observation.dropped && observation.incomplete);
});

for (const status of [200, 401]) {
  const variant = status === 200 ? "new" : "error";
  test(`buffered profile B (${status}) survives earlier abort and later profile C`, async () => {
    const observation = await observeR3(
      `identity-rotate-storage-${variant}`,
      ({ __ci9Emit: emit, __ci9Document: document }) => {
        document();
        const profile = { t: "fetch-result", r: "profile", method: "GET" };
        for (const call of [1, 2, 3]) {
          emit({ ...profile, call, t: "fetch" });
          emit({
            ...profile,
            call,
            c: "response",
            num: call === 2 ? status : 200,
          });
          emit({ ...profile, call, c: "json-ok" });
          if (call === 2) emit({ t: "storage" });
          if (call !== 3) emit({ ...profile, call, c: "abort-signal" });
        }
        for (let i = 0; i < 50; i++) emit({ t: "focus" });
      },
    );
    assert.deepEqual(
      observation.events
        .filter(
          (e) =>
            e.p === "main" &&
            e.d === 1 &&
            e.call === 2 &&
            e.r === "profile" &&
            e.t === "fetch-result",
        )
        .map((e) => [e.c, e.num]),
      [
        ["response", status],
        ["json-ok", undefined],
        ["abort-signal", undefined],
      ],
    );
    assert.ok(observation.dropped && observation.incomplete);
  });
}

test("CI9 R3 Banking keeps the action preceding PUT", async () => {
  const result = await observeR3("banking-statement", ({ __ci9Emit: emit }) => {
    const noise = () => {
      for (let i = 0; i < 40; i++) emit({ t: "focus" });
    };
    emit({ t: "click" });
    emit({ t: "click" });
    noise();
    emit({ t: "click" });
    emit({ t: "fetch", r: "classifications", method: "PUT" });
    emit({ t: "click" });
    noise();
  });
  assert.ok(result.dropped && result.incomplete);
  assert.ok(
    result.events.some(({ n, method }) => n === 44 && method === "PUT"),
  );
  assert.ok(result.events.some(({ n, t }) => n === 43 && t === "click"));
});

test("queue refresh retains its HTTP and JSON after truncation", async () => {
  const result = await observeR3("banking-statement", ({ __ci9Emit: emit }) => {
    const r = "classifications";
    const get = { t: "fetch", r, method: "GET" };
    const response = { ...get, t: "fetch-result", c: "response" };
    emit({ ...get, call: 1 });
    emit({ ...response, method: "PUT", call: 2 });
    emit({ ...get, call: 3 });
    emit({ ...response, call: 1 });
    emit({ ...response, call: 3 });
    emit({ ...response, call: 3, c: "json-ok" });
    for (let i = 0; i < 50; i++) emit({ t: "focus" });
  });
  assert.deepEqual(
    result.events.filter((e) => e.call === 3).map((e) => e.c),
    [undefined, "response", "json-ok"],
  );
});

test("queue refresh keeps its own JSON error after an earlier error and tail eviction", async () => {
  const result = await observeR3(
    "banking-statement",
    ({ __ci9Emit: emit, __ci9Document: document }) => {
      document();
      const r = "classifications";
      const response = { t: "fetch-result", r, method: "GET" };
      emit({ ...response, c: "json-error", call: 1 });
      emit({ ...response, method: "PUT", c: "response", call: 2 });
      emit({ t: "fetch", r, method: "GET", call: 3 });
      emit({ ...response, c: "response", call: 3 });
      emit({ ...response, c: "json-error", call: 3 });
      for (let i = 0; i < 50; i++) emit({ t: "focus" });
    },
  );
  assert.deepEqual(
    result.events.filter((e) => e.call === 3).map((e) => e.c),
    [undefined, "response", "json-error"],
  );
});

test("overlapping actions use timestamps and distinguish failed from pending", () => {
  const step = (line, start, duration, error) => ({
    category: "pw:api",
    location: { file: sourceFile, line },
    startTime: new Date(start),
    duration,
    error,
  });
  const marks = observedSteps({
    steps: [
      step(10, 100, 50),
      step(20, 120, 10, { message: "private" }),
      step(30, 140, -1),
      step(40, 90, 90),
    ],
  });
  assert.equal(marks.started.line, 30);
  assert.equal(marks.completed.line, 40);
  assert.equal(marks.failed.line, 20);
  assert.equal(marks.unfinished.line, 30);
});

test("timeout keeps safe steps and browser failure code", async () => {
  const observation = await observeR3(
    "identity-revoke-focus",
    (_, page) =>
      page.requestfailed({
        url: () => "https://example.test/api/v1/sessions/private",
        method: () => "DELETE",
        failure: () => ({ errorText: "net::ERR_NETWORK_CHANGED" }),
      }),
    "timedOut",
  );
  const step = {
    category: "pw:api",
    title: "private",
    location: { file: sourceFile, line: 42 },
    duration: -1,
  };
  observation.steps = observedSteps({
    steps: [
      step,
      { category: "hook", title: "After Hooks", steps: [step], duration: 7 },
    ],
  });
  assert.equal(observation.events[0].c, "network-changed");
  assert.equal(observation.steps.unfinished.line, 42);
  assert.equal(observation.steps.teardownMs, 7);
  assert.equal(validObservation(observation), true);
  assert.doesNotMatch(JSON.stringify(observation), /private/);
  observation.steps.started.file = "/private";
  assert.equal(validObservation(observation), false);
});

test("CI9 R3 observation phase matches failure ID", () => {
  const observation = {
    schema: 1,
    events: [{ n: 1, t: "click", p: "main", s: "dom", r: "other" }],
    dropped: false,
    incomplete: false,
  };
  const accepted = [];
  for (const id of observedFailureIds) {
    for (const slot of ["primary", "secondary"]) {
      const failure = primary({ id, observation });
      const report = diagnostic({
        phase: id === "auth-prep" ? "auth-prep" : "functional",
        [slot]: slot === "primary" ? failure : [failure],
      });
      validateDiagnostic(report);
      report.phase = report.phase === "functional" ? "auth-prep" : "functional";
      try {
        validateDiagnostic(report);
        accepted.push([id, slot]);
      } catch (error) {
        assert.match(error.message, /invalid-observation-context/);
      }
    }
  }
  assert.deepEqual(accepted, []);
});

function journalLines(...events) {
  return events.map((event) => JSON.stringify(event) + "\n").join("");
}

async function exerciseRunnerBrowser({
  report,
  discovery = true,
  phase = "functional",
  expected,
  outcome = "passed",
  sidecar = null,
  savePublic = false,
  runProcess,
}) {
  const outputDirectory = await mkdtemp(
    join(tmpdir(), "holotes-runner-contract-"),
  );
  const localDiagnostic = {
    currentPhase: null,
    playwright: {},
    results: {},
  };
  const mockExecute = async (_executable, _command, options) => {
    if (report !== undefined)
      await writeFile(
        options.env.HOLOTES_E2E_PLAYWRIGHT_REPORT,
        JSON.stringify(report),
      );
    if (sidecar !== null)
      await writeFile(options.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS, sidecar);
    return {
      outcome,
      code: outcome === "passed" ? 0 : outcome === "timeout" ? null : 101,
      signal: null,
      durationMs: 17,
      closed: true,
      firstFailure: outcome === "timeout" ? "timeout" : null,
    };
  };
  try {
    try {
      return {
        tests: await runBrowserPhase(
          discovery,
          phase,
          expected,
          stage(5000),
          undefined,
          {
            diagnostic: localDiagnostic,
            id: "abcdef123456",
            outputDirectory,
            npmRoot: join(root, "frontend"),
            env: {},
            runProcess: runProcess ?? mockExecute,
            recordProcess: () => {},
            commandError: () => new Error("synthetic child failure"),
          },
        ),
        diagnostic: localDiagnostic,
      };
    } catch (error) {
      if (savePublic) {
        localDiagnostic.cleanup =
          savePublic === "cleanup-failed" ? "failed" : undefined;
        await savePublicDiagnostic({
          failure: error,
          diagnostic: localDiagnostic,
          id: "abcdef123456",
          outputDirectory,
          ownership: { unresolved: () => [] },
          finalCleanupErrors:
            savePublic === "cleanup-failed"
              ? [new Error("synthetic cleanup failure")]
              : [],
          standAttempted: false,
          plan: {},
          environment: {},
        });
        const saved = JSON.parse(
          await readFile(join(outputDirectory, "diagnostics-v1.json"), "utf8"),
        );
        return { error, diagnostic: localDiagnostic, saved };
      }
      return { error, diagnostic: localDiagnostic };
    }
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
}

function primary(overrides = {}) {
  return {
    kind: "assertion",
    id,
    retry: 0,
    status: "failed",
    matcher: "toBe",
    file: sourceFile,
    line: 42,
    column: 7,
    source: "expect",
    operation: null,
    service: null,
    exit: null,
    code: null,
    sqlState: null,
    health: null,
    oomKilled: null,
    expectedStatus: null,
    actualStatus: null,
    test: null,
    ...overrides,
  };
}

function diagnostic(overrides = {}) {
  return {
    schema: 1,
    stage: "e2e",
    status: "failed",
    phase: "functional",
    process: {
      outcome: "failed",
      code: 1,
      signal: null,
      durationMs: 125,
      closed: true,
      firstFailure: null,
      interruption: null,
    },
    report: null,
    primary: primary(),
    secondary: [],
    cleanup: {
      status: "not-run",
      confirmed: false,
      remaining: null,
      unknownOperations: 0,
      errors: [],
    },
    evidence: { complete: true, truncated: false },
    runId: "abcdef123456",
    commit,
    sourceSetId: sha,
    images: { runtime: digest, web: null, verify: null },
    versions: { node: "v26.13.1", os: "win32", arch: "x64" },
    ...overrides,
  };
}

async function tempDir(t, prefix = "holotes-ci5-") {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function cli(args, options = {}) {
  return run(process.execPath, [diagnosticsCli, ...args], {
    cwd: root,
    windowsHide: true,
    timeout: 15_000,
    ...options,
  });
}

test("C1: nested verify-artifact cannot overwrite the prepare record", async (t) => {
  const directory = await tempDir(t);
  const target = join(directory, "verify.json");
  const input = diagnostic({
    stage: "verify",
    status: "passed",
    phase: "prepare",
    primary: null,
    process: {
      outcome: "passed",
      code: 0,
      signal: null,
      durationMs: 1,
      closed: true,
      firstFailure: null,
      interruption: null,
    },
    cleanup: {
      status: "not-run",
      confirmed: false,
      remaining: null,
      unknownOperations: 0,
      errors: [],
    },
  });
  await writeDiagnostic(target, input);
  const before = await readFile(target);
  await assert.rejects(writeDiagnostic(target, input), { code: "EEXIST" });
  assert.deepEqual(await readFile(target), before);
  assert.equal(await readSourceSetId(target, "verify"), sha);
  assert.equal(
    (await cli(["--source-set-id", target, "verify"])).stdout,
    `${sha}\n`,
  );
  await assert.rejects(cli(["--source-set-id", target, "runtime"]));
});

const successfulVerify = diagnostic({
  stage: "verify",
  status: "passed",
  phase: "prepare",
  primary: null,
  process: {
    outcome: "passed",
    code: 0,
    signal: null,
    durationMs: 1,
    closed: true,
    firstFailure: null,
    interruption: null,
  },
  cleanup: {
    status: "not-run",
    confirmed: false,
    remaining: null,
    unknownOperations: 0,
    errors: [],
  },
});
const successfulVerifyJson = `${JSON.stringify(successfulVerify)}\n`;
const finishedStageJson = '{"state":"finished","exit":0}\n';

test("C2/C3: finalizer CLI accepts the workflow stage manifest", async (t) => {
  const directory = await tempDir(t);
  const incoming = join(directory, "public");
  const output = join(directory, "upload");
  const stages = join(directory, "stages");
  await Promise.all([mkdir(incoming), mkdir(stages)]);
  await writeFile(join(incoming, "verify.json"), successfulVerifyJson);
  await writeFile(join(stages, "verify.json"), finishedStageJson);
  const result = await cli(["--finalize", incoming, output, stages]);
  assert.equal(result.stderr, "");
  assert.equal(
    await readFile(join(output, "verify.json"), "utf8"),
    `${JSON.stringify(validateDiagnostic(successfulVerify))}\n`,
  );
});

test("C2/C3/A6: finalization failure preserves independently valid neighbors", async (t) => {
  const directory = await tempDir(t);
  const incoming = join(directory, "public");
  const output = join(directory, "upload");
  const stages = join(directory, "stages");
  await Promise.all([mkdir(incoming), mkdir(stages)]);
  await writeFile(join(incoming, "verify.json"), successfulVerifyJson);
  await writeFile(
    join(incoming, "runtime.json"),
    '{"schema":1,"stage":"runtime","unexpected":true}\n',
  );
  await writeFile(join(stages, "verify.json"), finishedStageJson);
  await writeFile(
    join(stages, "runtime.json"),
    '{"state":"finished","exit":1}\n',
  );
  await assert.rejects(
    finalizePublicDiagnostics(incoming, output, false, stages),
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(output, "verify.json"), "utf8")),
    successfulVerify,
  );
  await assert.rejects(lstat(join(output, "runtime.json")), { code: "ENOENT" });
});

test("C3: unstarted stages may be absent; unexpected stage files are rejected", async (t) => {
  const directory = await tempDir(t);
  const incoming = join(directory, "public");
  const output = join(directory, "upload");
  const stages = join(directory, "stages");
  await Promise.all([mkdir(incoming), mkdir(stages)]);
  await writeFile(join(incoming, "verify.json"), successfulVerifyJson);
  await writeFile(join(stages, "verify.json"), finishedStageJson);
  assert.equal(
    await finalizePublicDiagnostics(incoming, output, false, stages),
    1,
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(output, "verify.json"), "utf8")),
    successfulVerify,
  );
  const stray = join(incoming, "e2e.json");
  await writeFile(stray, JSON.stringify(diagnostic({ stage: "e2e" })));
  await assert.rejects(
    finalizePublicDiagnostics(
      incoming,
      join(directory, "upload-2"),
      false,
      stages,
    ),
  );
});

test("C2/C3: Linux CI preparation loads the real runner for verify and runtime", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux image preparation requires Linux preflight");
    return;
  }
  const directory = await tempDir(t, "holotes-clean-prepare-");
  const frontend = join(directory, "frontend");
  const reports = join(directory, "holotes-public");
  await mkdir(reports, { mode: 0o700 });
  for (const path of [
    "scripts",
    "pilot",
    "e2e/rule-worker.ts",
    "package.json",
  ]) {
    await cp(join(root, "frontend", path), join(frontend, path), {
      recursive: true,
    });
  }
  // Represent the packages supplied by npm ci without running an install here.
  const lock = JSON.parse(
    await readFile(join(root, "frontend", "package-lock.json"), "utf8"),
  );
  for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
    const path = `node_modules/${name}`;
    const source = join(root, "frontend", path);
    const installed = JSON.parse(
      await readFile(join(source, "package.json"), "utf8"),
    );
    assert.equal(installed.version, lock.packages[path].version, name);
    await cp(source, join(frontend, path), { recursive: true });
  }

  for (const target of ["verify", "runtime"]) {
    await t.test(target, async () => {
      // The isolated PATH and absent executable stop the runner at the Docker check.
      const result = await run(
        process.execPath,
        ["frontend/scripts/e2e.mjs", `--prepare=${target}`],
        {
          cwd: directory,
          env: {
            GITHUB_ACTIONS: "true",
            RUNNER_TEMP: directory,
            PATH: directory,
            HOLOTES_DOCKER: join(directory, "unavailable-docker"),
          },
          timeout: 15_000,
        },
      ).catch((error) => error);
      assert.equal(result.code, 1, `${target}: expected a controlled exit`);
      const missingPlaywright =
        result.stderr?.includes("ERR_MODULE_NOT_FOUND") &&
        result.stderr.includes("Cannot find package '@playwright/test'");
      const reportPath = join(reports, `${target}.json`);
      if (missingPlaywright)
        await assert.rejects(lstat(reportPath), { code: "ENOENT" });
      assert.ok(
        !missingPlaywright,
        `${target}: ERR_MODULE_NOT_FOUND for @playwright/test before preparation`,
      );
      const report = validateDiagnostic(
        JSON.parse(await readFile(reportPath, "utf8")),
      );
      assert.equal(report.stage, target);
      assert.equal(report.status, "failed");
      assert.equal(report.phase, "engine");
    });
  }
});

test("C2/C3/C4: Linux workflow binds the executable and fails on upload errors", async () => {
  const workflow = (await readFile(workflowPath, "utf8")).replaceAll(
    "\r\n",
    "\n",
  );
  assert.match(workflow, /^permissions:\n  contents: read\n$/m);
  const job = workflow.slice(workflow.indexOf("\n  linux-integration:\n"));
  const command = "node frontend/scripts/ci-integration.mjs ";
  assert.deepEqual(
    [...job.matchAll(/^      (?:- |  )run: (.+)$/gm)].map((match) => match[1]),
    [
      command + "init",
      "docker logout",
      "docker build --target msrv -f backend/Dockerfile .",
      "npm ci",
      "npm run test:required -- tls",
      "npm run test:required -- powershell-cli",
      command + "prepare",
      command + "postgres",
      command + "compose",
      "npx --no-install playwright install --with-deps chromium",
      command + "browser",
      command + "finalize",
    ],
  );
  assert.match(
    job,
    /^      - working-directory: frontend\n        run: npm ci$/m,
  );
  const output = (name) => "$" + "{{ steps.artifacts.outputs." + name + " }}";
  for (const lines of [
    ["id: artifacts", "run: " + command + "prepare"],
    [
      "env:",
      "  HOLOTES_CI_VERIFY_ID: " + output("verify"),
      "run: " + command + "postgres",
    ],
    [
      "env:",
      "  HOLOTES_CI_VERIFY_ID: " + output("verify"),
      "  HOLOTES_CI_RUNTIME_ID: " + output("runtime"),
      "run: " + command + "compose",
    ],
    [
      "env:",
      "  HOLOTES_E2E_BACKEND_IMAGE: " + output("runtime"),
      "run: " + command + "browser",
    ],
    ["id: diagnostics", "if: always()", "run: " + command + "finalize"],
  ])
    assert.ok(
      job.includes(lines.map((line) => "        " + line + "\n").join("")),
    );
  const upload = job.slice(job.indexOf("      - name: Upload sanitized"));
  assert.match(
    upload,
    /^        if: failure\(\) && steps\.diagnostics\.outputs\.ready == 'true'$/m,
  );
  assert.match(upload, /^        uses: actions\/upload-artifact@v7$/m);
  assert.match(upload, /^          if-no-files-found: error$/m);
  assert.doesNotMatch(job, /continue-on-error|^        run: \|/m);
  assert.deepEqual(
    [...upload.matchAll(/^            (.+)$/gm)].map((match) => match[1]),
    ["verify", "runtime", "compose", "e2e"].map(
      (stage) => "$" + "{{ runner.temp }}/holotes-upload/" + stage + ".json",
    ),
  );
});

const verifyId = "sha256:b" + "a".repeat(63);
const runtimeId = "sha256:c" + "a".repeat(63);
const privateCanary = "PRIVATE_CI_CHILD_9371";

async function ciFixture(t) {
  const directory = await tempDir(t, "holotes-ci-executable-");
  const scripts = join(directory, "frontend", "scripts");
  const bin = join(directory, "bin");
  await Promise.all([mkdir(scripts, { recursive: true }), mkdir(bin)]);
  for (const file of [
    "ci-integration.mjs",
    "e2e-diagnostics.mjs",
    "e2e-plan.mjs",
  ])
    await cp(join(root, "frontend", "scripts", file), join(scripts, file));
  await writeFile(
    join(scripts, "e2e.mjs"),
    [
      'import assert from "node:assert/strict";',
      'import { link, mkdir, rename, symlink, writeFile } from "node:fs/promises";',
      'import { join } from "node:path";',
      'import { writeArtifactResult } from "./e2e-diagnostics.mjs";',
      "assert.equal(process.env.GITHUB_OUTPUT, undefined);",
      "assert.equal(process.argv.length, 3);",
      'const target = process.argv[2].split("=")[1];',
      'assert.equal(process.argv[2], "--prepare=" + target);',
      "const dir = process.env.HOLOTES_E2E_ARTIFACT_RESULT_DIR;",
      'const file = join(dir, "image.json");',
      'const id = target === "verify" ? process.env.HOLOTES_CI_VERIFY_ID : process.env.HOLOTES_CI_RUNTIME_ID;',
      'const value = { target, id, state: target === "verify" ? "built" : "available" };',
      'console.log("Artifact wrong sha256:foreign (built)");',
      'console.error("' + privateCanary + '");',
      'if (target === "verify") switch (process.env.PREPARE_FAULT) {',
      '  case "target": await writeArtifactResult(dir, "runtime", value); process.exit(0);',
      '  case "state": value.state = "needs-build"; break;',
      '  case "id": value.id = "mutable-tag"; break;',
      '  case "extra": value.path = "/private/child"; break;',
      '  case "size": await writeFile(file, " ".repeat(257)); process.exit(0);',
      '  case "duplicate-key": await writeFile(file, JSON.stringify(value).replace("{", \'{ "target":"runtime",\') + "\\n"); process.exit(0);',
      '  case "duplicate-file": await writeFile(join(dir, "duplicate.json"), JSON.stringify(value)); break;',
      '  case "link": case "hardlink": {',
      '    const outside = join(process.env.RUNNER_TEMP, "outside.json");',
      '    await writeFile(outside, JSON.stringify(value) + "\\n");',
      '    await (process.env.PREPARE_FAULT === "link" ? symlink : link)(outside, file); process.exit(0);',
      "  }",
      '  case "replace": await rename(dir, dir + "-old"); await mkdir(dir, { mode: 0o700 }); break;',
      '  case "missing": process.exit(0);',
      '  case "exit": process.exit(37);',
      '  case "signal": process.kill(process.pid, "SIGTERM");',
      "}",
      'if (["state", "id", "extra"].includes(process.env.PREPARE_FAULT))',
      '  await writeFile(file, JSON.stringify(value) + "\\n");',
      "else await writeArtifactResult(dir, target, value);",
    ].join("\n"),
  );
  const shellFixture = [
    "#!" + process.execPath,
    'const assert = require("node:assert/strict");',
    'const { basename, join } = require("node:path");',
    'const { appendFileSync } = require("node:fs");',
    "const executable = basename(process.argv[1]);",
    "const args = process.argv.slice(2);",
    "const env = process.env;",
    "assert.equal(env.GITHUB_OUTPUT, undefined);",
    "let label = executable;",
    'if (executable === "pwsh") {',
    "  assert.equal(process.cwd(), env.CI_FIXTURE_ROOT);",
    '  assert.deepEqual(args.slice(0, 8), ["-NoLogo", "-NoProfile", "-File", "./backend/infra/test-compose.ps1", "-Context", "default", "-VerifyImage", env.HOLOTES_CI_VERIFY_ID]);',
    '  if (args[8] === "-OnlyRustPostgres") {',
    '    assert.equal(env.GITHUB_ACTIONS, "false");',
    "    assert.equal(args.length, 11);",
    '    label = args.slice(9).join(" ");',
    "  } else {",
    '    assert.deepEqual(args.slice(8), ["-BackendImage", env.HOLOTES_CI_RUNTIME_ID]);',
    '    assert.equal(env.GITHUB_ACTIONS, "true");',
    '    label = "compose";',
    "  }",
    "} else {",
    '  assert.equal(executable, "npm");',
    '  assert.equal(process.cwd(), join(env.CI_FIXTURE_ROOT, "frontend"));',
    '  assert.deepEqual(args, ["run", "test:compose"]);',
    "  assert.equal(env.HOLOTES_E2E_BACKEND_IMAGE, env.HOLOTES_CI_RUNTIME_ID);",
    "}",
    'appendFileSync(join(env.RUNNER_TEMP, "calls"), label + "\\n");',
    'console.log("' + privateCanary + '");',
    'console.error("' + privateCanary + '");',
    "if (env.FAIL_CHILD === label) process.exit(101);",
  ].join("\n");
  for (const executable of ["pwsh", "npm"])
    await writeFile(join(bin, executable), shellFixture, { mode: 0o700 });
  return (runnerTemp, action, extra = {}) =>
    run(process.execPath, [join(scripts, "ci-integration.mjs"), action], {
      cwd: directory,
      timeout: 15_000,
      env: {
        ...process.env,
        PATH: bin + ":" + process.env.PATH,
        GITHUB_ACTIONS: "true",
        GITHUB_OUTPUT: join(runnerTemp, "outputs"),
        RUNNER_TEMP: runnerTemp,
        CI_FIXTURE_ROOT: directory,
        HOLOTES_CI_VERIFY_ID: verifyId,
        HOLOTES_CI_RUNTIME_ID: runtimeId,
        HOLOTES_E2E_BACKEND_IMAGE: runtimeId,
        ...extra,
      },
    });
}

async function assertStage(directory, name, exit) {
  const path = join(directory, "holotes-stages", name + ".json");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {
    state: "finished",
    exit,
  });
}

test("C1: structured artifact results reject invalid files and preserve private stdout", async (t) => {
  if (process.platform !== "linux") {
    t.skip(
      "Linux integration executable requires a Linux shell and signal semantics",
    );
    return;
  }
  const runCi = await ciFixture(t);
  for (const [fault, code] of [
    ["", 0],
    ["target", 1],
    ["state", 1],
    ["id", 1],
    ["extra", 1],
    ["size", 1],
    ["duplicate-key", 1],
    ["duplicate-file", 1],
    ["link", 1],
    ["hardlink", 1],
    ["replace", 1],
    ["missing", 1],
    ["exit", 37],
    ["signal", 143],
  ]) {
    const directory = await tempDir(t);
    await runCi(directory, "init");
    const preparation = runCi(directory, "prepare", { PREPARE_FAULT: fault });
    const result = code
      ? await preparation.catch((error) => error)
      : await preparation;
    assert.equal(result.code ?? 0, code, fault);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /PRIVATE_CI_CHILD_9371|Artifact wrong/,
    );
    await assertStage(directory, "verify", code === 1 ? 0 : code);
    const outputs = join(directory, "outputs");
    if (code) {
      await assert.rejects(readFile(outputs), { code: "ENOENT" });
      await assert.rejects(
        lstat(join(directory, "holotes-stages", "runtime.json")),
        { code: "ENOENT" },
      );
    } else {
      await assertStage(directory, "runtime", 0);
      assert.equal(
        await readFile(outputs, "utf8"),
        "verify=" + verifyId + "\nruntime=" + runtimeId + "\n",
      );
    }
    if (fault !== "replace")
      assert.ok(
        (await readdir(directory)).every(
          (name) => !name.startsWith("holotes-artifact-"),
        ),
      );
  }
  const directory = await tempDir(t, "holotes-artifact-");
  const value = { state: "built", id: verifyId };
  await writeArtifactResult(directory, "verify", value);
  const file = join(directory, "image.json");
  const bytes = await readFile(file);
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  await assert.rejects(
    writeArtifactResult(directory, "verify", { ...value, id: runtimeId }),
    { code: "EEXIST" },
  );
  assert.deepEqual(await readFile(file), bytes);
});

test("C2/C3/C4: executable records failures, finalizes safe files and fails if output cannot be published", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux integration executable requires a Linux shell");
    return;
  }
  const runCi = await ciFixture(t);
  const directory = await tempDir(t);
  await runCi(directory, "init");
  for (const name of ["holotes-public", "holotes-stages"])
    assert.equal((await lstat(join(directory, name))).mode & 0o777, 0o700);
  await assert.rejects(runCi(directory, "init"), { code: 1 });
  for (const [command, label, name] of [
    ["compose", "compose", "compose"],
    ["browser", "npm", "e2e"],
  ]) {
    const error = await runCi(directory, command, { FAIL_CHILD: label }).catch(
      (failure) => failure,
    );
    assert.equal(error.code, 101);
    assert.match(error.stderr, /failed exit=101/);
    assert.doesNotMatch(error.stdout + error.stderr, /PRIVATE_CI_CHILD_9371/);
    await assertStage(directory, name, 101);
    await writeDiagnostic(
      join(directory, "holotes-public", name + ".json"),
      diagnostic({
        stage: name,
        phase: name === "compose" ? "foundation" : "preflight",
      }),
    );
  }
  const output = join(directory, "outputs");
  await runCi(directory, "finalize");
  assert.equal(await readFile(output, "utf8"), "ready=true\n");
  assert.deepEqual((await readdir(join(directory, "holotes-upload"))).sort(), [
    "compose.json",
    "e2e.json",
  ]);
  const blocked = await tempDir(t);
  await runCi(blocked, "init");
  await cp(
    join(directory, "holotes-public", "compose.json"),
    join(blocked, "holotes-public", "compose.json"),
  );
  await cp(
    join(directory, "holotes-stages", "compose.json"),
    join(blocked, "holotes-stages", "compose.json"),
  );
  await mkdir(join(blocked, "outputs"));
  await assert.rejects(
    runCi(blocked, "finalize"),
    (error) =>
      error.code === 1 && /diagnostics-finalization-failed/.test(error.stderr),
  );
  assert.deepEqual(await readdir(join(blocked, "holotes-upload")), [
    "compose.json",
  ]);
  const missing = await tempDir(t);
  await runCi(missing, "init");
  await assert.rejects(runCi(missing, "prepare", { PREPARE_FAULT: "exit" }), {
    code: 37,
  });
  await assert.rejects(
    runCi(missing, "finalize"),
    (error) =>
      error.code === 1 && /verify diagnostics-missing/.test(error.stderr),
  );
  await assert.rejects(lstat(join(missing, "outputs")), { code: "ENOENT" });
});

test("Required CI runs the two bulk and two time-zone profiles once and stops on failure", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux integration executable requires a Linux shell");
    return;
  }
  const runCi = await ciFixture(t);
  const profiles = [
    "-BulkCase Contract",
    "-BulkCase Rollback",
    "-TimeZoneCase Fresh",
    "-TimeZoneCase Upgrade",
  ];
  for (const failure of ["", profiles[1]]) {
    const directory = await tempDir(t);
    const result = await runCi(directory, "postgres", {
      FAIL_CHILD: failure,
    }).catch((error) => error);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_CI_CHILD_9371/);
    assert.deepEqual(
      (await readFile(join(directory, "calls"), "utf8")).trim().split("\n"),
      failure ? profiles.slice(0, 2) : profiles,
    );
    if (failure) {
      assert.equal(result.code, 101);
      assert.match(result.stderr, /BulkCase Rollback failed exit=101/);
    } else {
      assert.equal(result.stderr, "");
    }
  }
});

test("F1: frontend CI keeps the new diagnostic contract suite in the frontend job", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const frontend = workflow.slice(
    workflow.indexOf("  frontend:"),
    workflow.indexOf("  linux-integration:"),
  );
  assert.match(frontend, /npm ci[\s\S]*npm run test:required -- contracts/);
});

test("Required Node tests reject changes to the execution inventory", async () => {
  const expected = { "fixture.test.mjs": ["first", "second"] };
  const file = resolve("fixture.test.mjs");
  const event = (type, name, extra) => ({
    type,
    data: { file, name, ...extra },
  });
  const runCase = (name, extra) => [
    event("test:enqueue", name),
    event("test:dequeue", name),
    event("test:pass", name, extra),
  ];
  const exit = {
    type: "test:summary",
    data: { success: true, counts: { passed: 2 } },
  };
  const first = runCase("first");
  const second = runCase("second");
  const valid = [...first, ...second, exit];
  const collect = (events) =>
    Array.fromAsync(requiredTestEvents(events, expected));
  assert.deepEqual(await collect(valid), valid);

  for (const [events, reason] of [
    [
      [event("test:pass", file, { nesting: 0 }), exit],
      /Missing test:enqueue: .*first/,
    ],
    [[...first, exit], /Missing test:enqueue: .*second/],
    [[...first, ...runCase("foreign"), exit], /Unexpected test ID/],
    [[...first, ...second, ...first, exit], /Duplicated/],
    [[...first, ...second, ...runCase("foreign"), exit], /Unexpected test ID/],
    [[...first, ...runCase("second", { skip: true }), exit], /Skipped/],
    [[...first, ...runCase("second", { todo: true }), exit], /todo test/],
    [[...first, second[0], exit], /Missing test:dequeue/],
    [[...first, ...second.slice(0, 2), exit], /Missing test:pass/],
    [[...first, ...second], /Missing or repeated Node test summary/],
  ]) {
    await assert.rejects(collect(events), reason);
  }
});

test("C4/A6: validator rejects unknown keys, types, paths, IDs and status contradictions", () => {
  const accepted = projectDiagnostic(diagnostic());
  assert.equal(validateDiagnostic(accepted), accepted);
  for (const mutate of [
    (value) => {
      value.primary.file = "C:/agent/secret.spec.ts";
    },
    (value) => {
      value.primary.file = "frontend/e2e/../rules.spec.ts";
    },
    (value) => {
      value.primary.id = "Synthetic-marker";
    },
    (value) => {
      value.primary.operation = ["docker-run"];
    },
    (value) => {
      value.versions.os = "runner-secret";
    },
    (value) => {
      value.primary.message = "CANARY_SECRET_8a4";
    },
    (value) => {
      value.status = "passed";
    },
    (value) => {
      value.primary.sequence = 1;
      value.secondary.push({ ...primary(), sequence: 1 });
    },
    (value) => {
      value.primary.sequence = 2;
      value.secondary.push({ ...primary(), sequence: 1 });
    },
    (value) => {
      value.evidence.truncated = true;
    },
    (value) => {
      value.secondary = [value.primary];
      value.primary = null;
      value.status = "passed";
    },
    (value) => {
      value.cleanup.confirmed = true;
      value.cleanup.remaining = {
        containers: 1,
        networks: 0,
        volumes: 0,
        images: 0,
      };
    },
    (value) => {
      delete value.cleanup.errors;
    },
  ]) {
    const value = structuredClone(accepted);
    mutate(value);
    assert.throws(
      () => validateDiagnostic(value),
      undefined,
      `mutator ${mutate.toString()}`,
    );
  }
  const canary = "CANARY_SECRET_8a4";
  const projected = projectDiagnostic({
    ...diagnostic(),
    stack: canary,
    primary: { ...primary(), title: canary, stack: canary },
  });
  const publicBytes = `${JSON.stringify(projected)}\n${formatDiagnosticSummary(projected)}`;
  assert.doesNotMatch(publicBytes, /CANARY_SECRET_8a4/);
  assert.equal(
    Buffer.byteLength(JSON.stringify(projected) + "\n") <= 256 * 1024,
    true,
  );
  const cappedSecondaries = projectDiagnostic({
    ...diagnostic(),
    secondary: Array.from({ length: 34 }, (_, index) =>
      primary({ id: `case-${index}` }),
    ),
  });
  assert.equal(cappedSecondaries.secondary.length, 32);
  const sanitizedProcess = projectDiagnostic({
    ...diagnostic(),
    process: {
      ...diagnostic().process,
      stdout: canary,
      stderr: canary,
      args: [canary],
    },
  });
  assert.doesNotMatch(JSON.stringify(sanitizedProcess), /CANARY_SECRET_8a4/);
});

test("A4: terminal expect correlation uses identity and nested step order", () => {
  const caught = { message: "expect(value).toBe(1)" };
  const terminal = {
    message: "expect(value).toBe(1)",
    location: { file: sourceFile, line: 20, column: 9 },
  };
  const value = projectFailure({
    id,
    result: {
      status: "failed",
      retry: 1,
      errors: [terminal],
      steps: [
        {
          category: "expect",
          error: caught,
          location: { file: sourceFile, line: 10, column: 3 },
        },
        {
          category: "step",
          steps: [
            {
              category: "expect",
              error: terminal,
              location: terminal.location,
            },
          ],
        },
      ],
    },
    test: { location: { file: sourceFile, line: 1, column: 1 } },
  });
  assert.equal(value.kind, "assertion");
  assert.equal(value.line, 20);
  assert.equal(value.matcher, "toBe");
  assert.equal(value.retry, 1);
  const ansiStepError = {
    message: "\u001b[31mError: expect(locator).toBeVisible()\u001b[0m",
    location: { file: sourceFile, line: 29, column: 11 },
  };
  const ansiTerminalError = {
    message: "Error: expect(locator).toBeVisible()",
    location: { file: sourceFile, line: 29, column: 11 },
  };
  const ansi = projectFailure({
    id: "auth-prep",
    result: {
      status: "failed",
      retry: 0,
      errors: [ansiTerminalError],
      steps: [
        {
          category: "expect",
          error: ansiStepError,
          location: ansiStepError.location,
        },
      ],
    },
  });
  assert.equal(ansi.kind, "assertion");
  assert.equal(ansi.matcher, "toBeVisible");
  assert.equal(ansi.line, 29);
  assert.doesNotMatch(JSON.stringify(ansi), /\u001b|expect\(/);
  const ambiguous = projectFailure({
    id,
    result: {
      status: "failed",
      errors: [{ message: "same" }],
      steps: [{ category: "expect", error: { message: "same" } }],
    },
  });
  assert.equal(ambiguous.kind, "unknown");
  assert.equal(ambiguous.matcher, null);
});

test("CI9: observation is bounded, reporter-projected, runner-validated, and finalized", async (t) => {
  const directory = await tempDir(t);
  const reportPath = join(directory, "report.json");
  const prior = process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT;
  t.after(() =>
    prior === undefined
      ? delete process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT
      : (process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = prior),
  );
  process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = reportPath;
  const testCase = { tags: ["@case-auth-prep", "@phase-auth-prep"] };
  const reporter = new AcceptanceReporter();
  const events = [];
  reporter.appendSidecar = (event) => events.push(event);
  reporter.onBegin({}, { allTests: () => [testCase] });
  const observation = {
    schema: 1,
    events: [
      { n: 1, t: "response", p: "main", s: "browser", r: "login", status: 200 },
    ],
    dropped: false,
    incomplete: false,
  };
  reporter.onTestBegin(testCase, { retry: 0 });
  reporter.onTestEnd(testCase, {
    status: "failed",
    retry: 0,
    duration: 7,
    workerIndex: 0,
    errors: [],
    steps: [],
    attachments: [
      {
        name: "ci9-observation",
        body: Buffer.from(JSON.stringify(observation)),
      },
    ],
  });
  reporter.onEnd({ status: "failed" });
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  const firstFailure = report.tests[0].attempts[0].failure;
  assert.deepEqual(firstFailure.observation, observation);
  const delivered = await exerciseRunnerBrowser({
    report,
    discovery: false,
    phase: "auth-prep",
    expected: ["auth-prep"],
    outcome: "failed",
    sidecar: journalLines(...events),
  });
  assert.equal(
    JSON.stringify(delivered.diagnostic.playwright.primary.observation),
    JSON.stringify(observation),
  );
  assert.equal(delivered.diagnostic.playwright.process.code, 101);
  assert.equal(delivered.diagnostic.playwright.primary.id, "auth-prep");
  assert.equal(delivered.diagnostic.playwright.primary.sequence, 1);
  assert.equal(delivered.diagnostic.playwright.evidenceComplete, true);
  assert.equal(firstFailure.sequence, 1);

  const passingAttempt = structuredClone(report);
  passingAttempt.tests[0].attempts[0].status = "passed";
  const rejectedContext = await exerciseRunnerBrowser({
    report: passingAttempt,
    discovery: false,
    phase: "auth-prep",
    expected: ["auth-prep"],
  });
  assert.equal(
    rejectedContext.diagnostic.playwright.primary.observation,
    undefined,
  );
  assert.equal(rejectedContext.diagnostic.playwright.evidenceComplete, false);

  const functional = structuredClone(report);
  functional.tests[0].id = "jobs-late-202";
  functional.tests[0].phase = "functional";
  functional.tests[0].attempts[0].failure.id = "jobs-late-202";
  functional.tests[0].attempts[0].failure.observation = {
    ...observation,
    events: [{ ...observation.events[0], n: 1 }],
  };
  const secondFunctional = structuredClone(functional.tests[0]);
  secondFunctional.id = "banking-statement";
  secondFunctional.attempts[0].failure.id = "banking-statement";
  secondFunctional.attempts[0].failure.sequence = 2;
  secondFunctional.attempts[0].failure.observation.events[0].n = 2;
  functional.tests.push(secondFunctional);
  functional.lastStarted = secondFunctional.id;
  const twoFailures = await exerciseRunnerBrowser({
    report: functional,
    discovery: false,
    phase: "functional",
    expected: ["jobs-late-202", "banking-statement"],
  });
  assert.equal(twoFailures.diagnostic.playwright.primary.id, "jobs-late-202");
  assert.equal(twoFailures.diagnostic.playwright.primary.retry, 0);
  assert.equal(twoFailures.diagnostic.playwright.primary.sequence, 1);
  assert.equal(
    twoFailures.diagnostic.playwright.secondary[0].id,
    "banking-statement",
  );
  assert.equal(twoFailures.diagnostic.playwright.secondary[0].retry, 0);
  assert.equal(twoFailures.diagnostic.playwright.secondary[0].sequence, 2);
  assert.equal(
    twoFailures.diagnostic.playwright.secondary[0].observation.events[0].n,
    2,
  );
  const functionalFinal = projectDiagnostic({
    ...diagnostic({ phase: "functional" }),
    primary: twoFailures.diagnostic.playwright.primary,
    secondary: twoFailures.diagnostic.playwright.secondary,
  });
  const functionalInput = join(directory, "functional-input");
  const functionalOutput = join(directory, "functional-output");
  await mkdir(functionalInput);
  await writeFile(
    join(functionalInput, "e2e.json"),
    `${JSON.stringify(functionalFinal)}\n`,
  );
  await finalizePublicDiagnostics(functionalInput, functionalOutput, false);
  const functionalPublished = JSON.parse(
    await readFile(join(functionalOutput, "e2e.json"), "utf8"),
  );
  assert.equal(functionalPublished.primary.id, "jobs-late-202");
  assert.equal(functionalPublished.primary.sequence, 1);
  assert.deepEqual(functionalPublished.primary.observation, observation);
  assert.equal(functionalPublished.secondary[0].id, "banking-statement");
  assert.equal(functionalPublished.secondary[0].sequence, 2);
  assert.equal(functionalPublished.secondary[0].observation.events[0].n, 2);
  assert.equal(
    validObservation({
      ...observation,
      events: Array.from({ length: 33 }, (_, index) => ({
        ...observation.events[0],
        n: index + 1,
      })),
    }),
    false,
  );
  const authDiagnostic = diagnostic({
    phase: "auth-prep",
    primary: { ...primary({ id: "auth-prep" }), observation },
  });
  assert.equal(validateDiagnostic(authDiagnostic), authDiagnostic);
  assert.throws(
    () => validateDiagnostic({ ...authDiagnostic, stage: "compose" }),
    /invalid-observation-context/,
  );
  assert.throws(
    () =>
      validateDiagnostic({
        ...authDiagnostic,
        primary: {
          ...authDiagnostic.primary,
          status: "passed",
        },
      }),
    /invalid-observation-context/,
  );

  const fallbackReport = structuredClone(report);
  fallbackReport.tests[0].phase = "unknown";
  fallbackReport.tests[0].attempts = {};
  const fallbackEvent = {
    event: "end",
    id: "auth-prep",
    phase: "auth-prep",
    ...report.tests[0].attempts[0],
    failure: {
      ...firstFailure,
      kind: "assertion",
      matcher: "toBeVisible",
    },
  };
  const fallback = await exerciseRunnerBrowser({
    report: fallbackReport,
    discovery: false,
    phase: "auth-prep",
    expected: ["auth-prep"],
    outcome: "failed",
    sidecar: journalLines(
      { event: "start", id: "auth-prep", retry: 0 },
      fallbackEvent,
    ),
  });
  assert.ok(
    fallback.diagnostic.playwright.primary,
    JSON.stringify(fallback.diagnostic.playwright),
  );
  assert.equal(fallback.diagnostic.playwright.primary.id, "auth-prep");
  assert.equal(fallback.diagnostic.playwright.primary.sequence, 1);
  assert.equal(
    JSON.stringify(fallback.diagnostic.playwright.primary.observation),
    JSON.stringify(observation),
  );
  assert.equal(fallback.diagnostic.playwright.report.state, "invalid-schema");

  const final = projectDiagnostic({
    ...diagnostic({
      phase: "auth-prep",
      process: delivered.diagnostic.playwright.process,
      primary: delivered.diagnostic.playwright.primary,
    }),
  });
  assert.equal(validateDiagnostic(final), final);
  const inputDir = join(directory, "input");
  const outputDir = join(directory, "output");
  await mkdir(inputDir);
  await writeFile(join(inputDir, "e2e.json"), `${JSON.stringify(final)}\n`);
  const publicDocs = await finalizePublicDiagnostics(
    inputDir,
    outputDir,
    false,
  );
  const published = JSON.parse(
    await readFile(join(outputDir, "e2e.json"), "utf8"),
  );
  assert.deepEqual(published.primary.observation, observation);
  assert.equal(published.primary.sequence, 1);
  assert.ok(publicDocs);

  const secret = "CANARY_SECRET_ci9";
  const malformed = structuredClone(report);
  malformed.tests[0].attempts[0].failure.observation.events[0].secret = secret;
  const rejected = await exerciseRunnerBrowser({
    report: malformed,
    discovery: false,
    phase: "auth-prep",
    expected: ["auth-prep"],
  });
  assert.equal(rejected.diagnostic.playwright.primary.id, "auth-prep");
  assert.equal(rejected.diagnostic.playwright.primary.kind, "unknown");
  assert.equal(rejected.diagnostic.playwright.primary.observation, undefined);
  assert.equal(rejected.diagnostic.playwright.evidenceComplete, false);
  assert.doesNotMatch(JSON.stringify(rejected.diagnostic), new RegExp(secret));
  assert.doesNotMatch(
    formatDiagnosticSummary(
      projectDiagnostic({
        ...diagnostic(),
        ...rejected.diagnostic.playwright,
      }),
    ),
    new RegExp(secret),
  );
});

test("A1/A3/A4/A5: reporter callbacks preserve retries, globals and failure ordering", async (t) => {
  const directory = await tempDir(t);
  const reportPath = join(directory, "report.json");
  const eventPath = join(directory, "events.jsonl");
  const prior = {
    HOLOTES_E2E_PLAYWRIGHT_REPORT: process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT,
    HOLOTES_E2E_DIAGNOSTICS_EVENTS: process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS,
    HOLOTES_E2E_X1_EVENTS: process.env.HOLOTES_E2E_X1_EVENTS,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = reportPath;
  process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS = eventPath;
  delete process.env.HOLOTES_E2E_X1_EVENTS;
  const testCase = {
    tags: [`@case-${id}`, "@phase-functional"],
    location: { file: sourceFile, line: 1, column: 1 },
  };
  const secondId = "case-fixture-02";
  const secondCase = { tags: [`@case-${secondId}`, "@phase-functional"] };
  const reporter = new AcceptanceReporter();
  reporter.onBegin({}, { allTests: () => [testCase, secondCase] });
  const firstError = {
    message: "expect(x).toBe(1)",
    location: { file: sourceFile, line: 10, column: 3 },
  };
  reporter.onTestBegin(testCase, { retry: 0 });
  const failed = {
    status: "failed",
    workerIndex: 0,
    retry: 0,
    duration: 3,
    errors: [firstError],
    steps: [
      { category: "expect", error: firstError, location: firstError.location },
    ],
  };
  reporter.onTestEnd(testCase, failed);
  reporter.onError({
    message: "global worker failure",
    location: { file: sourceFile, line: 55, column: 2 },
  });
  reporter.onTestBegin(secondCase, { retry: 0 });
  reporter.onTestEnd(secondCase, failed);
  reporter.onTestBegin(testCase, { retry: 1 });
  reporter.onTestEnd(testCase, {
    status: "passed",
    workerIndex: 0,
    retry: 1,
    duration: 4,
    errors: [],
    steps: [],
  });
  reporter.onEnd({ status: "failed" });
  const report = JSON.parse(await readFile(reportPath, "utf8"));
  assert.equal(report.status, "failed");
  assert.deepEqual(
    report.tests[0].attempts.map((attempt) => [
      attempt.retry,
      attempt.status,
      attempt.executed,
    ]),
    [
      [0, "failed", true],
      [1, "passed", true],
    ],
  );
  assert.equal(report.tests[0].attempts[1].failure, null);
  assert.equal(Object.hasOwn(report, "failureEvents"), false);
  assert.deepEqual(
    [
      report.tests[0].attempts[0].failure,
      report.globalErrors[0],
      report.tests[1].attempts[0].failure,
    ].map(({ id, sequence }) => [id, sequence]),
    [
      [id, 1],
      [null, 2],
      [secondId, 3],
    ],
  );
  const sidecar = await readFile(eventPath, "utf8");
  const events = sidecar.trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    events.map((event) => event.event),
    ["start", "end", "global", "start", "end", "start", "end"],
  );
  assert.deepEqual(
    events
      .filter((event) => event.event !== "global")
      .map((event) => event.retry),
    [0, 0, 0, 0, 1, 1],
  );
  assert.deepEqual(events[1].failure, report.tests[0].attempts[0].failure);
  assert.deepEqual(events[2].failure, report.globalErrors[0]);
  assert.deepEqual(events[6], {
    event: "end",
    id,
    phase: "functional",
    retry: 1,
    status: "passed",
    executed: true,
    durationMs: 4,
    failure: null,
  });
  const options = { discovery: false, expected: [id, secondId], sidecar };
  const normal = await exerciseRunnerBrowser({
    ...options,
    report,
    outcome: "failed",
    savePublic: "cleanup-failed",
  });
  const {
    primary: first,
    secondary,
    evidenceComplete,
  } = normal.diagnostic.playwright;
  assert.equal(evidenceComplete, true);
  assert.deepEqual(
    [first, ...secondary].map(({ id, sequence }) => [id, sequence]),
    [
      [id, 1],
      [null, 2],
      [secondId, 3],
    ],
  );
  assert.equal(first.kind, "assertion");
  assert.equal(normal.diagnostic.results[id].status, "passed");
  assert.deepEqual(normal.saved.primary, first);
  assert.deepEqual(normal.saved.secondary, secondary);
  assert.equal(normal.saved.cleanup.status, "failed");
  assert.equal(normal.saved.cleanup.confirmed, false);

  const crashed = await exerciseRunnerBrowser({
    ...options,
    outcome: "timeout",
  });
  assert.equal(crashed.diagnostic.playwright.primary.kind, "timeout");
  assert.deepEqual(crashed.diagnostic.playwright.secondary, [
    first,
    ...secondary,
  ]);
  assert.deepEqual(crashed.diagnostic.results, normal.diagnostic.results);
  assert.equal(crashed.diagnostic.playwright.evidenceComplete, false);

  const conflicting = structuredClone(report);
  conflicting.tests[0].attempts[1].durationMs++;
  const mismatch = await exerciseRunnerBrowser({
    ...options,
    report: conflicting,
  });
  assert.match(mismatch.error.message, /report invalid-schema/);
  assert.deepEqual(mismatch.diagnostic.playwright.primary, first);
  assert.equal(mismatch.diagnostic.playwright.evidenceComplete, false);

  const duplicate = structuredClone(report);
  duplicate.tests[1].attempts[0].failure.sequence = 2;
  const repeated = await exerciseRunnerBrowser({
    ...options,
    report: duplicate,
    sidecar: null,
  });
  assert.match(repeated.error.message, /report invalid-schema/);
  assert.equal(repeated.diagnostic.playwright.report.unknown, 2);

  const repeatedJournal = await exerciseRunnerBrowser({
    ...options,
    sidecar: journalLines(...events.slice(0, 5), events[4], ...events.slice(5)),
  });
  assert.equal(repeatedJournal.diagnostic.results[secondId].status, "unknown");
  assert.deepEqual(repeatedJournal.diagnostic.playwright.secondary, secondary);
  assert.equal(repeatedJournal.diagnostic.playwright.evidenceComplete, false);
});

test("A6: reporter sidecar stays within 1 MiB and marks truncation", async (t) => {
  const directory = await tempDir(t);
  const reportPath = join(directory, "report.json");
  const eventPath = join(directory, "events.jsonl");
  const prior = {
    HOLOTES_E2E_PLAYWRIGHT_REPORT: process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT,
    HOLOTES_E2E_DIAGNOSTICS_EVENTS: process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS,
  };
  t.after(() => {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = reportPath;
  process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS = eventPath;
  const reporter = new AcceptanceReporter();
  reporter.onBegin({}, { allTests: () => [] });
  for (let index = 0; index < 1100; index++)
    reporter.appendSidecar({ event: "fixture", payload: "x".repeat(1000) });
  reporter.onEnd({ status: "passed" });
  const bytes = await readFile(eventPath);
  assert.ok(bytes.byteLength <= 1024 * 1024);
  assert.equal(
    bytes.toString("utf8").trimEnd().split("\n").at(-1),
    '{"event":"truncated"}',
  );
  assert.equal(
    JSON.parse(await readFile(reportPath, "utf8")).sidecarTruncated,
    true,
  );
  const oversized = await exerciseRunnerBrowser({
    discovery: false,
    expected: [id],
    sidecar: "x".repeat(1024 * 1024 + 1),
  });
  assert.equal(oversized.diagnostic.results[id].status, "unknown");
  assert.equal(oversized.diagnostic.playwright.truncated, true);
  assert.equal(oversized.diagnostic.playwright.evidenceComplete, false);
});

test("A6: excess failures retain a bounded prefix in the report and journal", async (t) => {
  const directory = await tempDir(t);
  const reportPath = join(directory, "report.json");
  const eventPath = join(directory, "events.jsonl");
  const reporter = new AcceptanceReporter();
  const testCase = { tags: [`@case-${id}`, "@phase-functional"] };
  const priorReport = process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT;
  const priorEvents = process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS;
  t.after(() => {
    if (priorReport === undefined)
      delete process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT;
    else process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = priorReport;
    if (priorEvents === undefined)
      delete process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS;
    else process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS = priorEvents;
  });
  process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = reportPath;
  process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS = eventPath;
  reporter.onBegin({}, { allTests: () => [testCase] });
  reporter.onTestBegin(testCase, { retry: 0 });
  for (let index = 0; index < 32; index++)
    reporter.onError({ message: "synthetic global error" });
  reporter.onTestEnd(testCase, {
    status: "failed",
    workerIndex: 0,
    retry: 0,
    duration: 1,
    errors: [],
    steps: [],
  });
  reporter.onError({ message: "later global error" });
  reporter.onEnd({ status: "failed" });

  const report = JSON.parse(await readFile(reportPath, "utf8"));
  const sidecar = await readFile(eventPath, "utf8");
  const options = { discovery: false, expected: [id], sidecar };
  const normal = await exerciseRunnerBrowser({ ...options, report });
  assert.equal(normal.diagnostic.playwright.report.state, "valid");
  assert.equal(normal.diagnostic.playwright.report.failed, 1);
  assert.equal(normal.diagnostic.playwright.primary.sequence, 1);
  assert.equal(normal.diagnostic.playwright.secondary.at(-1).sequence, 32);
  assert.equal(normal.diagnostic.playwright.evidenceComplete, false);
  assert.equal(normal.diagnostic.playwright.truncated, true);

  const recovery = await exerciseRunnerBrowser(options);
  assert.equal(recovery.diagnostic.results[id].status, "started");
  assert.equal(recovery.diagnostic.playwright.truncated, true);
  assert.equal(recovery.diagnostic.playwright.evidenceComplete, false);
  assert.deepEqual(
    recovery.diagnostic.playwright.primary,
    normal.diagnostic.playwright.primary,
  );
  assert.deepEqual(
    recovery.diagnostic.playwright.secondary,
    normal.diagnostic.playwright.secondary,
  );
});

test("A3: reporter discovery and run contracts pass through the real runner validator", async (t) => {
  const directory = await tempDir(t);
  const reportPath = join(directory, "report.json");
  const prior = process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT;
  t.after(() =>
    prior === undefined
      ? delete process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT
      : (process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = prior),
  );
  process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT = reportPath;
  const reporter = new AcceptanceReporter();
  const secondId = "case-fixture-02";
  const a = { tags: [`@case-${id}`, "@phase-functional"] };
  const b = { tags: [`@case-${secondId}`, "@phase-functional"] };
  reporter.onBegin({}, { allTests: () => [a, b] });
  reporter.onEnd({ status: "passed" });
  const discovery = JSON.parse(await readFile(reportPath, "utf8"));
  assert.deepEqual(
    discovery.tests.map((item) => item.attempts),
    [[], []],
  );
  assert.deepEqual(discovery.globalErrors, []);
  assert.equal(discovery.lastStarted, null);

  const all = await exerciseRunnerBrowser({ report: discovery });
  assert.equal(all.error, undefined);
  assert.deepEqual(
    Array.from(all.tests, (item) => item.id),
    [id, secondId],
  );
  assert.equal(all.diagnostic.playwright.report.state, "valid");
  assert.equal(all.diagnostic.playwright.report.executed, 0);
  assert.equal(all.diagnostic.playwright.report.selected, null);
  const filteredReport = {
    ...discovery,
    tests: discovery.tests.filter((item) => item.id === id),
  };
  const filtered = await exerciseRunnerBrowser({
    report: filteredReport,
    expected: [id],
  });
  assert.equal(filtered.error, undefined);
  assert.deepEqual(
    Array.from(filtered.tests, (item) => item.id),
    [id],
  );
  assert.equal(filtered.diagnostic.playwright.report.executed, 0);
  assert.equal(filtered.diagnostic.playwright.report.unexecuted, 1);

  const sameAsRun = await exerciseRunnerBrowser({
    report: discovery,
    discovery: false,
    expected: [id, secondId],
  });
  assert.match(sameAsRun.error.message, /report invalid-schema/);
  assert.equal(sameAsRun.diagnostic.playwright.primary.kind, "report");
  assert.equal(sameAsRun.diagnostic.playwright.process.code, 0);
  assert.equal(sameAsRun.diagnostic.playwright.evidenceCode, "report-invalid");

  const executedReport = structuredClone(discovery);
  executedReport.tests[0].attempts = [
    {
      status: "passed",
      executed: true,
      retry: 0,
      durationMs: 1,
      failure: null,
    },
  ];
  executedReport.tests[1].attempts = [
    {
      status: "passed",
      executed: true,
      retry: 0,
      durationMs: 2,
      failure: null,
    },
  ];
  executedReport.lastStarted = secondId;
  const executed = await exerciseRunnerBrowser({
    report: executedReport,
    discovery: false,
    expected: [id, secondId],
    sidecar: journalLines(
      ...executedReport.tests.flatMap((item) => [
        { event: "start", id: item.id, retry: 0 },
        { event: "end", id: item.id, phase: item.phase, ...item.attempts[0] },
      ]),
    ),
  });
  assert.equal(executed.error, undefined);
  assert.equal(executed.diagnostic.results[id].executed, true);
  assert.equal(executed.diagnostic.results[id].status, "passed");
  assert.equal(executed.diagnostic.results[secondId].status, "passed");

  const extraAttempt = structuredClone(discovery);
  extraAttempt.tests[0].attempts = structuredClone(
    executedReport.tests[0].attempts,
  );
  const malformed = [
    extraAttempt,
    {
      ...structuredClone(discovery),
      tests: [discovery.tests[0], discovery.tests[0]],
    },
    {
      ...structuredClone(discovery),
      tests: [{ ...discovery.tests[0], id: "BAD_ID" }, discovery.tests[1]],
    },
    {
      ...structuredClone(discovery),
      tests: [{ ...discovery.tests[0], phase: "unknown" }, discovery.tests[1]],
    },
    { ...structuredClone(discovery), globalErrors: [{ id: null }] },
  ];
  for (const report of malformed) {
    const result = await exerciseRunnerBrowser({ report });
    assert.match(result.error.message, /report invalid-schema/);
    assert.equal(result.diagnostic.playwright.primary.kind, "report");
    assert.equal(result.diagnostic.playwright.evidenceCode, "report-invalid");
  }

  const mismatch = await exerciseRunnerBrowser({
    report: discovery,
    expected: [id, "case-missing"],
  });
  assert.match(mismatch.error.message, /report id-mismatch/);
  assert.equal(mismatch.diagnostic.playwright.primary.kind, "report");
  assert.equal(mismatch.diagnostic.playwright.report.state, "id-mismatch");

  const failedEventReport = structuredClone(discovery);
  failedEventReport.status = "failed";
  failedEventReport.tests[0].id = "auth-prep";
  failedEventReport.tests[0].phase = "auth-prep";
  const observation = {
    schema: 1,
    events: [
      { n: 1, t: "response", p: "main", s: "browser", r: "login", status: 200 },
    ],
    dropped: false,
    incomplete: false,
  };
  failedEventReport.tests[0].attempts = [
    {
      status: "failed",
      executed: true,
      retry: 0,
      durationMs: 1,
      failure: { ...primary({ id: "auth-prep" }), observation, sequence: 1 },
    },
  ];
  const eventPriority = await exerciseRunnerBrowser({
    report: failedEventReport,
    expected: ["auth-prep", secondId],
  });
  assert.equal(eventPriority.diagnostic.playwright.primary.kind, "assertion");
  assert.equal(
    JSON.stringify(eventPriority.diagnostic.playwright.primary.observation),
    JSON.stringify(observation),
  );

  const badObservationReport = structuredClone(failedEventReport);
  badObservationReport.tests[0].attempts[0].failure.observation = {
    ...observation,
    events: [{ ...observation.events[0], secret: "CANARY_SECRET_ci9" }],
  };
  const badObservation = await exerciseRunnerBrowser({
    report: badObservationReport,
    expected: ["auth-prep", secondId],
  });
  assert.equal(badObservation.diagnostic.playwright.primary.id, "auth-prep");
  assert.equal(badObservation.diagnostic.playwright.primary.kind, "assertion");
  assert.equal(
    badObservation.diagnostic.playwright.primary.observation,
    undefined,
  );
  assert.equal(badObservation.diagnostic.playwright.evidenceComplete, false);
  assert.doesNotMatch(
    JSON.stringify(badObservation.diagnostic),
    /CANARY_SECRET_ci9/,
  );
  assert.doesNotMatch(
    formatDiagnosticSummary(
      projectDiagnostic({
        ...diagnostic(),
        ...badObservation.diagnostic.playwright,
      }),
    ),
    /CANARY_SECRET_ci9/,
  );

  const processFailure = await exerciseRunnerBrowser({
    report: discovery,
    outcome: "failed",
  });
  assert.match(
    processFailure.error.message,
    /did not pass all selected scenarios/,
  );
  assert.equal(processFailure.diagnostic.playwright.primary.kind, "process");
  assert.equal(processFailure.diagnostic.playwright.primary.exit, 101);

  const timeout = await exerciseRunnerBrowser({
    report: { status: "passed" },
    outcome: "timeout",
  });
  assert.equal(timeout.diagnostic.playwright.primary.kind, "timeout");
  assert.equal(timeout.diagnostic.playwright.primary.code, "timeout");
});

test("A2: actual process runner retains child exit, signal, output limit and cancellation", async () => {
  const budget = (ms = 5000) => stage(ms);
  const failed = await execute(
    process.execPath,
    ["-e", "process.stderr.write('synthetic stderr'); process.exit(101)"],
    {},
    budget(),
    "synthetic-101",
  );
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.code, 101);
  assert.equal(failed.stderr, "synthetic stderr");
  const capped = await execute(
    process.execPath,
    ["-e", "process.stdout.write('123456')"],
    { limit: 3 },
    budget(),
    "synthetic-output-limit",
  );
  assert.equal(capped.outcome, "output-limit");
  assert.equal(capped.firstFailure, "output-limit");
  const timed = await execute(
    process.execPath,
    ["-e", "setTimeout(()=>{},10000)"],
    {},
    stage(40),
    "synthetic-timeout",
  );
  assert.equal(timed.outcome, "timeout");
  assert.equal(timed.interruption, "timeout");
  const controller = new AbortController();
  const canceledPromise = execute(
    process.execPath,
    ["-e", "setTimeout(()=>{},10000)"],
    {},
    { deadline: Date.now() + 3000, signal: controller.signal },
    "synthetic-cancel",
  );
  controller.abort(new Error("synthetic cancel"));
  const canceled = await canceledPromise;
  assert.equal(canceled.outcome, "cancelled");
  assert.equal(canceled.interruption, "cancelled");
});

test("process CLI preserves the child error and POSIX signal", async () => {
  const cli = fileURLToPath(new URL("./e2e-process-cli.mjs", import.meta.url));
  const invoke = async (command) => {
    const { stdout } = await run(process.execPath, [cli], {
      env: {
        ...process.env,
        HOLOTES_PROCESS_REQUEST: JSON.stringify({
          executable: process.execPath,
          args: ["-e", command],
          ms: 5000,
          phase: "synthetic",
        }),
      },
      timeout: 10000,
    });
    const { outcome, code, signal, closed } = JSON.parse(stdout);
    return { outcome, code, signal, closed };
  };
  assert.deepEqual(await invoke("process.exit(17)"), {
    outcome: "failed",
    code: 17,
    signal: null,
    closed: true,
  });
  if (process.platform !== "win32") {
    assert.deepEqual(await invoke('process.kill(process.pid, "SIGTERM")'), {
      outcome: "signaled",
      code: null,
      signal: "SIGTERM",
      closed: true,
    });
  }
});

test("contract modules import without starting or writing a stand", async (t) => {
  const directory = await tempDir(t, "holotes-import-");
  const modules = [
    "../e2e/scenario.ts",
    "../e2e/banking-evidence.ts",
    "./e2e-control.mjs",
    "./e2e-diagnostics.mjs",
    "./e2e-ownership.mjs",
    "./e2e-plan.mjs",
    "./e2e-platform.mjs",
    "./e2e-postgres.mjs",
    "./e2e-process.mjs",
    "./e2e-reporter.mjs",
    "./e2e-sql-engine.mjs",
  ].map((file) => new URL(file, import.meta.url).href);
  const code = `
    import assert from "node:assert/strict";
    import child from "node:child_process";
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const forbidden = () => { throw new Error("unexpected stand side effect"); };
    child.spawn = forbidden;
    for (const name of ["appendFile", "mkdir", "mkdtemp", "writeFile"])
      fs[name] = forbidden;
    syncBuiltinESMExports();
    const listeners = process.listenerCount("SIGINT");
    for (const path of ${JSON.stringify(modules)}) await import(path);
    assert.equal(process.listenerCount("SIGINT"), listeners);
  `;
  const result = await run(
    process.execPath,
    ["--input-type=module", "-e", code],
    {
      cwd: directory,
      timeout: 10000,
    },
  );
  assert.equal(result.stdout, "");
  assert.deepEqual(await readdir(directory), []);
});

test("C4/A6: safe files reject symlinks, oversized input and stale destinations", async (t) => {
  const directory = await tempDir(t);
  const source = join(directory, "source.json");
  const linked = join(directory, "linked.json");
  await writeFile(source, JSON.stringify(diagnostic()));
  try {
    await symlink(source, linked, "file");
  } catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code))
      t.skip(`Symlink creation unavailable: ${error.code}`);
    throw error;
  }
  const publicDir = join(directory, "public");
  const outputDir = join(directory, "upload");
  const stages = join(directory, "stages");
  await Promise.all([mkdir(publicDir), mkdir(stages)]);
  await writeFile(join(stages, "e2e.json"), '{"state":"finished","exit":0}\n');
  await writeFile(join(publicDir, "e2e.json"), "{}");
  await rm(join(publicDir, "e2e.json"));
  await symlink(linked, join(publicDir, "e2e.json"), "file");
  await assert.rejects(
    finalizePublicDiagnostics(publicDir, outputDir, false, stages),
  );
  await assert.rejects(lstat(join(outputDir, "e2e.json")), { code: "ENOENT" });
  const large = diagnostic({
    report: {
      state: "valid",
      status: "failed",
      selected: null,
      executed: null,
      passed: null,
      failed: null,
      skipped: null,
      unexecuted: null,
      unexecutedIds: [],
      lastStarted: null,
      extra: null,
      failures: Array.from({ length: 10_000 }, (_, i) => ({
        id: `test-${i}`,
        attempts: 1,
        status: "failed",
        executed: true,
        retry: 0,
        durationMs: 1,
      })),
    },
  });
  const largePath = join(directory, "large.json");
  const projected = await writeDiagnostic(largePath, large);
  assert.equal(projected.evidence.truncated, true);
  assert.ok((await readFile(largePath)).byteLength <= 256 * 1024);
});

const pwsh = process.platform === "win32" ? "pwsh.exe" : "pwsh";

async function runPowerShell(script, env = {}, timeout = 20_000) {
  return run(
    pwsh,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout,
      maxBuffer: 2 * 1024 * 1024,
    },
  );
}

function loadRunnerFunctions() {
  return String.raw`
$tokens=$null; $errors=$null
$ast=[System.Management.Automation.Language.Parser]::ParseFile($env:HOLOTES_RUNNER,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw 'runner parser failed' }
foreach ($name in $env:HOLOTES_FUNCTIONS.Split(',')) {
  $found=@($ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -ceq $name })
  if ($found.Count -ne 1) { throw "missing runner function $name" }
  . ([scriptblock]::Create($found[0].Extent.Text))
}
`;
}

async function runComposeProjection(
  t,
  {
    result,
    operationCount = 0,
    errorCount = 0,
    inventory = "complete",
    imageTag = false,
  } = {},
) {
  const directory = await tempDir(t, "holotes-pwsh-projection-");
  const input = JSON.stringify(
    result ?? {
      outcome: "failed",
      code: 101,
      signal: null,
      durationMs: 567,
      closed: true,
      stdout:
        "thread 'postgres_foundation' (42) panicked at crates/server/tests/postgres.rs:47:8:\nSQLSTATE: 23505\nrunning 1 test\ntest postgres_foundation ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s\n",
      stderr: "",
    },
  );
  const script = `${loadRunnerFunctions()}
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
$script:ciPhase='foundation'; $script:ciPrimary=$null; $script:ciPrimaryProcess=$null; $script:ciFailurePhase=$null
$postgresResults=[ordered]@{}; $script:ciWriteFailed=$false; $script:ciHealth=$null; $script:ciExpectedStatus=$null; $script:ciActualStatus=$null
$scratch=$env:HOLOTES_SCRATCH; $project='holotes-check-abcdef123456'; $OnlyRustPostgres=$false
$VerifyImage='${digest}'; $BackendImage=$null; $started=$true; $verified=$true; $cleanupClock=$null
$operations=[Collections.Generic.List[object]]::new(); $owned=[Collections.Generic.List[object]]::new(); $cleanupErrors=[Collections.Generic.List[string]]::new()
$state=@{ Inventory=@{
  containers=@{Resources=@()}; probes=@{Resources=@()}; networks=@{Resources=@()}; volumes=@{Resources=@()}
}}
if ($env:HOLOTES_INVENTORY -eq 'incomplete') { $state.Inventory.Remove('probes') }
if ($env:HOLOTES_IMAGE_TAG -eq 'true') { $owned.Add([ordered]@{ Type='image-tag'; Name='test:local'; State='intent' }) }
for ($i=0; $i -lt [int]$env:HOLOTES_OPERATIONS; $i++) { $operations.Add([ordered]@{Sequence=$i+1;Phase='compose-up';Resource='project';State=$(if ($i -eq 0) {'unknown'} else {'acknowledged'})}) }
for ($i=0; $i -lt [int]$env:HOLOTES_ERRORS; $i++) { $cleanupErrors.Add('synthetic cleanup failure') }
$Result=$env:HOLOTES_RESULT | ConvertFrom-Json
New-CiPrimary 'cargo' 'Cargo test postgres_foundation' $Result 'postgres_foundation'
$script:lastResult=@{outcome='passed';code=0;signal=$null;durationMs=2;closed=$true;stdout='';stderr=''}
Write-CiDiagnostic
if ($script:ciWriteFailed) { throw 'projection write failed' }
[Console]::Out.Write([IO.File]::ReadAllText((Join-Path $scratch 'diagnostics-v1.json')))
`;
  const resultValue = await runPowerShell(script, {
    HOLOTES_RUNNER: powershellRunner,
    HOLOTES_FUNCTIONS:
      "New-CiPrimary,Get-PostgresTestReport,Write-CiDiagnostic",
    HOLOTES_SCRATCH: directory,
    HOLOTES_RESULT: input,
    HOLOTES_OPERATIONS: String(operationCount),
    HOLOTES_ERRORS: String(errorCount),
    HOLOTES_INVENTORY: inventory,
    HOLOTES_IMAGE_TAG: String(imageTag),
    GITHUB_SHA: commit,
    GITHUB_ACTIONS: "false",
  });
  return JSON.parse(resultValue.stdout);
}

test("B2: PowerShell clamps Int64 process duration without Int32 overflow", async (t) => {
  const int64 = await runComposeProjection(t, {
    result: {
      outcome: "failed",
      code: 101,
      signal: null,
      durationMs: 2_147_483_648,
      closed: true,
      stdout:
        "thread 'postgres_foundation' (42) panicked at crates/server/tests/postgres.rs:47:8:\nSQLSTATE: 23505\nrunning 1 test\ntest postgres_foundation ... FAILED\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s\n",
      stderr: "",
    },
  });
  assert.equal(int64.process.durationMs, 86_400_000);
  assert.equal(int64.primary.exit, 101);
});

test("B1/B2/B3/B4: PowerShell projection preserves process snapshot, arrays, SHA and cleanup state", async (t) => {
  for (const [operationCount, errorCount] of [
    [1, 1],
    [2, 2],
    [0, 0],
  ]) {
    const value = await runComposeProjection(t, { operationCount, errorCount });
    assert.ok(Array.isArray(value.cleanup.errors), JSON.stringify(value));
    assert.doesNotThrow(() => validateDiagnostic(value), JSON.stringify(value));
    assert.equal(value.process.code, 101);
    assert.equal(value.process.durationMs, 567);
    assert.equal(value.primary.test, "postgres_foundation");
    assert.deepEqual(
      value.primary.file,
      "backend/crates/server/tests/postgres.rs",
    );
    assert.equal(value.primary.line, 47);
    assert.equal(value.primary.column, 8);
    assert.equal(value.primary.sqlState, "23505");
    assert.equal(value.commit, commit);
    assert.equal(value.process.outcome, "failed");
    assert.equal(value.cleanup.unknownOperations, operationCount === 0 ? 0 : 1);
    assert.ok(Array.isArray(value.cleanup.errors));
    assert.equal(value.cleanup.errors.length, errorCount === 0 ? 0 : 1);
  }
});

test("B1/B3: empty image inventory, unfinished tags and incomplete inventory stay distinct", async (t) => {
  const clean = await runComposeProjection(t);
  assert.equal(clean.cleanup.status, "passed");
  assert.deepEqual(clean.cleanup.remaining, {
    containers: 0,
    networks: 0,
    volumes: 0,
    images: 0,
  });
  const pendingTag = await runComposeProjection(t, { imageTag: true });
  assert.equal(pendingTag.cleanup.status, "unknown");
  assert.equal(pendingTag.cleanup.remaining.images, 1);
  assert.equal(pendingTag.cleanup.confirmed, false);
  const missingInventory = await runComposeProjection(t, {
    inventory: "incomplete",
  });
  assert.equal(missingInventory.cleanup.status, "unknown");
  assert.equal(missingInventory.cleanup.remaining, null);
});

test("B3: PowerShell bridge parses JSON stdout while retaining child stderr and restoring environment", async (t) => {
  const directory = await tempDir(t, "holotes-pwsh-bridge-");
  const script = `${loadRunnerFunctions()}
Set-StrictMode -Version Latest; $ErrorActionPreference='Stop'
$scratch=$env:HOLOTES_SCRATCH; $root=$env:HOLOTES_ROOT; $node=(Get-Command node -CommandType Application | Select-Object -First 1).Source
$bridge=Join-Path $env:HOLOTES_ROOT 'frontend/scripts/e2e-process-cli.mjs'; $cleanupClock=$null
$cleanupErrors=[Collections.Generic.List[string]]::new(); $names=@(); $script:ciPhase='engine'; $script:lastResult=$null
$env:HOLOTES_PROCESS_REQUEST='keep-this-value'
$r=Invoke-Bounded $node @('-e','process.stdout.write("wire-ok"); process.stderr.write("child-stderr")') 'docker info' 5000 $null
if ($env:HOLOTES_PROCESS_REQUEST -cne 'keep-this-value') { throw 'bridge environment not restored' }
[Console]::Out.Write((ConvertTo-Json -InputObject $r -Compress -Depth 6))
`;
  const { stdout } = await runPowerShell(script, {
    HOLOTES_RUNNER: powershellRunner,
    HOLOTES_FUNCTIONS: "Get-CiPhase,Safe-Text,Invoke-Bounded",
    HOLOTES_SCRATCH: directory,
    HOLOTES_ROOT: root,
  });
  const result = JSON.parse(stdout);
  assert.equal(result.outcome, "passed");
  assert.equal(result.stdout, "wire-ok");
  assert.equal(result.stderr, "child-stderr");
});

test("C1: PowerShell receives only the verified artifact ID through the process bridge", async (t) => {
  const directory = await tempDir(t, "holotes-artifact-pwsh-");
  const backend = join(directory, "backend");
  const scratch = join(backend, "scratch");
  const scripts = join(directory, "frontend", "scripts");
  await Promise.all([
    mkdir(scratch, { recursive: true }),
    mkdir(scripts, { recursive: true }),
  ]);
  await writeFile(
    join(scripts, "e2e.mjs"),
    [
      'import assert from "node:assert/strict";',
      "import { writeArtifactResult } from " +
        JSON.stringify(new URL("./e2e-diagnostics.mjs", import.meta.url).href) +
        ";",
      "const expected = process.env.HOLOTES_E2E_VERIFY_IMAGE;",
      'assert.equal(process.argv[2], expected ? "--verify-artifact=verify" : "--prepare=verify");',
      'assert.equal(process.env.HOLOTES_E2E_EXPECT_ENGINE_ID, "fixture-engine");',
      "assert.ok(!process.env.RUNNER_TEMP);",
      'console.log("Artifact runtime sha256:foreign (built)");',
      'console.error("' + privateCanary + '");',
      'await writeArtifactResult(process.env.HOLOTES_E2E_ARTIFACT_RESULT_DIR, "verify", {',
      "  id: process.env.RESULT_ID, state: process.env.RESULT_STATE,",
      "});",
    ].join("\n"),
  );
  const script =
    loadRunnerFunctions() +
    String.raw`
Set-StrictMode -Version Latest; $ErrorActionPreference='Stop'
$root=$env:HOLOTES_FIXTURE_ROOT; $scratch=Join-Path $root 'scratch'
$node=(Get-Command node -CommandType Application | Select-Object -First 1).Source
$bridge=$env:HOLOTES_BRIDGE; $cleanupClock=$null
$cleanupErrors=[Collections.Generic.List[string]]::new(); $names=@(); $script:ciPhase='engine'
$Docker='docker'; $Context='default'; $env:RUNNER_TEMP='restore-this-value'
try { $result=Use-Artifact 'verify' $env:EXPECTED_ID 'fixture-engine' }
catch { $result=$_.Exception.Message }
if ($env:RUNNER_TEMP -cne 'restore-this-value') { throw 'verifier environment not restored' }
[Console]::Out.Write($result)
`;
  for (const [expected, resultId, state, success] of [
    [verifyId, verifyId, "available", true],
    [verifyId, runtimeId, "available", false],
    [verifyId, verifyId, "built", false],
    ["", verifyId, "built", true],
    ["", verifyId, "available", false],
  ]) {
    const result = await runPowerShell(script, {
      HOLOTES_RUNNER: powershellRunner,
      HOLOTES_FUNCTIONS: "Get-CiPhase,Safe-Text,Invoke-Bounded,Use-Artifact",
      HOLOTES_FIXTURE_ROOT: backend,
      HOLOTES_BRIDGE: join(root, "frontend", "scripts", "e2e-process-cli.mjs"),
      EXPECTED_ID: expected,
      RESULT_ID: resultId,
      RESULT_STATE: state,
    });
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /PRIVATE_CI_CHILD_9371|Artifact runtime/,
    );
    if (success) assert.equal(result.stdout, verifyId);
    else
      assert.match(
        result.stdout,
        /Artifact (?:verify-artifact|prepare) failed \(failed, exit 1\)/,
      );
  }
});

const postgresDefault = [
  "postgres_foundation",
  "postgres_identity",
  "postgres_banking",
  "paired_session_isolation",
];
const postgresFresh = ["tz_fresh", "tz_miss", "tz_success", "tz_refresh"];

async function runPostgresSeries(
  t,
  { profile = "", bulk = "", fault = "", group = "" } = {},
) {
  const directory = await tempDir(t, "holotes-postgres-series-");
  const script = `${loadRunnerFunctions()}
Set-StrictMode -Version Latest; $ErrorActionPreference='Stop'
. $env:HOLOTES_TEST_PLAN
$script:db='db-id'; $TimeZoneCase=$env:HOLOTES_PROFILE; $BulkCase=$env:HOLOTES_BULK; $VerifyImage='${digest}'; $scratch=$env:HOLOTES_SCRATCH
$owned=[Collections.Generic.List[object]]::new(); $operations=[Collections.Generic.List[object]]::new()
$cleanupErrors=[Collections.Generic.List[string]]::new(); $seen=[Collections.Generic.List[string]]::new()
$postgresResults=[ordered]@{}; foreach ($name in Get-PostgresTestPlan "$TimeZoneCase$BulkCase") { $postgresResults[$name]=$null }
$script:ciPrimary=$null; $script:ciPrimaryProcess=$null; $script:ciFailurePhase=$null; $script:ciPhase='foundation'
$script:ciHealth=$null; $script:ciExpectedStatus=$null; $script:ciActualStatus=$null
$project='test-series'; $Docker='unused'; $prefix=@(); $runLabel='owned=stub'
function Admin-Sql([string]$Query) {
    if ($env:HOLOTES_FAULT -eq 'database') { throw 'Synthetic database unavailable' }
    if ($Query -match '^CREATE DATABASE ([a-z_]+)') { $seen.Add("db:$($Matches[1])") }
}
function Db-Sql {}; function Start-Database {}; function Write-Ownership {}
function Compose { $seen.Add('restart') }
function Owned-Container { $script:db }
function Assert-PinnedEngine {}
function Safe-Text([string]$Text) { $Text }
function Invoke-Bounded([string]$Executable, [string[]]$Arguments, [string]$Phase) {
    $result=@{outcome='passed';code=0;closed=$true;signal=$null;durationMs=2;stdout='';stderr=''}
    if ($Arguments -contains '--list') {
        $name=$Arguments[$Arguments.IndexOf('postgres')+1]
        Assert ($Arguments -contains '--ignored' -and $Arguments -contains '--exact') 'Broad Cargo listing'
        $seen.Add("list:$name")
        $result.stdout=@("$($name): test",'','1 test, 0 benchmarks','') -join [char]10
        switch ($env:HOLOTES_FAULT) {
            'list-empty' { $result.stdout='0 tests, 0 benchmarks' }
            'list-duplicate' { $result.stdout+="$($name): test" }
            'list-extra' { $result.stdout+='unexpected: test' }
            'list-foreign' { $result.stdout=$result.stdout.Replace($name,'foreign_test') }
        }
        return $result
    }
    if ($Phase -like 'Cargo test *') {
        $name=$Phase.Substring('Cargo test '.Length)
        $seen.Add($name)
        if ($name -eq 'paired_session_isolation') {
            Assert ($Arguments -contains 'HOLOTES_TEST_DB_PORT=5433' -and $Arguments -contains 'HOLOTES_TEST_PEER_PORT=5434') 'Missing paired clusters'
        }
        $row="test $name ... ok"
        $summary='test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s'
        $result.stdout=@($row,$summary,'private-canary','') -join [char]10
        if ($name -eq $env:HOLOTES_GROUP) {
            switch ($env:HOLOTES_FAULT) {
                'zero' { $result.stdout='test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 12 filtered out; finished in 0.12s' }
                'duplicate' { $result.stderr=@($row,$summary) -join [char]10 }
                'extra-summary' { $result.stdout+="test result: FAILED. 0 passed; 1 failed;" }
                'foreign' { $result.stdout=$result.stdout.Replace($name,'foreign_test') }
                'exit' { $result.code=101; $result.outcome='failed' }
                'failure' {
                    $result.code=101; $result.outcome='failed'
                    $result.stdout=@("test $name ... FAILED",'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s') -join [char]10
                }
                'unknown' { $result.outcome='timeout'; $result.code=$null; $result.closed=$false }
            }
        }
    }
    if ($Arguments -contains 'pg_ctl') {
        $seen.Add("stop:$($Arguments[$Arguments.IndexOf('-D')+1])")
        if ($env:HOLOTES_FAULT -eq 'stop' -and $Arguments -contains '/tmp/paired-5433') {
            $result.outcome='failed'; $result.code=1
        }
    }
    $result
}
$lines=[Collections.Generic.List[string]]::new()
$errorKind=$null
try { Test-RustPostgres 'db-id' | ForEach-Object { $lines.Add($_) } }
catch { $errorKind=$_.Exception.Message }
$result=@{report=(Get-PostgresTestReport); lines=@($lines.ToArray()); error=$errorKind; seen=@($seen.ToArray()); primary=$script:ciPrimary; cleanupErrors=@($cleanupErrors.ToArray()); unknownOperations=@($operations | Where-Object { $_.State -eq 'unknown' }).Count; local=@(Get-PostgresTestPlan 'Local')}
ConvertTo-Json -InputObject $result -Depth 10 -Compress
`;
  const { stdout } = await runPowerShell(script, {
    HOLOTES_RUNNER: powershellRunner,
    HOLOTES_FUNCTIONS:
      "Assert,Set-CiPhase,Get-CiPhase,New-CiPrimary,Get-PostgresTestReport,Engine,Invoke-Probe,Test-RustPostgres",
    HOLOTES_TEST_PLAN: join(root, "backend/infra/postgres-test-plan.ps1"),
    HOLOTES_SCRATCH: directory,
    HOLOTES_PROFILE: profile,
    HOLOTES_BULK: bulk,
    HOLOTES_FAULT: fault,
    HOLOTES_GROUP: group,
  });
  assert.doesNotMatch(stdout, /private-canary/);
  return JSON.parse(stdout);
}

test("Required bulk profiles list and run exactly one full Rust ID on a fresh database", async (t) => {
  const contract = "identity::banking::bulk_import::bulk_contract";
  const rollback = "identity::banking::bulk_import::bulk_rollback";
  for (const [bulk, id] of [
    ["Contract", contract],
    ["Rollback", rollback],
  ]) {
    const result = await runPostgresSeries(t, { bulk });
    assert.equal(result.error, null);
    assert.deepEqual(result.seen, [
      "db:holotes_foundation_test",
      `list:${id}`,
      id,
    ]);
    assert.equal(result.report.lastStarted, id);
    assert.equal(result.report.passed, 1);
    assert.equal(result.report.selected, 1);
    assert.doesNotThrow(() =>
      validateDiagnostic(
        diagnostic({
          stage: "compose",
          phase: "foundation",
          report: result.report,
        }),
      ),
    );
    assert.throws(
      () => validateDiagnostic(diagnostic({ report: result.report })),
      /invalid-diagnostic-schema/,
    );
  }
  for (const fault of [
    "list-empty",
    "list-duplicate",
    "list-extra",
    "list-foreign",
  ]) {
    const result = await runPostgresSeries(t, { bulk: "Contract", fault });
    assert.match(
      result.error,
      /Expected exactly one listed ignored Cargo test/,
    );
    assert.deepEqual(result.seen, [
      "db:holotes_foundation_test",
      `list:${contract}`,
    ]);
    assert.deepEqual(result.report.unexecutedIds, [contract]);
    assert.equal(result.report.passed, 0);
  }
  const skipped = await runPostgresSeries(t, {
    bulk: "Rollback",
    fault: "zero",
    group: rollback,
  });
  assert.match(skipped.error, /unambiguous Cargo result/);
  assert.equal(skipped.report.passed, 0);
});

test("PostgreSQL profiles select independent databases, paired and ordered time-zone phases", async (t) => {
  const standard = await runPostgresSeries(t);
  assert.equal(standard.error, null);
  assert.deepEqual(standard.seen, [
    "db:holotes_foundation_test",
    "postgres_foundation",
    "db:holotes_identity_test",
    "postgres_identity",
    "db:holotes_banking_test",
    "postgres_banking",
    "paired_session_isolation",
    "stop:/tmp/paired-5433",
    "stop:/tmp/paired-5434",
  ]);
  assert.deepEqual(standard.local, postgresDefault.slice(0, 3));
  assert.equal(standard.report.selected, 4);
  assert.equal(standard.report.passed, 4);
  assert.equal(standard.report.unexecuted, 0);
  assert.deepEqual(
    standard.lines,
    postgresDefault.flatMap((name) => [
      `test ${name} ... ok`,
      "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s",
    ]),
  );
  const fresh = await runPostgresSeries(t, { profile: "Fresh" });
  assert.deepEqual(fresh.seen, [
    "db:holotes_foundation_test",
    postgresFresh[0],
    "restart",
    postgresFresh[1],
    "restart",
    postgresFresh[2],
    "restart",
    postgresFresh[3],
  ]);
  assert.equal(fresh.report.passed, 4);
  const upgrade = await runPostgresSeries(t, { profile: "Upgrade" });
  assert.deepEqual(upgrade.seen, [
    "db:holotes_foundation_test",
    "tz_empty_upgrade",
  ]);
  assert.equal(upgrade.report.passed, 1);
});

test("PostgreSQL rejects empty, duplicate, foreign and contradictory Cargo results", async (t) => {
  for (const fault of [
    "zero",
    "duplicate",
    "extra-summary",
    "foreign",
    "exit",
  ]) {
    const value = await runPostgresSeries(t, {
      fault,
      group: "postgres_identity",
    });
    assert.match(value.error, /unambiguous Cargo result/);
    assert.equal(value.primary.test, "postgres_identity");
    assert.equal(value.primary.operation, "cargo-result-mismatch");
    assert.equal(value.report.state, "invalid-schema");
    assert.equal(value.report.executed, 1);
    assert.equal(value.report.unknown, 1);
    assert.deepEqual(value.report.unexecutedIds, postgresDefault.slice(1));
  }
});

test("PostgreSQL records middle failures and only continues independent groups", async (t) => {
  const independent = await runPostgresSeries(t, {
    fault: "failure",
    group: "postgres_identity",
  });
  assert.match(independent.error, /series failed/);
  assert.equal(independent.primary.test, "postgres_identity");
  assert.equal(independent.report.executed, 4);
  assert.equal(independent.report.passed, 3);
  assert.equal(independent.report.failed, 1);
  assert.deepEqual(
    independent.report.failures.map(({ id }) => id),
    ["postgres_identity"],
  );
  assert.equal(independent.report.lastStarted, "paired_session_isolation");
  const projection = await runComposeProjection(t);
  projection.report = independent.report;
  assert.doesNotThrow(() => validateDiagnostic(projection));
  assert.throws(() =>
    validateDiagnostic({
      ...projection,
      report: { ...projection.report, selected: 1 },
    }),
  );

  const dependent = await runPostgresSeries(t, {
    profile: "Fresh",
    fault: "failure",
    group: "tz_miss",
  });
  assert.match(dependent.error, /series failed/);
  assert.equal(dependent.report.executed, 2);
  assert.deepEqual(dependent.report.unexecutedIds, postgresFresh.slice(2));
  assert.equal(dependent.report.unknown, 0);
});

test("PostgreSQL stops for unavailable databases, unknown Docker operations and failed cluster stops", async (t) => {
  const database = await runPostgresSeries(t, { fault: "database" });
  assert.match(database.error, /database unavailable/);
  assert.equal(database.report.executed, 0);
  assert.deepEqual(database.report.unexecutedIds, postgresDefault);

  const docker = await runPostgresSeries(t, {
    fault: "unknown",
    group: "postgres_identity",
  });
  assert.match(docker.error, /timeout/);
  assert.equal(docker.unknownOperations, 1);
  assert.equal(docker.report.unknown, 1);
  assert.deepEqual(docker.report.unexecutedIds, postgresDefault.slice(1));

  const stop = await runPostgresSeries(t, { fault: "stop" });
  assert.match(stop.error, /stop failed/);
  assert.equal(stop.report.executed, 4);
  assert.deepEqual(stop.seen.slice(-2), [
    "stop:/tmp/paired-5433",
    "stop:/tmp/paired-5434",
  ]);
  assert.deepEqual(stop.cleanupErrors, [
    "Paired PostgreSQL stop unconfirmed on port 5433",
  ]);
});

test("Runner evidence D1: successful stop command cannot hide an abnormal exit", async () => {
  const id = "a".repeat(64);
  const diagnostic = {};
  let running = true;
  const controller = createScenarioLifecycle({
    id,
    diagnostic,
    verifyEngine: () => {},
    boundedCompose: () => {
      running = false;
    },
    engineCommand: (_budget, [cmd]) => {
      if (cmd === "ps") return id;
      assert.equal(cmd, "inspect");
      return id + (running ? " running 0 42" : " exited 137 0");
    },
  });
  await assert.rejects(
    controller.requireGracefulStop(stage(20000), id),
    /Unconfirmed graceful shutdown/,
  );
  const record = diagnostic.backendStops.at(-1);
  assert.equal(record.observed[0].exitCode, 137);
  assert.equal(record.graceful, false);
});

test("Runner evidence D2: loss of primary report preserves completed and unfinished attempts", async () => {
  const reporter = new AcceptanceReporter();
  const events = [];
  reporter.appendSidecar = (event) => events.push(event);
  const expected = ["identity-two-devices", "identity-revoke-focus"];
  reporter.tests = expected.map((id) => ({
    id,
    phase: "functional",
    test: {},
  }));
  const result = {
    workerIndex: 0,
    retry: 0,
    status: "passed",
    duration: 12,
    steps: [],
    errors: [],
  };
  reporter.onTestBegin(reporter.tests[0].test, result);
  reporter.onTestEnd(reporter.tests[0].test, result);
  reporter.onTestBegin(reporter.tests[1].test, result);
  const { diagnostic, error } = await exerciseRunnerBrowser({
    discovery: false,
    expected,
    report: null,
    sidecar: events.map((event) => JSON.stringify(event) + "\n").join(""),
  });
  assert.match(error.message, /report invalid-schema/);
  assert.deepEqual(
    expected.map((id) => diagnostic.results[id]?.status),
    ["passed", "started"],
  );
  assert.equal(diagnostic.playwright.report.passed, 1);
  assert.equal(diagnostic.playwright.report.unexecuted, 0);
});

test(
  "Runner evidence D2: SIGKILL before the reporter finalizes retains the committed journal prefix",
  {
    skip: process.platform === "win32",
  },
  async () => {
    const expected = [id, "case-started", "case-unseen"];
    const reporterModule = new URL("./e2e-reporter.mjs", import.meta.url).href;
    const script = `
    import AcceptanceReporter from ${JSON.stringify(reporterModule)};
    const reporter = new AcceptanceReporter();
    const tests = process.argv.slice(1).map((id) => ({
      tags: ["@case-" + id, "@phase-functional"],
    }));
    reporter.onBegin({}, { allTests: () => tests });
    reporter.onTestBegin(tests[0], { retry: 0 });
    reporter.onTestEnd(tests[0], {
      status: "failed", workerIndex: 0, retry: 0, duration: 2, errors: [], steps: [],
    });
    reporter.onTestBegin(tests[1], { retry: 0 });
    process.kill(process.pid, "SIGKILL");
  `;
    const result = await exerciseRunnerBrowser({
      discovery: false,
      expected,
      runProcess: (_executable, _command, options, budget) =>
        execute(
          process.execPath,
          ["--input-type=module", "-e", script, ...expected],
          options,
          budget,
          "synthetic reporter kill",
        ),
    });
    const { playwright, results } = result.diagnostic;
    assert.ok(result.error);
    assert.equal(playwright.process.signal, "SIGKILL");
    assert.equal(playwright.report.state, "missing");
    assert.deepEqual(
      expected.map((id) => results[id].status),
      ["failed", "started", "unknown"],
    );
    assert.equal(playwright.primary.kind, "process");
    assert.deepEqual(
      playwright.secondary.map(({ id, sequence }) => [id, sequence]),
      [[expected[0], 1]],
    );
    assert.equal(playwright.evidenceComplete, false);
  },
);

test("Runner evidence D2: import requires a matching, intact attempt", async (t) => {
  const id = "case-one";
  const start = { event: "start", id, retry: 0 };
  const options = {
    discovery: false,
    phase: "import",
    expected: [id],
    sidecar: journalLines(start),
  };
  const item = {
    id,
    phase: "import",
    attempts: [
      {
        status: "passed",
        executed: true,
        retry: 0,
        durationMs: 1,
        failure: null,
      },
    ],
  };
  const report = {
    status: "passed",
    tests: [item],
    globalErrors: [],
    lastStarted: id,
    collectionFailed: false,
    sidecarTruncated: false,
  };
  const end = { event: "end", id, phase: "import", ...item.attempts[0] };
  const valid = await exerciseRunnerBrowser({
    ...options,
    report,
    sidecar: journalLines(start, end),
  });
  assert.ifError(valid.error);
  assert.equal(valid.diagnostic.results[id].status, "passed");

  const tornJournal = journalLines(start) + JSON.stringify(end);
  const torn = await exerciseRunnerBrowser({
    ...options,
    report,
    sidecar: tornJournal,
  });
  assert.ok(torn.error);
  assert.equal(torn.diagnostic.playwright.evidenceComplete, false);
  assert.equal(torn.diagnostic.playwright.evidenceCode, "sidecar-incomplete");
  const recoveredTorn = await exerciseRunnerBrowser({
    ...options,
    sidecar: tornJournal,
  });
  assert.equal(recoveredTorn.diagnostic.results[id].status, "started");
  assert.equal(recoveredTorn.diagnostic.playwright.report.passed, 0);
  assert.equal(recoveredTorn.diagnostic.playwright.evidenceComplete, false);

  for (const [name, entry] of [
    ["wrong phase", { ...item, phase: "functional" }],
    ["null test", null],
    ["null attempt", { ...item, attempts: [null] }],
  ]) {
    await t.test(name, async () => {
      const { error, diagnostic } = await exerciseRunnerBrowser({
        ...options,
        report: { ...report, tests: [entry] },
      });
      assert.match(error?.message ?? "PASS", /report invalid-schema/);
      assert.equal(diagnostic.playwright.evidenceComplete, false);
      assert.equal(diagnostic.results[id].status, "started");
    });
  }
});

test("Runner evidence D4: workload phase and counts survive public save", async (t) => {
  for (const phase of ["functional", "import", "rules", "clear"]) {
    await t.test(phase, async () => {
      const { diagnostic, error, saved } = await exerciseRunnerBrowser({
        discovery: false,
        phase,
        expected: ["case-one", "case-two"],
        report: null,
        sidecar: '{"event":"start","id":"case-one","retry":0}\n',
        savePublic: true,
      });
      assert.match(error.message, /report invalid-schema/);
      assert.equal(diagnostic.currentPhase, phase);
      assert.equal(diagnostic.playwright.phase, phase);
      assert.equal(diagnostic.playwright.report.started, 1);
      assert.equal(diagnostic.playwright.report.unknown, 1);
      assert.deepEqual(
        {
          phase: saved.phase,
          started: saved.report.started,
          unknown: saved.report.unknown,
        },
        { phase, started: 1, unknown: 1 },
      );
    });
  }
});

async function readinessProbe(
  responses,
  {
    cancel = false,
    changed = false,
    platform = "win32",
    networkStates = [],
    replacedEndpointAt = 0,
    pendingBudgetMs = 30_000,
    cancelOnDelay = false,
  } = {},
) {
  const requestId = "a".repeat(32);
  const ready = { status: 200, body: '{"status":"ready"}', requestId };
  let calls = 0,
    status,
    checks = 0,
    observations = 0,
    elapsed = 0;
  const events = [];
  const diagnostic = {};
  const controller = new AbortController();
  const { signal } = controller;
  const budget = { signal, deadline: pendingBudgetMs };
  const owner = {};
  const run = () =>
    waitReady("clone", "image", budget, owner, {
      diagnostic,
      linux: platform === "linux",
      currentBinding: () => ({
        origin: "https://localhost",
        web: "web",
        db: "db",
        engine: "engine",
      }),
      resolveWebPort: () => {},
      engineCommand: () => {
        events.push("ca");
        return "ca";
      },
      backendIdentity: (
        _database,
        _image,
        parent,
        stopped,
        observeNetworks,
      ) => {
        assert.equal(parent.deadline, pendingBudgetMs);
        assert.equal(parent.signal, signal);
        assert.equal(stopped, false);
        assert.equal(observeNetworks, platform === "linux");
        checks++;
        return {
          container: changed && checks > 1 ? "other" : "server",
          address: "127.0.0.1",
          networks: [
            checks === replacedEndpointAt ? "replacement" : "original",
          ],
        };
      },
      networkReadiness: (_container, _networks, parent) => {
        assert.equal(platform, "linux");
        assert.equal(parent.deadline, pendingBudgetMs);
        assert.equal(parent.signal, signal);
        events.push("network");
        const state =
          networkStates[Math.min(observations++, networkStates.length - 1)];
        if (state instanceof Error) throw state;
        return { peers: "pair", ...state };
      },
      boundedSql: () => {
        events.push("sql");
        return "t";
      },
      pause: async (ms) => {
        events.push(ms);
        elapsed += ms;
        if (cancelOnDelay || elapsed >= budget.deadline) controller.abort();
      },
      health: (url, ca, inheritedSignal) => {
        events.push("https");
        assert.equal(url, "https://localhost/health/ready");
        assert.equal(ca, "ca");
        assert.equal(inheritedSignal, signal);
        const response = responses[Math.min(calls++, responses.length - 1)];
        if (cancel) controller.abort();
        if (response instanceof Error) throw response;
        status = response.status ?? 200;
        return { ...ready, ...response };
      },
      readLog: () => {
        events.push("logs");
        return {
          outcome: "passed",
          stdout: JSON.stringify({
            fields: { message: "http response", status },
            span: { request_id: requestId },
          }),
          stderr: "",
        };
      },
    });
  return {
    run,
    calls: () => calls,
    events,
    diagnostic,
  };
}

test("Runner evidence D3: HTTP 200 and matching backend evidence still require ready JSON", async () => {
  assert.equal(await (await readinessProbe([{}])).run(), "server");
  await assert.rejects(
    (await readinessProbe([{ body: '{"status":"starting"}' }])).run(),
    /ready|readiness/i,
  );
});

test("Runner evidence R2: transient refusal before response can recover", async () => {
  const p = await readinessProbe([
    Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
    {},
  ]);
  assert.equal(await p.run(), "server");
  assert.equal(p.calls(), 2);
});

test("Runner evidence R2: identity, cancellation and attempt cap are hard limits", async () => {
  const unavailable = { status: 503, body: '{"code":"database_unavailable"}' };
  for (const [response, options, count] of [
    [{}, { changed: true }, 1],
    [unavailable, { cancel: true }, 1],
    [unavailable, {}, 60],
  ]) {
    const p = await readinessProbe([response], options);
    await assert.rejects(p.run(), /changed|not ready/i);
    assert.equal(p.calls(), count);
  }
});

test("ARCH 14: Linux pending shares the existing readiness loop on open and same-ID restart", async () => {
  const p = await readinessProbe([{}], {
    platform: "linux",
    networkStates: [
      { ready: false },
      { ready: true },
      { ready: true },
      { ready: false, peers: "restarted" },
      { ready: true, peers: "restarted" },
      { ready: true, peers: "restarted" },
    ],
  });
  const expected = [
    "ca",
    "network",
    500,
    "ca",
    "network",
    "https",
    "logs",
    "sql",
    "ca",
    "network",
  ];
  assert.equal(await p.run(), "server");
  assert.deepEqual(p.events, expected);
  assert.equal(await p.run(), "server");
  assert.deepEqual(p.events, [...expected, ...expected]);
  assert.equal(p.diagnostic.readinessRetries, undefined);
  assert.equal(p.diagnostic.readiness.length, 2);

  const windows = await readinessProbe([{}]);
  assert.equal(await windows.run(), "server");
  assert.deepEqual(windows.events, ["ca", "https", "logs", "sql"]);
});

test("ARCH 14: invalid or changed Linux readiness and pending exhaustion deny admission", async () => {
  const pending = { ready: false },
    ready = { ready: true };
  for (const [options, error, healthCalls, samples] of [
    [
      { networkStates: [new Error("peer read failed")] },
      /peer read failed/,
      0,
      1,
    ],
    [
      { networkStates: [pending, ready], replacedEndpointAt: 2 },
      /binding changed/,
      0,
      1,
    ],
    [
      { networkStates: [ready, ready], replacedEndpointAt: 2 },
      /binding changed/,
      1,
      1,
    ],
    [{ networkStates: [ready, pending] }, /lost readiness/, 1, 2],
    [
      { networkStates: [ready, { ready: true, peers: "other" }] },
      /peers changed/,
      1,
      2,
    ],
    [
      { networkStates: [pending], cancelOnDelay: true },
      /did not become ready/,
      0,
      1,
    ],
    [
      { networkStates: [pending], pendingBudgetMs: 750 },
      /did not become ready/,
      0,
      2,
    ],
    [{ networkStates: [pending] }, /did not become ready/, 0, 60],
  ]) {
    const p = await readinessProbe([{}], { platform: "linux", ...options });
    await assert.rejects(p.run(), error);
    assert.equal(p.calls(), healthCalls);
    assert.equal(
      p.events.filter((event) => event === "network").length,
      samples,
    );
    assert.equal(p.diagnostic.readinessRetries, undefined);
    assert.equal(p.diagnostic.readiness, undefined);
    if (!healthCalls) assert.ok(!p.events.includes("sql"));
  }
});

test("Runner evidence R3: optional account setup shares the deadline and retains independent cleanup", async (t) => {
  for (const [name, value] of Object.entries({
    HOLOTES_E2E_CONTROL: "http://localhost",
    HOLOTES_E2E_CONTROL_TOKEN: "synthetic",
    HOLOTES_E2E_PROJECT: "synthetic",
    HOLOTES_E2E_ENGINE_ID: "engine",
  })) {
    const current = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (current === undefined) delete process.env[name];
      else process.env[name] = current;
    });
  }
  let now, events, cleanup;
  const containers = { server: sha, web: "b".repeat(64), db: "c".repeat(64) };
  t.mock.method(performance, "now", () => now);
  t.mock.method(console, "info", (_, json) => events.push(JSON.parse(json)));
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    const op = new URL(url).pathname.slice(1);
    let response = { epoch: 1 };
    if (op === "close")
      cleanup.push(Number(headers["x-holotes-control-budget-ms"]));
    else if (op !== "begin") {
      assert.equal(op, "open");
      now = 56000;
      response = {
        containers,
        handle: {
          ...containers,
          generation: "generation",
          runId: "synthetic",
          engineId: "engine",
          epoch: 2,
          role: "holotes_e2e_observer",
          database: "holotes_e2e_abcdef123456",
          image: digest,
        },
      };
    }
    return { ok: true, json: async () => response };
  });
  for (const accounts of [false, true]) {
    now = 0;
    events = [];
    cleanup = [];
    const { scenarioOwner, scenario } = scenarioFixtures(() => "generation");
    const browser = {
      contexts: () => [],
      newContext: () => ({
        newPage: () => ({
          goto: () => {
            now += 4000;
            throw new Error("navigation timeout");
          },
        }),
        close: () => cleanup.push("context"),
      }),
    };
    const info = {
      config: { workers: 1 },
      tags: accounts ? ["@case-identity-two-devices"] : [],
    };
    let used = false;
    const run = scenarioOwner[0](
      { browser },
      (owner) =>
        scenario[0](
          { browser, scenarioOwner: owner },
          () => {
            used = true;
          },
          info,
        ),
      info,
    );
    if (accounts) await assert.rejects(run, /navigation timeout/);
    else await run;
    assert.equal(used, !accounts);
    assert.deepEqual(cleanup, accounts ? ["context", 53000] : [53000]);
    if (accounts)
      assert.ok(
        events.some(
          (e) =>
            e.phase !== "open" && e.state === "failed" && e.remainingMs === 0,
        ),
        "missing exhausted account preparation phase",
      );
  }
});
