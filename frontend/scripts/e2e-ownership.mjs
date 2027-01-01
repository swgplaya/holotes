// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { setTimeout as delay } from "node:timers/promises";
import { stage } from "./e2e-process.mjs";

export class Ownership {
  resources = new Map();
  operations = [];
  inventory;
  lastKnownInventory;
  #journal = Promise.resolve();

  constructor(persist = () => {}) {
    this.persist = persist;
  }

  #record(event) {
    const recorded = this.#journal
      .catch(() => {})
      .then(() => this.persist(event));
    // Keep an observer attached until a caller reaches the next checkpoint.
    void recorded.catch(() => {});
    this.#journal = recorded;
    return recorded;
  }

  flush() {
    return this.#journal;
  }

  set(name, state, details) {
    const resource = { name, state, ...details };
    this.resources.set(name, resource);
    this.#record({ resource });
  }

  async mutate(phase, resource, action) {
    const operation = {
      sequence: this.operations.length + 1,
      phase,
      resource,
      state: "pending",
    };
    this.operations.push(operation);
    await this.#record({ operation: { ...operation } });
    try {
      const result = await action();
      operation.state = "acknowledged";
      await this.#record({ operation: { ...operation } });
      return result;
    } catch (error) {
      // Some failed CLI exits can follow a successful request to the Engine.
      operation.state = "unknown";
      this.#record({ operation: { ...operation } });
      throw error;
    }
  }

  unresolved(resource) {
    return this.operations.filter(
      (operation) =>
        operation.state !== "acknowledged" &&
        (resource === undefined || operation.resource === resource),
    );
  }

  reconciled(resource, phases) {
    for (const operation of this.unresolved(resource)) {
      if (phases.includes(operation.phase)) {
        operation.state = "acknowledged";
        this.#record({ operation: { ...operation } });
      }
    }
  }

  observe(inventory) {
    this.inventory = inventory;
    if (
      Object.values(inventory).every(({ resources }) =>
        Array.isArray(resources),
      )
    )
      this.lastKnownInventory = inventory;
    this.#record({ inventory });
  }

  snapshot() {
    return {
      resources: [...this.resources.values()],
      incompleteOperations: this.unresolved(),
      inventory: this.inventory,
      lastKnownInventory: this.lastKnownInventory,
    };
  }
}

export const projectResources = [
  {
    type: "containers",
    list: ["ps", "-aq", "--no-trunc"],
    remove: ["rm", "-f", "-v"],
  },
  {
    type: "networks",
    list: ["network", "ls", "-q", "--no-trunc"],
    remove: ["network", "rm"],
  },
  { type: "volumes", list: ["volume", "ls", "-q"], remove: ["volume", "rm"] },
];

export async function inspectProject(command, label, ownership) {
  const entries = await Promise.all(
    projectResources.map(async ({ type, list }) => {
      try {
        const text = await command(
          [...list, "--filter", label],
          `list project ${type}`,
        );
        const resources = text ? text.split(/\s+/) : [];
        const identity =
          type === "volumes"
            ? /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
            : /^[a-f0-9]{64}$/;
        if (resources.some((resource) => !identity.test(resource)))
          throw new Error(`Invalid project ${type} listing`);
        return [type, { resources }];
      } catch (error) {
        return [type, { error: error.message }];
      }
    }),
  );
  const inventory = Object.fromEntries(entries);
  ownership.observe(inventory);
  return inventory;
}

export function removalConfirmed(inventory, ownership, project) {
  return (
    ownership.unresolved(project).length === 0 &&
    projectResources.every(
      ({ type }) => inventory[type].resources?.length === 0,
    )
  );
}

export async function removeProject(
  budget,
  errors,
  {
    id,
    ownership,
    verifyEngine,
    engineCommand,
    boundedCompose,
    stopBudgetMs,
    removeBaseline,
    pause = delay,
  },
) {
  const inventoryMs = 4000;
  const verificationMs = 4000 + inventoryMs; // Engine identity, then parallel lists.
  const work = stage(
    budget.deadline - performance.now() - verificationMs,
    budget,
  );
  const available = () => work.deadline - performance.now();
  async function verifiedInventory(parent, followUpMs) {
    await verifyEngine(parent, followUpMs);
    const budget = stage(inventoryMs, parent);
    const inventory = await inspectProject(
      (command, label) => engineCommand(budget, command, label),
      `label=com.docker.compose.project=${id}`,
      ownership,
    );
    for (const { type } of projectResources) {
      if ("error" in inventory[type])
        errors.push(
          new Error(`list project ${type}: ${inventory[type].error}`),
        );
    }
    return inventory;
  }
  let verificationError;
  try {
    if (removeBaseline) {
      if (ownership.unresolved(id).length)
        throw new Error("Unsettled baseline project mutation");
      await removeBaseline(work);
    } else {
      await verifiedInventory(work, inventoryMs + stopBudgetMs);
      try {
        await boundedCompose(stage(stopBudgetMs, work), [
          "down",
          "--volumes",
          "--remove-orphans",
        ]);
      } catch (error) {
        errors.push(error);
      }
      for (
        let pass = 0;
        pass < 2 && available() > verificationMs + 250;
        pass++
      ) {
        const inventory = await verifiedInventory(work, inventoryMs);
        for (const { type, remove } of projectResources) {
          const resources = inventory[type].resources;
          if (!resources?.length) continue;
          if (available() <= 3500 + 250) break;
          try {
            await engineCommand(
              stage(3500, work),
              [...remove, ...resources],
              `remove project ${type}`,
            );
          } catch (error) {
            errors.push(error);
          }
        }
        if (available() <= 250) break;
        await pause(250, undefined, { signal: work.signal });
      }
    }
  } catch (error) {
    verificationError = error;
    errors.push(error);
  }
  let remaining;
  try {
    remaining = await verifiedInventory(budget);
    budget.signal.throwIfAborted();
    if (performance.now() >= budget.deadline)
      throw new Error("Deadline elapsed");
  } catch (error) {
    throw new Error("Project cleanup unconfirmed: final verification failed", {
      cause: error,
    });
  }
  if (verificationError || !removalConfirmed(remaining, ownership, id))
    throw new Error(
      "Project cleanup unconfirmed: inventory or late operations remain unresolved",
    );
  ownership.set(id, "removed", { type: "compose-project" });
  for (const resource of ownership.resources.values()) {
    if (resource.type === "database") {
      ownership.reconciled(resource.name, [
        "create clone",
        "create template",
        "drop clone",
      ]);
      ownership.set(resource.name, "removed", {
        type: "database",
        generation: resource.generation,
      });
    } else if (resource.type === "postgres-role") {
      ownership.reconciled(resource.name, ["create fixture observer"]);
      ownership.set(resource.name, "removed", { type: resource.type });
    } else if (resource.type.startsWith("compose-")) {
      ownership.reconciled(resource.name, ["remove repeat bootstrap"]);
      ownership.set(resource.name, "removed", { type: resource.type });
    }
  }
}
