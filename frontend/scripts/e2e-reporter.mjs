// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import {
  appendFileSync,
  closeSync,
  openSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { execute, launcherEnvironment, stage } from "./e2e-process.mjs";
import {
  formatDiagnosticSummary,
  maxEvents,
  projectDiagnostic,
  observedFailureIds,
  observedSteps,
  projectFailure,
  validObservation,
  validPrimary,
} from "./e2e-diagnostics.mjs";

const maxJournalBytes = 1024 * 1024;
const truncatedLine = '{"event":"truncated"}\n';
const failedStatuses = ["failed", "timedOut", "interrupted"];

/** @import {TestCase,TestResult,TestStep,FullConfig,Suite,FullResult} from "@playwright/test/reporter" */
export default class AcceptanceReporter {
  /** @type {Array<{id:string|null,phase:string|null,test:TestCase}>} */
  tests = [];
  globalErrors = [];
  failureSequence = 0;
  lastStarted = null;
  sidecar = null;
  sidecarFd = null;
  /** @param {TestCase} test @param {TestResult|undefined} result @param {object} event */
  record(test, result, event) {
    const path = process.env.HOLOTES_E2E_X1_EVENTS;
    if (!path) return;
    const scenario = this.tests.find((entry) => entry.test === test)?.id;
    if (!scenario || !result) {
      this.collectionFailed = true;
      return;
    }
    try {
      appendFileSync(
        path,
        JSON.stringify({ scenario, retry: result.retry, ...event }) + "\n",
        { mode: 0o600 },
      );
    } catch {
      this.collectionFailed = true;
    }
  }

  /** @param {string|Buffer} chunk @param {TestCase|undefined} test @param {TestResult|undefined} result */
  onStdOut(chunk, test, result) {
    if (!process.env.HOLOTES_E2E_X1_EVENTS) return;
    const line = String(chunk).trim();
    const fixture = line.startsWith("Scenario fixture ");
    if (!fixture && !line.startsWith('{"kind":') && !line.startsWith('{"run":'))
      return;
    let data;
    try {
      data = JSON.parse(fixture ? line.slice(17) : line);
    } catch {
      this.collectionFailed = true;
      return;
    }
    if (!test || !data || typeof data !== "object") {
      this.collectionFailed = true;
      return;
    }
    if (
      line.startsWith('{"run":') &&
      ["@case-import-measurements", "@case-import-performance-standard"].some(
        (tag) => test.tags.includes(tag),
      )
    ) {
      if (
        ![1, 2, 3, 4].includes(data.run) ||
        !Number.isSafeInteger(data.readCount)
      )
        this.collectionFailed = true;
      else
        this.record(test, result, {
          operation: "profileCount",
          series: data.run,
          reads: data.readCount,
        });
    }
    if (data.kind === "clear_benchmark_diagnostics") {
      if (!Array.isArray(data.requests)) this.collectionFailed = true;
      else
        this.record(test, result, {
          operation: "clearRequestCount",
          reads: data.requests.length,
        });
    }
    if (fixture) {
      if (
        !["passed", "failed"].includes(data.state) ||
        ![
          "begin",
          "open",
          "context",
          "page",
          "navigation",
          "login",
          "csrf",
          "users",
          "context-close",
          "close",
          "stop",
          "audit",
          "cancel",
          "contexts",
        ].includes(data.phase)
      ) {
        this.collectionFailed = true;
        return;
      }
      this.record(test, result, {
        operation: "fixture-" + data.phase,
        remainingMs: Number.isSafeInteger(data.remainingMs)
          ? data.remainingMs
          : undefined,
        generation: /^[a-f0-9-]{36}$/.test(data.generation)
          ? data.generation
          : undefined,
        durationMs:
          typeof data.durationMs === "number" ? data.durationMs : null,
        outcome: data.state === "passed" ? "passed" : "error",
      });
    }
    if (data.kind === "observer_result")
      this.record(test, result, {
        operation: "observerDrain",
        durationMs: typeof data.drainMs === "number" ? data.drainMs : null,
        reads: Number.isSafeInteger(data.reads) ? data.reads : null,
        outcome: data.valid === true ? "passed" : "collector-error",
      });
    if (
      ["x1_collector_failed", "rules_benchmark_diagnostic_errors"].includes(
        data.kind,
      ) ||
      (data.kind === "clear_benchmark_diagnostics" &&
        data.collectorErrors?.length)
    )
      this.collectionFailed = true;
    const values =
      data.kind === "rules_benchmark_samples"
        ? data.reads
        : data.kind === "clear_benchmark_diagnostics"
          ? data.profiles
          : null;
    if (
      ["rules_benchmark_samples", "clear_benchmark_diagnostics"].includes(
        data.kind,
      ) &&
      !Array.isArray(values)
    )
      this.collectionFailed = true;
    if (Array.isArray(values))
      for (const ms of values)
        this.record(test, result, {
          operation: "read",
          durationMs: typeof ms === "number" ? ms : null,
        });
  }

