// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { classify, scenarios } from "./e2e-budgets.mjs";

const source = await readFile(
  new URL("../e2e/banking.spec.ts", import.meta.url),
  "utf8",
);

test("banking-statement and import-measurements remain mixed ×1 scenarios", () => {
  const inventory = Object.entries(scenarios).map(([id, value]) => ({
    id,
    phase: value.phase,
  }));
  const classification = classify(inventory);
  for (const id of ["banking-statement", "import-measurements"]) {
    assert.equal(
      scenarios[id].kind,
      "mixed",
      `${id} must not enter baseline ×100`,
    );
    assert.ok(
      classification.baseline.includes(id),
      `${id} remains part of ×1 coverage`,
    );
  }
  assert.equal(scenarios["import-performance-standard"].kind, "baseline");
});

test("mixed import still contains recovery, authorization, concurrency and temporal assertions", () => {
  const mixed = source.slice(
    source.indexOf('test("release import measurements'),
    source.indexOf('test("standard import performance baseline'),
  );
  for (const contract of [
    /RBAC|role/,
    /idempotency-key/,
    /503/,
    /504/,
    /Promise\.all\(/,
    /setTimeout\(/,
  ])
    assert.match(mixed, contract, `mixed import must retain ${contract}`);
  const baselineStart = source.indexOf(
    'test("standard import performance baseline',
  );
  const baselineEnd = source.indexOf("\n});", baselineStart);
  const baselineImport = source.slice(baselineStart, baselineEnd + 4);
  assert.doesNotMatch(
    baselineImport,
    /restartScenarioBackend|injected-lock|Promise\.all\(\[\s*confirm\(/,
  );
  assert.match(source, /restartScenarioBackend/);
  assert.match(source, /advisory|lock/i);
  assert.match(source, /parallelConfirmations/);
});
