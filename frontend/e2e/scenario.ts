// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  test as base,
  expect,
  type BrowserContext,
  type Page,
  type Request as PlaywrightRequest,
} from "@playwright/test";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const uuidPattern = new RegExp(`^${uuid}$`);
const readyPattern = new RegExp(
  `^(${uuid}) (${uuid}) (${uuid}) ([1-9][0-9]{0,9}) ([0-9]{13}) ([0-9]{1,5}) ([0-9]{1,6}) ([0-9]+) ([0-9]+)\\n$`,
);

type BarrierDirectory = { directory: string; runId: string };
type Containers = Record<"server" | "db" | "web", string>;
type DatabaseHandle = Readonly<
  {
    runId: string;
    generation: string;
    epoch: number;
    database: string;
    role: "holotes_e2e_observer";
    engineId: string;
    image: string;
  } & Containers
>;
type ScenarioState = {
  handle?: DatabaseHandle;
  barrier?: BarrierDirectory;
  epoch?: number;
  containers?: Containers;
  sql?: string;
};

let activeHandle: DatabaseHandle | undefined;
type Ci9Route =
  | "status"
  | "csrf"
  | "login"
  | "logout"
  | "profile"
  | "imports"
  | "transactions"
  | "rules"
  | "rules-apply"
  | "rules-jobs"
  | "categories"
  | "classifications"
  | "other";
const ci9Capture = new WeakMap<BrowserContext, () => Promise<void>>();
const ci9Mark = new WeakMap<
  BrowserContext,
  (
    event: "intercepted" | "release" | "apply" | "request" | "response",
    status?: number,
    route?: Ci9Route,
    source?: "browser" | "api",
    proofMatches?: boolean,
  ) => void
>();
const ci9ExpectedProfile = new WeakMap<
  BrowserContext,
  (
    role: "old" | "new",
    profile: { id: string; current_session_id: string },
  ) => void
>();

export async function captureCi9Observation(context: BrowserContext) {
  await ci9Capture.get(context)?.();
}

export function markCi9Observation(
  context: BrowserContext,
  event: "intercepted" | "release" | "apply" | "request" | "response",
  status?: number,
  route: Ci9Route = "rules-apply",
  source: "browser" | "api" = "browser",
  proofMatches?: boolean,
) {
  ci9Mark.get(context)?.(event, status, route, source, proofMatches);
}

export function markCi9Profile(
  context: BrowserContext,
  role: "old" | "new",
  profile: { id: string; current_session_id: string },
) {
  ci9ExpectedProfile.get(context)?.(role, profile);
}

export function scenarioContainer(service: string) {
  if (
    !activeHandle ||
    (service !== "server" && service !== "db" && service !== "web")
  )
    throw new Error("Missing owned scenario container");
  return activeHandle[service];
}

export function restartScenarioBackend() {
  return control(
    "restart",
    scenarioDatabase().generation,
    performance.now() + 45_000,
  );
}

export function scenarioDatabase() {
  if (!activeHandle)
    throw new Error("No database bound to the active scenario fixture");
  return activeHandle;
}

export async function executeScenarioSql(
  handle: DatabaseHandle,
  statement: string,
  deadline = performance.now() + 45_000,
) {
  if (handle !== activeHandle)
    throw new Error("Stale scenario database handle");
  const { sql } = await control(
    "sql",
    handle.generation,
    Math.min(deadline, performance.now() + 45_000),
    handle.epoch,
    JSON.stringify({ handle, statement }),
  );
  if (typeof sql !== "string") throw new Error("Invalid scenario SQL response");
  return sql;
}

export const sampleIntervalMs = 500;
const observerTimeout = 8000;
export function observationWindow() {
  const end = performance.now() + 220_000;
  let drain: Promise<PromiseSettledResult<void>[]> | undefined;
  return {
    timeout() {
      const ms = Math.floor(end - performance.now());
      if (ms <= 0) throw new Error("Observation window exhausted");
      return Math.min(observerTimeout, ms);
    },
    finish(
      tasks: Promise<void>[],
      profiles: readonly number[],
      observations: readonly unknown[],
    ) {
      drain ??= (async () => {
        const started = performance.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const results = await Promise.race([
            Promise.allSettled(tasks),
            new Promise<PromiseSettledResult<void>[]>((resolve) => {
              timer = setTimeout(
                () =>
                  resolve([
                    {
                      status: "rejected",
                      reason: new Error("Collector drain timed out"),
                    },
                  ]),
                10000,
              );
            }),
          ]);
          const reads = profiles.length,
            samples = observations.length;
          if (!reads || !samples)
            results.push({
              status: "rejected",
              reason: new Error("Missing profile or process observations"),
            });
          console.log(
            JSON.stringify({
              kind: "observer_result",
              reads,
              samples,
              sampleIntervalMs,
              drainMs: performance.now() - started,
              valid: results.every((item) => item.status === "fulfilled"),
            }),
          );
          return results;
        } finally {
          clearTimeout(timer);
        }
      })();
      return drain;
    },
  };
}