  /** @param {TestCase} test @param {TestResult} result */
  onTestEnd(test, result) {
    const entry = this.tests.find((item) => item.test === test);
    if (entry) {
      let failure =
        result.status === "passed" || result.status === "skipped"
          ? null
          : projectFailure({ id: entry.id, result, test });
      if (
        failure &&
        observedFailureIds.has(entry.id) &&
        (process.env.GITHUB_ACTIONS === "true" ||
          ["auth-prep", "jobs-late-202", "banking-statement"].includes(
            entry.id,
          ))
      ) {
        const attachments = result.attachments.filter(
          (item) => item.name === "ci9-observation",
        );
        if (attachments.length === 1 && Buffer.isBuffer(attachments[0].body)) {
          try {
            const observation = JSON.parse(
              attachments[0].body.toString("utf8"),
            );
            if (validObservation(observation))
              failure = { ...failure, observation };
            else this.collectionFailed = true;
          } catch {
            /* Invalid attachments are omitted; the original failure remains. */
            this.collectionFailed = true;
          }
        } else this.collectionFailed = true;
        const steps = observedSteps(result);
        if (Object.keys(steps).length) {
          const observation = failure.observation ?? {
            schema: 1,
            events: [],
            dropped: false,
            incomplete: true,
          };
          const enriched = { ...observation, steps };
          if (validObservation(enriched))
            failure = { ...failure, observation: enriched };
        }
      }
      const attempt = {
        status: result.status,
        executed: result.workerIndex >= 0 && result.status !== "skipped",
        retry: result.retry,
        durationMs: result.duration,
        failure: failure && this.numberFailure(failure, maxEvents),
      };
      (entry.attempts ??= []).push(attempt);
      this.appendSidecar({
        event: "end",
        phase: entry.phase,
        ...attempt,
        id: entry.id,
      });
    }
    if (
      !process.env.HOLOTES_E2E_X1_EVENTS ||
      result.workerIndex < 0 ||
      result.status === "skipped"
    )
      return;
    // TestResult includes fixtures. Comparing it to the body timeout would be incorrect.
    /** @param {TestStep[]} steps @returns {boolean} */
    const matches = (steps) =>
      steps.some(
        (step) =>
          (step.category === "expect" &&
            step.error &&
            !step.error.message?.includes("x1-clear-request-budget") &&
            result.errors.some(
              (e) => e.message && e.message === step.error?.message,
            )) ||
          matches(step.steps),
      );
    const assertion = matches(result.steps);
    this.record(test, result, {
      operation: "scenario",
      durationMs: result.duration,
      outcome: result.status,
      assertion,
      performanceAssertion:
        !assertion &&
        result.errors.some((error) =>
          error.message?.includes("x1-clear-request-budget"),
        ),
      lost: ["timedOut", "interrupted"].includes(result.status),
    });
  }

