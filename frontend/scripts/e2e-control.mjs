// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { uuidPattern } from "../e2e/rule-worker.ts";
import { knownDatabase, observerRole, sqlCommand } from "./e2e-postgres.mjs";
import { stage } from "./e2e-process.mjs";

const controlBudgetMs = 55_000; // The Playwright lifecycle fixture allows 60 s.
export const stopBudgetMs = 35_000;

const generationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const openOperations = new Set([
  "open",
  "open-rules-concurrent",
  "open-clear-classified",
]);

export class ControlConflict extends Error {}
export class OpenRejected extends ControlConflict {}

function waitFor(operation, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    operation
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
    if (signal.aborted) abort();
  });
}

export class ScenarioControl {
  #epoch = 0;
  #lastClosed;
  #current;
  #tail = Promise.resolve();
  #queued = 0;
  #abort = new AbortController();
  #closing = new Map();
  #failed = false;
  #finishing = false;

  constructor(
    runId,
    actions,
    onError,
    shutdown = new AbortController().signal,
  ) {
    this.runId = runId;
    this.actions = actions;
    this.onError = onError;
    this.shutdown = AbortSignal.any([shutdown, this.#abort.signal]);
  }

  freeze() {
    this.#abort.abort(new Error("Controller is shutting down"));
    return this.#tail;
  }

  submit(request, budget) {
    const closing =
      request.operation === "close" &&
      generationPattern.test(request.generation ?? "");
    const Rejection = openOperations.has(request.operation)
      ? OpenRejected
      : ControlConflict;
    if (
      request.runId !== this.runId ||
      this.shutdown.aborted ||
      this.#finishing
    )
      throw new Rejection("Controller cannot accept the operation");
    budget.signal.throwIfAborted();
    if (closing && this.#closing.has(request.generation))
      return waitFor(this.#closing.get(request.generation), budget.signal);
    if (this.#queued >= 4) throw new Rejection("Controller queue is full");
    // Only the waiter belongs to HTTP. Queue time consumes the original deadline.
    const operationBudget = closing
      ? stage(55_000, {
          deadline: budget.deadline,
          trace: budget.trace,
          signal: this.shutdown,
        })
      : {
          ...budget,
          signal: AbortSignal.any([budget.signal, this.shutdown]),
        };
    operationBudget.signal.throwIfAborted();
    this.#queued++;
    const queuedAt = performance.now();
    const recordQueue = () => {
      if (budget.trace)
        budget.trace.queueMs ??= Math.round(performance.now() - queuedAt);
    };
    operationBudget.signal.addEventListener("abort", recordQueue, {
      once: true,
    });
    const expire = () => {
      if (this.#current?.generation === request.generation)
        this.#fail(this.#current, operationBudget.signal.reason);
    };
    if (closing)
      operationBudget.signal.addEventListener("abort", expire, { once: true });
    const operation = this.#tail
      .then(async () => {
        recordQueue();
        operationBudget.signal.removeEventListener("abort", recordQueue);
        operationBudget.signal.throwIfAborted();
        if (this.#failed) throw new Rejection("Scenario phase failed");
        return this.#dispatch(request, operationBudget);
      })
      .finally(() => {
        this.#queued--;
        if (closing) {
          operationBudget.signal.removeEventListener("abort", expire);
          this.#closing.delete(request.generation);
        }
      });
    if (closing) this.#closing.set(request.generation, operation);
    this.#tail = operation.catch(() => {});
    return waitFor(operation, closing ? budget.signal : operationBudget.signal);
  }

  // Called by the stand owner only after the single-worker browser process exits.
  async finishPhase(budget) {
    this.#finishing = true;
    await waitFor(this.#tail, budget.signal);
    if (this.#current && !this.#failed) {
      const owner = this.#current;
      const recovery = this.#close(owner, budget);
      this.#tail = recovery.catch(() => {});
      await waitFor(recovery, budget.signal);
      throw new Error("Recovered an abandoned scenario after worker exit");
    }
    if (this.#failed) throw new Error("Scenario cleanup unconfirmed");
    this.#finishing = false;
  }

  async #dispatch(
    { operation, generation, epoch, query, observeSignal },
    budget,
  ) {
    if (!generationPattern.test(generation ?? ""))
      throw new ControlConflict("Invalid scenario generation");
    if (operation === "begin") {
      // Single worker: a new fixture must never inherit an abandoned owner.
      if (this.#current) {
        this.#finishing = true;
        const error = new ControlConflict("Previous scenario was not closed");
        this.onError(this.#current, "worker-lost", error);
        throw error;
      }
      return { epoch: this.#epoch };
    }
    if (openOperations.has(operation)) {
      if (
        epoch !== String(this.#epoch) ||
        this.#current ||
        generation === this.#lastClosed
      )
        throw new OpenRejected("Stale scenario open");
      this.#epoch++;
      const current = {
        generation,
        epoch: this.#epoch,
        ruleJob: operation === "open-rules-concurrent",
        seedClassifications: operation === "open-clear-classified",
      };
      this.#current = current;
      if (budget.trace) budget.trace.epoch = current.epoch;
      try {
        const value = await this.actions.open(current, budget);
        budget.signal.throwIfAborted();
        return value;
      } catch (error) {
        current.openFailure = error;
        try {
          await this.#close(
            current,
            stage(35_000, {
              deadline: Infinity,
              trace: budget.trace,
              signal: this.shutdown,
            }),
          );
        } catch {
          // #close already reported the cleanup error and retained the owner.
        }
        throw error;
      }
    }
    if (operation === "close" && generation === this.#lastClosed) return {};
    const current = this.#current;
    if (generation !== current?.generation)
      throw new ControlConflict(
        "Scenario generation does not own the operation",
      );
    if (budget.trace) budget.trace.epoch = current.epoch;
    if (operation === "close") return this.#close(current, budget);
    if (operation === "sql") {
      if (epoch !== String(current.epoch))
        throw new ControlConflict("Stale database epoch");
      // Register in lifecycle order, then let independent SQL connections
      // overlap. Close/stop/restart drain these operations before mutating.
      const result = this.actions.query(current, query, budget);
      void result.catch(() => {});
      return { result };
    }
    if (operation === "stop-rules-concurrent" && current.ruleJob)
      return (
        (await this.actions.stop(current, budget, observeSignal === true)) ?? {}
      );
    else if (operation === "restart" && !current.ruleJob)
      await this.actions.restart(current, budget);
    else if (operation === "audit") await this.actions.audit(current, budget);
    else throw new ControlConflict("Unknown scenario operation");
    return {};
  }

  #fail(current, error) {
    if (this.#failed) return;
    this.#failed = true;
    this.onError(
      current,
      current.openFailure ? "compensate-open" : "close",
      error,
    );
  }

  async #close(current, budget) {
    const expired = () => this.#fail(current, budget.signal.reason);
    budget.signal.addEventListener("abort", expired, { once: true });
    try {
      budget.signal.throwIfAborted();
      await this.actions.close(current, budget);
      budget.signal.throwIfAborted();
    } catch (error) {
      this.#fail(current, error);
      throw error;
    } finally {
      budget.signal.removeEventListener("abort", expired);
    }
    this.#lastClosed = current.generation;
    this.#current = undefined;
    return {};
  }
}

export async function drainScenarioSql(
  owner,
  budget,
  { sqlEngine, ownership },
) {
  const active = [...(owner.sql ?? [])];
  for (const { abort } of active)
    abort.abort(new Error("Scenario lifecycle changed"));
  await Promise.allSettled(active.map(({ result }) => result));
  if (owner.execs?.size) await sqlEngine.reconcile(owner, budget);
  if (owner.execs?.size || owner.sqlIncomplete) {
    owner.sqlIncomplete = true;
    ownership.set(owner.database, "incomplete", {
      type: "database",
      generation: owner.generation,
    });
    throw new Error("Scenario SQL cleanup incomplete");
  }
  delete owner.sqlUnconfirmed;
}

export function scenarioSql(
  owner,
  query,
  budget,
  { id, engine, currentDbContainer, origin, sqlEngine },
) {
  const handle = owner.handle;
  if (
    !handle ||
    !query?.handle ||
    owner.sqlIncomplete ||
    owner.sqlUnconfirmed ||
    handle.runId !== id ||
    handle.generation !== owner.generation ||
    handle.epoch !== owner.epoch ||
    handle.engineId !== engine.id ||
    handle.db !== currentDbContainer() ||
    handle.database !== owner.database ||
    handle.role !== observerRole ||
    owner.marker !== `${id}/${owner.generation}/${owner.epoch}` ||
    (!owner.ready && !owner.stopped) ||
    Object.keys(handle).length !== Object.keys(query.handle).length ||
    Object.keys(handle).some((key) => handle[key] !== query.handle[key]) ||
    typeof query.statement !== "string" ||
    owner.sql.size >= 4
  )
    throw new ControlConflict(
      "Missing, stale or incompatible scenario DB handle",
    );
  knownDatabase(id, handle.database);
  const abort = new AbortController();
  const signal = AbortSignal.any([budget.signal, abort.signal]);
  const entry = { abort };
  owner.sql.add(entry);
  const operation = { ...budget, signal };
  entry.result = sqlEngine
    .execute(owner, operation, origin, () => {
      if (currentDbContainer() !== handle.db || owner.sqlUnconfirmed)
        throw new ControlConflict("Scenario database is no longer available");
      return sqlCommand(
        operation,
        handle.database,
        query.statement,
        owner.marker,
        handle.role,
      );
    })
    .finally(() => owner.sql.delete(entry));
  return entry.result;
}

export async function exerciseWorkload(
  phases,
  workload,
  {
    checks,
    infrastructure,
    main,
    phaseFailure,
    browser,
    lifecycle,
    controlErrors,
    describeError,
    diagnostic,
  },
) {
  // Benchmarks run after functional assertions that inspect the first audit page.
  const parent = {
    deadline: main.deadline,
    signal: AbortSignal.any([main.signal, phaseFailure.signal]),
  };
  for (const phase of workload) {
    let failure;
    try {
      diagnostic.currentPhase = phase;
      const ids = phases[phase];
      for (const name of ids.filter((id) => Object.hasOwn(checks, id)))
        await infrastructure(name, parent);
      const browserIds = ids.filter((id) => !Object.hasOwn(checks, id));
      if (browserIds.length) await browser(false, phase, browserIds, parent);
    } catch (error) {
      failure = diagnostic.failedCheckId
        ? error
        : (phaseFailure.signal.reason ?? error);
      diagnostic.failurePhase ??= diagnostic.currentPhase;
    }
    try {
      diagnostic.currentPhase = "finish";
      await lifecycle.finishPhase(stage(controlBudgetMs, main));
    } catch (error) {
      if (failure)
        controlErrors.push({ phase: "finish", ...describeError(error) });
      else {
        failure = error;
        diagnostic.failurePhase ??= "finish";
      }
    }
    if (failure) throw failure;
  }
}

async function readSqlRequest(req, signal) {
  const chunks = [];
  let bytes = 0;
  signal.throwIfAborted();
  const cancel = () => req.destroy();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 32_768)
        throw new ControlConflict("Scenario SQL request is too large");
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new ControlConflict("Invalid scenario SQL request");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export async function readBarrierSignal(owner, budget, readLogs) {
  const container = owner.handle?.server;
  if (
    !owner.barrier ||
    owner.cleanStop !== container ||
    !/^[a-f0-9]{64}$/.test(container ?? "")
  )
    throw new Error("Cannot bind signal evidence to the stopped server");
  const result = await readLogs(container, budget);
  if (result.outcome !== "passed")
    throw new Error("Could not read rule barrier signal evidence");
  const events = [];
  for (const stream of [result.stdout, result.stderr]) {
    for (const line of stream.split(/\r?\n/)) {
      let fields;
      try {
        fields = JSON.parse(line)?.fields;
      } catch {
        continue;
      }
      if (fields?.message === "rule barrier termination signal")
        events.push(fields);
    }
  }
  if (
    events.length !== 1 ||
    events[0].run_id !== owner.barrier.runId ||
    typeof events[0].signal_id !== "string" ||
    !uuidPattern.test(events[0].signal_id)
  )
    throw new Error("Missing or unrelated rule barrier signal evidence");
  return events[0].signal_id;
}

export function createScenarioLifecycle({
  id,
  main,
  env,
  phaseFailure,
  diagnostic,
  controlErrors,
  currentScenario,
  fixture,
  redact,
  describeError,
  ownership,
  openScenario,
  verifyEngine,
  checkServerLogs,
  removeBarrier,
  boundedCompose,
  engineCommand,
  assertNoClients,
  boundedSql,
  drainScenarioSql,
  scenarioSql,
  startScenarioBackend,
  databaseOptions,
  waitReady,
  readBarrierSignal,
  verifyServer,
  createControlServer = createServer,
}) {
  let lifecycle;
  let control;
  let sequence = 0;
  let firstScenarioLogError;

  function beginPhase(owner, phase, budget, entry = {}) {
    const start = performance.now();
    Object.assign(entry, {
      generation: owner.generation,
      correlation: budget.trace?.correlation ?? entry.correlation,
      epoch: owner.epoch,
      phase,
      startedAt: new Date().toISOString(),
      startedMs: Math.round(start),
      state: "running",
      budgetMs: Math.max(0, Math.floor(budget.deadline - start)),
    });
    (diagnostic.lifecycle ??= []).push(entry);
    const sequence = diagnostic.lifecycle.length;
    if (diagnostic.baselineX100 && process.connected)
      process.send(
        {
          lastOperation: {
            sequence,
            phase,
            generation: owner.generation,
            state: "running",
            startedMs: entry.startedMs,
          },
        },
        () => {},
      );
    const cancelled = () => finish("cancelled");
    function finish(state) {
      budget.signal.removeEventListener("abort", cancelled);
      const now = performance.now();
      entry.state = state;
      entry.durationMs = Math.round(now - start);
      entry.remainingMs = Math.max(0, Math.floor(budget.deadline - now));
      if (diagnostic.baselineX100 && process.connected)
        process.send(
          {
            lastOperation: {
              sequence,
              phase,
              generation: owner.generation,
              state,
              durationMs: entry.durationMs,
            },
          },
          () => {},
        );
      if (budget.signal.aborted) {
        entry.interruption =
          budget.signal.reason?.name === "TimeoutError"
            ? "timeout"
            : "cancelled";
        entry.cancelled = redact(budget.signal.reason?.message ?? "aborted");
      }
    }
    if (budget.signal.aborted) cancelled();
    else budget.signal.addEventListener("abort", cancelled, { once: true });
    return finish;
  }

  async function measured(owner, phase, budget, action) {
    const end = beginPhase(owner, phase, budget);
    try {
      budget.signal.throwIfAborted();
      const result = await action();
      budget.signal.throwIfAborted();
      end("passed");
      return result;
    } catch (error) {
      end("failed");
      throw error;
    }
  }

  async function closeScenario(owner, budget) {
    return measured(owner, "close", budget, () =>
      cleanupScenario(owner, budget),
    );
  }

  async function cleanupScenario(owner, budget) {
    budget = { ...budget, infrastructure: true };
    const database = owner.database;
    const errors = [];
    let stopped = false;
    try {
      await measured(owner, "drain", budget, () =>
        drainScenarioSql(owner, budget),
      );
    } catch (error) {
      errors.push(error);
    }
    try {
      const stopMs = Math.max(0, budget.deadline - performance.now() - 6000);
      await requireGracefulStop(
        stage(Math.min(stopBudgetMs, stopMs), budget),
        owner.handle?.server ?? owner.server,
        owner,
      );
      if (
        owner.serverStart === "unknown" ||
        (owner.serverStart && !owner.server)
      )
        throw new Error("Unacknowledged scenario backend start");
      stopped = owner.stopped = true;
    } catch (error) {
      errors.push(error);
    }
    if (database && !owner.logsAttempted) {
      owner.logsAttempted = true;
      try {
        const remaining = Math.max(
          0,
          budget.deadline - performance.now() - 4000,
        );
        const logs = stage(Math.min(8000, remaining), budget);
        await measured(owner, "logs", logs, () =>
          checkServerLogs(logs, `-${database}-${sequence++}`, ["server", "db"]),
        );
      } catch (error) {
        firstScenarioLogError ??= error;
        controlErrors.push({
          generation: owner.generation,
          phase: "scenario-logs",
          ...describeError(error),
        });
      }
    }
    if (database && stopped && !errors.length && !owner.sqlIncomplete) {
      try {
        if (
          owner.cloneStart !== "acknowledged" ||
          owner.bootstrap === "unknown"
        )
          throw new Error(
            "Scenario creation or bootstrap remains unacknowledged",
          );
        await measured(owner, "marker", budget, () =>
          boundedSql(budget, database, "SELECT 1", owner.marker),
        );
        await measured(owner, "clients", budget, () =>
          assertNoClients(budget, database),
        );
        await measured(owner, "drop", budget, () =>
          ownership.mutate("drop clone", database, () =>
            boundedSql(budget, "postgres", `DROP DATABASE ${database}`),
          ),
        );
        ownership.reconciled(database, ["drop clone"]);
        ownership.set(database, "removed", {
          type: "database",
          generation: owner.generation,
        });
        delete owner.database;
      } catch (error) {
        errors.push(error);
      }
    }
    if (stopped) {
      try {
        budget.signal.throwIfAborted();
        await measured(owner, "barrier", budget, () => removeBarrier(owner));
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(
        errors,
        `Cleanup of scenario ${owner.generation} failed`,
      );
  }

  async function requireGracefulStop(budget, requiredContainer, owner) {
    if (!(await stopScenarioServer(budget, requiredContainer, owner)))
      throw new Error("Unconfirmed graceful shutdown");
  }

  async function stopScenarioServer(budget, requiredContainer, owner = {}) {
    const extended = diagnostic.baselineX100;
    const confirmed = extended && (await verifyServer(budget));
    if (
      extended &&
      (!confirmed || (requiredContainer && confirmed !== requiredContainer))
    )
      throw new Error("Unconfirmed baseline server");
    const confirmationMs = 7500;
    // One whole stop second plus the CLI margin used below.
    const composeMs = owner.stopped ? 0 : 2000;
    await verifyEngine(
      budget,
      owner.barrier ? undefined : confirmationMs + composeMs,
    );
    const graceful = stage(
      Math.max(0, budget.deadline - performance.now() - confirmationMs),
      budget,
    );
    const filter = [
      "--filter",
      `label=com.docker.compose.project=${id}`,
      "--filter",
      "label=com.docker.compose.service=server",
    ];
    const states = async () => {
      const output = await engineCommand(
        stage(3500, budget),
        ["ps", "-aq", "--no-trunc", ...filter],
        "list owned servers",
      );
      const containers = output ? output.split(/\s+/) : [];
      if (containers.some((container) => !/^[a-f0-9]{64}$/.test(container)))
        throw new Error("Invalid owned server identity");
      if (!containers.length) return [];
      const observed = await engineCommand(
        stage(3500, budget),
        [
          "inspect",
          "--format",
          "{{.Id}} {{.State.Status}} {{.State.ExitCode}} {{.State.Pid}}",
          ...containers,
        ],
        "inspect scenario backend stop",
      );
      const values = observed.split(/\r?\n/).map((line) => {
        const value =
          /^([a-f0-9]{64}) (created|running|paused|restarting|removing|exited|dead) (\d+) (\d+)$/.exec(
            line,
          );
        if (!value) throw new Error("Unrecognized owned backend state");
        const [, container, status, exitCode, pid] = value;
        return {
          container,
          status,
          exitCode: Number(exitCode),
          pid: Number(pid),
        };
      });
      if (
        JSON.stringify(values.map(({ container }) => container).sort()) !==
        JSON.stringify(containers.sort())
      )
        throw new Error("Backend changed while verifying shutdown");
      return values;
    };
    const stopped = ({ status, pid }) =>
      pid === 0 && ["created", "exited", "dead"].includes(status);
    const before = owner.stopped ? [] : await states();
    if (
      !owner.stopped &&
      requiredContainer &&
      (before.length !== 1 || before[0].container !== requiredContainer)
    )
      throw new Error("Backend changed before shutdown");
    let gracefulError;
    if (!owner.stopped) {
      try {
        const seconds = Math.max(
          0,
          Math.min(
            25,
            Math.floor((graceful.deadline - performance.now()) / 1000) - 1,
          ),
        );
        await measured(owner, "stop", graceful, () =>
          extended
            ? engineCommand(
                graceful,
                ["stop", "--time", String(seconds), confirmed],
                "stop confirmed server",
              )
            : boundedCompose(graceful, [
                "stop",
                "--timeout",
                String(seconds),
                "server",
              ]),
        );
      } catch (error) {
        gracefulError = error;
        controlErrors.push({
          phase: "graceful-stop",
          message: redact(error.message),
        });
      }
    }
    const inspected = beginPhase(owner, "inspect", budget);
    try {
      let observed = await states();
      const forced = observed
        .filter((state) => !stopped(state))
        .map(({ container }) => container);
      if (owner.stopped && forced.length)
        throw new Error("Previously stopped backend became active");
      if (forced.length) {
        if (extended) throw new Error("Unconfirmed graceful shutdown");
        await engineCommand(
          budget,
          ["kill", ...forced],
          "kill scenario servers",
        );
        observed = await states();
      }
      if (
        observed.some((state) => !stopped(state)) ||
        (requiredContainer &&
          !observed.some(
            ({ container, status }) =>
              container === requiredContainer && status === "exited",
          ))
      )
        throw new Error("Owned server is still running");
      const [exit] = observed;
      const clean =
        !gracefulError &&
        !forced.length &&
        observed.length === 1 &&
        exit.status === "exited" &&
        exit.pid === 0 &&
        exit.exitCode === 0 &&
        (owner.stopped
          ? owner.cleanStop === exit.container
          : before.length === 1 &&
            before[0].container === exit.container &&
            before[0].status === "running" &&
            before[0].pid > 0);
      owner.cleanStop = clean ? exit.container : undefined;
      (diagnostic.backendStops ??= []).push({
        before,
        forced,
        observed,
        graceful: clean,
      });
      inspected("passed");
      return clean;
    } catch (error) {
      inspected("failed");
      if (gracefulError)
        throw new AggregateError(
          [gracefulError, error],
          "Unable to verify scenario backend stop",
        );
      throw error;
    }
  }

  async function startControl(listen = true) {
    lifecycle = new ScenarioControl(
      id,
      {
        open: openScenario,
        close: closeScenario,
        query: scenarioSql,
        async stop(owner, budget, observeSignal) {
          owner.ready = false;
          await measured(owner, "drain", budget, () =>
            drainScenarioSql(owner, budget),
          );
          await requireGracefulStop(budget, owner.handle?.server, owner);
          owner.stopped = true;
          if (observeSignal)
            return { signalId: await readBarrierSignal(owner, budget) };
        },
        async restart(owner, budget) {
          owner.ready = false;
          await measured(owner, "drain", budget, () =>
            drainScenarioSql(owner, budget),
          );
          owner.stopped = false;
          owner.cleanStop = undefined;
          await startScenarioBackend(
            owner,
            budget,
            ["restart", "server"],
            databaseOptions(owner.database),
          );
          if (
            (await waitReady(
              owner.database,
              owner.handle.image,
              budget,
              owner,
            )) !== owner.handle.server
          )
            throw new ControlConflict(
              "Scenario restart replaced the bound backend",
            );
          owner.ready = true;
        },
        async audit(owner, budget) {
          const auditCount = await scenarioSql(
            owner,
            {
              handle: owner.handle,
              statement:
                "SELECT count(*) FROM holotes.users u JOIN holotes.audit_events e ON e.target_id=u.id WHERE u.login='e2e-viewer' AND e.action='user_created'",
            },
            budget,
          );
          if (auditCount !== "1")
            throw new Error(
              "Expected one persisted user_created event for e2e-viewer",
            );
        },
      },
      (owner, phase, error) => {
        controlErrors.push({
          generation: owner.generation,
          epoch: owner.epoch,
          phase,
          ...describeError(error),
        });
        phaseFailure.abort(owner.openFailure ?? owner.sqlUnconfirmed ?? error);
      },
      main.signal,
    );
    if (!listen) return;
    const token = fixture();
    control = createControlServer(
      { requestTimeout: 2500, headersTimeout: 2500 },
      async (req, res) => {
        if (
          req.method !== "POST" ||
          req.headers.authorization !== `Bearer ${token}`
        ) {
          res.writeHead(403).end();
          return;
        }
        const disconnected = new AbortController();
        res.once("close", () => {
          if (!res.writableFinished)
            disconnected.abort(new Error("Worker disconnected"));
        });
        const operation = req.url?.slice(1);
        const correlation = randomUUID();
        const requestedMs = Number(req.headers["x-holotes-control-budget-ms"]);
        const operationMs =
          operation === "stop-rules-concurrent"
            ? stopBudgetMs
            : controlBudgetMs;
        const budget = stage(
          Number.isSafeInteger(requestedMs) && requestedMs > 0
            ? Math.min(operationMs, requestedMs)
            : operationMs,
          {
            deadline: main.deadline,
            signal: AbortSignal.any([main.signal, disconnected.signal]),
          },
        );
        const generation = req.headers["x-holotes-generation"];
        const record = { correlation };
        budget.trace = record;
        const http = beginPhase(
          {
            generation: /^[a-f0-9-]{36}$/.test(generation)
              ? generation
              : undefined,
            epoch:
              currentScenario()?.generation === generation
                ? currentScenario()?.epoch
                : undefined,
          },
          "http",
          budget,
          record,
        );
        record.operation = /^[a-z-]{1,32}$/.test(operation)
          ? operation
          : "invalid";
        try {
          const query =
            operation === "sql"
              ? await readSqlRequest(req, budget.signal)
              : undefined;
          const value = await lifecycle.submit(
            {
              operation,
              runId: req.headers["x-holotes-run"],
              generation,
              epoch: req.headers["x-holotes-epoch"],
              query,
            },
            budget,
          );
          const response =
            operation === "sql" ? { sql: await value.result } : value;
          if (currentScenario()?.generation === generation)
            record.epoch = currentScenario()?.epoch;
          http(res.destroyed ? "disconnected" : "completed");
          if (!res.destroyed)
            res
              .writeHead(200, { "content-type": "application/json" })
              .end(JSON.stringify(response));
        } catch (error) {
          if (currentScenario()?.generation === generation)
            record.epoch = currentScenario()?.epoch;
          http(
            res.destroyed
              ? "disconnected"
              : error instanceof ControlConflict
                ? "conflict"
                : "failed",
          );
          if (error instanceof OpenRejected && !res.destroyed)
            res.setHeader("x-holotes-acquired", "no");
          if (!(error instanceof ControlConflict))
            controlErrors.push({
              operation,
              correlation,
              ...describeError(error),
            });
          if (!res.destroyed)
            res
              .writeHead(error instanceof ControlConflict ? 409 : 500)
              .end(`Scenario lifecycle failed (${correlation})`);
        }
      },
    );
    ownership.set("control", "intent", { type: "http-listener" });
    await ownership.flush();
    main.signal.throwIfAborted();
    await new Promise((resolve, reject) => {
      control.once("error", reject);
      control.listen(0, "127.0.0.1", resolve);
    });
    ownership.set("control", "created", { type: "http-listener" });
    env.HOLOTES_E2E_CONTROL = `http://127.0.0.1:${control.address().port}`;
    env.HOLOTES_E2E_CONTROL_TOKEN = token;
  }

  async function cleanupStand(
    cleanup,
    cleanupErrors,
    { standAttempted, extended, removeProject, reportCleanupError },
  ) {
    let drained = true;
    if (lifecycle) {
      const pending = lifecycle.freeze();
      const closed =
        control && new Promise((resolve) => control.close(resolve));
      control?.closeAllConnections();
      const drain = new AbortController();
      const drainBudget = stage(2500, cleanup);
      try {
        // The abort above cancels queued operations and terminates running commands.
        // A stalled filesystem operation may still fail to settle.
        await Promise.race([
          Promise.all([
            pending.then(() =>
              drainScenarioSql(currentScenario() ?? {}, drainBudget).catch(
                reportCleanupError,
              ),
            ),
            closed,
          ]),
          delay(2500, undefined, { signal: drain.signal }).then(() => {
            throw new Error("Controller drain timed out");
          }),
        ]);
        if (control)
          ownership.set("control", "removed", { type: "http-listener" });
      } catch (error) {
        drained = false;
        reportCleanupError(error);
      } finally {
        drain.abort();
      }
    }
    if (standAttempted) {
      try {
        await verifyEngine(stage(4000, cleanup));
        await checkServerLogs(stage(8000, cleanup), "-final");
      } catch (error) {
        reportCleanupError(error);
      }
    }
    let projectIncomplete = !drained;
    if (standAttempted) {
      try {
        if (extended && !drained)
          throw new Error("Unsettled baseline controller");
        await removeProject(stage(65_000, cleanup), cleanupErrors);
      } catch (error) {
        projectIncomplete = true;
        reportCleanupError(error);
      }
    }
    if (!projectIncomplete) {
      try {
        await removeBarrier(currentScenario());
      } catch (error) {
        projectIncomplete = true;
        reportCleanupError(error);
      }
    }
    return projectIncomplete;
  }

  return {
    measured,
    requireGracefulStop,
    startControl,
    cleanupStand,
    get lifecycle() {
      return lifecycle;
    },
    get control() {
      return control;
    },
    get firstScenarioLogError() {
      return firstScenarioLogError;
    },
  };
}

export function concludeRun({
  main,
  failed,
  failure,
  firstScenarioLogError,
  cleanupErrors,
  diagnostic,
  controlErrors,
  ownership,
  describeError,
}) {
  if (main.signal.aborted && !failed) {
    failed = true;
    failure = main.signal.reason;
  }
  if (!failed && firstScenarioLogError) failure = firstScenarioLogError;
  else if (!failed && cleanupErrors.length) {
    failure = new AggregateError(cleanupErrors, "E2E cleanup failed");
    diagnostic.failurePhase ??= "cleanup";
  }
  diagnostic.status = !failed && failure === undefined ? "passed" : "failed";
  diagnostic.exitCode =
    main.signal.reason?.exitCode ?? (diagnostic.status === "passed" ? 0 : 1);
  diagnostic.primaryError =
    failure === undefined ? undefined : describeError(failure);
  diagnostic.cleanupErrors = cleanupErrors.map(describeError);
  diagnostic.controlErrors = controlErrors;
  diagnostic.ownership = ownership.snapshot();
  diagnostic.cleanup = cleanupErrors.length ? "failed" : "passed";
  return failure;
}
