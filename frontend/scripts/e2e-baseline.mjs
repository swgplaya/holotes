// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { jobStories } from "./e2e-plan.mjs";
import { checks } from "./e2e-infrastructure.mjs";
import {
  timers,
  scenarios,
  externalTemporal,
  unresolved,
  routes,
} from "./e2e-budgets.mjs";

/** @type {Record<string,string>} */
const budgets = {
  preview: "importRequest",
  confirm: "importRequest",
  profile: "profile",
  clearEnqueue: "clearRequest",
  clearPoll: "clearRequest",
  terminal: "terminal",
  rulesEnqueue: "importRequest",
  rulesPoll: "rulesPollRequest",
  observerDrain: "observerDrain",
  read: "read",
};
/** @param {boolean} failed @param {boolean} complete */
const status = (failed, complete) =>
  failed ? "FAIL" : complete ? "PASS" : "INCONCLUSIVE";
/** @param {unknown} n @returns {n is number} */
const valid = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0;

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const serverOperation =
  /^(elapsed_ms|parse_ms|queue_wait_ms|begin_ms|lock_wait_ms|commit_ms|facts_ms|links_ms|chunk-(facts|links|conflicts|prepare)|sqlFailure)$/;
const fixture =
  /^fixture-(begin|open|context|page|navigation|login|csrf|users|context-close|close|audit|cancel|contexts|stop)$/;
export const clientRuleDiagnosticIds = Object.freeze([
  "jobs-unavailable-locks",
  "jobs-unavailable-storage",
  "jobs-post-failure",
  "jobs-submit-forbidden",
  "jobs-poll-invalid",
  "jobs-poll-forbidden",
]);
const request = /^(preview|confirm|(?:clear|rules)(?:Poll|Enqueue))$/;
// Reject unknown fields before copying anything from the shared event stream.
/** @param {Record<string,any>} e */
function validEvent(e) {
  for (const [key, value] of Object.entries(e)) {
    switch (key) {
      case "scenario":
        if (typeof value !== "string" || !Object.hasOwn(scenarios, value))
          return false;
        break;
      case "operation":
        if (typeof value !== "string") return false;
        break;
      case "jobId":
      case "generation":
        if (typeof value !== "string" || !uuid.test(value)) return false;
        break;
      case "requestId":
        if (typeof value !== "string" || !/^[a-f0-9]{32}$/.test(value))
          return false;
        break;
      case "state":
        if (!["queued", "running", "failed", "succeeded"].includes(value))
          return false;
        break;
      case "outcome":
        if (
          ![
            "passed",
            "failed",
            "interrupted",
            "timedOut",
            "completed",
            "error",
            "collector-error",
          ].includes(value)
        )
          return false;
        break;
      case "cancellation":
        if (!["client", "unknown"].includes(value)) return false;
        break;
      case "sqlstate":
        if (typeof value !== "string" || !/^[0-9A-Z]{5}$/.test(value))
          return false;
        break;
      case "lost":
      case "assertion":
      case "performanceAssertion":
        if (typeof value !== "boolean") return false;
        break;
      case "durationMs":
      case "remainingMs":
      case "lowerMs":
      case "parentMs":
        if (!valid(value)) return false;
        break;
      case "http":
        if (!Number.isInteger(value) || value < 100 || value > 599)
          return false;
        break;
      case "series":
      case "attempt":
      case "chunk":
      case "rows":
      case "bytes":
      case "retry":
      case "reads":
        if (!Number.isSafeInteger(value) || value < 0) return false;
        break;
      default:
        return false;
    }
  }
  const op = e.operation;
  if (e.remainingMs !== undefined && (!e.scenario || !fixture.test(op)))
    return false;
  if (op === "profileCount" || op === "clearRequestCount")
    return (
      e.retry === 0 &&
      Number.isInteger(e.reads) &&
      (op === "profileCount"
        ? ["import-measurements", "import-performance-standard"].includes(
            e.scenario,
          ) && [1, 2, 3, 4].includes(e.series)
        : scenarios[e.scenario]?.phase === "clear" && e.series === undefined)
    );
  if (!op || (op !== "sqlFailure" && !valid(e.durationMs))) return false;
  if (!e.scenario)
    return (
      ![
        "series",
        "attempt",
        "retry",
        "jobId",
        "generation",
        "assertion",
        "performanceAssertion",
      ].some((k) => Object.hasOwn(e, k)) &&
      serverOperation.test(op) &&
      !!e.requestId &&
      (op === "sqlFailure"
        ? !!e.sqlstate
        : !e.sqlstate && ["completed", "error"].includes(e.outcome)) &&
      (op.startsWith("chunk-")
        ? Number.isInteger(e.chunk) && e.chunk > 0 && e.rows > 0 && e.bytes >= 0
        : e.chunk === undefined)
    );
  const phase = scenarios[e.scenario].phase;
  if (
    (e.generation && !fixture.test(op)) ||
    (e.jobId &&
      ![
        phase + "Poll",
        phase + "Total",
        "terminal",
        phase + "Enqueue",
      ].includes(op)) ||
    (op !== "scenario" &&
      (e.assertion !== undefined || e.performanceAssertion !== undefined)) ||
    (phase !== "import" && (e.series !== undefined || e.attempt !== undefined))
  )
    return false;
  if (e.sqlstate || (e.retry ?? 0) !== 0 || (e.requestId && !request.test(op)))
    return false;
  if (op === "scenario")
    return (
      ["passed", "failed", "timedOut", "interrupted"].includes(e.outcome) &&
      !!e.lost === ["timedOut", "interrupted"].includes(e.outcome)
    );
  if (fixture.test(op))
    return !!e.generation && ["passed", "error"].includes(e.outcome);
  if (request.test(op) && !e.lost && (!e.requestId || !e.http)) return false;
  if (phase === "import")
    return (
      ["preview", "confirm", "profile", "importCleanup"].includes(op) &&
      [1, 2, 3, 4].includes(e.series) &&
      (op === "confirm" ? [1, 2].includes(e.attempt) : e.attempt === undefined)
    );
  if (!["rules", "clear"].includes(phase)) return false;
  if (op === "observerDrain")
    return (
      Number.isInteger(e.reads) &&
      ["passed", "collector-error"].includes(e.outcome)
    );
  if (op === "read" || op === phase + "Enqueue") return true;
  return (
    [phase + "Poll", phase + "Total", "terminal"].includes(op) &&
    !!e.jobId &&
    (op !== "terminal" || (valid(e.lowerMs) && e.lowerMs <= e.durationMs))
  );
}

