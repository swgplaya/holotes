// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
} from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { imageIdPattern } from "./e2e-plan.mjs";

const stages = ["verify", "runtime", "compose", "e2e"];
const statuses = ["passed", "failed", "incomplete"];
const phases = [
  "prepare",
  "engine",
  "artifact",
  "db-start",
  "migration",
  "ledger",
  "isolation",
  "foundation",
  "health",
  "roles",
  "persistence",
  "sigterm",
  "tls-positive",
  "tls-negative",
  "preflight",
  "startup",
  "readiness",
  "certificate",
  "setup",
  "bootstrap",
  "auth-prep",
  "template",
  "control",
  "functional",
  "import",
  "rules",
  "clear",
  "finish",
  "cleanup",
  "unknown",
];
const kinds = [
  "assertion",
  "timeout",
  "fixture",
  "hook",
  "worker",
  "global",
  "browser-launch",
  "process",
  "report",
  "selection",
  "cargo",
  "postgres",
  "compose",
  "readiness",
  "tls",
  "cleanup",
  "unknown",
];
const testStatuses = ["passed", "failed", "timedOut", "skipped", "interrupted"];
const reportStates = [
  "valid",
  "missing",
  "unreadable",
  "invalid-json",
  "invalid-schema",
  "id-mismatch",
  "not-applicable",
];
const matcherNames = new Set([
  "toBe",
  "toEqual",
  "toStrictEqual",
  "toContain",
  "toMatch",
  "toHaveText",
  "toHaveValue",
  "toBeVisible",
  "toBeHidden",
  "toBeEnabled",
  "toBeDisabled",
  "toHaveURL",
  "toHaveAttribute",
  "toHaveCount",
  "toBeTruthy",
  "toBeFalsy",
  "toBeNull",
  "toBeDefined",
  "toBeGreaterThan",
  "toBeLessThan",
]);
const idPattern = /^[a-z0-9][a-z0-9_-]{0,95}$/;
const postgresTestNames = new Set([
  "postgres_foundation",
  "postgres_identity",
  "postgres_banking",
  "paired_session_isolation",
  "identity::banking::bulk_import::bulk_contract",
  "identity::banking::bulk_import::bulk_rollback",
  "tz_fresh",
  "tz_miss",
  "tz_success",
  "tz_refresh",
  "tz_empty_upgrade",
]);
const sourceFiles = new Set([
  "frontend/e2e/scenario.ts",
  "frontend/e2e/rule-worker.ts",
  "frontend/e2e/jobs.spec.ts",
  "frontend/e2e/job-stories.ts",
  "frontend/e2e/rules.spec.ts",
  "frontend/e2e/rules-client.spec.ts",
  "frontend/e2e/rules-jobs.spec.ts",
  "frontend/e2e/identity.spec.ts",
  "frontend/e2e/clear-jobs.spec.ts",
  "frontend/e2e/banking.spec.ts",
  "backend/crates/server/tests/postgres.rs",
]);
const shaPattern = /^[a-f0-9]{64}$/;
const versionPattern = /^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/;
const maxSummaryBytes = 256 * 1024;
export const maxEvents = 32;
export const observedFailureIds = new Set([
  "auth-prep",
  "jobs-late-202",
  "banking-statement",
  "identity-rotate-storage-new",
  "identity-rotate-storage-error",
  "identity-revoke-focus",
  "identity-two-devices",
  "jobs-late-401",
  "jobs-stale-profile",
]);
const observationRoutes = new Set([
  "status",
  "csrf",
  "login",
  "logout",
  "profile",
  "password",
  "sessions",
  "users",
  "imports",
  "transactions",
  "rules",
  "categories",
  "rules-apply",
  "rules-jobs",
  "classifications",
  "other",
]);
const observationEvents = new Set([
  "request",
  "response",
  "requestfinished",
  "requestfailed",
  "pageerror",
  "close",
  "click",
  "submit",
  "invalid",
  "focus",
  "storage",
  "pagehide",
  "state",
  "mount",
  "unmount",
  "document",
  "fetch",
  "fetch-result",
  "step",
  "intercepted",
  "release",
  "apply",
]);
const observationPages = new Set([
  "main",
  "next",
  "api",
  "fixture",
  "device",
  "other",
]);
const observationSources = new Set(["browser", "fetch", "dom", "api"]);
const observationStates = new Set([
  "loading",
  "setup",
  "unknown",
  "login",
  "offline",
  "ready",
  "nav-visible",
  "nav-hidden",
  "alert",
  "busy",
  "editor",
  "counter-877",
  "counter-876",
  "counter-875",
  "counter-other",
  "wide",
  "narrow",
  "sidebar",
  "no-sidebar",
  "pnl-true",
  "pnl-false",
  "pnl-unknown",
  "cf-true",
  "cf-false",
  "cf-unknown",
  "pnl-category-selected",
  "pnl-category-empty",
  "cf-category-selected",
  "cf-category-empty",
  "comment-empty",
  "comment-filled",
  "saved-row-present",
  "saved-row-absent",
  "next-row-present",
  "next-row-absent",
  "filter-expected",
  "filter-other",
  "page-1",
  "page-other",
  "size-25",
  "size-other",
  "get-before-put-result",
  "idempotency-key-present",
  "idempotency-key-absent",
  "idempotency-key-unknown",
  "put-json-ok",
  "put-json-error",
  "version",
  "put-body-unknown",
  "comment-unknown",
  "comment-key-present",
  "comment-key-absent",
  "pnl-category-key-present",
  "pnl-category-key-absent",
  "cf-category-key-present",
  "cf-category-key-absent",
  "version-incremented",
  "version-unexpected",
  "response-version-unknown",
  "transaction-match",
  "transaction-mismatch",
  "pnl-decision-key-present",
  "pnl-decision-key-absent",
  "cf-decision-key-present",
  "cf-decision-key-absent",
  "pnl-decision-match",
  "pnl-decision-mismatch",
  "cf-decision-match",
  "cf-decision-mismatch",
  "pnl-category-match",
  "pnl-category-mismatch",
  "cf-category-match",
  "cf-category-mismatch",
  "comment-match",
  "comment-mismatch",
  "profile-json-ok",
  "profile-user-expected",
  "profile-user-other",
  "profile-user-unknown",
  "login-json-ok",
  "csrf-json-ok",
  "profile-same",
  "profile-different",
  "profile-old",
  "profile-new",
  "profile-other",
  "session-same",
  "session-different",
]);
const observationCodes = new Set([
  "abort",
  "abort-signal",
  "network",
  "network-changed",
  "connection-reset",
  "connection-refused",
  "timed-out",
  "json-ok",
  "json-error",
  "response",
  "unknown",
]);
const operationNames = new Set([
  "cargo",
  "cargo-test",
  "cargo-result-mismatch",
  "rust-assertion",
  "https-probe",
  "compose-up",
  "compose-start",
  "compose-stop",
  "compose-restart",
  "compose-down",
  "compose-ps",
  "compose-logs",
  "compose-exec",
  "compose-run",
  "compose-build",
  "compose-config",
  "docker-info",
  "docker-context",
  "docker-inspect",
  "docker-image",
  "docker-build",
  "docker-run",
  "docker-exec",
  "docker-logs",
  "docker-ps",
  "docker-network",
  "docker-volume",
  "docker-rm",
  "docker-stop",
  "docker-start",
  "docker-wait",
  "docker-kill",
  "docker-update",
  "cleanup",
]);
const primaryFields = [
  "kind",
  "id",
  "retry",
  "status",
  "matcher",
  "file",
  "line",
  "column",
  "source",
  "operation",
  "service",
  "exit",
  "code",
  "sqlState",
  "health",
  "oomKilled",
  "expectedStatus",
  "actualStatus",
  "test",
];
const primaryOptionalFields = ["sequence"];