  /** @param {FullConfig} _config @param {Suite} suite */
  onBegin(_config, suite) {
    this.tests = suite.allTests().map((test) => {
      const cases = test.tags.filter((tag) => tag.startsWith("@case-"));
      const phases = test.tags.filter((tag) => tag.startsWith("@phase-"));
      return {
        id: cases.length === 1 ? cases[0].slice(6) : null,
        phase: phases.length === 1 ? phases[0].slice(7) : null,
        test,
        attempts: [],
      };
    });
    const path = process.env.HOLOTES_E2E_DIAGNOSTICS_EVENTS;
    if (path) {
      this.sidecar = path;
      try {
        this.sidecarFd = openSync(path, "wx", 0o600);
      } catch {
        this.collectionFailed = true;
        this.sidecar = null;
      }
    }
  }

  /** @param {object} event */
  appendSidecar(event) {
    if (!this.sidecar || this.sidecarTruncated) return;
    const line = JSON.stringify(event) + "\n";
    if (
      (this.sidecarBytes ?? 0) +
        Buffer.byteLength(line) +
        truncatedLine.length >
      maxJournalBytes
    ) {
      this.markSidecarTruncated();
      return;
    }
    try {
      const written = writeSync(this.sidecarFd, line);
      this.sidecarBytes = (this.sidecarBytes ?? 0) + written;
      if (written !== Buffer.byteLength(line)) this.collectionFailed = true;
    } catch {
      this.collectionFailed = true;
    }
  }

  /** @param {TestCase} test @param {TestResult} result */
  onTestBegin(test, result) {
    const entry = this.tests.find((item) => item.test === test);
    if (!entry) return;
    this.lastStarted = entry.id;
    this.appendSidecar({ event: "start", id: entry.id, retry: result.retry });
  }

  /** @param {import('@playwright/test/reporter').TestError} error */
  onError(error) {
    const failure = this.numberFailure(
      projectFailure({ global: true, result: error }),
      maxEvents + 1,
    );
    if (failure) {
      this.globalErrors.push(failure);
      this.appendSidecar({ event: "global", failure });
    }
  }

  numberFailure(failure, limit) {
    const sequence = ++this.failureSequence;
    if (sequence <= limit) return { ...failure, sequence };
    this.markSidecarTruncated();
    return null;
  }

  markSidecarTruncated() {
    if (this.sidecarTruncated) return;
    this.sidecarTruncated = true;
    if (!this.sidecar) return;
    try {
      if (writeSync(this.sidecarFd, truncatedLine) !== truncatedLine.length)
        this.collectionFailed = true;
    } catch {
      this.collectionFailed = true;
    }
  }

  /** @param {FullResult} result */
  onEnd(result) {
    // Keep browser errors, titles, output and attachments out of this report.
    const tests = this.tests.map(({ id, phase, test, attempts = [] }) => ({
      id,
      phase,
      ...(test.location?.file?.split(/[\\/]/).pop() === "jobs.spec.ts"
        ? { jobStory: true }
        : {}),
      attempts,
    }));
    const path = process.env.HOLOTES_E2E_PLAYWRIGHT_REPORT;
    if (!path) throw new Error("Missing Playwright report path");
    try {
      writeFileSync(
        path,
        JSON.stringify({
          status: result.status,
          tests,
          globalErrors: this.globalErrors,
          lastStarted: this.lastStarted,
          collectionFailed: this.collectionFailed,
          sidecarTruncated: this.sidecarTruncated === true,
        }) + "\n",
        { flag: "wx", mode: 0o600 },
      );
    } finally {
      if (this.sidecarFd !== null) {
        closeSync(this.sidecarFd);
        this.sidecarFd = null;
      }
    }
  }
}

function discardInvalidObservation(failure, phase) {
  if (
    failure?.observation === undefined ||
    (failedStatuses.includes(failure.status) &&
      observedFailureIds.has(failure.id) &&
      phase === (failure.id === "auth-prep" ? "auth-prep" : "functional") &&
      validObservation(failure.observation))
  )
    return false;
  delete failure.observation;
  return true;
}

