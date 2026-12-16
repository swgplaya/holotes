// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import AcceptanceReporter from "./e2e-reporter.mjs";
import {
  extractPreparedArtifact,
  finalizePublicDiagnostics,
  formatDiagnosticSummary,
  projectDiagnostic,
  projectFailure,
  readSourceSetId,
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

function workflowRunBlock(source, stepName) {
  const marker = `- name: ${stepName}`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `workflow step missing: ${stepName}`);
  const runStart = source.indexOf("        run: |\n", start);
  assert.notEqual(runStart, -1, `workflow run block missing: ${stepName}`);
  const bodyStart = runStart + "        run: |\n".length;
  const next = source.indexOf("      - ", bodyStart);
  const body = source.slice(bodyStart, next === -1 ? source.length : next);
  return body
    .split(/\r?\n/)
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n")
    .replace(/\n+$/, "\n");
}

function gitBashPath(path) {
  const normalized = path.replaceAll("\\", "/");
  const drive = normalized.match(/^([A-Za-z]):\/(.*)$/);
  return drive ? `/${drive[1].toLowerCase()}/${drive[2]}` : normalized;
}

async function runWorkflowBlock(source, stepName, directory, extra = {}) {
  const bash =
    process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  const { prefix = "", ...extraEnv } = extra;
  const script = `${prefix}\n${workflowRunBlock(source, stepName)}`;
  return run(bash, ["--noprofile", "--norc", "-c", script], {
    cwd: root,
    windowsHide: true,
    timeout: 15_000,
    env: {
      ...process.env,
      RUNNER_TEMP: gitBashPath(directory),
      GITHUB_OUTPUT: gitBashPath(join(directory, "github-output")),
      ...extraEnv,
    },
  });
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

test("C2/C3/C4: real workflow wrappers preserve stage and publication contracts", async (t) => {
  if (process.platform === "win32") {
    t.skip(
      "Git Bash on Windows cannot enforce the Linux runner's mode-700 contract",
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
  assert.ok((await lstat(join(directory, "holotes-public"))).isDirectory());
  assert.ok((await lstat(join(directory, "holotes-stages"))).isDirectory());

  const digestOutput = `sha256:${"a".repeat(64)}`;
  const prepareResult = await runWorkflowBlock(
    workflow,
    "Prepare verified Linux test and runtime images",
    directory,
    {
      prefix: `node() { if [[ "$1" == frontend/scripts/e2e.mjs ]]; then target="\${2#--prepare=}"; printf 'Artifact %s ${digestOutput} (built)\\n' "$target"; elif [[ "$2" == --extract-artifact ]]; then printf '%s\\n' '${digestOutput}'; else command node "$@"; fi; }`,
    },
  );
  assert.equal(prepareResult.stderr, "");
  assert.equal(
    await readFile(join(directory, "github-output"), "utf8"),
    `verify=${digestOutput}\nruntime=${digestOutput}\n`,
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

  const failedChild = `pwsh() { printf 'private child diagnostic' >&2; return 101; }; npm() { printf 'private child diagnostic' >&2; return 101; }`;
  for (const [step, stageName] of [
    ["PostgreSQL and Compose tests", "compose"],
    ["Playwright over isolated HTTPS", "e2e"],
  ]) {
    const failure = await runWorkflowFailure(workflow, step, directory, {
      prefix: failedChild,
    });
    assert.equal(failure.code, 101);
    assert.doesNotMatch(failure.stderr, /private child diagnostic/);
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
  }

  const prepare = workflowRunBlock(
    workflow,
    "Prepare verified Linux test and runtime images",
  );
  assert.match(prepare, /printf '\{\"state\":\"started\"\}/);
  assert.match(prepare, /child_code=\$\?/);
  assert.match(prepare, /Artifact/);
  assert.match(prepare, /GITHUB_OUTPUT/);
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
  await runWorkflowBlock(
    workflow,
    "Validate and prepare safe diagnostics",
    directory,
  );
  assert.match(finalize, /--finalize/);
  const upload = workflow.slice(
    workflow.indexOf("- name: Upload sanitized Linux integration diagnostics"),
  );
  assert.match(
    upload,
    /if: failure\(\) && steps\.diagnostics\.outputs\.ready == 'true'/,
  );
  for (const stageName of ["verify", "runtime", "compose", "e2e"])
    assert.match(upload, new RegExp(`holotes-upload/${stageName}\\.json`));
  assert.doesNotMatch(upload, /holotes-public|holotes-stages/);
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
  assert.equal(report.failureEvents[0].id, id);
  assert.equal(report.globalErrors[0].id, null);
  const events = (await readFile(eventPath, "utf8"))
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.deepEqual(
    events.map((event) => event.event),
    ["start", "end", "start", "global"],
  );
  assert.equal(events[1].failure.id, id);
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

test("A3: discovery has no attempts and duplicate or malformed report IDs cannot be projected as pass", async (t) => {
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
  const a = { tags: [`@case-${id}`, "@phase-functional"] };
  reporter.onBegin({}, { allTests: () => [a] });
  reporter.onEnd({ status: "passed" });
  const discovery = JSON.parse(await readFile(reportPath, "utf8"));
  assert.deepEqual(discovery.tests[0].attempts, []);
  assert.deepEqual(discovery.failureEvents, []);
  assert.equal(discovery.lastStarted, null);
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
function Invoke-Probe { return $env:HOLOTES_CARGO_OUTPUT }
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
    "test postgres_foundation ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 11 filtered out; finished in 0.12s\n",
  );
  assert.doesNotMatch(stdout, /private-canary/);
});