function integer(value, min = 0, max = 2147483647) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}
function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function onlyKeys(value, keys) {
  return (
    plainObject(value) && Object.keys(value).every((key) => keys.includes(key))
  );
}
function hasKeys(value, keys) {
  return plainObject(value) && keys.every((key) => Object.hasOwn(value, key));
}
function safeLocation(file, line, column) {
  if (
    typeof file !== "string" ||
    file.length > 240 ||
    file.startsWith("/") ||
    file.includes("\\") ||
    file.split("/").some((part) => !part || part === "." || part === "..") ||
    !sourceFiles.has(file) ||
    !integer(line, 1, 1000000) ||
    (column !== null && !integer(column, 1, 100000))
  )
    return false;
  return true;
}
export function validPrimary(value) {
  if (value === null) return true;
  if (
    !onlyKeys(value, [
      ...primaryFields,
      ...primaryOptionalFields,
      "observation",
    ]) ||
    !hasKeys(value, primaryFields)
  )
    return false;
  if (
    value.sequence !== undefined &&
    !integer(value.sequence, 1, maxEvents + 1)
  )
    return false;
  if (value.observation !== undefined && !validObservation(value.observation))
    return false;
  if (value.observation !== undefined && !observedFailureIds.has(value.id))
    return false;
  if (!kinds.includes(value.kind)) return false;
  if (
    value.id !== null &&
    (typeof value.id !== "string" || !idPattern.test(value.id))
  )
    return false;
  if (value.retry !== null && !integer(value.retry, 0, 20)) return false;
  if (value.status !== null && !testStatuses.includes(value.status))
    return false;
  if (value.matcher !== null && !matcherNames.has(value.matcher)) return false;
  if (
    value.file !== null &&
    !safeLocation(value.file, value.line, value.column)
  )
    return false;
  if (value.file === null && (value.line !== null || value.column !== null))
    return false;
  if (
    value.source !== null &&
    !["expect", "error", "declaration", "cargo", "compose"].includes(
      value.source,
    )
  )
    return false;
  if (
    value.operation !== null &&
    (typeof value.operation !== "string" ||
      !operationNames.has(value.operation))
  )
    return false;
  if (
    value.service !== null &&
    !["db", "server", "web", "migrate"].includes(value.service)
  )
    return false;
  if (value.exit !== null && !integer(value.exit, 0, 255)) return false;
  if (
    value.code !== null &&
    !["output-limit", "timeout", "spawn-error", "signal", "unknown"].includes(
      value.code,
    )
  )
    return false;
  if (value.sqlState !== null && !/^[0-9A-Z]{5}$/.test(value.sqlState))
    return false;
  if (
    value.health !== null &&
    !["starting", "healthy", "unhealthy", "unknown"].includes(value.health)
  )
    return false;
  if (value.oomKilled !== null && typeof value.oomKilled !== "boolean")
    return false;
  for (const key of ["expectedStatus", "actualStatus"])
    if (value[key] !== null && !integer(value[key], 100, 599)) return false;
  if (value.test !== null && !postgresTestNames.has(value.test)) return false;
  return true;
}

// Keep source coordinates only. Step titles, arguments and errors can contain
// form values. A pending action is evidence of progress, not the failure site.
export function observedSteps(result) {
  const marks = new Map();
  const times = new Map();
  let order = 0;
  function latest(key, mark, time) {
    if (!times.has(key) || time >= times.get(key)) {
      times.set(key, time);
      marks.set(key, mark);
    }
  }
  function visit(steps, phase) {
    for (const step of steps ?? []) {
      if (step.category === "hook") {
        if (step.title === "Worker Cleanup") continue;
        if (step.title === "After Hooks" || step.title === "Before Hooks") {
          const setup = step.title === "Before Hooks";
          if (integer(step.duration, -1, 86400000))
            marks.set(setup ? "setupMs" : "teardownMs", step.duration);
          if (setup) visit(step.steps, "setup");
          continue;
        }
      }
      if (["pw:api", "expect"].includes(step.category)) {
        const { file, line } = locationFrom(null, step, null);
        if (file && integer(step.duration, -1, 86400000)) {
          const mark = { file, line, phase, ms: step.duration };
          const timestamp =
            step.startTime instanceof Date
              ? step.startTime.getTime()
              : Number.NaN;
          const start = Number.isFinite(timestamp) ? timestamp : ++order;
          latest("started", mark, start);
          if (step.duration < 0 && !step.error)
            latest("unfinished", mark, start);
          if (step.error)
            latest(
              "failed",
              mark,
              step.duration < 0 ? start : start + step.duration,
            );
          else if (step.duration >= 0)
            latest("completed", mark, start + step.duration);
        }
      }
      visit(step.steps, phase);
    }
  }
  visit(result.steps, "body");
  return Object.fromEntries(marks);
}

