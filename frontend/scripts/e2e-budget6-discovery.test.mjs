// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { childEnvironment, launchPlan, selectScenarios } from "./e2e-plan.mjs";
import { classify, scenarios } from "./e2e-budgets.mjs";

const frontend = fileURLToPath(new URL("../", import.meta.url));

test("non-executing Playwright discovery is complete, unique and phase-correct", async () => {
  const directory = await mkdtemp(join(tmpdir(), "holotes-budget6-discovery-"));
  const report = join(directory, "list.json");
  try {
    execFileSync(
      process.execPath,
      ["node_modules/@playwright/test/cli.js", "test", "--workers=1", "--list"],
      {
        cwd: frontend,
        env: {
          ...childEnvironment(process.env),
          HOLOTES_E2E_DISCOVERY: "1",
          HOLOTES_E2E_URL: "https://localhost:1",
          HOLOTES_E2E_PASSWORD: "synthetic-list-only",
          HOLOTES_E2E_PLAYWRIGHT_REPORT: report,
        },
        stdio: "pipe",
      },
    );
    const { status, tests } = JSON.parse(await readFile(report, "utf8"));
    assert.equal(status, "passed");
    assert.ok(
      tests.every((item) => item.attempts.length === 0),
      "--list must not execute scenarios",
    );
    const ids = tests.map((item) => item.id);
    assert.equal(
      new Set(ids).size,
      ids.length,
      "discovery must have unique IDs",
    );
    assert.deepEqual(
      new Set(ids),
      new Set(Object.keys(scenarios)),
      "discovery must match the declared inventory",
    );
    const inventory = tests.map((item) => ({ id: item.id, phase: item.phase }));
    const classified = classify(inventory);
    const selected = selectScenarios(
      launchPlan(["--phase=import"], {}),
      inventory.filter(({ id }) => classified.baseline.includes(id)),
    );
    assert.deepEqual(selected.requested, [
      "import-measurements",
      "import-performance-standard",
    ]);
    assert.ok(!selected.requested.includes("banking-statement"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
