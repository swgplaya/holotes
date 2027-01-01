// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createContext, runInNewContext, Script } from "node:vm";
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
import ts from "typescript";
import AcceptanceReporter from "./e2e-reporter.mjs";
import {
  extractPreparedArtifact,
  finalizePublicDiagnostics,
  formatDiagnosticSummary,
  observedFailureIds,
  observedSteps,
  projectDiagnostic,
  projectFailure,
  readSourceSetId,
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
  const source = await readFile(join(root, "frontend/e2e/scenario.ts"), "utf8");
  const fixture = source
    .split("ci9Observation: [")[1]
    .split("scenarioOwner: [")[0];
  const { outputText } = ts.transpileModule(
    `({ci9Observation: [${fixture}}).ci9Observation[0]`,
    {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    },
  );
  const run = new Script(outputText).runInNewContext({
    Buffer,
    URL,
    performance,
    process: { env: { GITHUB_ACTIONS: "true" } },
    ci9Capture: new WeakMap(),
    ci9Mark: new WeakMap(),
    ci9ExpectedProfile: new WeakMap(),
  });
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
  await run(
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

function workflowSteps(source) {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  const jobs = lines.flatMap((line, index) =>
    line === "  linux-integration:" ? [index] : [],
  );
  assert.equal(jobs.length, 1, "workflow linux-integration job must be unique");
  const jobEnd = lines.findIndex(
    (line, index) => index > jobs[0] && /^  [A-Za-z0-9_-]+:\s*$/.test(line),
  );
  const jobLines = lines.slice(jobs[0], jobEnd === -1 ? lines.length : jobEnd);
  const stepsHeaders = jobLines.flatMap((line, index) =>
    index > 0 && line === "    steps:" ? [index + jobs[0]] : [],
  );
  assert.equal(stepsHeaders.length, 1, "workflow steps list must be unique");
  const result = [];
  let current;
  for (const line of lines.slice(stepsHeaders[0] + 1)) {
    if (/^ {6}- /.test(line)) {
      current = { lines: [line] };
      result.push(current);
    } else if (current && (/^ {8}/.test(line) || line === "")) {
      current.lines.push(line);
    } else if (current) {
      break;
    } else if (line.trim()) {
      break;
    }
  }
  assert.ok(result.length, "workflow steps list is empty");
  return result.map((step) => {
    const fields = [];
    const first = step.lines[0].match(
      /^      - ([A-Za-z0-9_-]+):(?:\s*(.*))?$/,
    );
    assert.ok(first, "unsupported first workflow step field");
    fields.push({ key: first[1], value: first[2] ?? "", indent: 8 });
    for (const line of step.lines.slice(1)) {
      const field = line.match(/^        ([A-Za-z0-9_-]+):(?:\s*(.*))?$/);
      if (field)
        fields.push({ key: field[1], value: field[2] ?? "", indent: 8 });
    }
    return { lines: step.lines, fields };
  });
}

function workflowStep(source, stepName) {
  const matches = workflowSteps(source).filter((step) => {
    const names = step.fields.filter((field) => field.key === "name");
    assert.ok(
      names.length <= 1,
      `workflow step has ambiguous name: ${stepName}`,
    );
    return names.length === 1 && names[0].value === stepName;
  });
  assert.equal(
    matches.length,
    1,
    `workflow step missing or repeated: ${stepName}`,
  );
  return matches[0];
}

function workflowRunBlock(source, stepName) {
  const step = workflowStep(source, stepName);
  const runs = step.fields.filter((field) => field.key === "run");
  assert.equal(
    runs.length,
    1,
    `workflow run block must be unique: ${stepName}`,
  );
  assert.equal(
    runs[0].value,
    "|",
    `unsupported workflow run block: ${stepName}`,
  );
  const runLine = step.lines.findIndex((line) =>
    /^        run: \|\s*$/.test(line),
  );
  assert.notEqual(runLine, -1, `workflow run block missing: ${stepName}`);
  const body = [];
  for (const line of step.lines.slice(runLine + 1)) {
    if (line && !/^ {10}/.test(line)) break;
    if (line && !line.startsWith("          "))
      assert.fail(
        `workflow run body dedented before its block boundary: ${stepName}`,
      );
    body.push(line ? line.slice(10) : "");
  }
  assert.ok(
    body.some((line) => line.trim()),
    `workflow run body is empty: ${stepName}`,
  );
  return `${body.join("\n").replace(/\n+$/, "")}\n`;
}

function workflowField(step, key) {
  const fields = step.fields.filter((field) => field.key === key);
  assert.equal(fields.length, 1, `workflow field must be unique: ${key}`);
  return fields[0].value;
}

function runnerFunction(source, functionName) {
  const file = ts.createSourceFile(
    "e2e.mjs",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const declarations = file.statements.filter(
    (statement) =>
      ts.isFunctionDeclaration(statement) &&
      statement.name?.text === functionName,
  );
  assert.equal(
    declarations.length,
    1,
    `runner function must be unique: ${functionName}`,
  );
  return source.slice(declarations[0].pos, declarations[0].end);
}

async function exerciseRunnerBrowser({
  source,
  report,
  discovery = true,
  phase = "functional",
  expected,
  outcome = "passed",
  sidecar = null,
  savePublic = false,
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
  const context = createContext({
    diagnostic: localDiagnostic,
    extended: undefined,
    join,
    outputDirectory,
    expected,
    phase,
    process,
    npmRoot: join(root, "frontend"),
    env: {},
    launcherEnvironment: () => ({}),
    x1: false,
    eventFile: null,
    selection: null,
    parent: null,
    execute: mockExecute,
    stage: () => ({}),
    recordProcess: () => {},
    readFile,
    lstat,
    projectDiagnostic,
    observedFailureIds,
    validObservation,
    formatDiagnosticSummary,
    describeError: (error) => error?.message ?? String(error),
    commandError: () => new Error("synthetic child failure"),
    id: "abcdef123456",
  });
  try {
    const browser = new Script(
      `(${runnerFunction(source, "browser")})`,
    ).runInContext(context);
    try {
      return {
        tests: await browser(discovery, phase, expected, {}),
        diagnostic: localDiagnostic,
      };
    } catch (error) {
      if (savePublic) {
        Object.assign(context, {
          failure: error,
          publicDiagnosticName: () => "e2e",
          process: {
            env: {},
            version: process.version,
            platform: process.platform,
            arch: process.arch,
          },
          ownership: { unresolved: () => [] },
          finalCleanupErrors: [],
          standAttempted: false,
          runtimeImage: null,
          webImage: null,
          plan: {},
          writeDiagnostic,
        });
        await new Script(
          `(${runnerFunction(source, "savePublicDiagnostic")})()`,
        ).runInContext(context);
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

function gitBashPath(path) {
  const normalized = path.replaceAll("\\", "/");
  const drive = normalized.match(/^([A-Za-z]):\/(.*)$/);
  return drive ? `/${drive[1].toLowerCase()}/${drive[2]}` : normalized;
}

async function runWorkflowBlock(source, stepName, directory, extra = {}) {
  const bash =
    process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  const {
    prefix = "",
    outputFile = join(directory, "github-output"),
    ...extraEnv
  } = extra;
  const step = workflowStep(source, stepName);
  assert.equal(
    workflowField(step, "shell"),
    "bash",
    `${stepName} must use Bash`,
  );
  const workflowEnv = {};
  const artifactIds = {
    verify: `sha256:b${"a".repeat(63)}`,
    runtime: `sha256:c${"a".repeat(63)}`,
  };
  for (const line of step.lines) {
    const item = line.match(
      /^          ([A-Z][A-Z0-9_]*): \$\{\{ steps\.artifacts\.outputs\.(verify|runtime) \}\}$/,
    );
    if (!item) continue;
    workflowEnv[item[1]] = artifactIds[item[2]];
  }
  const workingDirectories = step.fields.filter(
    (field) => field.key === "working-directory",
  );
  assert.ok(
    workingDirectories.length <= 1,
    `${stepName} has ambiguous working-directory`,
  );
  const workingDirectory = workingDirectories[0]?.value || ".";
  assert.ok(
    !workingDirectory.split(/[\\/]/).includes(".."),
    "workflow working-directory escapes repository",
  );
  const cwd = join(root, workingDirectory);
  assert.ok(
    (await lstat(cwd)).isDirectory(),
    `workflow working-directory missing: ${workingDirectory}`,
  );
  const script = `${prefix}\n${workflowRunBlock(source, stepName)}`;
  return run(
    bash,
    ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script],
    {
      cwd,
      windowsHide: true,
      timeout: 15_000,
      env: {
        ...process.env,
        RUNNER_TEMP: gitBashPath(directory),
        GITHUB_OUTPUT: gitBashPath(outputFile),
        ...workflowEnv,
        ...extraEnv,
      },
    },
  );
}

async function runWorkflowFailure(source, stepName, directory, extra = {}) {
  try {
    await runWorkflowBlock(source, stepName, directory, extra);
    assert.fail(`${stepName} unexpectedly succeeded`);
  } catch (error) {
    if (error.code === "ERR_ASSERTION") throw error;
    return error;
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

test("C1: artifact parser accepts the exact formatter matrix and rejects ambiguity", async (t) => {
  const directory = await tempDir(t);
  for (const target of ["verify", "runtime"]) {
    for (const state of ["built", "available"]) {
      for (const newline of ["\n", "\r\n"]) {
        const path = join(
          directory,
          `${target}-${state}-${newline.length}.log`,
        );
        await writeFile(
          path,
          `prepare output${newline}Artifact ${target} ${digest} (${state})${newline}`,
        );
        assert.equal(await extractPreparedArtifact(path, target), digest);
        const result = await cli(["--extract-artifact", path, target]);
        assert.equal(result.stdout, `${digest}\n`);
        assert.equal(result.stderr, "");
      }
    }
  }
  const invalidRecords = [
    `Artifact verify ${digest} (built)\nArtifact verify ${digest} (built)\n`,
    `Artifact runtime ${digest} (built)\n`,
    `Artifact verify ${"x".repeat(64)} (built)\n`,
    `Artifact verify ${digest} built\n`,
    `Artifact verify ${digest} (built) trailing\n`,
    `Artifact verify ${digest} (built)\n::error file=bad\n`,
    `Artifact verify ${digest} (built)\nArtifact runtime ${digest} (built)\n`,
  ];
  for (const [index, contents] of invalidRecords.entries()) {
    const path = join(directory, `invalid-${index}.log`);
    await writeFile(path, contents);
    await assert.rejects(
      extractPreparedArtifact(path, "verify"),
      undefined,
      `malformed artifact fixture ${index}`,
    );
    await assert.rejects(
      cli(["--extract-artifact", path, "verify"]),
      undefined,
      `malformed artifact CLI fixture ${index}`,
    );
  }
});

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

test("C2/C3: finalizer CLI accepts the workflow stage manifest", async (t) => {
  const directory = await tempDir(t);
  const incoming = join(directory, "public");
  const output = join(directory, "upload");
  const stages = join(directory, "stages");
  await Promise.all([mkdir(incoming), mkdir(stages)]);
  const verify = diagnostic({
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
  await writeFile(join(incoming, "verify.json"), `${JSON.stringify(verify)}\n`);
  await writeFile(
    join(stages, "verify.json"),
    '{"state":"finished","exit":0}\n',
  );
  const result = await cli(["--finalize", incoming, output, stages]);
  assert.equal(result.stderr, "");
  assert.equal(
    await readFile(join(output, "verify.json"), "utf8"),
    `${JSON.stringify(validateDiagnostic(verify))}\n`,
  );
});

test("C2/C3/A6: finalization failure preserves independently valid neighbors", async (t) => {
  const directory = await tempDir(t);
  const incoming = join(directory, "public");
  const output = join(directory, "upload");
  const stages = join(directory, "stages");
  await Promise.all([mkdir(incoming), mkdir(stages)]);
  const valid = diagnostic({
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
  await writeFile(join(incoming, "verify.json"), `${JSON.stringify(valid)}\n`);
  await writeFile(
    join(incoming, "runtime.json"),
    '{"schema":1,"stage":"runtime","unexpected":true}\n',
  );
  await writeFile(
    join(stages, "verify.json"),
    '{"state":"finished","exit":0}\n',
  );
  await writeFile(
    join(stages, "runtime.json"),
    '{"state":"finished","exit":1}\n',
  );
  await assert.rejects(
    finalizePublicDiagnostics(incoming, output, false, stages),
  );
  const validNeighborPath = join(output, "verify.json");
  await assert.doesNotReject(lstat(validNeighborPath));
  assert.deepEqual(
    JSON.parse(await readFile(validNeighborPath, "utf8")),
    valid,
  );
  await assert.rejects(lstat(join(output, "runtime.json")), { code: "ENOENT" });
});

test("C3: unstarted stages may be absent; unexpected stage files are rejected", async (t) => {
  const directory = await tempDir(t);
  const incoming = join(directory, "public");
  const output = join(directory, "upload");
  const stages = join(directory, "stages");
  await Promise.all([mkdir(incoming), mkdir(stages)]);
  const valid = diagnostic({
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
  await writeFile(join(incoming, "verify.json"), `${JSON.stringify(valid)}\n`);
  await writeFile(
    join(stages, "verify.json"),
    '{"state":"finished","exit":0}\n',
  );
  assert.equal(
    await finalizePublicDiagnostics(incoming, output, false, stages),
    1,
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(output, "verify.json"), "utf8")),
    valid,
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

test("C2/C3/C4: workflow step parser respects job and step boundaries", () => {
  const first = [
    "jobs:",
    "  linux-integration:",
    "    steps:",
    "      - working-directory: frontend",
    "        name: Playwright over isolated HTTPS",
    "        shell: bash",
    "        run: |",
    "          printf 'line one\\n'",
    "          if true; then",
    "            printf 'nested\\n'",
    "          fi",
    "        env:",
    "          VALUE: synthetic",
    "      - run: |",
    "          printf 'neighbor\\n'",
    "      - name: Upload diagnostics",
    "        with:",
    "          name: Nested decoy",
    "          path: |",
    "            one.json",
    "      - name: Next job step",
    "        run: |",
    "          printf 'after upload\\n'",
    "        uses: actions/example@v1",
    "  frontend:",
    "    steps:",
    "      - name: Playwright over isolated HTTPS",
    "        run: |",
    "          printf 'wrong job\\n'",
  ].join("\r\n");
  assert.equal(
    workflowRunBlock(first, "Playwright over isolated HTTPS"),
    "printf 'line one\\n'\nif true; then\n  printf 'nested\\n'\nfi\n",
  );
  const upload = workflowStep(first, "Upload diagnostics");
  assert.equal(workflowField(upload, "name"), "Upload diagnostics");
  assert.throws(
    () => workflowRunBlock(first, "Upload diagnostics"),
    /run block must be unique/,
  );
  assert.throws(
    () =>
      workflowStep(
        first.replace(
          "        name: Playwright over isolated HTTPS",
          "        name: Playwright over isolated HTTPS\r\n      - name: Playwright over isolated HTTPS\r\n        run: |\r\n          printf 'duplicate\\n'",
        ),
        "Playwright over isolated HTTPS",
      ),
    /missing or repeated/,
  );
  assert.throws(
    () =>
      workflowStep(
        first.replace(
          "        name: Playwright over isolated HTTPS",
          "        with:\r\n          name: Playwright over isolated HTTPS",
        ),
        "Playwright over isolated HTTPS",
      ),
    /missing or repeated/,
  );
  assert.throws(
    () =>
      workflowRunBlock(
        first.replace(
          "        run: |\r\n          printf 'line one\\n'",
          "        run: |\r\n          printf 'line one\\n'\r\n        run: |\r\n          printf 'second body\\n'",
        ),
        "Playwright over isolated HTTPS",
      ),
    /must be unique/,
  );
  assert.throws(
    () =>
      workflowRunBlock(
        first.replace(
          "        run: |\r\n          printf 'line one\\n'",
          "        run: |\r\n        env:",
        ),
        "Playwright over isolated HTTPS",
      ),
    /run body is empty/,
  );
  const firstKeyName = first.replace(
    "      - working-directory: frontend\r\n        name: Playwright over isolated HTTPS",
    "      - name: Playwright over isolated HTTPS\r\n        working-directory: frontend",
  );
  assert.equal(
    workflowField(
      workflowStep(firstKeyName, "Playwright over isolated HTTPS"),
      "working-directory",
    ),
    "frontend",
  );
});

test("C2/C3/C4: workflow runner applies Actions errexit and pipefail semantics", async (t) => {
  const workflow = [
    "jobs:",
    "  linux-integration:",
    "    steps:",
    "      - name: Shell semantics",
    "        shell: bash",
    "        run: |",
    "          false | true",
    "          printf 'pipefail disabled\\n'",
  ].join("\n");
  const directory = await tempDir(t, "holotes-workflow-shell-");
  const failure = await runWorkflowFailure(
    workflow,
    "Shell semantics",
    directory,
  );
  assert.equal(failure.code, 1);
  assert.doesNotMatch(failure.stdout, /pipefail disabled/);
});

test("C2/C3: Linux CI preparation loads the real runner for verify and runtime", async (t) => {
  if (process.platform !== "linux") {
    t.skip("Linux image preparation requires Linux preflight");
    return;
  }
  const workflow = await readFile(workflowPath, "utf8");
  const steps = workflowSteps(workflow);
  const installs = steps.filter((step) =>
    step.fields.some(({ key, value }) => key === "run" && value === "npm ci"),
  );
  assert.equal(installs.length, 1);
  assert.equal(workflowField(installs[0], "working-directory"), "frontend");
  const prepare = steps.findIndex((step) =>
    step.fields.some(
      ({ key, value }) =>
        key === "name" &&
        value === "Prepare verified Linux test and runtime images",
    ),
  );
  assert.notEqual(prepare, -1);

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
  if (steps.indexOf(installs[0]) < prepare) {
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

test("C2/C3/C4: real workflow wrappers preserve stage and publication contracts", async (t) => {
  if (process.platform === "win32") {
    t.skip(
      "Linux workflow wrappers require a Linux environment for mode-700 assertions",
    );
    return;
  }
  const workflow = await readFile(workflowPath, "utf8");
  const directory = await tempDir(t, "holotes-workflow-");
  const privateChannel = await runWorkflowBlock(
    workflow,
    "Create private diagnostics channel",
    directory,
  );
  assert.equal(privateChannel.stderr, "");
  for (const name of ["holotes-public", "holotes-stages"]) {
    const info = await lstat(join(directory, name));
    assert.ok(info.isDirectory());
    assert.equal(info.mode & 0o777, 0o700, `${name} must be private`);
  }

  const verifyDigest = `sha256:b${"a".repeat(63)}`;
  const runtimeDigest = `sha256:c${"a".repeat(63)}`;
  const prepareOutput = join(directory, "prepare-output");
  const prepareResult = await runWorkflowBlock(
    workflow,
    "Prepare verified Linux test and runtime images",
    directory,
    {
      outputFile: prepareOutput,
      EXPECTED_ROOT: gitBashPath(resolve(root)),
      prefix: `node() {
        [[ "$PWD" == "$EXPECTED_ROOT" ]] || return 91
        if [[ "$1" == frontend/scripts/e2e.mjs ]]; then
          [[ "$#" -eq 2 && "$2" == --prepare=* ]] || return 92
          target="\${2#--prepare=}"
          case "$target" in
            verify) printf 'Artifact verify ${verifyDigest} (built)\\n' ;;
            runtime) printf 'Artifact runtime ${runtimeDigest} (built)\\n' ;;
            *) return 93 ;;
          esac
          return 0
        fi
        [[ "$1" == frontend/scripts/e2e-diagnostics.mjs && "$2" == --extract-artifact && "$#" -eq 4 ]] || return 94
        command node "$@"
      }`,
    },
  );
  assert.equal(prepareResult.stderr, "");
  assert.equal(
    await readFile(prepareOutput, "utf8"),
    `verify=${verifyDigest}\nruntime=${runtimeDigest}\n`,
  );
  for (const target of ["verify", "runtime"])
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(directory, "holotes-stages", `${target}.json`),
          "utf8",
        ),
      ),
      { state: "finished", exit: 0 },
    );
  assert.doesNotMatch(
    (await readdir(directory)).join("\n"),
    /holotes-prepare\./,
  );

  const badOutput = join(directory, "prepare-bad-output");
  const badPrepare = await runWorkflowFailure(
    workflow,
    "Prepare verified Linux test and runtime images",
    directory,
    {
      outputFile: badOutput,
      EXPECTED_ROOT: gitBashPath(resolve(root)),
      prefix: `node() {
        [[ "$PWD" == "$EXPECTED_ROOT" ]] || return 91
        if [[ "$1" == frontend/scripts/e2e.mjs ]]; then
          [[ "$#" -eq 2 && "$2" == --prepare=verify ]] || return 92
          printf 'Artifact verify ${verifyDigest} (built) trailing\\n'
          return 0
        fi
        [[ "$1" == frontend/scripts/e2e-diagnostics.mjs && "$2" == --extract-artifact && "$#" -eq 4 ]] || return 94
        command node "$@"
      }`,
    },
  );
  assert.equal(badPrepare.code, 1);
  assert.doesNotMatch(badPrepare.stdout, /Artifact verify/);
  assert.doesNotMatch(badPrepare.stderr, /Artifact verify/);
  assert.match(badPrepare.stderr, /verify artifact record rejected/);
  await assert.rejects(readFile(badOutput), { code: "ENOENT" });
  assert.doesNotMatch(
    (await readdir(directory)).join("\n"),
    /holotes-prepare\./,
  );

  const failedChild = `
    pwsh() {
      [[ "$PWD" == "$EXPECTED_ROOT" ]] || return 91
      [[ "$#" -eq 10 && "$1" == -NoLogo && "$2" == -NoProfile && "$3" == -File && "$4" == ./backend/infra/test-compose.ps1 && "$5" == -Context && "$6" == default && "$7" == -VerifyImage && "$8" == "$HOLOTES_CI_VERIFY_ID" && "$9" == -BackendImage && "\${10}" == "$HOLOTES_CI_RUNTIME_ID" ]] || return 92
      printf 'PRIVATE_CANARY_4b9 stdout\\n'
      printf 'PRIVATE_CANARY_4b9 stderr\\n' >&2
      return 101
    }
    npm() {
      [[ "$PWD" == "$EXPECTED_FRONTEND" ]] || return 93
      [[ "$#" -eq 2 && "$1" == run && "$2" == test:compose && "$HOLOTES_E2E_BACKEND_IMAGE" == "$EXPECTED_RUNTIME" ]] || return 94
      printf 'PRIVATE_CANARY_4b9 stdout\\n'
      printf 'PRIVATE_CANARY_4b9 stderr\\n' >&2
      return 101
    }
  `;
  for (const [step, stageName] of [
    ["PostgreSQL and Compose tests", "compose"],
    ["Playwright over isolated HTTPS", "e2e"],
  ]) {
    const failure = await runWorkflowFailure(workflow, step, directory, {
      EXPECTED_ROOT: gitBashPath(resolve(root)),
      EXPECTED_FRONTEND: gitBashPath(resolve(join(root, "frontend"))),
      EXPECTED_RUNTIME: runtimeDigest,
      prefix: failedChild,
    });
    assert.equal(failure.code, 101);
    assert.doesNotMatch(failure.stdout, /PRIVATE_CANARY_4b9/);
    assert.doesNotMatch(failure.stderr, /PRIVATE_CANARY_4b9/);
    assert.match(failure.stderr, /failed exit=101/);
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(directory, "holotes-stages", `${stageName}.json`),
          "utf8",
        ),
      ),
      { state: "finished", exit: 101 },
    );
    assert.doesNotMatch(
      (await readdir(directory)).join("\n"),
      /holotes-(?:compose|e2e)\./,
    );
  }

  const prepare = workflowRunBlock(
    workflow,
    "Prepare verified Linux test and runtime images",
  );
  assert.match(prepare, /printf '\{\"state\":\"started\"\}/);
  assert.match(prepare, /child_code=\$\?/);
  assert.match(
    prepare,
    /node frontend\/scripts\/e2e\.mjs --prepare="\$target"/,
  );
  assert.match(
    prepare,
    /node frontend\/scripts\/e2e-diagnostics\.mjs --extract-artifact "\$private" "\$target"/,
  );
  assert.match(
    prepare,
    /printf '%s=%s\\n' "\$target" "\$image" >> "\$GITHUB_OUTPUT"/,
  );
  assert.match(prepare, /rm -f -- "\$private"/);
  assert.match(prepare, /exit "\$extract_code"/);

  const compose = workflowRunBlock(workflow, "PostgreSQL and Compose tests");
  assert.match(compose, /child_code=\$\?/);
  assert.match(compose, /rm -f -- "\$private"/);
  assert.match(compose, /finished.*exit/);
  assert.match(compose, /exit "\$child_code"/);

  const e2e = workflowRunBlock(workflow, "Playwright over isolated HTTPS");
  assert.match(e2e, /npm run test:compose/);
  assert.match(e2e, /exit "\$child_code"/);
  const finalize = workflowRunBlock(
    workflow,
    "Validate and prepare safe diagnostics",
  );
  assert.match(finalize, /--finalize/);
  const finalizeStep = workflowStep(
    workflow,
    "Validate and prepare safe diagnostics",
  );
  assert.equal(workflowField(finalizeStep, "id"), "diagnostics");
  assert.equal(workflowField(finalizeStep, "if"), "always()");

  const failedFinalizeDir = await tempDir(t, "holotes-finalize-fail-");
  const failedPublic = join(failedFinalizeDir, "holotes-public");
  const failedStages = join(failedFinalizeDir, "holotes-stages");
  await Promise.all([mkdir(failedPublic), mkdir(failedStages)]);
  for (const [stageName, exit] of [
    ["verify", 0],
    ["runtime", 0],
    ["compose", 101],
    ["e2e", 101],
  ])
    await writeFile(
      join(failedStages, `${stageName}.json`),
      JSON.stringify({ state: "finished", exit }),
    );
  const failedOutput = join(failedFinalizeDir, "finalize-failed-output");
  const finalizeFailure = await runWorkflowFailure(
    workflow,
    "Validate and prepare safe diagnostics",
    failedFinalizeDir,
    { outputFile: failedOutput },
  );
  assert.equal(finalizeFailure.code, 1);
  assert.match(
    finalizeFailure.stderr,
    /diagnostics-finalization-failed exit=1/,
  );
  assert.doesNotMatch(
    finalizeFailure.stdout + finalizeFailure.stderr,
    /ready=true/,
  );
  await assert.rejects(readFile(failedOutput), { code: "ENOENT" });

  const successDir = await tempDir(t, "holotes-finalize-pass-");
  const publicDir = join(successDir, "holotes-public");
  const stagesDir = join(successDir, "holotes-stages");
  await Promise.all([mkdir(publicDir), mkdir(stagesDir)]);
  const validReports = new Map();
  for (const [stageName, status, exit, phase] of [
    ["verify", "passed", 0, "prepare"],
    ["runtime", "passed", 0, "prepare"],
    ["compose", "passed", 0, "foundation"],
    ["e2e", "failed", 101, "preflight"],
  ]) {
    const value = diagnostic({
      stage: stageName,
      status,
      phase,
      primary: status === "passed" ? null : primary(),
      process: {
        outcome: status === "passed" ? "passed" : "failed",
        code: exit,
        signal: null,
        durationMs: 1,
        closed: true,
        firstFailure: null,
        interruption: null,
      },
    });
    validReports.set(
      stageName,
      await writeDiagnostic(join(publicDir, `${stageName}.json`), value),
    );
    await writeFile(
      join(stagesDir, `${stageName}.json`),
      JSON.stringify({ state: "finished", exit }),
    );
  }
  const successOutput = join(successDir, "finalize-success-output");
  const finalizeSuccess = await runWorkflowBlock(
    workflow,
    "Validate and prepare safe diagnostics",
    successDir,
    { outputFile: successOutput },
  );
  assert.equal(finalizeSuccess.stdout, "");
  assert.equal(
    finalizeSuccess.stderr,
    `${formatDiagnosticSummary(validReports.get("e2e"))}\n`,
  );
  assert.equal(await readFile(successOutput, "utf8"), "ready=true\n");
  assert.deepEqual((await readdir(join(successDir, "holotes-upload"))).sort(), [
    "compose.json",
    "e2e.json",
    "runtime.json",
    "verify.json",
  ]);
  for (const [stageName, expected] of validReports)
    assert.deepEqual(
      JSON.parse(
        await readFile(
          join(successDir, "holotes-upload", `${stageName}.json`),
          "utf8",
        ),
      ),
      expected,
    );

  const uploadStep = workflowStep(
    workflow,
    "Upload sanitized Linux integration diagnostics",
  );
  assert.equal(
    workflowField(uploadStep, "if"),
    "failure() && steps.diagnostics.outputs.ready == 'true'",
  );
  assert.equal(workflowField(uploadStep, "uses"), "actions/upload-artifact@v7");
  const pathStart = uploadStep.lines.findIndex((line) =>
    /^          path: \|\s*$/.test(line),
  );
  assert.notEqual(pathStart, -1, "upload path list missing");
  const paths = [];
  for (const line of uploadStep.lines.slice(pathStart + 1)) {
    if (!line) continue;
    if (!/^            /.test(line)) break;
    paths.push(line.slice(12));
  }
  assert.deepEqual(paths, [
    "${{ runner.temp }}/holotes-upload/verify.json",
    "${{ runner.temp }}/holotes-upload/runtime.json",
    "${{ runner.temp }}/holotes-upload/compose.json",
    "${{ runner.temp }}/holotes-upload/e2e.json",
  ]);
  assert.doesNotMatch(paths.join("\n"), /\*|holotes-public|holotes-stages/);
});

test("F1: frontend CI keeps the new diagnostic contract suite in the frontend job", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  const frontend = workflow.slice(
    workflow.indexOf("  frontend:"),
    workflow.indexOf("  linux-integration:"),
  );
  assert.match(
    frontend,
    /npm ci[\s\S]*node --test scripts\/e2e-diagnostics\.test\.mjs/,
  );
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
  reporter.onBegin({}, { allTests: () => [testCase] });
  const observation = {
    schema: 1,
    events: [
      { n: 1, t: "response", p: "main", s: "browser", r: "login", status: 200 },
    ],
    dropped: false,
    incomplete: false,
  };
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
  assert.deepEqual(report.failureEvents[0].observation, observation);
  const source = await readFile(
    join(root, "frontend", "scripts", "e2e.mjs"),
    "utf8",
  );
  const delivered = await exerciseRunnerBrowser({
    source,
    report,
    discovery: false,
    phase: "auth-prep",
    expected: ["auth-prep"],
    outcome: "failed",
  });
  assert.equal(
    JSON.stringify(delivered.diagnostic.playwright.primary.observation),
    JSON.stringify(observation),
  );
  assert.equal(delivered.diagnostic.playwright.process.code, 101);
  assert.equal(delivered.diagnostic.playwright.primary.id, "auth-prep");
  assert.equal(delivered.diagnostic.playwright.primary.sequence, 1);
  assert.equal(report.failureEvents[0].sequence, 1);

  const passingAttempt = structuredClone(report);
  passingAttempt.tests[0].attempts[0].status = "passed";
  const rejectedContext = await exerciseRunnerBrowser({
    source,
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
  secondFunctional.attempts[0].failure.observation.events[0].n = 2;
  functional.tests.push(secondFunctional);
  functional.failureEvents = ["jobs-late-202", "banking-statement"].map(
    (failureId, sequence) => ({
      ...report.failureEvents[0],
      id: failureId,
      retry: 0,
      sequence: sequence + 1,
      observation: {
        ...observation,
        events: [{ ...observation.events[0], n: sequence + 1 }],
      },
    }),
  );
  const twoFailures = await exerciseRunnerBrowser({
    source,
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
    status: "failed",
    sequence: 1,
    failure: {
      id: "auth-prep",
      sequence: 1,
      kind: "assertion",
      retry: 0,
      status: "failed",
      matcher: "toBeVisible",
      observation,
    },
  };
  const fallback = await exerciseRunnerBrowser({
    source,
    report: fallbackReport,
    discovery: false,
    phase: "auth-prep",
    expected: ["auth-prep"],
    outcome: "failed",
    sidecar: `${JSON.stringify(fallbackEvent)}\n`,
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
  malformed.failureEvents[0].observation.events[0].secret = secret;
  const rejected = await exerciseRunnerBrowser({
    source,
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
  const reporter = new AcceptanceReporter();
  reporter.onBegin({}, { allTests: () => [testCase] });
  const firstError = {
    message: "expect(x).toBe(1)",
    location: { file: sourceFile, line: 10, column: 3 },
  };
  reporter.onTestBegin(testCase, { retry: 0 });
  reporter.onTestEnd(testCase, {
    status: "failed",
    workerIndex: 0,
    retry: 0,
    duration: 3,
    errors: [firstError],
    steps: [
      { category: "expect", error: firstError, location: firstError.location },
    ],
  });
  reporter.onTestBegin(testCase, { retry: 1 });
  reporter.onTestEnd(testCase, {
    status: "passed",
    workerIndex: 0,
    retry: 1,
    duration: 4,
    errors: [],
    steps: [],
  });
  reporter.onError({
    message: "global worker failure",
    location: { file: sourceFile, line: 55, column: 2 },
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
  assert.deepEqual(
    report.failureEvents.map((event) => [event.id, event.sequence]),
    [
      [id, 1],
      [null, 2],
    ],
  );
  assert.equal(
    report.failureEvents[0].sequence,
    report.tests[0].attempts[0].failure.sequence,
  );
  assert.equal(report.globalErrors[0].id, null);
  const events = (await readFile(eventPath, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.deepEqual(
    events.map((event) => event.event),
    ["start", "end", "start", "end", "global"],
  );
  assert.deepEqual(
    events.slice(0, 4).map((event) => event.retry),
    [0, 0, 1, 1],
  );
  assert.equal(events[1].failure.id, id);
  assert.equal(events[1].sequence, 1);
  assert.equal(events[1].failure.sequence, 1);
  assert.deepEqual(events[3], {
    event: "end",
    id,
    phase: "functional",
    retry: 1,
    status: "passed",
    executed: true,
    durationMs: 4,
    failure: null,
    sequence: null,
  });
  assert.equal(events.at(-1).failure.id, null);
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
  assert.deepEqual(discovery.failureEvents, []);
  assert.equal(discovery.lastStarted, null);
  const source = await readFile(
    join(root, "frontend", "scripts", "e2e.mjs"),
    "utf8",
  );

  const all = await exerciseRunnerBrowser({ source, report: discovery });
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
    source,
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
    source,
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
  const executed = await exerciseRunnerBrowser({
    source,
    report: executedReport,
    discovery: false,
    expected: [id, secondId],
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
    const result = await exerciseRunnerBrowser({ source, report });
    assert.match(result.error.message, /report invalid-schema/);
    assert.equal(result.diagnostic.playwright.primary.kind, "report");
    assert.equal(result.diagnostic.playwright.evidenceCode, "report-invalid");
  }

  const mismatch = await exerciseRunnerBrowser({
    source,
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
  failedEventReport.tests[0].attempts = [
    {
      status: "failed",
      executed: true,
      retry: 0,
      durationMs: 1,
      failure: { kind: "assertion" },
    },
  ];
  const observation = {
    schema: 1,
    events: [
      { n: 1, t: "response", p: "main", s: "browser", r: "login", status: 200 },
    ],
    dropped: false,
    incomplete: false,
  };
  failedEventReport.failureEvents = [
    {
      id: "auth-prep",
      kind: "assertion",
      status: "failed",
      retry: 0,
      observation,
    },
  ];
  const eventPriority = await exerciseRunnerBrowser({
    source,
    report: failedEventReport,
    expected: ["auth-prep", secondId],
  });
  assert.equal(eventPriority.diagnostic.playwright.primary.kind, "assertion");
  assert.equal(
    JSON.stringify(eventPriority.diagnostic.playwright.primary.observation),
    JSON.stringify(observation),
  );

  const badObservationReport = structuredClone(failedEventReport);
  badObservationReport.failureEvents[0].observation = {
    ...observation,
    events: [{ ...observation.events[0], secret: "CANARY_SECRET_ci9" }],
  };
  const badObservation = await exerciseRunnerBrowser({
    source,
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
    source,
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
    source,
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
$script:ciReport=$null; $script:ciWriteFailed=$false; $script:ciHealth=$null; $script:ciExpectedStatus=$null; $script:ciActualStatus=$null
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
    HOLOTES_FUNCTIONS: "New-CiPrimary,Write-CiDiagnostic",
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

test("B4/B5: actual PostgreSQL projection emits only the exact verified success lines", async () => {
  const cargo =
    "running 1 test\ntest postgres_foundation ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s\nprivate-canary-should-not-be-forwarded\n";
  const script = `${loadRunnerFunctions()}
Set-StrictMode -Version Latest; $ErrorActionPreference='Stop'
$DbContainer='db-id'; $script:db='db-id'; $TimeZoneCase=$null; $VerifyImage='${digest}'; $scratch=$env:HOLOTES_SCRATCH
$owned=[Collections.Generic.List[object]]::new(); $script:ciPrimary=$null; $script:ciPrimaryProcess=$null; $script:ciReport=$null; $script:ciPhase='foundation'
function Set-CiPhase([string]$Phase) { $script:ciPhase=$Phase }
function Admin-Sql { return '' }; function Db-Sql { return '' }; function Compose { return '' }; function Start-Database {}
function Assert-PinnedEngine {}
function Engine {}
function Invoke-Probe([string[]]$Arguments,[int]$Ms,[string]$FailureName) {
    if ($FailureName -eq 'paired_session_isolation') {
        Assert ($Arguments -contains 'HOLOTES_TEST_DB_PORT=5433' -and $Arguments -contains 'HOLOTES_TEST_PEER_PORT=5434') 'Missing paired clusters'
    }
    return $env:HOLOTES_CARGO_OUTPUT.Replace('postgres_foundation',$FailureName)
}
Test-RustPostgres 'db-id'
`;
  const { stdout } = await runPowerShell(script, {
    HOLOTES_RUNNER: powershellRunner,
    HOLOTES_FUNCTIONS: "Assert,Test-RustPostgres",
    HOLOTES_SCRATCH: tmpdir(),
    HOLOTES_CARGO_OUTPUT: cargo,
  });
  assert.equal(
    stdout.replaceAll("\r\n", "\n").split("\n").filter(Boolean).join("\n") +
      "\n",
    ["postgres_foundation", "paired_session_isolation"]
      .map(
        (name) =>
          `test ${name} ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s\n`,
      )
      .join(""),
  );
  assert.doesNotMatch(stdout, /private-canary/);
});

const runnerSource = () =>
  readFile(new URL("./e2e.mjs", import.meta.url), "utf8");

test("Runner evidence D1: successful stop command cannot hide an abnormal exit", async () => {
  const id = "a".repeat(64);
  const diagnostic = {};
  let running = true;
  const stop = runInNewContext(
    `(${runnerFunction(await runnerSource(), "stopScenarioServer")})`,
    {
      diagnostic,
      id,
      docker: {},
      engine: {},
      options: {},
      performance,
      assertEngine: () => {},
      stage: () => ({ deadline: performance.now() + 10000 }),
      measured: (_owner, _phase, _budget, action) => action(),
      beginPhase: () => () => {},
      boundedCompose: () => {
        running = false;
      },
      engineCommand: (_budget, [cmd]) => {
        if (cmd === "ps") return id;
        assert.equal(cmd, "inspect");
        return id + (running ? " running 0 42" : " exited 137 0");
      },
    },
  );
  await stop({ deadline: performance.now() + 20000 }, id);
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
    source: await runnerSource(),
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

test("Runner evidence D2: import requires a matching, intact attempt", async (t) => {
  const id = "case-one";
  const options = {
    source: await runnerSource(),
    discovery: false,
    phase: "import",
    expected: [id],
    sidecar: JSON.stringify({ event: "start", id, retry: 0 }) + "\n",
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
    failureEvents: [],
    lastStarted: id,
    collectionFailed: false,
    sidecarTruncated: false,
  };
  const valid = await exerciseRunnerBrowser({ ...options, report });
  assert.ifError(valid.error);
  assert.equal(valid.diagnostic.results[id].status, "passed");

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
  const source = await runnerSource();
  for (const phase of ["functional", "import", "rules", "clear"]) {
    await t.test(phase, async () => {
      const { diagnostic, error, saved } = await exerciseRunnerBrowser({
        source,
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
  const signal = { aborted: false };
  const budget = { signal, deadline: pendingBudgetMs };
  const owner = {};
  const wait = runInNewContext(
    `(${runnerFunction(await runnerSource(), "waitReady")})`,
    {
      diagnostic,
      process: { platform },
      origin: "https://localhost",
      webContainer: "web",
      dbContainer: "db",
      engine: { id: "engine" },
      docker: {},
      options: {},
      dockerArgs: (a) => a,
      stage: () => ({}),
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
      serverNetworkReadiness: (_container, _networks, parent) => {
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
      delay: async (ms) => {
        events.push(ms);
        elapsed += ms;
        signal.aborted ||= cancelOnDelay || elapsed >= budget.deadline;
      },
      trustedHealth: (url, ca, inheritedSignal) => {
        events.push("https");
        assert.equal(url, "https://localhost/health/ready");
        assert.equal(ca, "ca");
        assert.equal(inheritedSignal, signal);
        const response = responses[Math.min(calls++, responses.length - 1)];
        if (cancel) signal.aborted = true;
        if (response instanceof Error) throw response;
        status = response.status ?? 200;
        return { ...ready, ...response };
      },
      execute: () => {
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
    },
  );
  return {
    run: () => wait("clone", "image", budget, owner),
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

test("Runner evidence R3: optional account setup shares the deadline and retains independent cleanup", async () => {
  const source = await readFile(join(root, "frontend/e2e/scenario.ts"), "utf8");
  const phases = source.slice(
    source.indexOf("async function fixturePhase"),
    source.indexOf("export const test"),
  );
  const fixtures = source.slice(
    source.indexOf("  scenarioOwner: ["),
    source.lastIndexOf("});"),
  );
  const { outputText } = ts.transpileModule(`${phases}\n({${fixtures}})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  for (const accounts of [false, true]) {
    let now = 0;
    const events = [],
      cleanup = [];
    const containers = { server: sha, web: "b".repeat(64), db: "c".repeat(64) };
    const { scenarioOwner, scenario } = runInNewContext(outputText, {
      activeHandle: undefined,
      randomUUID: () => "generation",
      performance: { now: () => now },
      process: { env: { HOLOTES_E2E_CONTROL: "synthetic" } },
      console: { info: (_, json) => events.push(JSON.parse(json)) },
      control: (op, generation, deadline) => {
        if (op === "begin") return { epoch: 1 };
        if (op === "close") return cleanup.push(deadline - now);
        assert.equal(op, "open");
        now = 56000;
        return {
          containers,
          handle: {
            ...containers,
            generation,
            epoch: 2,
            role: "holotes_e2e_observer",
            database: "holotes_e2e_abcdef123456",
            image: digest,
          },
        };
      },
    });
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
    assert.deepEqual(cleanup, accounts ? ["context", 55000] : [55000]);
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