export function validObservation(value) {
  if (
    !onlyKeys(value, ["schema", "events", "dropped", "incomplete", "steps"]) ||
    !hasKeys(value, ["schema", "events", "dropped", "incomplete"]) ||
    value.schema !== 1 ||
    !Array.isArray(value.events) ||
    value.events.length > 32 ||
    typeof value.dropped !== "boolean" ||
    typeof value.incomplete !== "boolean"
  )
    return false;
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > 8192) return false;
  if (value.steps !== undefined) {
    if (
      !onlyKeys(value.steps, [
        "started",
        "completed",
        "failed",
        "unfinished",
        "setupMs",
        "teardownMs",
      ])
    )
      return false;
    for (const [key, mark] of Object.entries(value.steps)) {
      if (key === "setupMs" || key === "teardownMs") {
        if (!integer(mark, -1, 86400000)) return false;
        continue;
      }
      if (
        !onlyKeys(mark, ["file", "line", "phase", "ms"]) ||
        !safeLocation(mark.file, mark.line, null) ||
        !["setup", "body"].includes(mark.phase) ||
        !integer(mark.ms, -1, 86400000)
      )
        return false;
    }
  }
  return value.events.every((event) => {
    if (
      !onlyKeys(event, [
        "n",
        "d",
        "m",
        "t",
        "p",
        "s",
        "r",
        "v",
        "c",
        "b",
        "b2",
        "signal",
        "aborted",
        "ms",
        "runnerMs",
        "call",
        "status",
        "method",
        "num",
      ]) ||
      !hasKeys(event, ["n", "t", "p", "s", "r"])
    )
      return false;
    return (
      integer(event.n, 1, 1000000) &&
      (event.d === undefined || integer(event.d, 1, 1000000)) &&
      (event.m === undefined || integer(event.m, 1, 1000000)) &&
      observationEvents.has(event.t) &&
      observationPages.has(event.p) &&
      observationSources.has(event.s) &&
      observationRoutes.has(event.r) &&
      (event.v === undefined || observationStates.has(event.v)) &&
      (event.c === undefined || observationCodes.has(event.c)) &&
      (event.b === undefined || typeof event.b === "boolean") &&
      (event.b2 === undefined || typeof event.b2 === "boolean") &&
      (event.signal === undefined || typeof event.signal === "boolean") &&
      (event.aborted === undefined || typeof event.aborted === "boolean") &&
      (event.ms === undefined || integer(event.ms, 0, 86400000)) &&
      (event.runnerMs === undefined || integer(event.runnerMs, 0, 86400000)) &&
      (event.call === undefined || integer(event.call, 1, 10000)) &&
      (event.status === undefined || integer(event.status, 100, 599)) &&
      (event.method === undefined ||
        ["GET", "POST", "PUT", "PATCH", "DELETE", "OTHER"].includes(
          event.method,
        )) &&
      (event.num === undefined || integer(event.num, 0, 10000))
    );
  });
}
function validProcess(value) {
  return (
    value === null ||
    (onlyKeys(value, [
      "outcome",
      "code",
      "signal",
      "durationMs",
      "closed",
      "firstFailure",
      "interruption",
    ]) &&
      hasKeys(value, [
        "outcome",
        "code",
        "signal",
        "durationMs",
        "closed",
        "firstFailure",
        "interruption",
      ]) &&
      [
        "passed",
        "failed",
        "timeout",
        "output-limit",
        "process-error",
        "termination-unconfirmed",
        "signaled",
        "interrupted",
        "unknown",
      ].includes(value.outcome) &&
      (value.code === null || integer(value.code, 0, 2147483647)) &&
      (value.signal === null ||
        [
          "SIGTERM",
          "SIGKILL",
          "SIGINT",
          "SIGHUP",
          "SIGQUIT",
          "SIGABRT",
          "SIGSEGV",
          "unknown",
        ].includes(value.signal)) &&
      integer(value.durationMs, 0, 86400000) &&
      typeof value.closed === "boolean" &&
      (value.firstFailure === null || kinds.includes(value.firstFailure)) &&
      (value.interruption === null ||
        ["timeout", "output-limit", "signal", "cancelled", "unknown"].includes(
          value.interruption,
        )))
  );
}
function validReport(value, stage) {
  if (value === null) return true;
  const validId = (id) =>
    typeof id === "string" &&
    (stage === "compose" ? postgresTestNames.has(id) : idPattern.test(id));
  if (
    !onlyKeys(value, [
      "state",
      "status",
      "selected",
      "executed",
      "passed",
      "failed",
      "skipped",
      "started",
      "unknown",
      "unexecuted",
      "unexecutedIds",
      "lastStarted",
      "extra",
      "failures",
    ]) ||
    !hasKeys(value, [
      "state",
      "status",
      "selected",
      "executed",
      "passed",
      "failed",
      "skipped",
      "unexecuted",
      "unexecutedIds",
      "lastStarted",
      "extra",
      "failures",
    ])
  )
    return false;
  if (!reportStates.includes(value.state)) return false;
  for (const key of ["started", "unknown"])
    if (Object.hasOwn(value, key) && !integer(value[key], 0, 10000))
      return false;
  if (
    value.status !== null &&
    !["passed", "failed", "timedout", "interrupted", "unknown"].includes(
      value.status,
    )
  )
    return false;
  for (const key of [
    "selected",
    "executed",
    "passed",
    "failed",
    "skipped",
    "unexecuted",
    "extra",
  ])
    if (value[key] !== null && !integer(value[key], 0, 10000)) return false;
  if (
    !Array.isArray(value.unexecutedIds) ||
    value.unexecutedIds.length > 10000 ||
    !value.unexecutedIds.every(validId)
  )
    return false;
  if (value.lastStarted !== null && !validId(value.lastStarted)) return false;
  if (!Array.isArray(value.failures) || value.failures.length > 10000)
    return false;
  return value.failures.every(
    (item) =>
      onlyKeys(item, [
        "id",
        "attempts",
        "status",
        "executed",
        "retry",
        "durationMs",
      ]) &&
      validId(item.id) &&
      integer(item.attempts, 0, 100) &&
      testStatuses.includes(item.status) &&
      typeof item.executed === "boolean" &&
      (item.retry === null || integer(item.retry, 0, 20)) &&
      (item.durationMs === null || integer(item.durationMs, 0, 86400000)),
  );
}
function validCleanup(value) {
  return (
    onlyKeys(value, [
      "status",
      "confirmed",
      "remaining",
      "unknownOperations",
      "errors",
    ]) &&
    ["passed", "failed", "unknown", "not-run"].includes(value.status) &&
    typeof value.confirmed === "boolean" &&
    (value.remaining === null ||
      (onlyKeys(value.remaining, [
        "containers",
        "networks",
        "volumes",
        "images",
      ]) &&
        ["containers", "networks", "volumes", "images"].every((key) =>
          integer(value.remaining[key], 0, 10000),
        ))) &&
    integer(value.unknownOperations, 0, 10000) &&
    Array.isArray(value.errors) &&
    value.errors.length <= maxEvents &&
    value.errors.every((entry) =>
      [
        "docker-error",
        "write-failed",
        "inventory-unknown",
        "late-operation",
        "unknown",
      ].includes(entry),
    )
  );
}

