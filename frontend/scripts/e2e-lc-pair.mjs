// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Test-only preload. Without it the undiscovered lc-pair selector fails closed.
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { selectScenarios as select } from "./e2e-plan.mjs";
export * from "./e2e-plan.mjs";

const runner = new URL("./e2e.mjs", import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === runner && specifier === "./e2e-plan.mjs")
      return { shortCircuit: true, url: import.meta.url };
    return nextResolve(specifier, context);
  },
});

export function selectScenarios(plan, inventory) {
  assert.equal(plan.selector, "scenario");
  assert.equal(plan.value, "lc-pair");
  const pair = ["banking-statement", "c2-close"];
  const all = select(
    { ...plan, selector: "phase", value: "functional" },
    inventory,
  );
  assert.deepEqual(
    all.requested.filter((id) => pair.includes(id)),
    pair,
  );
  const selection = select(
    { ...plan, selector: "phase", value: "functional" },
    inventory.filter(
      ({ id, phase }) => phase !== "functional" || pair.includes(id),
    ),
  );
  assert.deepEqual(selection.prerequisites, ["setup", "auth-prep"]);
  assert.deepEqual(selection.phases.functional, pair);
  return selection;
}