export function ruleJobBarrier(
  { directory, runId }: BarrierDirectory,
  generation: string,
) {
  let ready: { line: string; waitId: string } | undefined;
  let deadline = 0;
  let released = false;
  let releaseSent = false;
  const reserve = 1000;
  function phase(name: string, extra: Record<string, unknown> = {}) {
    console.log(
      JSON.stringify({
        kind: "rules_barrier",
        runId,
        waitId: ready?.waitId,
        name,
        at: Date.now(),
        remainingMs: Math.floor(deadline - performance.now()),
        ...extra,
      }),
    );
  }
  function remaining(name: string) {
    const ms = Math.floor(deadline - performance.now() - reserve);
    phase(name);
    if (ms <= 0) throw new Error("Rule-job budget exhausted before " + name);
    return ms;
  }
  let cancelled = false;
  let stopped = false;
  async function marker(name: "ready" | "release" | "cancel" | "ack") {
    const path = join(directory, name);
    try {
      // libuv has no O_NOFOLLOW on Windows. Reject links and require the
      // opened file to have the identity observed in the private directory.
      const before =
        process.platform === "win32"
          ? await lstat(path, { bigint: true })
          : undefined;
      if (before && !before.isFile())
        throw new Error(`Invalid rule-job ${name} marker path`);
      const handle = await open(
        path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      try {
        const metadata = await handle.stat({ bigint: true });
        const after = before ? await lstat(path, { bigint: true }) : undefined;
        if (
          !metadata.isFile() ||
          metadata.size < 111n ||
          metadata.size > 320n ||
          (before &&
            (before.ino === 0n ||
              before.ino !== metadata.ino ||
              before.dev !== metadata.dev)) ||
          (after &&
            (!after.isFile() ||
              after.ino !== metadata.ino ||
              after.dev !== metadata.dev))
        )
          throw new Error(`Invalid rule-job ${name} marker file`);
        const bytes = Buffer.alloc(Number(metadata.size) + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(
            bytes,
            length,
            bytes.length - length,
            length,
          );
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length !== Number(metadata.size))
          throw new Error(`Invalid rule-job ${name} marker length`);
        return bytes.subarray(0, length).toString("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async function requireNoAcknowledgement() {
    try {
      await lstat(join(directory, "ack"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new Error("Premature or unordered worker acknowledgement");
  }
  async function publish(name: "release" | "cancel") {
    if (!ready) throw new Error("Missing validated rule-job ready marker");
    const temporary = join(directory, `${name}.${ready.waitId}.tmp`);
    await writeFile(temporary, ready.line, { flag: "wx", mode: 0o600 });
    if (name === "release") {
      await requireNoAcknowledgement();
      if (cancelled || stopped || releaseSent)
        throw new Error("Rule-job release no longer pending");
      remaining("publish_release");
    }
    await rename(temporary, join(directory, name));
  }
  async function acknowledgement(until: number) {
    while (performance.now() < until) {
      const ack = await marker("ack");
      if (ack !== undefined) {
        if (!ready || !ack.startsWith(ready.line))
          throw new Error("Unrelated worker acknowledgement");
        const match = /^([a-z_]{1,32}) ([0-9]{1,6})\n$/.exec(
          ack.slice(ready.line.length),
        );
        if (!match || !match[1])
          throw new Error("Malformed worker acknowledgement");
        phase("ack", { reason: match[1], pauseMs: Number(match[2]) });
        return match[1];
      }
      await delay(25);
    }
    throw new Error("Missing worker acknowledgement");
  }
  return {
    remaining,
    phase,
    directory,
    async stopAndObserve() {
      await control("stop-rules-concurrent", generation);
      stopped = true;
      return acknowledgement(performance.now() + 1000);
    },
    async rejection() {
      return acknowledgement(deadline + 1500);
    },
    get workDeadline() {
      return deadline - reserve;
    },
    async waitReady(jobId: string) {
      const readyLimit = performance.now() + 100_000;
      while (performance.now() < readyLimit) {
        const line = await marker("ready");
        if (line !== undefined) {
          const match = readyPattern.exec(line);
          const waitId = match?.[3];
          if (
            !match ||
            match[0] !== line ||
            match[1] !== runId ||
            match[2] !== jobId ||
            !waitId ||
            waitId[14] !== "4" ||
            !/[89ab]/.test(waitId[19] ?? "")
          )
            throw new Error(
              "Rule-job ready marker belongs to a different run, job or wait",
            );
          ready = { line, waitId };
          const pid = Number(match[4]),
            published = Number(match[5]),
            budget = Number(match[6]);
          const observed = performance.now();
          const poolSize = Number(match[8]);
          const poolIdle = Number(match[9]);
          expect(poolSize).toBeGreaterThan(0);
          expect(poolIdle).toBeLessThanOrEqual(poolSize);
          const age = Date.now() - published;
          if (pid > 2147483647 || budget > 10000 || age < 0)
            throw new Error("Invalid worker clock or PID");
          deadline = observed + budget - age;
          phase("ready", {
            jobId,
            pid,
            published,
            age,
            budget,
            prepareMs: Number(match[7]),
            poolSize,
            poolIdle,
          });
          remaining("validate_ready");
          expect(await marker("release")).toBeUndefined();
          expect(await marker("cancel")).toBeUndefined();
          return pid;
        }
        const early = await marker("ack");
        if (early?.startsWith(runId + " " + jobId + " ")) {
          const reason = /\n([a-z_]+) \d+\n$/.exec(early)?.[1];
          throw new Error(
            "Worker rejected barrier before ready: " +
              (reason ?? "invalid_ack"),
          );
        }
        await delay(25);
      }
      throw new Error(`Timed out waiting for rule-job ready (${jobId})`);
    },
    async release() {
      expect(await marker("ready")).toBe(ready?.line);
      expect(await marker("release")).toBeUndefined();
      expect(await marker("cancel")).toBeUndefined();
      await requireNoAcknowledgement();
      await publish("release");
      releaseSent = true;
      // An ack racing rename cannot be ordered against it. Require an
      // observed absence after publication before accepting a later ack.
      await requireNoAcknowledgement();
      const outcome = await acknowledgement(deadline);
      if (
        cancelled ||
        stopped ||
        outcome !== "released" ||
        performance.now() >= deadline
      )
        throw new Error("Worker release failed or late: " + outcome);
      released = true;
    },
    async verifyReleased() {
      expect(released).toBe(true);
      expect(await marker("ready")).toBe(ready?.line);
      expect(await marker("release")).toBe(ready?.line);
      expect(await marker("cancel")).toBeUndefined();
    },
    async cancel(deadlineLimit?: number) {
      if (released || stopped) return;
      const sendCancel = ready && !cancelled && !releaseSent;
      cancelled = true;
      const errors = [];
      try {
        if (sendCancel) {
          phase("cancel");
          await publish("cancel");
          const outcome = await acknowledgement(
            Math.min(
              deadline + 250,
              performance.now() + reserve,
              deadlineLimit ?? Infinity,
            ),
          );
          if (outcome !== "cancelled")
            throw new Error("Worker cancellation outcome: " + outcome);
        }
      } catch (error) {
        errors.push(error);
      }
      try {
        // Graceful stop waits for shutdown and the worker's guarded failure.
        // The controller forces termination if graceful shutdown fails.
        await control("stop-rules-concurrent", generation, deadlineLimit);
        stopped = true;
      } catch (error) {
        errors.push(error);
      }
      if (errors.length)
        throw new AggregateError(errors, "Rule-job cancellation failed");
    },
    get diagnosticsSafe() {
      return released || stopped;
    },
  };
}

class OpenRejected extends Error {}

async function control(
  operation: string,
  generation: string,
  deadline = Infinity,
  epoch?: number,
  body?: string,
): Promise<ScenarioState> {
  const url = process.env.HOLOTES_E2E_CONTROL;
  const token = process.env.HOLOTES_E2E_CONTROL_TOKEN;
  const run =
    operation === "sql" ? activeHandle?.runId : process.env.HOLOTES_E2E_PROJECT;
  if (!url || !token || !run) throw new Error("Missing scenario controller");
  const stop = operation === "stop-rules-concurrent";
  const remaining = Math.min(
    stop ? 37_000 : 57_000,
    Math.floor(deadline - performance.now()),
  );
  if (remaining <= 0) throw new Error(`Scenario ${operation} deadline elapsed`);
  const response = await fetch(`${url}/${operation}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-holotes-run": run,
      "x-holotes-generation": generation,
      ...(epoch === undefined ? {} : { "x-holotes-epoch": String(epoch) }),
      "x-holotes-control-budget-ms": String(Math.max(1, remaining - 2000)),
    },
    signal: AbortSignal.timeout(remaining),
    body,
  });
  if (!response.ok) {
    const message = await response.text();
    const correlation = /^Scenario lifecycle failed \(([0-9a-f-]{36})\)$/.exec(
      message,
    )?.[1];
    const Failure =
      response.status === 409 &&
      response.headers.get("x-holotes-acquired") === "no"
        ? OpenRejected
        : Error;
    throw new Failure(
      `Scenario ${operation} failed (HTTP ${response.status}${correlation ? `, ${correlation}` : ""})`,
    );
  }
  return (await response.json()) as ScenarioState;
}

type ScenarioOwner = {
  generation: string;
  epoch?: number;
  requested: boolean;
  audit: boolean;
  barrier?: ReturnType<typeof ruleJobBarrier>;
};

async function fixturePhase<T>(
  owner: ScenarioOwner,
  phase: string,
  deadline: number,
  action: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  let state = "failed";
  try {
    const result = await action();
    state = "passed";
    return result;
  } finally {
    const now = performance.now();
    console.info(
      "Scenario fixture",
      JSON.stringify({
        generation: owner.generation,
        epoch: owner.epoch,
        phase,
        state,
        durationMs: Math.round(now - start),
        remainingMs: Math.max(0, Math.floor(deadline - now)),
      }),
    );
  }
}

export const test = base.extend<{
  scenarioOwner: ScenarioOwner;
  scenario: ReturnType<typeof ruleJobBarrier> | undefined;
  ci9Observation: void;
}>({
  ci9Observation: [
    async ({ browser, context }, use, info) => {
      const ci = process.env.GITHUB_ACTIONS === "true";
      const targets = ["auth-prep", "jobs-late-202", "banking-statement"];
      const detailed = targets.some((id) => info.tags.includes(`@case-${id}`));
      if (ci)
        targets.push(
          "identity-rotate-storage-new",
          "identity-rotate-storage-error",
          "identity-revoke-focus",
          "identity-two-devices",
          "jobs-late-401",
          "jobs-stale-profile",
        );
      const target = targets.find((id) => info.tags.includes(`@case-${id}`));
      if (!target) {
        await use();
        return;
      }
      type Event = Record<string, string | number | boolean>;
      const events: Event[] = [];
      const observedAt = performance.now();
      let dropped = false;
      let sequence = 0;
      const pageNumbers = new WeakMap<object, number>();
      const requestNumbers = new WeakMap<object, number>();
      const requestDocuments = new WeakMap<object, number>();
      const requestMounts = new WeakMap<object, number>();
      const documentNumbers = new WeakMap<object, number>();
      const mountNumbers = new WeakMap<object, number>();
      const priorityEvents = new Map<string, Event & { n: number }>();
      const recentFetchResults = new Map<
        string,
        Map<string, Event & { n: number }>
      >();
      const priorityCounts = new Map<string, number>();
      const repeatedPriority = (key: string, maximum = 2) => {
        const count = (priorityCounts.get(key) ?? 0) + 1;
        priorityCounts.set(key, count);
        return count <= maximum ? `${key}-${count}` : null;
      };
      const priorityKey = (event: Event): string | null => {
        const type = event.t;
        const route = event.r;
        const state = event.v;
        if (type === "requestfailed" && event.c !== "abort") return "network";
        if (type === "click" || type === "submit") return "action";
        if (type === "mount") return "mount";
        if (type === "document" && event.p === "main")
          return repeatedPriority("document", 3);
        if (state === "nav-visible" || state === "ready") return String(state);
        if (target === "auth-prep") {
          if (route === "login" && type === "response") return "login-response";
          if (
            route === "login" &&
            type === "fetch-result" &&
            event.c === "json-ok"
          )
            return "login-json";
          if (
            route === "login" &&
            type === "fetch-result" &&
            event.c === "json-error"
          )
            return "login-json-error";
          if (
            route === "profile" &&
            [
              "request",
              "response",
              "requestfinished",
              "requestfailed",
            ].includes(String(type)) &&
            event.p === "main" &&
            event.s === "browser"
          )
            return repeatedPriority(`profile-${type}`);
          if (
            route === "profile" &&
            type === "fetch-result" &&
            event.c === "json-ok"
          )
            return "profile-json";
          if (
            route === "profile" &&
            type === "fetch-result" &&
            event.c === "json-error"
          )
            return "profile-json-error";
          if (
            route === "profile" &&
            type === "state" &&
            (state === "profile-user-expected" ||
              state === "profile-user-other")
          )
            return String(state);
        }
        if (target === "banking-statement") {
          if (state === "alert" && priorityEvents.has("put-response"))
            return "save-alert";
          if (
            route === "classifications" &&
            priorityEvents.has("put-response")
          ) {
            if (type === "fetch" && event.method === "GET") return "refresh";
            const first = priorityEvents.get("refresh");
            if (
              first &&
              type === "fetch-result" &&
              first.call === event.call &&
              first.d === event.d &&
              first.p === event.p
            )
              return event.c === "response" ? "refresh-http" : "refresh-result";
          }
          if (
            route === "classifications" &&
            type === "fetch" &&
            event.method === "GET"
          )
            return "get-request";
          if (
            route === "classifications" &&
            type === "fetch-result" &&
            event.method === "GET" &&
            event.c === "response"
          )
            return "get-response";
          if (
            route === "classifications" &&
            type === "fetch" &&
            event.method === "PUT"
          )
            return "put-request";
          if (state === "idempotency-key-present") return "idempotency-key";
          if (
            route === "classifications" &&
            type === "fetch-result" &&
            event.method === "PUT" &&
            event.c === "response"
          )
            return "put-response";
          if (
            route === "classifications" &&
            type === "fetch-result" &&
            event.c === "json-ok"
          )
            return "json-result";
          if (
            state === "version-incremented" ||
            state === "counter-876" ||
            state === "counter-875"
          )
            return String(state);
        }
        if (target.startsWith("jobs-late-")) {
          if (state === "profile-old" || state === "profile-new")
            return String(state);
          if (type === "intercepted") return "intercepted";
          if (type === "apply") return "apply";
          if (type === "release") return "release";
          if (
            type === "response" &&
            route === "rules-apply" &&
            event.status === (target === "jobs-late-401" ? 401 : 202)
          )
            return "apply-response";
        }
        return null;
      };
      const priorityOrder =
        target === "auth-prep"
          ? [
              "action",
              "mount",
              "nav-visible",
              "ready",
              "document-1",
              "document-2",
              "document-3",
              "login-response",
              "login-json",
              "login-json-error",
              "profile-request-1",
              "profile-request-2",
              "profile-response-1",
              "profile-response-2",
              "profile-requestfinished-1",
              "profile-requestfinished-2",
              "profile-requestfailed-1",
              "profile-requestfailed-2",
              "profile-json",
              "profile-json-error",
              "profile-user-expected",
              "profile-user-other",
            ]
          : target === "banking-statement"
            ? [
                "action",
                "ready",
                "document-1",
                "document-2",
                "mount",
                "get-request",
                "get-response",
                "put-action",
                "put-request",
                "idempotency-key",
                "put-response",
                "refresh",
                "refresh-http",
                "refresh-result",
                "save-alert",
                "json-result",
                "version-incremented",
                "counter-876",
                "counter-875",
              ]
            : [
                "action",
                "ready",
                "profile-old",
                "profile-new",
                "intercepted",
                "apply",
                "apply-response",
                "release",
              ];
      const record = (
        event: Event,
      ): Event & { n: number; runnerMs: number } => {
        sequence += 1;
        const next = {
          n: sequence,
          runnerMs: Math.max(0, Math.round(performance.now() - observedAt)),
          ...event,
        };
        events.push(next);
        if (!detailed) {
          if (event.t === "fetch-result" && event.call !== undefined) {
            const callKey = `${event.p}-${event.d}-${event.call}`;
            if (
              ["response", "json-ok", "json-error"].includes(String(event.c))
            ) {
              const results = recentFetchResults.get(callKey) ?? new Map();
              results.set(String(event.c), next);
              recentFetchResults.delete(callKey);
              recentFetchResults.set(callKey, results);
              if (recentFetchResults.size > 8)
                recentFetchResults.delete(
                  recentFetchResults.keys().next().value!,
                );
            }
            // A can signal first and C can replace the latest profile results.
            // Keep the buffered profile signalled by storage as one call.
            if (
              event.c === "abort-signal" &&
              event.r === "profile" &&
              target.startsWith("identity-rotate-storage-") &&
              priorityEvents.has("storage") &&
              !priorityEvents.has("buffered-signal")
            ) {
              const results = recentFetchResults.get(callKey);
              const response = results?.get("response");
              const json = results?.get("json-ok");
              if (response && json) {
                priorityEvents.set("buffered-response", response);
                priorityEvents.set("buffered-json", json);
                priorityEvents.set("buffered-signal", next);
              }
            }
            if (
              event.c === "abort-signal" &&
              !priorityEvents.has("abort-signal")
            ) {
              for (const [code, result] of recentFetchResults.get(callKey) ??
                [])
                priorityEvents.set(`signal-${code}`, result);
            }
            if (
              event.c === "abort-signal" &&
              !recentFetchResults.get(callKey)?.has("json-ok") &&
              !recentFetchResults.get(callKey)?.has("json-error") &&
              !priorityEvents.has("signal-pending")
            )
              priorityEvents.set("signal-pending", next);
          }
          if (
            event.c === "json-error" ||
            event.c === "abort" ||
            event.c === "abort-signal"
          ) {
            const code = String(event.c);
            if (!priorityEvents.has(code)) priorityEvents.set(code, next);
          }
          if (event.t === "storage" || event.t === "focus")
            priorityEvents.set(String(event.t), next);
          if (event.p === "fixture" && event.t === "response")
            priorityEvents.set(`fixture-${event.r}`, next);
          if (event.s === "fetch" && event.t === "fetch-result")
            priorityEvents.set(`${event.r}-${event.c}`, next);
        }
        const key = priorityKey(next);
        if (
          target === "banking-statement" &&
          key === "action" &&
          !priorityEvents.has("put-request")
        )
          priorityEvents.set("put-action", next);
        if (key && !priorityEvents.has(key)) priorityEvents.set(key, next);
        if (events.length > 40) {
          events.splice(8, 1);
          dropped = true;
        }
        return next;
      };
      let attached = false;
      const attachObservation = async () => {
        if (attached) return;
        const priority = [
          ...new Map(
            [
              "network",
              "json-error",
              "abort",
              "abort-signal",
              "signal-pending",
              "signal-response",
              "signal-json-ok",
              "signal-json-error",
              "buffered-response",
              "buffered-json",
              "buffered-signal",
              "refresh",
              "refresh-http",
              "refresh-result",
              "fixture-login",
              "fixture-profile",
              "storage",
              "focus",
              "csrf-response",
              "login-response",
              "login-json-ok",
              "profile-response",
              "profile-json-ok",
              "profile-abort",
              "sessions-response",
              "password-response",
              ...priorityOrder,
            ]
              .map((key) => priorityEvents.get(key))
              .filter((event): event is Event & { n: number } => !!event)
              .map((event) => [event.n, event]),
          ).values(),
        ].slice(0, 32);
        const surroundingLimit = Math.max(0, 32 - priority.length);
        const firstCount = Math.min(4, Math.ceil(surroundingLimit / 2));
        const lastCount = surroundingLimit - firstCount;
        const bounded =
          events.length <= 32
            ? events
            : [
                ...new Map(
                  [
                    ...events.slice(0, firstCount),
                    ...priority,
                    ...(lastCount ? events.slice(-lastCount) : []),
                  ].map((event) => [event.n, event]),
                ).values(),
              ].sort((a, b) => (a.n as number) - (b.n as number));
        const observation = {
          schema: 1,
          events: bounded,
          dropped: dropped || events.length > 32,
          incomplete: dropped || events.length > 32,
        };
        let bytes = Buffer.byteLength(JSON.stringify(observation), "utf8");
        // Leave room for the reporter's bounded source locations and timings.
        const limit = ci ? 7680 : 8192;
        while (bytes > limit && observation.events.length > 0) {
          const index = observation.events.findIndex(
            (event) => !priority.some((item) => item.n === event.n),
          );
          observation.events.splice(index, 1);
          observation.dropped = true;
          observation.incomplete = true;
          bytes = Buffer.byteLength(JSON.stringify(observation), "utf8");
        }
        if (bytes <= 8192) {
          try {
            await info.attach("ci9-observation", {
              body: Buffer.from(JSON.stringify(observation)),
              contentType: "application/json",
            });
            attached = true;
          } catch (error) {
            dropped = true;
            throw error;
          }
        }
      };
      ci9Capture.set(context, attachObservation);
      ci9Mark.set(
        context,
        (
          event,
          status,
          route = "rules-apply",
          source = "browser",
          proofMatches,
        ) =>
          record({
            t: event,
            p: source === "api" ? "api" : "main",
            s: source,
            r: route,
            ...(proofMatches === undefined ? {} : { b: proofMatches }),
            ...(status === undefined ? {} : { status }),
          }),
      );
      const requestObject = context.request as unknown as Record<
        string,
        (...args: unknown[]) => Promise<unknown>
      >;
      const originalApiFetch = requestObject.fetch;
      let apiCsrfProof: string | null = null;
      const configuredBaseURL = (info.project.use as { baseURL?: unknown })
        .baseURL;
      const apiBaseURL =
        process.env.HOLOTES_E2E_URL ??
        (typeof configuredBaseURL === "string" ? configuredBaseURL : undefined);
      if (detailed && typeof originalApiFetch === "function")
        requestObject.fetch = function (...args: unknown[]) {
          const input = args[0];
          const options = args[1] as
            { method?: string; headers?: HeadersInit } | undefined;
          let absoluteURL = "";
          try {
            absoluteURL =
              typeof input === "string"
                ? new URL(input, apiBaseURL).href
                : input instanceof URL
                  ? input.href
                  : input instanceof Request
                    ? input.url
                    : "";
          } catch {
            dropped = true;
          }
          const path = routeOf(absoluteURL);
          const requestNumber = sequence + 1;
          let csrfHeader: string | null = null;
          try {
            csrfHeader = new Headers(
              options?.headers ??
                (input instanceof Request ? input.headers : undefined),
            ).get("x-csrf-token");
          } catch {
            dropped = true;
          }
          const method = (options?.method ?? "GET").toUpperCase();
          const event = record({
            t: "request",
            p: "api",
            s: "api",
            r: path,
            method: ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)
              ? method
              : "OTHER",
            ...(csrfHeader === null || apiCsrfProof === null
              ? {}
              : { b: csrfHeader === apiCsrfProof }),
          });
          const result = originalApiFetch.apply(this, args);
          void result
            .then((value) => {
              try {
                const response = value as {
                  status(): number;
                  headers(): Record<string, string>;
                  body(): Promise<Buffer>;
                };
                const headers = response.headers();
                const requestId = headers["x-request-id"];
                if (!requestId || !/^[a-f0-9]{32}$/.test(requestId))
                  dropped = true;
                record({
                  t: "response",
                  p: "api",
                  s: "api",
                  r: path,
                  status: response.status(),
                  num: event.n ?? requestNumber,
                });
                if (path === "csrf" && typeof response.body === "function")
                  void response
                    .body()
                    .then((bytes: Buffer) => {
                      try {
                        const body = JSON.parse(bytes.toString("utf8"));
                        const csrfToken =
                          body && typeof body === "object"
                            ? (body as Record<string, unknown>).csrf_token
                            : undefined;
                        if (typeof csrfToken === "string")
                          apiCsrfProof = csrfToken;
                      } catch {
                        dropped = true;
                      }
                    })
                    .catch(() => {
                      dropped = true;
                    });
              } catch {
                dropped = true;
              }
            })
            .catch(() => {
              record({
                t: "requestfailed",
                p: "api",
                s: "api",
                r: path,
                ...(event.n ? { num: event.n } : {}),
                c: "network",
              });
            });
          return result;
        };
      const routeOf = (url: string) => {
        let path = "";
        try {
          path = new URL(url).pathname;
        } catch {
          return "other";
        }
        if (path === "/api/v1/auth/status") return "status";
        if (path === "/api/v1/auth/csrf") return "csrf";
        if (path === "/api/v1/auth/login") return "login";
        if (path === "/api/v1/auth/logout") return "logout";
        if (path === "/api/v1/profile") return "profile";
        if (path === "/api/v1/profile/password") return "password";
        if (path.startsWith("/api/v1/sessions")) return "sessions";
        if (path === "/api/v1/users") return "users";
        if (path.startsWith("/api/v1/imports")) return "imports";
        if (path.startsWith("/api/v1/transactions")) return "transactions";
        if (path.startsWith("/api/v1/rules/apply")) return "rules-apply";
        if (path.startsWith("/api/v1/rules/jobs")) return "rules-jobs";
        if (path.startsWith("/api/v1/rules")) return "rules";
        if (path.startsWith("/api/v1/categories")) return "categories";
        if (path.startsWith("/api/v1/classifications"))
          return "classifications";
        return "other";
      };
      await context.exposeBinding("__ci9Emit", (source, raw: unknown) => {
        if (!raw || typeof raw !== "object") return;
        const item = raw as Record<string, unknown>;
        const allowed = new Set([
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
          "step",
          "fetch",
          "fetch-result",
        ]);
        if (!allowed.has(String(item.t))) {
          dropped = true;
          return;
        }
        const page = source.page;
        const pageNo = page ? (pageNumbers.get(page) ?? 0) : 0;
        const eventType = String(item.t);
        const stateValues = new Set([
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
          "profile-json-ok",
          "profile-user-expected",
          "profile-user-other",
          "profile-user-unknown",
          "profile-same",
          "profile-different",
          "profile-old",
          "profile-new",
          "profile-other",
          "session-same",
          "session-different",
          "login-json-ok",
          "csrf-json-ok",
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
        ]);
        const codeValues = new Set([
          "abort",
          "abort-signal",
          "network",
          "json-ok",
          "json-error",
          "response",
          "unknown",
        ]);
        const routes = new Set([
          "status",
          "csrf",
          "login",
          "logout",
          "profile",
          "password",
          "sessions",
          "imports",
          "transactions",
          "rules",
          "categories",
          "rules-apply",
          "rules-jobs",
          "classifications",
          "other",
        ]);
        const recorded = record({
          t: eventType,
          p: pageNo === 0 ? "main" : pageNo === 1 ? "next" : "other",
          s:
            eventType === "fetch" || eventType === "fetch-result"
              ? "fetch"
              : "dom",
          r:
            typeof item.r === "string" && routes.has(item.r) ? item.r : "other",
          ...(typeof item.v === "string" && stateValues.has(item.v)
            ? { v: item.v }
            : {}),
          ...(typeof item.c === "string" && codeValues.has(item.c)
            ? { c: item.c }
            : {}),
          ...(typeof item.num === "number" &&
          Number.isInteger(item.num) &&
          item.num >= 0 &&
          item.num <= 10000
            ? { num: item.num }
            : {}),
          ...(page && documentNumbers.has(page)
            ? { d: documentNumbers.get(page) }
            : {}),
          ...(page && mountNumbers.has(page)
            ? { m: mountNumbers.get(page) }
            : {}),
          ...(typeof item.method === "string" &&
          ["GET", "POST", "PUT", "PATCH", "DELETE", "OTHER"].includes(
            item.method,
          )
            ? { method: item.method }
            : {}),
          ...(typeof item.call === "number" &&
          Number.isInteger(item.call) &&
          item.call > 0 &&
          item.call <= 10000
            ? { call: item.call }
            : {}),
          ...(typeof item.b === "boolean" ? { b: item.b } : {}),
          ...(typeof item.b2 === "boolean" ? { b2: item.b2 } : {}),
          ...(typeof item.signal === "boolean" ? { signal: item.signal } : {}),
          ...(typeof item.aborted === "boolean"
            ? { aborted: item.aborted }
            : {}),
          ...(typeof item.ms === "number" && Number.isFinite(item.ms)
            ? { ms: Math.max(0, Math.min(86400000, Math.round(item.ms))) }
            : {}),
        });
        if (page && eventType === "mount") mountNumbers.set(page, recorded.n);
        if (page && eventType === "unmount") mountNumbers.delete(page);
      });
      await context.exposeBinding("__ci9Document", (source) => {
        const page = source.page;
        if (!page) return null;
        const number = (documentNumbers.get(page) ?? 0) + 1;
        documentNumbers.set(page, number);
        mountNumbers.delete(page);
        const pageNumber = pageNumbers.get(page) ?? 0;
        record({
          t: "document",
          p: pageNumber === 0 ? "main" : pageNumber === 1 ? "next" : "other",
          s: "dom",
          r: "other",
          d: number,
        });
        return number;
      });
      const observedProfiles = new Map<number, string>();
      const observedSessions = new Map<number, string>();
      const expectedProfiles = new Map<
        "old" | "new",
        { id: string; sessionId: string }
      >();
      const compareProfile = (
        pageNo: number,
        role: "old" | "new",
        expected: { id: string; sessionId: string },
      ) => {
        const id = observedProfiles.get(pageNo);
        const sessionId = observedSessions.get(pageNo);
        if (!id || !sessionId) return;
        record({
          t: "state",
          p: pageNo === 0 ? "main" : pageNo === 1 ? "next" : "other",
          s: "fetch",
          r: "profile",
          v:
            id === expected.id && sessionId === expected.sessionId
              ? `profile-${role}`
              : "profile-other",
        });
      };
      ci9ExpectedProfile.set(context, (role, profile) => {
        const expected = {
          id: profile.id,
          sessionId: profile.current_session_id,
        };
        expectedProfiles.set(role, expected);
        for (const pageNo of observedProfiles.keys())
          compareProfile(pageNo, role, expected);
      });
      await context.exposeBinding("__ci9Profile", (source, raw: unknown) => {
        const profile =
          raw && typeof raw === "object"
            ? (raw as Record<string, unknown>)
            : null;
        const profileId = profile?.id;
        const sessionId = profile?.session;
        if (
          typeof profileId !== "string" ||
          !/^[a-f0-9-]{36}$/.test(profileId) ||
          typeof sessionId !== "string" ||
          !/^[a-f0-9-]{36}$/.test(sessionId)
        )
          return;
        const page = source.page;
        const pageNo = page ? (pageNumbers.get(page) ?? 0) : 0;
        const previousId = observedProfiles.get(pageNo);
        const previousSession = observedSessions.get(pageNo);
        observedProfiles.set(pageNo, profileId);
        observedSessions.set(pageNo, sessionId);
        if (previousId) {
          record({
            t: "state",
            p: pageNo === 0 ? "main" : pageNo === 1 ? "next" : "other",
            s: "fetch",
            r: "profile",
            v: previousId === profileId ? "profile-same" : "profile-different",
          });
          if (previousSession)
            record({
              t: "state",
              p: pageNo === 0 ? "main" : pageNo === 1 ? "next" : "other",
              s: "fetch",
              r: "profile",
              v:
                previousSession === sessionId
                  ? "session-same"
                  : "session-different",
            });
        }
        const main = observedProfiles.get(0);
        const next = observedProfiles.get(1);
        if (main && next)
          record({
            t: "state",
            p: pageNo === 0 ? "main" : pageNo === 1 ? "next" : "other",
            s: "fetch",
            r: "profile",
            v: main === next ? "profile-same" : "profile-different",
          });
        const mainSession = observedSessions.get(0);
        const nextSession = observedSessions.get(1);
        if (mainSession && nextSession)
          record({
            t: "state",
            p: pageNo === 0 ? "main" : pageNo === 1 ? "next" : "other",
            s: "fetch",
            r: "profile",
            v:
              mainSession === nextSession
                ? "session-same"
                : "session-different",
          });
        for (const [role, expected] of expectedProfiles)
          compareProfile(pageNo, role, expected);
      });
      await context.addInitScript(
        ({ expectedUser, detailed }) => {
          type ObservationWindow = typeof window & {
            __ci9Document(): Promise<number | null>;
            __ci9Emit(
              event: Record<string, string | number | boolean | undefined>,
            ): Promise<void>;
            __ci9Profile(profile: {
              id: string;
              session: unknown;
            }): Promise<void>;
          };
          void (window as ObservationWindow).__ci9Document().catch(() => {});
          const emit = (
            t: string,
            v?: string,
            num?: number,
            route?: string,
            b?: boolean,
            b2?: boolean,
            signal?: boolean,
            aborted?: boolean,
            method?: string,
            call?: number,
          ) => {
            const routes = [
              "status",
              "csrf",
              "login",
              "logout",
              "profile",
              "password",
              "sessions",
              "imports",
              "transactions",
              "rules",
              "categories",
              "rules-apply",
              "rules-jobs",
              "classifications",
              "other",
            ];
            const codes = [
              "abort",
              "abort-signal",
              "network",
              "json-ok",
              "json-error",
              "response",
              "unknown",
            ];
            void (window as ObservationWindow)
              .__ci9Emit({
                t,
                r: routes.includes(route ?? "") ? route : "other",
                v,
                c: codes.includes(v ?? "") ? v : undefined,
                num,
                method,
                call,
                b,
                b2,
                signal,
                aborted,
                ms: Math.round(performance.now()),
              })
              .catch(() => {});
          };
          let actionNumber = 0;
          for (const type of ["click", "submit", "invalid"] as const)
            addEventListener(
              type,
              () =>
                emit(
                  type,
                  undefined,
                  type === "click" ? ++actionNumber : undefined,
                ),
              true,
            );
          addEventListener("focus", () => emit("focus"));
          addEventListener("pagehide", () => emit("pagehide"));
          addEventListener("storage", (event) => {
            if (event.key === "holotes-auth-changed") emit("storage");
          });
          let lastState = "";
          let lastRoot: Element | null = null;
          let editorValues: {
            pnlDecision: string;
            pnlCategory: string;
            cfDecision: string;
            cfCategory: string;
            commentEmpty: boolean | null;
          } | null = null;
          const state = () => {
            if (!detailed) {
              const screen = document.querySelector("nav")
                ? "ready"
                : document.querySelector('input[name="login"]')
                  ? "login"
                  : "unknown";
              const alert = document.querySelector('[role="alert"]');
              const key = screen + Boolean(alert);
              if (lastState !== key) {
                lastState = key;
                emit("state", screen);
                if (alert) emit("state", "alert");
              }
              return;
            }
            const navs = Array.from(document.querySelectorAll("nav"));
            const visibleNavCount = navs.filter(
              (nav) => nav.getClientRects().length > 0,
            ).length;
            const visible = visibleNavCount > 0;
            const text = document.body?.innerText ?? "";
            const heading = document
              .querySelector("main h1")
              ?.textContent?.trim();
            const current: string[] = [
              visible ? "nav-visible" : "nav-hidden",
              heading === "Загрузка…"
                ? "loading"
                : heading === "Требуется настройка"
                  ? "setup"
                  : heading === "Вход"
                    ? "login"
                    : heading ===
                        "Сервер временно недоступен. Повторите попытку."
                      ? "offline"
                      : visible
                        ? "ready"
                        : "unknown",
            ];
            const counter = text.match(
              /Незавершённых операций: (877|876|875)/,
            )?.[1];
            current.push(
              counter ? `counter-${counter}` : "counter-other",
              innerWidth > 760 ? "wide" : "narrow",
              document.querySelector("aside") ? "sidebar" : "no-sidebar",
            );
            const selectors = Array.from(
              document.querySelectorAll("main section.panel fieldset select"),
            );
            if (selectors.length >= 3) {
              const pnlDecision = (selectors[0] as HTMLSelectElement).value;
              const pnlCategory = (selectors[1] as HTMLSelectElement).value;
              const cfDecision = (selectors[2] as HTMLSelectElement).value;
              const cfCategory =
                selectors.length >= 4
                  ? (selectors[3] as HTMLSelectElement).value
                  : "";
              const decision = (value: string, prefix: "pnl" | "cf") =>
                value === "true"
                  ? `${prefix}-true`
                  : value === "false"
                    ? `${prefix}-false`
                    : `${prefix}-unknown`;
              current.push(
                decision(pnlDecision, "pnl"),
                pnlCategory ? "pnl-category-selected" : "pnl-category-empty",
                decision(cfDecision, "cf"),
                cfCategory ? "cf-category-selected" : "cf-category-empty",
              );
              const comment = document.querySelector(
                "main section.panel textarea",
              ) as HTMLTextAreaElement | null;
              current.push(
                !comment
                  ? "comment-unknown"
                  : comment.value === ""
                    ? "comment-empty"
                    : "comment-filled",
              );
              editorValues = {
                pnlDecision,
                pnlCategory,
                cfDecision,
                cfCategory,
                commentEmpty: comment ? comment.value === "" : null,
              };
            }
            const alert = document.querySelector('[role="alert"]');
            const busy = document.querySelector('[aria-busy="true"]');
            if (alert) current.push("alert");
            if (busy) current.push("busy");
            const root =
              document.querySelector("main section.panel") ??
              document.querySelector("main");
            if (root !== lastRoot) {
              if (lastRoot) emit("unmount");
              lastRoot = root;
              if (root) emit("mount");
            }
            const serialized = current.join("|");
            if (serialized !== lastState) {
              lastState = serialized;
              for (const value of current)
                emit(
                  "state",
                  value,
                  value === "nav-visible" ? visibleNavCount : undefined,
                );
            }
          };
          new MutationObserver(() => {
            state();
          }).observe(document, {
            subtree: true,
            childList: true,
            attributes: true,
          });
          addEventListener("DOMContentLoaded", state, { once: true });
          const routes = [
            "/api/v1/auth/status",
            "/api/v1/auth/csrf",
            "/api/v1/auth/login",
            "/api/v1/auth/logout",
            "/api/v1/profile",
            "/api/v1/sessions",
            "/api/v1/imports",
            "/api/v1/transactions",
            "/api/v1/rules",
            "/api/v1/categories",
            "/api/v1/classifications",
          ];
          const nativeFetch = window.fetch;
          let fetchNumber = 0;
          let csrfProof: string | null = null;
          let firstRowId: string | null = null;
          let nextRowId: string | null = null;
          let savedRowId: string | null = null;
          let putPending = false;
          let putVersion: number | null = null;
          window.fetch = function (
            input: RequestInfo | URL,
            init?: RequestInit,
          ) {
            const url =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            let parsedURL: URL;
            try {
              parsedURL = new URL(url, location.href);
            } catch {
              return nativeFetch.call(this, input, init);
            }
            if (parsedURL.origin !== location.origin)
              return nativeFetch.call(this, input, init);
            const pathname = parsedURL.pathname;
            if (
              !routes.some(
                (route) =>
                  pathname === route || pathname.startsWith(`${route}/`),
              )
            )
              return nativeFetch.call(this, input, init);
            const method = (
              init?.method ?? (input instanceof Request ? input.method : "GET")
            ).toUpperCase();
            const safeMethod = [
              "GET",
              "POST",
              "PUT",
              "PATCH",
              "DELETE",
            ].includes(method)
              ? method
              : "OTHER";
            const route = routeName(pathname);
            let requestHeaders: Headers | null = null;
            try {
              requestHeaders = new Headers(
                input instanceof Request ? input.headers : undefined,
              );
              new Headers(init?.headers).forEach((value, name) =>
                requestHeaders?.set(name, value),
              );
            } catch {
              emit("fetch-result", "unknown", undefined, route);
            }
            let selectedId: string | null = null;
            let putPayload: Record<string, unknown> | null = null;
            if (route === "classifications" && safeMethod === "GET") {
              const query = parsedURL.searchParams;
              emit(
                "state",
                query.get("pending_only") === "true" &&
                  !query.has("start") &&
                  !query.has("end") &&
                  !query.has("direction")
                  ? "filter-expected"
                  : "filter-other",
                undefined,
                route,
              );
              emit(
                "state",
                query.get("page") === "1" ? "page-1" : "page-other",
                undefined,
                route,
              );
              emit(
                "state",
                query.get("size") === "25" ? "size-25" : "size-other",
                undefined,
                route,
              );
              if (putPending)
                emit("state", "get-before-put-result", undefined, route);
            }
            if (route === "classifications" && safeMethod === "PUT") {
              selectedId = pathname.split("/").at(-1) ?? null;
              savedRowId = selectedId;
              putPending = true;
              try {
                if (typeof init?.body === "string") {
                  const parsed = JSON.parse(init.body);
                  if (
                    parsed &&
                    typeof parsed === "object" &&
                    !Array.isArray(parsed)
                  )
                    putPayload = parsed;
                }
              } catch {
                putPayload = null;
              }
              const matches = Boolean(
                selectedId && firstRowId && selectedId === firstRowId,
              );
              putVersion =
                typeof putPayload?.version === "number" &&
                Number.isSafeInteger(putPayload.version)
                  ? putPayload.version
                  : null;
              emit(
                "fetch",
                undefined,
                typeof putPayload?.version === "number"
                  ? putPayload.version
                  : undefined,
                route,
                matches,
              );
              emit(
                "state",
                requestHeaders === null
                  ? "idempotency-key-unknown"
                  : requestHeaders.has("idempotency-key")
                    ? "idempotency-key-present"
                    : "idempotency-key-absent",
                undefined,
                route,
              );
              if (!putPayload || !Number.isSafeInteger(putPayload.version))
                emit("state", "put-body-unknown", undefined, route);
              for (const [field, prefix] of [
                ["pnl_include", "pnl"],
                ["cf_include", "cf"],
              ] as const) {
                const value = putPayload?.[field];
                emit(
                  "state",
                  value === true
                    ? `${prefix}-true`
                    : value === false
                      ? `${prefix}-false`
                      : `${prefix}-unknown`,
                  undefined,
                  route,
                );
                emit(
                  "state",
                  putPayload && Object.hasOwn(putPayload, field)
                    ? `${prefix}-decision-key-present`
                    : `${prefix}-decision-key-absent`,
                  undefined,
                  route,
                );
              }
              for (const [field, prefix] of [
                ["pnl_category_id", "pnl"],
                ["cf_category_id", "cf"],
              ] as const) {
                emit(
                  "state",
                  typeof putPayload?.[field] === "number"
                    ? `${prefix}-category-selected`
                    : `${prefix}-category-empty`,
                  undefined,
                  route,
                );
                emit(
                  "state",
                  putPayload && Object.hasOwn(putPayload, field)
                    ? `${prefix}-category-key-present`
                    : `${prefix}-category-key-absent`,
                  undefined,
                  route,
                );
              }
              emit(
                "state",
                typeof putPayload?.comment !== "string"
                  ? "comment-unknown"
                  : putPayload.comment.length === 0
                    ? "comment-empty"
                    : "comment-filled",
                undefined,
                route,
              );
              emit(
                "state",
                putPayload && Object.hasOwn(putPayload, "comment")
                  ? "comment-key-present"
                  : "comment-key-absent",
                undefined,
                route,
              );
            }
            const matchesDecision = (value: unknown, selected: string) =>
              selected === "" ? value === null : selected === String(value);
            if (
              editorValues &&
              route === "classifications" &&
              safeMethod === "PUT"
            ) {
              emit(
                "state",
                matchesDecision(
                  putPayload?.pnl_include,
                  editorValues.pnlDecision,
                )
                  ? "pnl-decision-match"
                  : "pnl-decision-mismatch",
                undefined,
                route,
              );
              emit(
                "state",
                matchesDecision(putPayload?.cf_include, editorValues.cfDecision)
                  ? "cf-decision-match"
                  : "cf-decision-mismatch",
                undefined,
                route,
              );
              const matchesCategory = (value: unknown, selected: string) =>
                selected === ""
                  ? value === null
                  : typeof value === "number" &&
                    Number.isFinite(Number(selected)) &&
                    Number(selected) === value;
              emit(
                "state",
                matchesCategory(
                  putPayload?.pnl_category_id,
                  editorValues.pnlCategory,
                )
                  ? "pnl-category-match"
                  : "pnl-category-mismatch",
                undefined,
                route,
              );
              emit(
                "state",
                matchesCategory(
                  putPayload?.cf_category_id,
                  editorValues.cfCategory,
                )
                  ? "cf-category-match"
                  : "cf-category-mismatch",
                undefined,
                route,
              );
              if (
                editorValues.commentEmpty !== null &&
                typeof putPayload?.comment === "string"
              )
                emit(
                  "state",
                  editorValues.commentEmpty ===
                    (putPayload.comment.length === 0)
                    ? "comment-match"
                    : "comment-mismatch",
                  undefined,
                  route,
                );
            }
            const proof = requestHeaders?.get("x-csrf-token") ?? null;
            const signal =
              init?.signal ??
              (input instanceof Request ? input.signal : undefined);
            const hasSignal = signal !== undefined && signal !== null;
            const call = ++fetchNumber;
            const result = (code: string, status?: number) =>
              emit(
                "fetch-result",
                code,
                status,
                route,
                undefined,
                undefined,
                hasSignal,
                signal?.aborted === true,
                safeMethod,
                call,
              );
            emit(
              "fetch",
              undefined,
              undefined,
              route,
              csrfProof ? proof === csrfProof : undefined,
              undefined,
              hasSignal,
              signal?.aborted === true,
              safeMethod,
              call,
            );
            const requestPromise = nativeFetch.call(this, input, init);
            if (signal) {
              signal.addEventListener("abort", () => result("abort-signal"), {
                once: true,
              });
            }
            void requestPromise
              .then(
                (response) => {
                  result("response", response.status);
                  if (route === "classifications" && safeMethod === "PUT")
                    putPending = false;
                  const originalJson = response.json.bind(response);
                  let observerJsonStarted = false;
                  response.json = function () {
                    const jsonPromise = originalJson();
                    if (!observerJsonStarted) {
                      observerJsonStarted = true;
                      void jsonPromise
                        .then(
                          (raw: unknown) => {
                            result("json-ok");
                            const value =
                              raw && typeof raw === "object"
                                ? (raw as Record<string, unknown>)
                                : undefined;
                            if (
                              route === "csrf" &&
                              typeof value?.csrf_token === "string"
                            ) {
                              csrfProof = value.csrf_token;
                              emit("state", "csrf-json-ok", undefined, route);
                            }
                            if (route === "login")
                              emit("state", "login-json-ok", undefined, route);
                            if (route === "profile") {
                              emit(
                                "state",
                                "profile-json-ok",
                                undefined,
                                route,
                              );
                              const login = value?.login;
                              if (typeof value?.id === "string")
                                void (window as ObservationWindow)
                                  .__ci9Profile({
                                    id: value.id,
                                    session: value.current_session_id,
                                  })
                                  .catch(() => {});
                              emit(
                                "state",
                                expectedUser === null
                                  ? "profile-user-unknown"
                                  : login === expectedUser
                                    ? "profile-user-expected"
                                    : "profile-user-other",
                                undefined,
                                route,
                              );
                            }
                            if (
                              route === "classifications" &&
                              safeMethod === "GET" &&
                              Array.isArray(value?.items)
                            ) {
                              const items = value.items as Array<
                                Record<string, unknown>
                              >;
                              const previousNextRowId = nextRowId;
                              if (typeof items[0]?.id === "string")
                                firstRowId = items[0].id;
                              nextRowId =
                                typeof items[1]?.id === "string"
                                  ? items[1].id
                                  : null;
                              const metrics = value.metrics;
                              const count =
                                metrics && typeof metrics === "object"
                                  ? (metrics as Record<string, unknown>).count
                                  : undefined;
                              if (
                                typeof count === "string" &&
                                /^\d{1,10}$/.test(count)
                              )
                                emit(
                                  "state",
                                  count === "877"
                                    ? "counter-877"
                                    : count === "876"
                                      ? "counter-876"
                                      : count === "875"
                                        ? "counter-875"
                                        : "counter-other",
                                  undefined,
                                  route,
                                );
                              if (typeof items[0]?.version === "number")
                                emit(
                                  "state",
                                  "version",
                                  items[0].version,
                                  route,
                                );
                              if (savedRowId)
                                emit(
                                  "state",
                                  items.some((item) => item.id === savedRowId)
                                    ? "saved-row-present"
                                    : "saved-row-absent",
                                  undefined,
                                  route,
                                );
                              if (previousNextRowId)
                                emit(
                                  "state",
                                  items.some(
                                    (item) => item.id === previousNextRowId,
                                  )
                                    ? "next-row-present"
                                    : "next-row-absent",
                                  undefined,
                                  route,
                                );
                            }
                            if (
                              route === "classifications" &&
                              safeMethod === "PUT"
                            ) {
                              emit(
                                "state",
                                response.ok ? "put-json-ok" : "put-json-error",
                                undefined,
                                route,
                              );
                              if (
                                typeof value?.version === "number" &&
                                putVersion !== null
                              )
                                emit(
                                  "state",
                                  value.version === putVersion + 1
                                    ? "version-incremented"
                                    : "version-unexpected",
                                  value.version,
                                  route,
                                );
                              else if (response.status !== 204)
                                emit(
                                  "state",
                                  "response-version-unknown",
                                  undefined,
                                  route,
                                );
                              if (typeof value?.transaction_id === "string")
                                emit(
                                  "state",
                                  value.transaction_id === selectedId
                                    ? "transaction-match"
                                    : "transaction-mismatch",
                                  undefined,
                                  route,
                                );
                            }
                            return undefined;
                          },
                          () => {
                            result("json-error");
                            if (
                              route === "classifications" &&
                              safeMethod === "PUT"
                            )
                              emit("state", "put-json-error", undefined, route);
                          },
                        )
                        .catch(() => {
                          result("unknown");
                        });
                    }
                    return jsonPromise;
                  };
                },
                (error) => {
                  result(
                    error instanceof DOMException && error.name === "AbortError"
                      ? "abort"
                      : "network",
                  );
                },
              )
              .catch(() => {
                result("unknown");
              });
            return requestPromise;
          };
          function routeName(pathname: string) {
            if (pathname === "/api/v1/auth/status") return "status";
            if (pathname === "/api/v1/auth/csrf") return "csrf";
            if (pathname === "/api/v1/auth/login") return "login";
            if (pathname === "/api/v1/auth/logout") return "logout";
            if (pathname === "/api/v1/profile") return "profile";
            if (pathname === "/api/v1/profile/password") return "password";
            if (pathname.startsWith("/api/v1/sessions")) return "sessions";
            if (pathname.startsWith("/api/v1/imports")) return "imports";
            if (pathname.startsWith("/api/v1/transactions"))
              return "transactions";
            if (pathname.startsWith("/api/v1/rules/apply"))
              return "rules-apply";
            if (pathname.startsWith("/api/v1/rules/jobs")) return "rules-jobs";
            if (pathname.startsWith("/api/v1/rules")) return "rules";
            if (pathname.startsWith("/api/v1/categories")) return "categories";
            if (pathname.startsWith("/api/v1/classifications"))
              return "classifications";
            return "other";
          }
        },
        { expectedUser: target === "auth-prep" ? "e2e-admin" : null, detailed },
      );
      const pages: object[] = [];
      const auxiliary = new WeakMap<BrowserContext, "fixture" | "device">();
      const watchPage = (observedPage: Page) => {
        const index = pages.length;
        const extra = auxiliary.get(observedPage.context());
        if (!extra) {
          pages.push(observedPage);
          pageNumbers.set(observedPage, index);
        }
        const label =
          extra ?? (index === 0 ? "main" : index === 1 ? "next" : "other");
        const methodOf = (request: PlaywrightRequest) => {
          const method = request.method();
          return ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)
            ? method
            : "OTHER";
        };
        observedPage.on("request", async (request) => {
          const document = documentNumbers.get(observedPage);
          const mount = mountNumbers.get(observedPage);
          if (document !== undefined) requestDocuments.set(request, document);
          if (mount !== undefined) requestMounts.set(request, mount);
          const event = record({
            t: "request",
            p: label,
            s: "browser",
            r: routeOf(request.url()),
            method: methodOf(request),
            ...(document === undefined ? {} : { d: document }),
            ...(mount === undefined ? {} : { m: mount }),
          });
          requestNumbers.set(request, event.n as number);
          if (extra || !detailed) return;
          let headers: Record<string, string>;
          try {
            headers = await request.allHeaders();
          } catch {
            headers = request.headers();
          }
          const cookie = headers.cookie;
          const hasSession =
            typeof cookie === "string"
              ? /(?:^|;\s*)__Host-holotes_session=/.test(cookie)
              : undefined;
          const hasCsrfCookie =
            typeof cookie === "string"
              ? /(?:^|;\s*)__Host-holotes_csrf=/.test(cookie)
              : undefined;
          if (hasSession !== undefined) event.b = hasSession;
          if (hasCsrfCookie !== undefined) event.b2 = hasCsrfCookie;
        });
        observedPage.on("response", (response) => {
          const requestId = response.headers()["x-request-id"];
          if (!requestId || !/^[a-f0-9]{32}$/.test(requestId)) dropped = true;
          const safeMethod = methodOf(response.request());
          const associated = requestNumbers.get(response.request());
          record({
            t: "response",
            p: label,
            s: "browser",
            r: routeOf(response.url()),
            status: response.status(),
            method: safeMethod,
            ...(associated === undefined ? {} : { num: associated }),
            ...(requestDocuments.has(response.request())
              ? { d: requestDocuments.get(response.request()) }
              : {}),
            ...(requestMounts.has(response.request())
              ? { m: requestMounts.get(response.request()) }
              : {}),
          });
        });
        observedPage.on("requestfinished", (request) =>
          record({
            t: "requestfinished",
            p: label,
            s: "browser",
            r: routeOf(request.url()),
            method: methodOf(request),
            ...(requestNumbers.has(request)
              ? { num: requestNumbers.get(request) }
              : {}),
            ...(requestDocuments.has(request)
              ? { d: requestDocuments.get(request) }
              : {}),
            ...(requestMounts.has(request)
              ? { m: requestMounts.get(request) }
              : {}),
          }),
        );
        observedPage.on("requestfailed", (request) =>
          record({
            t: "requestfailed",
            p: label,
            s: "browser",
            r: routeOf(request.url()),
            method: methodOf(request),
            ...(requestNumbers.has(request)
              ? { num: requestNumbers.get(request) }
              : {}),
            ...(requestDocuments.has(request)
              ? { d: requestDocuments.get(request) }
              : {}),
            ...(requestMounts.has(request)
              ? { m: requestMounts.get(request) }
              : {}),
            c: networkCode(request.failure()?.errorText),
          }),
        );
        observedPage.on("pageerror", () =>
          record({ t: "pageerror", p: label, s: "browser", r: "other" }),
        );
        observedPage.on("close", () =>
          record({ t: "close", p: label, s: "browser", r: "other" }),
        );
      };
      function networkCode(error?: string) {
        switch (error) {
          case "net::ERR_NETWORK_CHANGED":
            return "network-changed";
          case "net::ERR_CONNECTION_RESET":
            return "connection-reset";
          case "net::ERR_CONNECTION_REFUSED":
            return "connection-refused";
          case "net::ERR_TIMED_OUT":
            return "timed-out";
          default:
            return error?.toLowerCase().includes("abort") ? "abort" : "network";
        }
      }
      for (const existing of context.pages()) watchPage(existing);
      context.on("page", watchPage);
      // These cases create the administrator context before any second device.
      let prepared = false;
      const watchContext = (other: BrowserContext) => {
        if (other === context) return;
        auxiliary.set(other, prepared ? "device" : "fixture");
        prepared = true;
        other.on("page", watchPage);
      };
      if (ci) browser.on("context", watchContext);
      try {
        await use();
      } finally {
        if (ci) browser.off("context", watchContext);
        if (
          info.status === "failed" ||
          info.status === "timedOut" ||
          info.status === "interrupted"
        ) {
          try {
            await attachObservation();
          } catch {
            dropped = true;
          }
        }
        if (detailed && typeof originalApiFetch === "function")
          requestObject.fetch = originalApiFetch;
      }
    },
    { auto: true },
  ],
  scenarioOwner: [
    async ({ browser }, use, info) => {
      const started = performance.now();
      const owner: ScenarioOwner = {
        generation: randomUUID(),
        requested: false,
        audit: false,
      };
      const setupMs = performance.now() - started;
      try {
        await use(owner);
      } finally {
        activeHandle = undefined;
        if (owner.requested) {
          const deadline = performance.now() + 55_000 - setupMs;
          let failure: unknown;
          const attempt = async (
            phase: string,
            action: () => Promise<unknown>,
          ) => {
            try {
              await fixturePhase(owner, phase, deadline, action);
            } catch (error) {
              failure ??= error;
            }
          };
          if (owner.audit && info.status === info.expectedStatus)
            await attempt("audit", () =>
              control("audit", owner.generation, deadline),
            );
          const barrier = owner.barrier;
          if (barrier) await attempt("cancel", () => barrier.cancel(deadline));
          await attempt("contexts", async () => {
            const results = await Promise.allSettled(
              browser.contexts().map((context) => context.close()),
            );
            for (const result of results)
              if (result.status === "rejected") throw result.reason;
          });
          await attempt("close", () =>
            control("close", owner.generation, deadline),
          );
          if (failure) throw failure;
        }
      }
    },
    { timeout: 60_000 },
  ],
  scenario: [
    async ({ browser, baseURL, scenarioOwner }, use, info) => {
      if (info.config.workers !== 1)
        throw new Error(
          "The shared scenario stand requires exactly one worker",
        );
      const hasCase = (id: string) => info.tags.includes(`@case-${id}`);
      if (!process.env.HOLOTES_E2E_CONTROL) {
        if (!hasCase("setup") && !hasCase("auth-prep"))
          throw new Error(
            "Functional scenarios require an isolated database controller",
          );
        await use(undefined);
        return;
      }
      const concurrent =
        hasCase("rules-concurrent") ||
        info.tags.some((tag) => tag.startsWith("@case-c2-worker-"));
      const { generation } = scenarioOwner;
      const deadline = performance.now() + 57_000;
      const { epoch } = await control("begin", generation, deadline);
      if (
        typeof epoch !== "number" ||
        !Number.isSafeInteger(epoch) ||
        epoch < 0
      )
        throw new Error("Invalid scenario controller epoch");
      scenarioOwner.requested = true;
      const { handle, barrier, containers } = await fixturePhase(
        scenarioOwner,
        "open",
        deadline,
        async () => {
          const opened = await control(
            concurrent
              ? "open-rules-concurrent"
              : hasCase("clear-classified") || hasCase("c2-insert-columns")
                ? "open-clear-classified"
                : "open",
            generation,
            deadline,
            epoch,
          );
          scenarioOwner.epoch = opened.handle?.epoch;
          return opened;
        },
      ).catch((error: unknown) => {
        if (error instanceof OpenRejected) scenarioOwner.requested = false;
        throw error;
      });
      if (
        !handle ||
        !/^holotes_e2e_[0-9a-f]{12}$/.test(handle.database) ||
        handle.runId !== process.env.HOLOTES_E2E_PROJECT ||
        handle.generation !== generation ||
        handle.epoch !== epoch + 1 ||
        handle.role !== "holotes_e2e_observer" ||
        handle.engineId !== process.env.HOLOTES_E2E_ENGINE_ID ||
        !/^sha256:[a-f0-9]{64}$/.test(handle.image)
      )
        throw new Error("Invalid scenario database");
      if (
        concurrent !== Boolean(barrier) ||
        (barrier && (!barrier.directory || !uuidPattern.test(barrier.runId)))
      )
        throw new Error("Invalid scenario barrier");
      if (
        !containers ||
        (["server", "db", "web"] as const).some(
          (service) =>
            containers[service] !== handle[service] ||
            !/^[a-f0-9]{64}$/.test(handle[service]),
        )
      )
        throw new Error("Invalid owned scenario containers");
      if (activeHandle !== undefined)
        throw new Error("A database is already bound to the scenario fixture");
      activeHandle = Object.freeze(handle);
      scenarioOwner.barrier = barrier && ruleJobBarrier(barrier, generation);
      const accounts =
        hasCase("identity-replaced-session") || hasCase("identity-revoke-stale")
          ? ["identity-race-old", "identity-race-new"]
          : hasCase("identity-two-devices") ||
              hasCase("identity-password-list") ||
              hasCase("identity-password-stale") ||
              hasCase("identity-password-current") ||
              info.tags.some((tag) =>
                tag.startsWith("@case-identity-rotate-"),
              ) ||
              hasCase("identity-revoke-focus") ||
              hasCase("identity-revoke-current")
            ? ["identity-sessions"]
            : hasCase("clear-session-switch-poll")
              ? ["clear-late-poll"]
              : [];
      if (accounts.length) {
        const context = await browser.newContext({
          baseURL,
          ignoreHTTPSErrors: true,
        });
        try {
          const page = await context.newPage();
          await page.goto("/");
          await page.getByLabel("Логин", { exact: true }).fill("e2e-admin");
          await page
            .getByLabel("Пароль", { exact: true })
            .fill(process.env.HOLOTES_E2E_PASSWORD!);
          await page
            .getByRole("button", { name: "Войти", exact: true })
            .click();
          await expect(page.getByRole("navigation")).toBeVisible();
          const proof = await (
            await page.request.get("/api/v1/auth/csrf")
          ).json();
          for (const login of accounts) {
            const response = await page.request.post("/api/v1/users", {
              headers: { origin: baseURL!, "x-csrf-token": proof.csrf_token },
              data: {
                login,
                role: "administrator",
                password: process.env.HOLOTES_E2E_PASSWORD,
              },
            });
            expect(response.status()).toBe(201);
          }
        } finally {
          await context.close();
        }
      }
      scenarioOwner.audit = hasCase("identity-admin");
      await use(scenarioOwner.barrier);
    },
    { auto: true, timeout: 60_000 },
  ],
});

export { expect };