/** Project an arbitrary in-memory diagnostic into the closed public contract. */
export function projectDiagnostic(input) {
  if (
    !plainObject(input) ||
    input.schema !== 1 ||
    !stages.includes(input.stage) ||
    !statuses.includes(input.status) ||
    !phases.includes(input.phase)
  )
    throw new Error("invalid-diagnostic-header");
  const output = {
    schema: 1,
    stage: input.stage,
    status: input.status,
    phase: input.phase,
    process:
      input.process === null || input.process === undefined
        ? null
        : plainObject(input.process)
          ? Object.fromEntries(
              [
                "outcome",
                "code",
                "signal",
                "durationMs",
                "closed",
                "firstFailure",
                "interruption",
              ]
                .filter((key) => Object.hasOwn(input.process, key))
                .map((key) => [key, input.process[key]]),
            )
          : input.process,
    report: input.report ?? null,
    primary:
      input.primary === null || input.primary === undefined
        ? null
        : plainObject(input.primary)
          ? Object.fromEntries(
              [...primaryFields, ...primaryOptionalFields, "observation"]
                .filter((key) => Object.hasOwn(input.primary, key))
                .map((key) => [key, input.primary[key]]),
            )
          : input.primary,
    secondary: Array.isArray(input.secondary)
      ? input.secondary
          .slice(0, maxEvents)
          .map((entry) =>
            plainObject(entry)
              ? Object.fromEntries(
                  [...primaryFields, ...primaryOptionalFields, "observation"]
                    .filter((key) => Object.hasOwn(entry, key))
                    .map((key) => [key, entry[key]]),
                )
              : entry,
          )
      : [],
    cleanup: input.cleanup ?? {
      status: "not-run",
      confirmed: false,
      remaining: null,
      unknownOperations: 0,
      errors: [],
    },
    evidence: input.evidence ?? { complete: true, truncated: false },
  };
  if (input.runId && /^[a-f0-9]{12,32}$/.test(input.runId))
    output.runId = input.runId;
  if (input.commit && /^[a-f0-9]{40}$/.test(input.commit))
    output.commit = input.commit;
  if (input.sourceSetId && shaPattern.test(input.sourceSetId))
    output.sourceSetId = input.sourceSetId;
  if (input.images && onlyKeys(input.images, ["runtime", "web", "verify"])) {
    const images = {};
    for (const [role, id] of Object.entries(input.images))
      if (id === null || /^sha256:[a-f0-9]{64}$/.test(id)) images[role] = id;
    output.images = images;
  }
  if (
    input.versions &&
    onlyKeys(input.versions, [
      "node",
      "playwright",
      "dockerClient",
      "dockerServer",
      "compose",
      "buildx",
      "os",
      "arch",
    ])
  ) {
    const versions = {};
    for (const [name, value] of Object.entries(input.versions))
      if (
        value === null ||
        (typeof value === "string" &&
          value.length < 64 &&
          (name === "os"
            ? ["linux", "win32", "darwin"].includes(value)
            : name === "arch"
              ? ["x64", "arm64", "ia32"].includes(value)
              : versionPattern.test(value)))
      )
        versions[name] = value;
    output.versions = versions;
  }
  return validateDiagnostic(output);
}