function validAttempt(attempt, id, retry, overflow = false) {
  const { status, executed, durationMs, failure } = attempt;
  const failed = failedStatuses.includes(status);
  return (
    (failed || status === "passed" || status === "skipped") &&
    typeof executed === "boolean" &&
    (status !== "passed" || executed) &&
    (status !== "skipped" || !executed) &&
    attempt.retry === retry &&
    retry <= 20 &&
    Number.isSafeInteger(durationMs) &&
    durationMs >= 0 &&
    (failure === null
      ? !failed || overflow
      : failed &&
        failure?.id === id &&
        failure.kind !== "global" &&
        failure.retry === retry &&
        failure.status === status &&
        failure.sequence <= maxEvents &&
        validPrimary(failure))
  );
}

function validGlobal(failure) {
  return (
    failure?.kind === "global" &&
    failure.id === null &&
    failure.retry === null &&
    failure.status === null &&
    failure.sequence !== undefined &&
    validPrimary(failure)
  );
}

function matchesJournal(report, journal, incomplete) {
  return isDeepStrictEqual(
    incomplete ? report.slice(0, journal.length) : report,
    journal,
  );
}

async function readBrowserJournal(path, expected, phase) {
  const byId = new Map();
  const failures = [];
  const globals = [];
  let incomplete = false;
  let truncated = false;
  let lastStarted = null;
  function addFailure(failure) {
    if (failure.sequence !== failures.length + 1) return false;
    failures.push(failure);
    return true;
  }
  try {
    const info = await lstat(path);
    truncated = info.size > maxJournalBytes;
    if (!info.isFile() || truncated) throw new Error("Invalid browser journal");
    const lines = (await readFile(path, "utf8")).split("\n");
    incomplete = lines.pop() !== "";
    for (const line of lines) {
      try {
        const { event, id, phase: eventPhase, ...value } = JSON.parse(line);
        if (event === "truncated") {
          truncated = true;
          break;
        }
        if (event === "global") {
          if (!validGlobal(value.failure) || !addFailure(value.failure))
            incomplete = true;
          else globals.push(value.failure);
          continue;
        }
        if (!expected?.includes(id) || !["start", "end"].includes(event)) {
          incomplete = true;
          continue;
        }
        const state = byId.get(id) ?? { attempts: [], started: false };
        byId.set(id, state);
        const retry = state.attempts.length;
        if (discardInvalidObservation(value.failure, eventPhase))
          incomplete = true;
        if (
          state.unknown ||
          value.retry !== retry ||
          retry > 20 ||
          (event === "start"
            ? state.started
            : !state.started ||
              eventPhase !== phase ||
              !validAttempt(value, id, retry) ||
              (value.failure && !addFailure(value.failure)))
        ) {
          state.unknown = true;
          incomplete = true;
        } else {
          state.started = event === "start";
          if (state.started) lastStarted = id;
          else state.attempts.push(value);
        }
      } catch {
        incomplete = true;
      }
    }
  } catch {
    incomplete = true;
  }
  return {
    byId,
    failures,
    globals,
    lastStarted,
    truncated,
    incomplete:
      incomplete ||
      truncated ||
      [...byId.values()].some((state) => state.started),
  };
}

