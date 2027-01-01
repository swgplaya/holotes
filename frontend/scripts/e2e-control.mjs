// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { stage } from "./e2e-process.mjs";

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