export function validateDiagnostic(value) {
  if (
    !plainObject(value) ||
    !onlyKeys(value, [
      "schema",
      "stage",
      "status",
      "phase",
      "process",
      "report",
      "primary",
      "secondary",
      "cleanup",
      "evidence",
      "runId",
      "commit",
      "sourceSetId",
      "images",
      "versions",
    ]) ||
    !hasKeys(value, [
      "schema",
      "stage",
      "status",
      "phase",
      "process",
      "report",
      "primary",
      "secondary",
      "cleanup",
      "evidence",
    ]) ||
    value.schema !== 1 ||
    !stages.includes(value.stage) ||
    !statuses.includes(value.status) ||
    !phases.includes(value.phase) ||
    !validProcess(value.process) ||
    !validReport(value.report, value.stage) ||
    !validPrimary(value.primary) ||
    !Array.isArray(value.secondary) ||
    value.secondary.length > maxEvents ||
    !value.secondary.every(validPrimary) ||
    !validCleanup(value.cleanup) ||
    !onlyKeys(value.evidence, ["complete", "truncated", "code"]) ||
    typeof value.evidence.complete !== "boolean" ||
    typeof value.evidence.truncated !== "boolean" ||
    (value.evidence.code !== undefined &&
      ![
        "diagnostics-write-failed",
        "diagnostics-incomplete",
        "sidecar-truncated",
        "sidecar-incomplete",
        "report-invalid",
        "report-missing",
        "report-unreadable",
      ].includes(value.evidence.code))
  )
    throw new Error("invalid-diagnostic-schema");
  const failures = [value.primary, ...value.secondary];
  const ordered =
    value.primary?.sequence === undefined ? value.secondary : failures;
  if (
    ordered.some((failure) => failure?.sequence !== undefined) &&
    ordered.some((failure, index) => failure?.sequence !== index + 1)
  )
    throw new Error("invalid-diagnostic-consistency");
  const observedFailures = failures.filter(
    (failure) => failure?.observation !== undefined,
  );
  if (
    observedFailures.length &&
    (value.stage !== "e2e" ||
      value.status !== "failed" ||
      !["auth-prep", "functional"].includes(value.phase) ||
      observedFailures.some(
        (failure) =>
          (failure.id === "auth-prep") !== (value.phase === "auth-prep") ||
          !["failed", "timedOut", "interrupted"].includes(failure.status),
      ))
  )
    throw new Error("invalid-observation-context");
  if (
    value.runId !== undefined &&
    (typeof value.runId !== "string" || !/^[a-f0-9]{12,32}$/.test(value.runId))
  )
    throw new Error("invalid-diagnostic-run-id");
  if (
    value.commit !== undefined &&
    (typeof value.commit !== "string" || !/^[a-f0-9]{40}$/.test(value.commit))
  )
    throw new Error("invalid-diagnostic-commit");
  if (
    value.sourceSetId !== undefined &&
    (typeof value.sourceSetId !== "string" ||
      !shaPattern.test(value.sourceSetId))
  )
    throw new Error("invalid-diagnostic-source-set");
  if (
    value.images !== undefined &&
    (!onlyKeys(value.images, ["runtime", "web", "verify"]) ||
      Object.values(value.images).some(
        (id) =>
          id !== null &&
          (typeof id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(id)),
      ))
  )
    throw new Error("invalid-diagnostic-image");
  if (
    value.versions !== undefined &&
    (!onlyKeys(value.versions, [
      "node",
      "playwright",
      "dockerClient",
      "dockerServer",
      "compose",
      "buildx",
      "os",
      "arch",
    ]) ||
      Object.entries(value.versions).some(
        ([key, v]) =>
          v !== null &&
          (typeof v !== "string" ||
            v.length >= 64 ||
            !(key === "os"
              ? ["linux", "win32", "darwin"].includes(v)
              : key === "arch"
                ? ["x64", "arm64", "ia32"].includes(v)
                : versionPattern.test(v))),
      ))
  )
    throw new Error("invalid-diagnostic-version");
  if (
    (value.stage === "compose" &&
      value.report?.unknown !== undefined &&
      !validPostgresCounts(value.report)) ||
    (value.status === "passed" &&
      (value.primary !== null ||
        value.secondary.length !== 0 ||
        !["passed", "not-run"].includes(value.cleanup.status) ||
        (value.stage === "compose" &&
          value.report !== null &&
          value.report.status !== "passed") ||
        value.evidence.complete !== true)) ||
    (value.evidence.complete && value.evidence.truncated) ||
    (value.cleanup.confirmed &&
      (value.cleanup.status !== "passed" ||
        (value.cleanup.remaining &&
          Object.values(value.cleanup.remaining).some((n) => n !== 0)) ||
        value.cleanup.unknownOperations !== 0)) ||
    (value.process?.signal && value.process.code !== null) ||
    (value.stage === "compose" &&
      value.commit !== undefined &&
      !/^[a-f0-9]{40}$/.test(value.commit))
  )
    throw new Error("invalid-diagnostic-consistency");
  return value;
}

function validPostgresCounts(report) {
  const { selected, executed, passed, failed, unexecuted, unknown } = report;
  const names = [report.lastStarted, ...report.unexecutedIds];
  const failedNames = report.failures.map(({ id }) => id);
  return (
    [1, 4].includes(selected) &&
    [executed, passed, failed, unexecuted].every(Number.isInteger) &&
    executed === passed + failed &&
    selected === executed + unexecuted &&
    failed === failedNames.length &&
    unexecuted === report.unexecutedIds.length &&
    new Set([...report.unexecutedIds, ...failedNames]).size ===
      unexecuted + failed &&
    unknown <= unexecuted &&
    report.state === (unknown ? "invalid-schema" : "valid") &&
    report.status === (passed === selected ? "passed" : "failed") &&
    (executed === 0) === (report.lastStarted === null) &&
    !report.unexecutedIds.includes(report.lastStarted) &&
    [...names.filter((name) => name !== null), ...failedNames].every((name) =>
      postgresTestNames.has(name),
    ) &&
    report.skipped === 0 &&
    report.extra === 0
  );
}