export async function runBrowserPhase(
  discovery,
  phase,
  expected,
  parent,
  jobs,
  {
    diagnostic,
    extended,
    outputDirectory,
    npmRoot,
    host,
    env,
    x1,
    id,
    eventFile,
    selection,
    recordProcess,
    commandError,
    verifyStand,
    runProcess = execute,
  },
) {
  const phaseName = discovery ? "preflight" : phase;
  const workload = jobs ? "jobs" : phase;
  if (
    !discovery &&
    !["setup", "auth-prep", "functional", "import", "rules", "clear"].includes(
      phase,
    )
  )
    throw new Error("Unknown browser phase");
  if (
    !discovery &&
    expected.some((id) => Object.hasOwn(diagnostic.results, id))
  )
    throw new Error("Repeated browser scenario");
  diagnostic.currentPhase = phaseName;
  if (extended && !discovery) await verifyStand(phase, parent);
  const reportPath = join(
    outputDirectory,
    `playwright-${discovery ? "list" : "run"}-${workload}.json`,
  );
  const eventsPath = `${reportPath}.events.jsonl`;
  const grep = expected?.map((id) => `(?:^|\\s)@case-${id}(?=\\s|$)`).join("|");
  const command = [
    process.platform === "linux" && !discovery
      ? "scripts/e2e-browser-cli.mjs"
      : "node_modules/@playwright/test/cli.js",
    "test",
    "--workers=1",
    ...(discovery ? ["--list"] : []),
    ...(grep ? ["--grep", grep] : []),
  ];
  const playOptions = {
    cwd: npmRoot,
    env: {
      ...(jobs
        ? {
            ...host,
            DOCKER_CONFIG: undefined,
            HOLOTES_BROWSER_PATH: env.HOLOTES_BROWSER_PATH,
            HOLOTES_E2E_BROWSER_BINARY: env.HOLOTES_E2E_BROWSER_BINARY,
            HOLOTES_E2E_URL: env.HOLOTES_E2E_URL,
            ...jobs,
          }
        : env),
      ...launcherEnvironment(),
      HOLOTES_E2E_PLAYWRIGHT_REPORT: reportPath,
      ...(!discovery ? { HOLOTES_E2E_DIAGNOSTICS_EVENTS: eventsPath } : {}),
      ...(x1 && !discovery ? { HOLOTES_E2E_X1_EVENTS: eventFile } : {}),
      ...(extended &&
      !discovery &&
      phase === "import" &&
      selection?.requested.length === 1 &&
      selection.requested[0] === "import-performance-standard"
        ? { HOLOTES_E2E_BASELINE_IMPORT: "1" }
        : {}),
      ...(discovery ? { HOLOTES_E2E_DISCOVERY: "1" } : {}),
    },
    onResult: recordProcess,
    limit: 8 * 1024 * 1024,
  };
  // Standard benchmark body plus setup/teardown; x100 import is watchdog-bounded.
  if (extended && !discovery && ["functional", "import"].includes(phase)) {
    if (
      phase === "import" &&
      (selection?.requested.length !== 1 ||
        selection.requested[0] !== "import-performance-standard")
    )
      throw new Error("x100 import requires the approved standard scenario");
    for (const key of Object.keys(playOptions.env))
      if (key.startsWith("HOLOTES_BASELINE_")) delete playOptions.env[key];
    // Let Playwright flush the reporter before the watchdog reserve.
    const remaining = Math.floor(parent.deadline - performance.now()) - 10_000;
    if (remaining <= 0) throw new Error("No baseline workload budget left");
    command.push("--global-timeout", String(remaining));
    diagnostic.globalTimeoutMs = remaining;
  }
  const result = await runProcess(
    process.execPath,
    command,
    playOptions,
    stage(
      discovery
        ? 30_000
        : (expected.length * (phase === "functional" ? 300 : 600) + 30) *
            1000 *
            (extended && ["functional", "import"].includes(phase)
              ? extended.profile.multiplier
              : 1),
      parent,
    ),
    `Playwright ${discovery ? "list" : "run"} ${workload}`,
  );
  const code = result.code;
  const processSummary = {
    outcome: [
      "passed",
      "failed",
      "timeout",
      "output-limit",
      "process-error",
      "termination-unconfirmed",
    ].includes(result.outcome)
      ? result.outcome
      : result.outcome === "cancelled"
        ? "interrupted"
        : result.signal
          ? "signaled"
          : "unknown",
    code:
      !result.signal &&
      Number.isSafeInteger(code) &&
      code >= 0 &&
      code <= 2147483647
        ? code
        : null,
    signal: [
      "SIGTERM",
      "SIGKILL",
      "SIGINT",
      "SIGHUP",
      "SIGQUIT",
      "SIGABRT",
      "SIGSEGV",
    ].includes(result.signal)
      ? result.signal
      : result.signal
        ? "unknown"
        : null,
    durationMs: Number.isSafeInteger(result.durationMs)
      ? Math.min(86400000, Math.max(0, result.durationMs))
      : 0,
    closed: result.closed === true,
    firstFailure: [
      "timeout",
      "output-limit",
      "process-error",
      "termination-unconfirmed",
    ].includes(result.outcome)
      ? result.outcome === "timeout"
        ? "timeout"
        : "process"
      : result.firstFailure
        ? "process"
        : result.signal
          ? "process"
          : null,
    interruption:
      result.outcome === "timeout"
        ? "timeout"
        : result.outcome === "output-limit"
          ? "output-limit"
          : result.outcome === "cancelled"
            ? "cancelled"
            : result.signal
              ? "signal"
              : null,
  };
  let report;
  let reportState = "valid";
  try {
    const raw = await readFile(reportPath, "utf8");
    try {
      report = JSON.parse(raw);
    } catch {
      reportState = "invalid-json";
    }
    if (
      reportState === "valid" &&
      (!report ||
        !Array.isArray(report.tests) ||
        report.tests.some(
          (test) =>
            !test ||
            !Array.isArray(test.attempts) ||
            test.attempts.some((attempt) => !attempt),
        ) ||
        !Array.isArray(report.globalErrors) ||
        (report.collectionFailed !== undefined &&
          typeof report.collectionFailed !== "boolean") ||
        typeof report.sidecarTruncated !== "boolean" ||
        !["passed", "failed", "timedout", "interrupted", "unknown"].includes(
          report.status,
        ))
    )
      reportState = "invalid-schema";
  } catch (error) {
    reportState = error?.code === "ENOENT" ? "missing" : "unreadable";
  }
  if (
    reportState === "valid" &&
    expected &&
    JSON.stringify(report.tests.map((test) => test.id).sort()) !==
      JSON.stringify([...expected].sort())
  )
    reportState = "id-mismatch";
  let failures = [];
  if (reportState === "valid") {
    for (const test of report.tests)
      for (const attempt of test.attempts)
        if (discardInvalidObservation(attempt.failure, test.phase))
          report.collectionFailed = true;
    failures = [
      ...report.tests.flatMap((test) =>
        test.attempts.map((attempt) => attempt.failure).filter(Boolean),
      ),
      ...report.globalErrors,
    ];
    const overflow =
      report.sidecarTruncated === true && failures.length >= maxEvents;
    const shapeOkay = report.tests.every(
      (test) =>
        typeof test.id === "string" &&
        /^[a-z0-9][a-z0-9_-]{0,95}$/.test(test.id) &&
        [
          "functional",
          "setup",
          "auth-prep",
          "import",
          "rules",
          "clear",
          "baseline",
        ].includes(test.phase) &&
        (discovery || test.phase === phase) &&
        test.attempts.every((attempt, retry) =>
          validAttempt(attempt, test.id, retry, overflow),
        ),
    );
    const uniqueIds = new Set(report.tests.map((test) => test.id));
    const passedShape = discovery
      ? report.lastStarted == null &&
        report.tests.every((test) => test.attempts.length === 0)
      : report.tests.every(
          ({ attempts }) =>
            attempts.length === 1 && attempts[0].status === "passed",
        );
    if (
      !shapeOkay ||
      uniqueIds.size !== report.tests.length ||
      !report.globalErrors.every(validGlobal) ||
      (report.lastStarted != null && !uniqueIds.has(report.lastStarted)) ||
      failures.length > maxEvents + 1 ||
      (report.status === "passed" && (failures.length !== 0 || !passedShape))
    )
      reportState = "invalid-schema";
    else {
      failures.sort((a, b) => a.sequence - b.sequence);
      if (failures.some((failure, index) => failure.sequence !== index + 1))
        reportState = "invalid-schema";
    }
  }
  const actualReportIds = Array.isArray(report?.tests)
    ? report.tests
        .map((test) => test?.id)
        .filter(
          (value) =>
            typeof value === "string" &&
            /^[a-z0-9][a-z0-9_-]{0,95}$/.test(value),
        )
    : [];
  const extraReportCount = expected
    ? actualReportIds.filter((id) => !expected.includes(id)).length
    : 0;
  const journal = discovery
    ? null
    : await readBrowserJournal(eventsPath, expected, phase);
  if (
    reportState === "valid" &&
    journal &&
    ((!journal.incomplete && report.lastStarted !== journal.lastStarted) ||
      !matchesJournal(
        report.globalErrors,
        journal.globals,
        journal.incomplete,
      ) ||
      !report.tests.every(({ id, attempts }) =>
        matchesJournal(
          attempts,
          journal.byId.get(id)?.attempts ?? [],
          journal.incomplete,
        ),
      ))
  )
    reportState = "invalid-schema";
  const reportValid = reportState === "valid";
  if (!reportValid) {
    report = undefined;
    failures = journal?.failures ?? [];
  }
  const byId = new Map(report?.tests.map((test) => [test.id, test.attempts]));
  const results = new Map(
    (expected ?? []).map((id) => {
      const observed = journal?.byId.get(id);
      const entries =
        byId.get(id) ?? (observed?.unknown ? null : observed?.attempts);
      const result = entries
        ? {
            status:
              !reportValid && observed?.started
                ? "started"
                : (entries.at(-1)?.status ?? "not-started"),
            executed: entries.some((a) => a.executed),
          }
        : { status: "unknown", executed: false };
      if (!discovery) diagnostic.results[id] = result;
      return [id, result];
    }),
  );
  // Validate each browser report separately but count all functional owners.
  if (!discovery && phase === "functional" && selection)
    for (const id of selection.phases.functional)
      results.set(
        id,
        diagnostic.results[id] ?? { status: "not-started", executed: false },
      );
  const finalAttempts = [...results.values()];
  const unexecutedIds = [...results]
    .filter(
      ([, a]) => !a.executed && !["unknown", "started"].includes(a.status),
    )
    .map(([id]) => id);
  const reportProjection = {
    state: reportState,
    status: report?.status ?? null,
    selected: expected ? results.size : null,
    executed: finalAttempts.filter((a) => a.executed).length,
    started: finalAttempts.filter((a) => a.status === "started").length,
    unknown: finalAttempts.filter((a) => a.status === "unknown").length,
    passed: finalAttempts.filter(
      (attempt) => attempt.status === "passed" && attempt.executed,
    ).length,
    failed: finalAttempts.filter((attempt) =>
      failedStatuses.includes(attempt.status),
    ).length,
    skipped: finalAttempts.filter((attempt) => attempt.status === "skipped")
      .length,
    unexecuted: expected ? unexecutedIds.length : null,
    unexecutedIds,
    lastStarted: report?.lastStarted ?? journal?.lastStarted ?? null,
    extra: reportState === "id-mismatch" ? extraReportCount : 0,
    failures: (report?.tests ?? [])
      .flatMap((test) =>
        (test.attempts ?? [])
          .filter((attempt) => attempt.status !== "passed")
          .map((attempt) => ({
            id: test.id,
            attempts: test.attempts.length,
            status: attempt.status,
            executed: attempt.executed,
            retry: attempt.retry,
            durationMs: attempt.durationMs,
          })),
      )
      .slice(0, 10000),
  };
  const fallbackPrimary = () => ({
    kind:
      processSummary.outcome === "timeout"
        ? "timeout"
        : reportState !== "valid" || report?.status !== "passed"
          ? "report"
          : "process",
    id: null,
    retry: null,
    status: null,
    matcher: null,
    file: null,
    line: null,
    column: null,
    source: null,
    operation: null,
    service: null,
    exit: processSummary.code,
    code:
      processSummary.interruption ??
      (processSummary.outcome === "passed" ? null : "unknown"),
    sqlState: null,
    health: null,
    oomKilled: null,
    expectedStatus: null,
    actualStatus: null,
    test: null,
  });
  const processFirst =
    Boolean(processSummary.interruption) ||
    [
      "timeout",
      "output-limit",
      "process-error",
      "termination-unconfirmed",
      "signaled",
      "interrupted",
    ].includes(processSummary.outcome);
  const reportFailure =
    reportValid &&
    (report.status !== "passed" ||
      report.collectionFailed ||
      report.sidecarTruncated ||
      journal?.incomplete);
  const processFallback = () => ({
    ...fallbackPrimary(),
    kind: processSummary.outcome === "timeout" ? "timeout" : "process",
  });
  const reportFallback = () => ({
    ...fallbackPrimary(),
    kind: "report",
    code: reportState === "valid" ? null : "unknown",
  });
  const primaryFailure = processFirst
    ? processFallback()
    : (failures[0] ??
      (reportFailure || !reportValid
        ? reportFallback()
        : processSummary.outcome === "passed"
          ? null
          : processFallback()));
  const truncated =
    report?.sidecarTruncated === true ||
    journal?.truncated === true ||
    (processFirst && failures.length > maxEvents);
  const secondaryStart = processFirst ? 0 : 1;
  diagnostic.playwright = {
    phase: phaseName,
    process: processSummary,
    report: reportProjection,
    primary: primaryFailure,
    secondary: failures.slice(secondaryStart, secondaryStart + maxEvents),
    expected,
    evidenceComplete:
      reportValid &&
      !journal?.incomplete &&
      !report?.collectionFailed &&
      !truncated,
    truncated,
    evidenceCode:
      reportState !== "valid"
        ? reportState === "missing"
          ? "report-missing"
          : reportState === "unreadable"
            ? "report-unreadable"
            : "report-invalid"
        : journal?.incomplete || report.sidecarTruncated
          ? "sidecar-incomplete"
          : report?.collectionFailed || truncated
            ? "diagnostics-incomplete"
            : null,
  };
  if (
    !discovery &&
    (result.outcome !== "passed" ||
      !diagnostic.playwright.evidenceComplete ||
      report.status !== "passed")
  ) {
    {
      const current = projectDiagnostic({
        schema: 1,
        stage: "e2e",
        status: "failed",
        phase: phaseName,
        process: processSummary,
        report: reportProjection,
        primary: diagnostic.playwright.primary,
        secondary: diagnostic.playwright.secondary,
        cleanup: {
          status: "not-run",
          confirmed: false,
          remaining: null,
          unknownOperations: 0,
          errors: [],
        },
        evidence: {
          complete: diagnostic.playwright.evidenceComplete,
          truncated: diagnostic.playwright.truncated,
          ...(diagnostic.playwright.evidenceCode
            ? { code: diagnostic.playwright.evidenceCode }
            : {}),
        },
        runId: id,
      });
      console.error(formatDiagnosticSummary(current));
    }
  }
  if (!reportValid) {
    const error =
      result.outcome === "passed"
        ? new Error(`Playwright ${phase} report ${reportState}`)
        : commandError(result);
    error.cause = { process: processSummary, report: reportState };
    throw error;
  }
  if (report.collectionFailed) diagnostic.collectionFailed = true;
  if (
    !diagnostic.playwright.evidenceComplete ||
    result.outcome !== "passed" ||
    report.status !== "passed" ||
    (!discovery &&
      expected.some(
        (id) =>
          diagnostic.results[id].status !== "passed" ||
          !diagnostic.results[id].executed,
      ))
  )
    throw Object.assign(
      new Error(
        `Playwright ${phase} did not pass all selected scenarios (exit ${code})`,
      ),
      {
        cause: {
          process: processSummary,
          report: reportState,
          primary: diagnostic.playwright.primary,
        },
      },
    );
  return report.tests;
}