/** @param {{originalMs:number|null}} key
 * @param {Array<{durationMs:number,lost?:boolean,exceeded:boolean|null,parentExhausted:boolean}>} samples */
function summarize(key, samples) {
  const completed = samples.filter((e) => !e.lost);
  const censored = samples.filter((e) => e.lost);
  const values = completed.map((e) => e.durationMs).sort((a, b) => a - b);
  const n = values.length;
  /** @param {number} p */
  const rank = (p) => (n ? values[Math.ceil(p * n) - 1] : null);
  const exceeded = completed.filter((e) => e.exceeded).length;
  const proven = censored.filter((e) => e.exceeded).length;
  return {
    ...key,
    n,
    p50: rank(0.5),
    p95: rank(0.95),
    p99: rank(0.99),
    max: rank(1),
    unstableTail: n > 0 && n < 100,
    exceeded,
    share: n && key.originalMs !== null ? exceeded / n : null,
    censored: censored.length,
    proven,
    unknown: censored.length - proven,
    parentExhausted: samples.filter((e) => e.parentExhausted).length,
  };
}

/** @param {{runId:string,outputDirectory:string,eventFile:string,classification?:object,images:object,extended?:boolean,
 * diagnostic:{jobs?:string,scenarios?:{selected:string[],requested:string[],prerequisites:string[]},
 * results?:Record<string,{executed:boolean,status:string,assertion?:boolean}>,failedCheckId?:string,processLogWriteFailed?:boolean,
 * collectionFailed?:boolean,failedCheck?:string,controlErrors?:unknown[],cleanup:string,
 * lifecycle?:Array<{phase:string,operation?:string,generation?:string,durationMs:number,state:string,budgetMs:number,interruption?:string}>,
 * status:string,exitCode:number,sourceSetId?:string,node:string,checks:{playwright?:string}}}} options */