function locationFrom(error, step, test) {
  const candidates = [
    step?.location && [step.location, "expect"],
    error?.location && [error.location, "error"],
    test?.location && [test.location, "declaration"],
  ].filter(Boolean);
  for (const [loc, source] of candidates) {
    const file = String(loc.file ?? "")
      .replaceAll("\\", "/")
      .replace(/^.*?frontend\//, "frontend/");
    if (
      safeLocation(
        file,
        loc.line,
        Number.isInteger(loc.column) ? loc.column : null,
      )
    )
      return {
        file,
        line: loc.line,
        column: Number.isInteger(loc.column) ? loc.column : null,
        source,
      };
  }
  return { file: null, line: null, column: null, source: null };
}

function findTerminalExpect(result) {
  const errors = Array.isArray(result.errors) ? result.errors : [];
  const stepsFound = [];
  function walk(steps) {
    for (const step of steps ?? []) {
      if (step.category === "expect" && step.error) stepsFound.push(step);
      walk(step.steps);
    }
  }
  walk(result.steps);
  const identical = stepsFound.find((step) =>
    errors.some((error) => error === step.error),
  );
  if (identical) return identical;
  const normalize = (message) =>
    typeof message === "string"
      ? message.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      : null;
  const terminal = errors[0];
  const normalized = normalize(terminal?.message);
  if (!normalized) return null;
  const origin = locationFrom(terminal, null, null);
  if (!origin.file || origin.line === null || origin.column === null)
    return null;
  const matches = stepsFound.filter((step) => {
    if (normalize(step.error?.message) !== normalized) return false;
    const candidate = locationFrom(step.error, step, null);
    return (
      candidate.file !== null &&
      candidate.line !== null &&
      candidate.column !== null &&
      candidate.file === origin.file &&
      candidate.line === origin.line &&
      candidate.column === origin.column
    );
  });
  return matches.length === 1 ? matches[0] : null;
}

export function projectFailure({ id = null, result, test, global = false }) {
  const status = testStatuses.includes(result?.status) ? result.status : null;
  const expectStep = !global ? findTerminalExpect(result ?? {}) : null;
  const error = expectStep?.error ?? (global ? result : result?.errors?.[0]);
  const loc = locationFrom(error, expectStep, test);
  const normalizedMessage =
    typeof error?.message === "string"
      ? error.message.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
      : null;
  const matcherMatch =
    expectStep && typeof error?.message === "string"
      ? normalizedMessage.match(/expect(?:\([^\r\n]*?\))?\.(to[A-Za-z]+)\(/)
      : null;
  const matcher =
    matcherMatch && matcherNames.has(matcherMatch[1]) ? matcherMatch[1] : null;
  let kind = global
    ? "global"
    : status === "timedOut"
      ? "timeout"
      : status === "interrupted"
        ? "process"
        : expectStep && matcher
          ? "assertion"
          : "unknown";
  if (status === "failed" && !expectStep && !global) kind = "unknown";
  return {
    kind,
    id: global ? null : id,
    retry: Number.isInteger(result?.retry) ? result.retry : null,
    status,
    matcher: kind === "assertion" ? matcher : null,
    file: loc.file,
    line: loc.line,
    column: loc.column,
    source: loc.source,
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
  };
}

export function formatDiagnosticSummary(value) {
  const lines = [];
  const p = value.primary;
  if (p) {
    const place = p.file
      ? ` ${p.file}:${p.line}${p.column ? `:${p.column}` : ""}`
      : "";
    const id = p.id ? ` id=${p.id}` : "";
    const matcher = p.matcher ? ` matcher=${p.matcher}` : "";
    const operation = p.operation ? ` operation=${p.operation}` : "";
    const sqlState = p.sqlState ? ` sqlstate=${p.sqlState}` : "";
    const test = p.test ? ` test=${p.test}` : "";
    const exit =
      value.process?.code === null || value.process?.code === undefined
        ? ""
        : ` exit=${value.process.code}`;
    lines.push(
      `${value.stage} ${value.phase} failed kind=${p.kind}${id}${test}${operation}${matcher}${place}${sqlState}${exit}`,
    );
  } else if (value.status !== "passed")
    lines.push(`${value.stage} ${value.phase} ${value.status}`);
  if (value.cleanup.status === "failed")
    lines.push(`${value.stage} cleanup failed`);
  if (value.evidence.code) lines.push(`${value.stage} ${value.evidence.code}`);
  return lines.slice(0, 20).join("\n");
}

async function safeReadJson(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > maxSummaryBytes)
    throw new Error("invalid-diagnostic-file");
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      opened.ino !== info.ino ||
      opened.dev !== info.dev ||
      opened.size > maxSummaryBytes
    )
      throw new Error("invalid-diagnostic-file");
    const bytes = await handle.readFile();
    if (bytes.length > maxSummaryBytes)
      throw new Error("invalid-diagnostic-file");
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    await handle.close();
  }
}

export async function writeDiagnostic(path, input) {
  const projected = projectDiagnostic(input);
  let serialized = JSON.stringify(projected) + "\n";
  if (Buffer.byteLength(serialized) > maxSummaryBytes) {
    projected.secondary = [];
    if (projected.report) {
      projected.report.failures = projected.report.failures.slice(0, 64);
      projected.report.unexecutedIds = projected.report.unexecutedIds.slice(
        0,
        128,
      );
    }
    projected.evidence = {
      complete: false,
      truncated: true,
      code: "diagnostics-incomplete",
    };
    serialized = JSON.stringify(projected) + "\n";
  }
  if (Buffer.byteLength(serialized) > maxSummaryBytes)
    throw new Error("diagnostic-too-large");
  await writeExclusive(path, serialized);
  return projected;
}

