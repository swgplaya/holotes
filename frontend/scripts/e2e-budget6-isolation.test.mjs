// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { launchPlan } from "./e2e-plan.mjs";
import { classify, scenarios } from "./e2e-budgets.mjs";
import { incomplete, profile, selectionFor } from "./e2e-x100.mjs";

const inventory = Object.entries(scenarios).map(([id, value]) => ({
  id,
  phase: value.phase,
}));
const spec = await readFile(
  new URL("../e2e/banking.spec.ts", import.meta.url),
  "utf8",
);
const standardStart = spec.indexOf(
  'test("standard import performance baseline',
);
const standardEnd = spec.indexOf("\n});", standardStart);
const standard = spec.slice(standardStart, standardEnd + 4);

test("×100 profile fixes the watchdog window and leaves all shared budgets at ×1", () => {
  assert.deepEqual(profile.watchdog, {
    limitMs: 14_400_000,
    reserveMs: 180_000,
    workMs: 14_220_000,
  });
  assert.equal(profile.timers.bank.effectiveMs, 9_000_000);
  assert.equal(profile.timers.ruleConfig.effectiveMs, 800_000);
  assert.equal(profile.timers.bulkStatement.effectiveMs, 300_000);
  assert.equal(profile.timers.acquire.effectiveMs, 500);
  assert.equal(profile.timers.http.effectiveMs, 5_000);
  assert.equal(profile.timers.statement.effectiveMs, 3_000);
  assert.equal(profile.timers.cleanup.effectiveMs, 110_000);
  for (const timer of ["open", "stop", "profile", "importRequest"])
    assert.equal(
      profile.timers[timer].effectiveMs,
      profile.timers[timer].originalMs,
    );
  const bodyTimeout = /test\.setTimeout\(([^;]+)\);/.exec(standard)?.[1];
  assert.equal(
    bodyTimeout,
    "480_000",
    "Playwright test-body timeout must remain ×1 under the diagnostic profile",
  );
});

test("import ×100 selection contains only its baseline case and prerequisites", () => {
  const { classification, selection } = selectionFor(
    launchPlan(["--phase=import"], {}),
    inventory,
    classify(inventory),
  );
  assert.ok(classification.baseline.includes("import-performance-standard"));
  assert.ok(!classification.baseline.includes("import-measurements"));
  assert.deepEqual(selection.requested, ["import-performance-standard"]);
  assert.deepEqual(selection.prerequisites, ["setup", "auth-prep"]);
  assert.ok(
    !Object.values(selection.phases).flat().includes("banking-statement"),
  );
});

test("an incomplete ×100 run cannot claim success or overwrite acceptance", () => {
  assert.deepEqual(
    [
      incomplete().diagnostic,
      incomplete().acceptance,
      incomplete().multiplier,
      incomplete().correctness,
      incomplete().performance,
      incomplete().completeness,
      incomplete().cleanup,
    ],
    [true, false, 100, "INCONCLUSIVE", "INCOMPLETE", "INCOMPLETE", "NOT RUN"],
  );
});
