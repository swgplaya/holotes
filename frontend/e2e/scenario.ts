// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as base, expect } from "@playwright/test";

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
}>({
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
      const accounts = hasCase("identity-replaced-session")
        ? ["identity-race-old", "identity-race-new"]
        : hasCase("identity-two-devices")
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