async function writeExclusive(path, serialized) {
  const parent = await lstat(resolve(path, ".."));
  if (!parent.isDirectory() || parent.isSymbolicLink())
    throw new Error("invalid-diagnostic-directory");
  const temp = `${path}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temp, "wx", 0o600);
    await handle.writeFile(serialized, { encoding: "utf8" });
    await handle.sync();
    await handle.close();
    handle = undefined;
    await link(temp, path);
    await rm(temp, { force: true });
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export const artifactChannel = "HOLOTES_E2E_ARTIFACT_RESULT_DIR";
const artifactResultFile = "image.json";
const maxArtifactBytes = 256;

function artifactRecord(target, id, state) {
  if (
    !["verify", "runtime"].includes(target) ||
    typeof id !== "string" ||
    !imageIdPattern.test(id) ||
    id.length !== 71 ||
    !["built", "available"].includes(state)
  )
    throw new Error("invalid-artifact-record");
  return JSON.stringify({ target, id, state }) + "\n";
}

async function artifactDirectory(path) {
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    !isAbsolute(path) ||
    !/^holotes-artifact-[A-Za-z0-9]{6}$/.test(basename(path)) ||
    (await realpath(path)) !== path ||
    (process.platform !== "win32" && (info.mode & 0o077) !== 0)
  )
    throw new Error("invalid-artifact-directory");
  return info;
}

export async function writeArtifactResult(directory, target, { id, state }) {
  await artifactDirectory(directory);
  await writeExclusive(
    join(directory, artifactResultFile),
    artifactRecord(target, id, state),
  );
}

function sameFile(current, original) {
  return current.dev === original.dev && current.ino === original.ino;
}

async function readArtifactResult(directory, original, target, expected) {
  const current = await artifactDirectory(directory);
  const entries = await readdir(directory);
  if (
    !sameFile(current, original) ||
    entries.length !== 1 ||
    entries[0] !== artifactResultFile
  )
    throw new Error("invalid-artifact-directory");
  const path = join(directory, artifactResultFile);
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size > maxArtifactBytes)
    throw new Error("invalid-artifact-file");
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    if (
      !opened.isFile() ||
      !sameFile(opened, info) ||
      opened.nlink !== 1 ||
      opened.size > maxArtifactBytes
    )
      throw new Error("invalid-artifact-file");
    const bytes = Buffer.alloc(maxArtifactBytes + 1);
    const { bytesRead } = await handle.read(bytes);
    if (
      bytesRead !== opened.size ||
      bytesRead > maxArtifactBytes ||
      !sameFile(await artifactDirectory(directory), original)
    )
      throw new Error("invalid-artifact-file");
    const text = bytes.toString("utf8", 0, bytesRead);
    const value = JSON.parse(text);
    if (
      text !== artifactRecord(target, value?.id, value?.state) ||
      (expected.id && value.id !== expected.id) ||
      (expected.state && value.state !== expected.state)
    )
      throw new Error("invalid-artifact-record");
    return value.id;
  } finally {
    await handle.close();
  }
}

export async function withArtifactResult(parent, target, expected, child) {
  const directory = await mkdtemp(
    join(await realpath(parent), "holotes-artifact-"),
  );
  const original = await artifactDirectory(directory);
  try {
    const result = await child(directory);
    if (result.outcome === "passed") {
      try {
        result.artifact = await readArtifactResult(
          directory,
          original,
          target,
          expected,
        );
      } catch {
        result.outcome = "failed";
        result.code = 1;
        result.stderr = "artifact-result-invalid\n";
      }
    }
    return result;
  } finally {
    const current = await lstat(directory).catch(() => null);
    if (current?.isDirectory() && sameFile(current, original))
      await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

export async function finalizePublicDiagnostics(
  inputDir,
  outputDir,
  emit = true,
  stageDir = null,
) {
  let inputStat;
  try {
    inputStat = await lstat(inputDir);
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (emit)
        for (const stage of stages)
          process.stderr.write(`${stage} diagnostics-missing\n`);
      throw new Error("diagnostics-missing");
    }
    throw error;
  }
  if (!inputStat.isDirectory() || inputStat.isSymbolicLink())
    throw new Error("invalid-public-directory");
  await mkdir(outputDir, { recursive: false, mode: 0o700 });
  const outputStat = await lstat(outputDir);
  if (!outputStat.isDirectory() || outputStat.isSymbolicLink())
    throw new Error("invalid-upload-directory");
  const safe = [];
  let invalid = false;
  const names = ["verify.json", "runtime.json", "compose.json", "e2e.json"];
  const started = new Set();
  let invalidStageMarker = false;
  if (stageDir) {
    const stageInfo = await lstat(stageDir);
    if (!stageInfo.isDirectory() || stageInfo.isSymbolicLink())
      throw new Error("invalid-stage-directory");
    for (const stage of stages) {
      try {
        const marker = await safeReadJson(join(stageDir, `${stage}.json`));
        if (
          !onlyKeys(marker, ["state", "exit"]) ||
          !["started", "finished"].includes(marker.state) ||
          (marker.state === "finished" && !integer(marker.exit, 0, 2147483647))
        )
          throw new Error("invalid-stage-marker");
        started.add(stage);
      } catch (error) {
        if (error?.code !== "ENOENT") {
          invalidStageMarker = true;
          break;
        }
      }
    }
  }
  for (const name of names) {
    const stage = name.slice(0, -5);
    if (stageDir && !started.has(stage)) {
      try {
        await lstat(join(inputDir, name));
        invalid = true;
      } catch (error) {
        if (error?.code !== "ENOENT") invalid = true;
      }
      continue;
    }
    const source = join(inputDir, name);
    let target;
    let targetCreated = false;
    try {
      const value = validateDiagnostic(await safeReadJson(source));
      if (basename(source) !== name || value.stage !== name.slice(0, -5))
        throw new Error("diagnostic-stage-mismatch");
      const bytes = JSON.stringify(value) + "\n";
      if (Buffer.byteLength(bytes) > maxSummaryBytes)
        throw new Error("diagnostic-too-large");
      target = join(outputDir, name);
      const handle = await open(target, "wx", 0o600);
      targetCreated = true;
      try {
        await handle.writeFile(bytes, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      safe.push(value);
      if (emit) {
        const summary = formatDiagnosticSummary(value);
        if (summary) process.stderr.write(summary + "\n");
      }
    } catch (error) {
      if (targetCreated) await rm(target, { force: true }).catch(() => {});
      if (error?.code === "ENOENT") {
        if (emit)
          process.stderr.write(`${name.slice(0, -5)} diagnostics-missing\n`);
        if (started.has(name.slice(0, -5))) invalid = true;
        continue;
      }
      invalid = true;
      if (emit)
        process.stderr.write(`${name.slice(0, -5)} diagnostics-invalid\n`);
    }
  }
  if (invalid || invalidStageMarker || safe.length === 0) {
    throw new Error("diagnostics-incomplete");
  }
  return safe.length;
}

export async function readSourceSetId(path, stage) {
  if (!["verify", "runtime"].includes(stage))
    throw new Error("invalid-diagnostic-stage");
  const value = validateDiagnostic(await safeReadJson(path));
  if (
    value.stage !== stage ||
    typeof value.sourceSetId !== "string" ||
    !shaPattern.test(value.sourceSetId)
  )
    throw new Error("invalid-source-set-id");
  return value.sourceSetId;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (
    process.argv[2] === "--finalize" &&
    (process.argv.length === 5 || process.argv.length === 6)
  ) {
    try {
      const count = await finalizePublicDiagnostics(
        resolve(process.argv[3]),
        resolve(process.argv[4]),
        true,
        process.argv[5] ? resolve(process.argv[5]) : null,
      );
      if (!count) process.stderr.write("diagnostics no-valid-files\n");
    } catch {
      process.stderr.write("diagnostics finalize-failed\n");
      process.exitCode = 1;
    }
  } else if (
    process.argv[2] === "--source-set-id" &&
    process.argv.length === 5
  ) {
    try {
      process.stdout.write(
        (await readSourceSetId(resolve(process.argv[3]), process.argv[4])) +
          "\n",
      );
    } catch {
      process.stderr.write("diagnostic-source-set-unavailable\n");
      process.exitCode = 1;
    }
  } else {
    process.stderr.write("diagnostics invalid-command\n");
    process.exitCode = 2;
  }
}

export async function savePublicDiagnostic({
  diagnostic,
  plan,
  id,
  outputDirectory,
  failure,
  finalCleanupErrors,
  ownership,
  temporaryImages,
  standAttempted,
  runtimeImage,
  webImage,
  resolvedArtifacts,
  environment = process.env,
}) {
  const stage = plan.prepare ?? plan.verifyArtifact;
  const stageName = ["verify", "runtime"].includes(stage) ? stage : "e2e";
  const processData = diagnostic.playwright?.process ?? null;
  const direct = diagnostic.results?.[diagnostic.failedCheckId];
  const primary =
    diagnostic.playwright?.primary ??
    (failure === undefined
      ? null
      : {
          kind:
            direct?.status === "timedOut" || processData?.outcome === "timeout"
              ? "timeout"
              : direct?.assertion
                ? "assertion"
                : "unknown",
          id: diagnostic.failedCheckId ?? null,
          retry: diagnostic.failedCheckId ? 0 : null,
          status: direct?.status ?? null,
          matcher: null,
          file: null,
          line: null,
          column: null,
          source: null,
          operation: null,
          service: null,
          exit: Number.isInteger(diagnostic.playwright?.process?.code)
            ? diagnostic.playwright.process.code
            : null,
          code: ["output-limit", "timeout", "spawn-error"].includes(
            diagnostic.playwright?.process?.outcome,
          )
            ? diagnostic.playwright.process.outcome
            : "unknown",
          sqlState: null,
          health: null,
          oomKilled: null,
          expectedStatus: null,
          actualStatus: null,
          test: null,
        });
  const cleanupConfirmed =
    diagnostic.cleanup === "passed" &&
    finalCleanupErrors.length === 0 &&
    ownership.unresolved().length === 0;
  const cleanupInventory = diagnostic.ownership?.inventory;
  const remaining =
    cleanupInventory &&
    ["containers", "networks", "volumes"].every((key) =>
      Array.isArray(cleanupInventory[key]?.resources),
    )
      ? {
          containers: cleanupInventory.containers.resources.length,
          networks: cleanupInventory.networks.resources.length,
          volumes: cleanupInventory.volumes.resources.length,
          images: temporaryImages.size,
        }
      : null;
  const cleanupCodes = [];
  if (ownership.unresolved().length) cleanupCodes.push("late-operation");
  if (!remaining) cleanupCodes.push("inventory-unknown");
  if (finalCleanupErrors.length && !cleanupCodes.length)
    cleanupCodes.push("docker-error");
  const input = {
    schema: 1,
    stage: stageName,
    status:
      failure === undefined && diagnostic.status === "passed"
        ? "passed"
        : failure === undefined
          ? "incomplete"
          : "failed",
    phase:
      diagnostic.failurePhase ??
      diagnostic.playwright?.phase ??
      diagnostic.currentPhase,
    process: processData,
    report: diagnostic.playwright?.report ?? null,
    primary,
    secondary: diagnostic.playwright?.secondary ?? [],
    cleanup: {
      status:
        diagnostic.cleanup === "passed"
          ? "passed"
          : diagnostic.cleanup === "failed"
            ? "failed"
            : !standAttempted
              ? "not-run"
              : "unknown",
      confirmed: cleanupConfirmed,
      remaining,
      unknownOperations: ownership.unresolved().length,
      errors: cleanupCodes,
    },
    evidence: {
      complete:
        failure === undefined
          ? diagnostic.collectionFailed !== true &&
            diagnostic.playwright?.truncated !== true
          : diagnostic.playwright?.evidenceComplete === true &&
            diagnostic.collectionFailed !== true,
      truncated: diagnostic.playwright?.truncated === true,
      ...(diagnostic.playwright?.evidenceCode
        ? { code: diagnostic.playwright.evidenceCode }
        : diagnostic.collectionFailed ||
            (failure !== undefined && !diagnostic.playwright)
          ? { code: "diagnostics-incomplete" }
          : {}),
    },
    runId: id.match(/[a-f0-9]{12}$/)?.[0],
    commit: environment.GITHUB_SHA,
    sourceSetId: diagnostic.sourceSetId,
    images: {
      runtime:
        runtimeImage ??
        (plan.prepare === "runtime"
          ? (resolvedArtifacts?.runtime?.id ?? null)
          : null),
      web: webImage ?? null,
      verify:
        plan.prepare === "verify" || plan.verifyArtifact === "verify"
          ? (resolvedArtifacts?.verify?.id ?? null)
          : null,
    },
    versions: {
      node: process.version,
      playwright: diagnostic.checks?.playwright ?? null,
      os: process.platform,
      arch: process.arch,
    },
  };
  const target =
    environment.GITHUB_ACTIONS === "true" && environment.RUNNER_TEMP
      ? join(environment.RUNNER_TEMP, "holotes-public", `${stageName}.json`)
      : join(outputDirectory, "diagnostics-v1.json");
  try {
    const projected = projectDiagnostic(input);
    await writeDiagnostic(target, projected);
    const summary = formatDiagnosticSummary(projected);
    if (summary) console.error(summary);
  } catch {
    diagnostic.diagnosticsWriteFailed = true;
    console.error("diagnostics-write-failed");
    if (failure === undefined) {
      failure = new Error("diagnostics-write-failed");
      diagnostic.status = "failed";
      diagnostic.exitCode = 1;
    }
  }
  return failure;
}