export async function baseline({
  runId,
  outputDirectory,
  eventFile,
  diagnostic: d,
  extended = false,
  classification,
  images,
}) {
  const gaps = new Set();
  const supplied = d.scenarios?.selected ?? [];
  const selected = [
    ...new Set(
      supplied.filter(
        (id) =>
          Object.hasOwn(scenarios, id) &&
          scenarios[id].kind !== "temporal" &&
          (!extended || scenarios[id].kind !== "mixed"),
      ),
    ),
  ];
  const planned = [
    ...(d.scenarios?.requested ?? []),
    ...(d.scenarios?.prerequisites ?? []),
  ];
  if (
    selected.length !== supplied.length ||
    (selected.some((id) => id !== "setup") && !selected.includes("setup")) ||
    (selected.some((id) => !["setup", "auth-prep"].includes(id)) &&
      !selected.includes("auth-prep")) ||
    planned.length !== selected.length ||
    selected.some((id) => !planned.includes(id))
  )
    gaps.add("selection");
  /** @type {Array<{scenario:string, operation:string, phase:string, series?:number,
   * outcome?:string, state?:string, lost?:boolean, assertion?:boolean,
   * performanceAssertion?:boolean, exceeded?:boolean|null, originalMs?:number|null,
   * runId:string, cause?:string, sqlstate?:string, jobId?:string, reads?:number, requestId?:string, attempt?:number,http?:number,generation?:string,rows?:number,chunk?:number}>} */
  const raw = [];
  const groups = new Map();
  let collectorFailed = Boolean(d.processLogWriteFailed || d.collectionFailed);
  let infrastructureFailed = Boolean(
    d.failedCheck ||
    (d.failedCheckId && !d.results?.[d.failedCheckId]?.assertion) ||
    d.controlErrors?.length ||
    d.cleanup === "failed",
  );
  if (!classification || !selected.length) gaps.add("selection");
  /** @param {string} path */
  async function lines(path) {
    let data;
    try {
      data = await readFile(path, "utf8");
    } catch {
      collectorFailed = true;
      return [];
    }
    const records = [];
    for (const line of data.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === "object" && !Array.isArray(obj))
          records.push(obj);
        else collectorFailed = true;
      } catch {
        collectorFailed = true;
      }
    }
    return records;
  }
  /** @param {{scenario:string,phase:string,operation:string,durationMs:number,parentMs?:number,
   * outcome?:string, lost?:boolean,series?:number,attempt?:number,retry?:number,http?:number,
   * state?:string,rows?:number,bytes?:number,exit?:number,signal?:string,cancellation?:string}} event */
  function add(
    event,
    timer = event.scenario === "import-performance-standard" &&
    ["preview", "confirm"].includes(event.operation)
      ? "bank"
      : budgets[event.operation],
    limit = timers[timer]?.originalMs ?? null,
  ) {
    if (!valid(event.durationMs)) {
      collectorFailed = true;
      return;
    }
    const comparison = timers[timer]?.comparison ?? null;
    const parentMs = valid(event.parentMs) ? event.parentMs : null;
    const requestCap =
      event.operation === "clearPoll"
        ? timers.clearPoll.originalMs
        : extended &&
            timer === "phase" &&
            ["functional", "import"].includes(event.phase) &&
            limit !== null
          ? limit * 100
          : extended &&
              event.scenario === "import-performance-standard" &&
              timer === "bank" &&
              limit !== null
            ? limit * 100
            : limit;
    const effectiveMs =
      parentMs === null
        ? requestCap
        : requestCap === null
          ? parentMs
          : Math.min(requestCap, parentMs);
    const exceeded =
      limit === null
        ? null
        : comparison === "<"
          ? event.durationMs >= limit
          : event.durationMs > limit;
    const parentExhausted = parentMs !== null && event.durationMs >= parentMs;
    const key = {
      scenario: event.scenario,
      phase: event.phase,
      series: event.series,
      operation: event.operation,
      attempt: event.attempt ?? 1,
      retry: event.retry ?? 0,
      outcome: event.outcome ?? "completed",
      http: event.http,
      state: event.state,
      rows: event.rows,
      bytes: event.bytes,
      timer,
      originalMs: limit,
      comparison,
    };
    const row = {
      runId,
      ...event,
      ...key,
      ...(event.lost ? { observationLowerBoundMs: event.durationMs } : {}),
      ...(event.http && event.http >= 400 ? { cause: "unknown" } : {}),
      effectiveMs,
      parentMs,
      parentExhausted,
      exceeded,
      excessMs: limit === null ? null : Math.max(0, event.durationMs - limit),
      multiple: limit ? event.durationMs / limit : null,
      limiting:
        parentMs !== null && (requestCap === null || parentMs < requestCap)
          ? "parent"
          : event.operation === "clearPoll"
            ? "clearPoll"
            : (timer ?? null),
    };
    raw.push(row);
    const id = JSON.stringify(key);
    if (!groups.has(id)) groups.set(id, { key, samples: [] });
    groups.get(id).samples.push(row);
    if (row.lost) gaps.add(event.scenario + ":interrupted");
    if (row.outcome === "collector-error") collectorFailed = true;
  }
  const input = (await lines(eventFile)).filter((e) => {
    if (validEvent(e)) return true;
    collectorFailed = true;
    return false;
  });
  const byRequest = new Map();
  const owners = new Map();
  const seen = new Set();
  const jobs = new Map();
  const counts = new Map();
  for (const event of input) {
    if (!event.scenario) continue;
    if (
      !selected.includes(event.scenario) ||
      typeof event.operation !== "string"
    ) {
      collectorFailed = true;
      continue;
    }
    const phase = scenarios[event.scenario].phase;
    if (["profileCount", "clearRequestCount"].includes(event.operation)) {
      const key = event.scenario + ":" + (event.series ?? 0);
      if (counts.has(key)) collectorFailed = true;
      counts.set(key, event.reads);
      continue;
    }
    if (!["read", "profile", phase + "Poll"].includes(event.operation)) {
      const key = JSON.stringify([
        event.scenario,
        event.operation,
        event.series,
        event.attempt,
      ]);
      if (seen.has(key)) {
        collectorFailed = true;
        continue;
      }
      seen.add(key);
    }
    if (event.requestId) {
      if (byRequest.has(event.requestId)) {
        gaps.add(event.scenario + ":duplicate-request");
        collectorFailed = true;
        continue;
      }
      byRequest.set(event.requestId, event);
    }
    for (const [map, key] of [
      [owners, event.generation],
      [jobs, event.jobId],
    ]) {
      if (!key) continue;
      if (map.has(key) && map.get(key) !== event.scenario)
        collectorFailed = true;
      else map.set(key, event.scenario);
    }
    if (event.operation.startsWith("fixture-") && event.outcome === "error")
      infrastructureFailed = true;
    add({
      ...event,
      phase,
      outcome:
        event.outcome ??
        (event.lost ? "unknown" : event.http >= 400 ? "error" : "completed"),
    });
  }
  // The outer HTTP span includes middleware. A chunk includes driver and transfer.
  // Neither is a measurement of the inner TimeoutLayer or statement_timeout.
  for (const e of input) {
    if (e.scenario) continue;
    const client = byRequest.get(e.requestId);
    const key = JSON.stringify([e.requestId, e.operation, e.chunk]);
    if (
      !client ||
      !["preview", "confirm"].includes(client.operation) ||
      seen.has(key) ||
      (e.http && e.http !== client.http)
    ) {
      collectorFailed = true;
      continue;
    }
    seen.add(key);
    const { scenario, series, attempt, retry, operation } = client;
    const base = {
      scenario,
      series,
      attempt,
      retry,
      phase: scenarios[scenario].phase,
      requestId: e.requestId,
    };
    if (e.sqlstate) {
      raw.push({
        runId,
        ...base,
        operation: "sqlFailure",
        sqlstate: e.sqlstate,
        cause: "unknown",
      });
      continue;
    }
    add({
      ...base,
      ...e,
      outcome: e.http >= 400 ? "error" : e.outcome,
      operation: operation + "." + e.operation,
    });
  }
  for (const p of await lines(join(outputDirectory, "processes.jsonl"))) {
    const match =
      /^Playwright (run|list) (all|setup|auth-prep|functional|jobs|import|rules|clear)$/.exec(
        p.phase,
      );
    if (!match) {
      if (typeof p.phase !== "string" || /^Playwright (run|list)/.test(p.phase))
        collectorFailed = true;
      continue;
    }
    if (
      p.runId !== runId ||
      typeof p.closed !== "boolean" ||
      ![
        "passed",
        "failed",
        "termination-unconfirmed",
        "process-error",
        "signaled",
        "timeout",
        "cancelled",
        "output-limit",
        "output-handler-error",
      ].includes(p.outcome) ||
      (p.signal != null &&
        (typeof p.signal !== "string" || !/^SIG[A-Z]+$/.test(p.signal))) ||
      (p.code != null && !Number.isInteger(p.code)) ||
      (p.interruption !== undefined &&
        !["timeout", "cancelled"].includes(p.interruption)) ||
      seen.has(p.phase)
    ) {
      collectorFailed = true;
      continue;
    }
    seen.add(p.phase);
    const [, action, phase] = match;
    const count = selected.filter(
      (id) =>
        !Object.hasOwn(checks, id) &&
        (action === "run" && jobStories.includes(id)
          ? "jobs"
          : scenarios[id].phase) === phase,
    ).length;
    if (!count && !(phase === "all" && action === "list")) {
      collectorFailed = true;
      continue;
    }
    const limit =
      action === "list"
        ? timers.list.originalMs
        : phase === "jobs"
          ? 60000
          : Number(timers.phase.originalMs) +
            count *
              Number(
                timers[
                  phase === "functional" ? "functionalCase" : "benchmarkCase"
                ].originalMs,
              );
    if (
      p.interruption ||
      !p.closed ||
      (action === "list" && p.outcome !== "passed")
    )
      infrastructureFailed = true;
    add(
      {
        phase,
        scenario: "runner",
        operation: action,
        durationMs: p.durationMs,
        exit: p.code,
        signal: p.signal,
        outcome: p.outcome,
        lost: Boolean(p.interruption) || !p.closed,
        cancellation: p.interruption,
        parentMs: p.parentStartMs,
      },
      action === "list" ? "list" : "phase",
      limit,
    );
  }
  for (const phase of new Set([
    "all",
    ...selected
      .filter((id) => !Object.hasOwn(checks, id))
      .map((id) => scenarios[id].phase),
  ]))
    if (!seen.has("Playwright list " + phase)) gaps.add(phase + ":list");
  for (const entry of d.lifecycle ?? []) {
    if (
      (entry.phase === "http" &&
        ![
          "begin",
          "open",
          "open-clear-classified",
          "open-rules-concurrent",
          "close",
          "sql",
          "audit",
          "stop-rules-concurrent",
          "restart",
        ].includes(entry.operation ?? "")) ||
      !/^(http|setup|close|clone|configure|baseline|bootstrap|backend-start|ready|drain|logs|marker|clients|drop|barrier|stop|inspect)$/.test(
        entry.phase,
      ) ||
      ![
        "passed",
        "failed",
        "completed",
        "cancelled",
        "disconnected",
        "conflict",
      ].includes(entry.state) ||
      (entry.interruption &&
        !["timeout", "cancelled"].includes(entry.interruption))
    ) {
      collectorFailed = true;
      continue;
    }
    if (!owners.has(entry.generation)) gaps.add("lifecycle:owner");
    add({
      scenario: owners.get(entry.generation) ?? "runner",
      phase: "lifecycle",
      operation:
        entry.phase === "http" ? "http." + entry.operation : entry.phase,
      durationMs: entry.durationMs,
      outcome: entry.state,
      parentMs: entry.budgetMs,
      lost: !!entry.interruption,
      cancellation: entry.interruption,
    });
  }
  /** @type {Record<string,{status:string,correctness:string}>} */
  const results = {};
  for (const id of selected) {
    const samples = raw.filter((e) => e.scenario === id);
    const attempts = samples.filter((e) => e.operation === "scenario");
    const result = d.results?.[id];
    const phase = scenarios[id].phase;
    const isolated = jobStories.includes(id);
    const direct = Object.hasOwn(checks, id);
    /** @param {string} op @param {number} [series] */
    const has = (op, series) =>
      samples.some(
        (e) =>
          e.operation === op && (series === undefined || series === e.series),
      );
    if (
      !result?.executed ||
      attempts.length !== 1 ||
      result.status !== attempts[0]?.outcome
    )
      gaps.add(id + ":result");
    if (
      !direct &&
      !raw.some(
        (e) =>
          e.scenario === "runner" &&
          e.operation === "run" &&
          e.phase === (isolated ? "jobs" : phase),
      )
    )
      gaps.add(phase + ":process");
    if (isolated) {
      if (d.jobs !== "passed") gaps.add(id + ":installation");
    } else if (clientRuleDiagnosticIds.includes(id)) {
      if (
        samples.some(
          (e) => fixture.test(e.operation) || e.phase === "lifecycle",
        )
      )
        gaps.add(id + ":unexpected-fixture");
    } else if (!["setup", "auth-prep"].includes(phase)) {
      for (const op of direct
        ? ["fixture-open", "fixture-close"]
        : ["fixture-open", "fixture-contexts", "fixture-close"])
        if (!has(op)) gaps.add(id + ":" + op);
      if (
        new Set(
          samples
            .filter((e) => fixture.test(e.operation))
            .map((e) => e.generation),
        ).size !== 1
      )
        gaps.add(id + ":generation");
      for (const op of ["setup", "close"])
        if (!samples.some((e) => e.phase === "lifecycle" && e.operation === op))
          gaps.add(id + ":lifecycle-" + op);
    }
    if (phase === "import") {
      const accumulating = id === "import-performance-standard";
      for (const series of [1, 2, 3, 4]) {
        if (
          counts.get(id + ":" + series) !==
          samples.filter(
            (e) => e.series === series && e.operation === "profile",
          ).length
        )
          gaps.add(id + ":" + series + ":profile-count");
        const requests = samples.filter(
          (e) =>
            e.series === series && ["preview", "confirm"].includes(e.operation),
        );
        if (!requests.some((e) => e.operation === "confirm" && e.attempt === 1))
          gaps.add(id + ":" + series + ":first-attempt");
        if (
          accumulating &&
          requests.filter((e) => e.operation === "confirm").length !== 1
        )
          gaps.add(id + ":" + series + ":single-confirm");
        for (const req of requests) {
          if (
            !req.lost &&
            !samples.some(
              (e) =>
                e.operation === req.operation + ".elapsed_ms" &&
                e.requestId === req.requestId,
            )
          )
            gaps.add(id + ":" + series + ":http-span");
          if (req.operation === "confirm" && req.http === 200) {
            const chunks = samples.filter(
              (e) =>
                e.requestId === req.requestId &&
                e.operation === "confirm.chunk-facts",
            );
            if (
              chunks.reduce((sum, e) => sum + (e.rows ?? 0), 0) !== req.rows ||
              chunks.some((e) => (e.chunk ?? 0) > chunks.length)
            )
              gaps.add(id + ":" + series + ":chunks");
          }
        }
        for (const op of [
          "preview",
          "confirm",
          "profile",
          "preview.elapsed_ms",
          "confirm.elapsed_ms",
          "confirm.chunk-facts",
          "confirm.commit_ms",
          ...(!accumulating ? ["importCleanup"] : []),
        ])
          if (!has(op, series)) gaps.add(id + ":" + series + ":" + op);
      }
    }
    if (["rules", "clear"].includes(phase)) {
      if (
        phase === "clear" &&
        counts.get(id + ":0") !==
          samples.filter((e) =>
            ["clearPoll", "clearEnqueue"].includes(e.operation),
          ).length
      )
        gaps.add(id + ":request-count");
      for (const op of [
        phase + "Enqueue",
        phase + "Poll",
        "terminal",
        phase + "Total",
        "read",
        "observerDrain",
      ])
        if (!has(op)) gaps.add(id + ":" + op);
      if (
        samples.find((e) => e.operation === "observerDrain")?.reads !==
        samples.filter((e) => e.operation === "read").length
      )
        gaps.add(id + ":read-count");
      const related = samples.filter((e) => e.jobId);
      if (
        new Set(related.map((e) => e.jobId)).size !== 1 ||
        samples.find((e) => e.operation === phase + "Total")?.state !==
          samples.find((e) => e.operation === "terminal")?.state
      )
        gaps.add(id + ":job");
      if (
        !samples.some(
          (e) =>
            e.operation === "terminal" &&
            !e.lost &&
            ["failed", "succeeded"].includes(e.state ?? ""),
        )
      )
        gaps.add(id + ":terminal-state");
    }
    // A timing assertion alone cannot establish a financial mismatch.
    const assertion = attempts.some(
      (e) => e.assertion && !e.performanceAssertion,
    );
    const ambiguous = samples.some(
      (e) =>
        (e.operation === "confirm" || e.operation === "confirm.commit_ms") &&
        e.lost,
    );
    const pass =
      (!isolated || d.jobs === "passed") &&
      !!result?.executed &&
      result.status === "passed" &&
      !ambiguous &&
      attempts.length === 1 &&
      attempts[0].outcome === "passed";
    if (!result?.executed) gaps.add(id + ":not-run");
    results[id] = {
      status: result?.executed ? result.status : "NOT RUN",
      correctness: status(assertion, pass),
    };
  }
  if (
    d.status === "failed" &&
    !Object.values(results).some((r) =>
      ["failed", "timedOut"].includes(r.status),
    )
  )
    infrastructureFailed = true;
  const verdicts = Object.values(results).map((r) => r.correctness);
  const complete = !!selected.length && !gaps.size && !collectorFailed;
  const exceeded = raw.some((e) => e.exceeded);
  const groupsReport = [...groups.values()].map(({ key, samples }) =>
    summarize(key, samples),
  );
  await writeFile(
    join(outputDirectory, "durations.jsonl"),
    raw.map((e) => JSON.stringify(e) + "\n").join(""),
    { flag: "wx", mode: 0o600 },
  );
  return {
    schema: 1,
    runId,
    diagnostic: true,
    acceptance: false,
    multiplier: 1,
    sourceSetId: d.sourceSetId,
    images,
    correctness: status(
      verdicts.includes("FAIL"),
      !!selected.length &&
        !gaps.has("selection") &&
        verdicts.every((v) => v === "PASS"),
    ),
    performance: exceeded
      ? "EXCEEDED"
      : complete && raw.some((e) => valid(e.originalMs))
        ? "WITHIN"
        : "INCOMPLETE",
    infrastructure: status(
      infrastructureFailed,
      d.status === "passed" ||
        (!!selected.length &&
          selected.every((id) => d.results?.[id]?.executed)),
    ),
    completeness: complete ? "COMPLETE" : "INCOMPLETE",
    collector: collectorFailed ? "FAIL" : "PASS",
    cleanup: d.cleanup,
    scope: "selected x1 observations only",
    routes,
    unresolved,
    externalTemporal,
    classification,
    scenarios,
    selected,
    runnerExit: d.exitCode,
    failedCheck: d.failedCheck,
    playwright: d.checks.playwright,
    node: d.node,
    requested: d.scenarios?.requested,
    prerequisites: d.scenarios?.prerequisites,
    unmeasured: [
      "inner HTTP dispatch",
      "SQLx pool acquire",
      "server-side statement duration",
      "rollback",
      "job claim/lease",
      "worker attempt",
      "proxy transfer",
    ],
    notSelected: Object.keys(scenarios).filter((id) => !selected.includes(id)),
    results,
    gaps: [...gaps],
    timers,
    ...(extended
      ? {
          unfinished: raw.filter((row) => row.lost),
          overruns: raw.filter((row) => row.exceeded),
          durations: "durations.jsonl",
        }
      : {}),
    groups: groupsReport,
  };
}
