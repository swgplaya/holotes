// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import {
  appendFileSync,
  closeSync,
  openSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  observedFailureIds,
  observedSteps,
  projectFailure,
  validObservation,
} from "./e2e-diagnostics.mjs";

/** @import {TestCase,TestResult,TestStep,FullConfig,Suite,FullResult} from "@playwright/test/reporter" */
export default class AcceptanceReporter {
  /** @type {Array<{id:string|null,phase:string|null,test:TestCase}>} */
  tests = [];
  globalErrors = [];
  failureEvents = [];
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
      const sequence = failure ? ++this.failureSequence : null;
      if (failure) failure = { ...failure, sequence };
      const attempt = {
        status: result.status,
        executed: result.workerIndex >= 0 && result.status !== "skipped",
        retry: result.retry,
        durationMs: result.duration,
        failure,
      };
      (entry.attempts ??= []).push(attempt);
      if (failure) {
        const event = {
          sequence,
          id: entry.id,
          ...failure,
        };
        if (this.failureEvents.length < 32) this.failureEvents.push(event);
        else this.markSidecarTruncated();
      }
      this.appendSidecar({
        event: "end",
        phase: entry.phase,
        sequence,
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
    if ((this.sidecarBytes ?? 0) + Buffer.byteLength(line) > 1024 * 1024) {
      this.markSidecarTruncated();
      return;
    }
    try {
      writeSync(this.sidecarFd, line);
      this.sidecarBytes = (this.sidecarBytes ?? 0) + Buffer.byteLength(line);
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
    const failure = projectFailure({ global: true, result: error });
    if (this.globalErrors.length < 33) this.globalErrors.push(failure);
    else this.markSidecarTruncated();
    if (this.failureEvents.length < 33)
      this.failureEvents.push({ sequence: ++this.failureSequence, ...failure });
    else this.markSidecarTruncated();
    this.appendSidecar({ event: "global", failure });
  }

  markSidecarTruncated() {
    if (this.sidecarTruncated) return;
    this.sidecarTruncated = true;
    if (!this.sidecar) return;
    const marker = '{"event":"truncated"}\n';
    if ((this.sidecarBytes ?? 0) + Buffer.byteLength(marker) > 1024 * 1024)
      return;
    try {
      writeSync(this.sidecarFd, marker);
      this.sidecarBytes = (this.sidecarBytes ?? 0) + Buffer.byteLength(marker);
    } catch {
      this.collectionFailed = true;
    }
  }

  /** @param {FullResult} result */
  onEnd(result) {
    // Keep browser errors, titles, output and attachments out of this report.
    const tests = (this.tests ?? []).map(({ id, phase, test }) => ({
      id,
      phase,
      ...(test.location?.file?.split(/[\\/]/).pop() === "jobs.spec.ts"
        ? { jobStory: true }
        : {}),
      attempts: (
        this.tests.find((entry) => entry.test === test)?.attempts ?? []
      ).map(({ status, executed, retry, durationMs, failure }) => ({
        status,
        executed,
        retry,
        durationMs,
        failure,
      })),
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
          failureEvents: this.failureEvents.slice(0, 33),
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
