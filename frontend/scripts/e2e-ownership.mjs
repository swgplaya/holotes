// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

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
