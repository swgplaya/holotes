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
import { selectionFor } from "./e2e-x100.mjs";
import { checks, inventoryWithChecks } from "./e2e-infrastructure.mjs";
import { clientRuleDiagnosticIds } from "./e2e-baseline.mjs";

const frontend = fileURLToPath(new URL("../", import.meta.url));

test("declared scenario inventory rejects missing, duplicate, foreign and moved IDs", () => {
  const expected = Object.entries(scenarios).map(([id, { phase }]) => ({
    id,
    phase,
  }));
  assert.throws(() => classify([]), /Incomplete diagnostic discovery/);
  assert.throws(
    () => classify(expected.slice(1)),
    /Incomplete diagnostic discovery/,
  );
  const [first, ...rest] = expected;
  for (const changed of [
    [...expected, first],
    [...expected, { id: "foreign-case", phase: "clear" }],
    [{ ...first, id: "foreign-case" }, ...rest],
    [{ ...first, phase: "functional" }, ...rest],
  ])
    assert.throws(() => classify(changed), /Unknown, duplicate or moved/);
});

test("browser and direct discovery are disjoint, complete and phase-correct", async () => {
  const directory = await mkdtemp(join(tmpdir(), "holotes-budget6-discovery-"));
  try {
    const list = async (name, ...files) => {
      const report = join(directory, name + ".json");
      execFileSync(
        process.execPath,
        [
          "node_modules/@playwright/test/cli.js",
          "test",
          "--workers=1",
          "--list",
          ...files,
        ],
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
      return tests;
    };
    const tests = await list("all");
    assert.ok(
      tests.every((item) => item.attempts.length === 0),
      "--list must not execute scenarios",
    );
    const inventory = inventoryWithChecks(tests);
    const ids = inventory.map((item) => item.id);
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
    const classified = classify(inventory);
    const direct = Object.keys(checks);
    assert.equal(direct.length, 17);
    const temporal = [
      "c2-readiness",
      "c2-readiness-negative",
      "c2-worker-cancel",
      "c2-worker-stop",
      "c2-worker-timeout",
      "c2-worker-invalid-release",
      "c2-worker-release-stop",
    ];
    assert.deepEqual(
      direct.filter((id) => classified.temporal.includes(id)).sort(),
      temporal.sort(),
    );
    const functional = selectScenarios(
      launchPlan(["--phase=functional"], {}),
      inventory,
    );
    const extended = selectionFor(launchPlan([], {}), inventory, classified)
      .selection.requested;
    const baselineRules = [
      "jobs-unavailable-locks",
      "jobs-unavailable-storage",
      "jobs-post-failure",
      "jobs-submit-forbidden",
    ];
    const diagnosticRules = [
      ...baselineRules,
      "jobs-poll-invalid",
      "jobs-poll-forbidden",
    ];
    const clientRules = [
      ...diagnosticRules,
      "jobs-poll-deadline",
      "jobs-poll-timeout",
      "jobs-navigation-cancel",
      "jobs-post-408",
      "jobs-post-409",
      "jobs-post-429",
      "jobs-post-503",
      "jobs-poll-404",
      "jobs-poll-429",
      "jobs-poll-503",
    ];
    const ruleTests = await list("rules-client", "rules-client\\.spec\\.ts$");
    assert.deepEqual(ruleTests.map(({ id }) => id).sort(), clientRules.sort());
    assert.deepEqual(
      [...clientRuleDiagnosticIds].sort(),
      diagnosticRules.sort(),
    );
    assert.deepEqual(
      clientRules.filter((id) => classified.baseline.includes(id)),
      diagnosticRules,
    );
    assert.deepEqual(
      clientRules.filter((id) => extended.includes(id)),
      baselineRules.sort(),
    );
    for (const { id, phase, jobStory, attempts } of ruleTests) {
      assert.equal(phase, "functional");
      assert.equal(jobStory, undefined);
      assert.deepEqual(attempts, []);
      assert.ok(functional.requested.includes(id));
      assert.deepEqual(
        selectScenarios(launchPlan(["--scenario=" + id], {}), inventory).phases
          .functional,
        [id],
      );
    }
    for (const id of direct) {
      assert.equal(typeof checks[id], "function");
      assert.deepEqual(
        selectScenarios(launchPlan(["--scenario=" + id], {}), inventory).phases
          .functional,
        [id],
      );
      assert.ok(functional.requested.includes(id));
      const baseline = !temporal.includes(id);
      assert.equal(classified.baseline.includes(id), baseline);
      assert.equal(extended.includes(id), baseline);
    }
    const pair = ["jobs-two-tabs", "clear-retry-accepted"];
    assert.deepEqual(
      tests.filter((t) => t.jobStory).map((t) => t.id),
      pair,
    );
    for (const id of pair) {
      assert.equal(scenarios[id].kind, "mixed");
      assert.ok(classified.baseline.includes(id));
      const single = selectScenarios(
        launchPlan(["--scenario=" + id], {}),
        inventory,
      );
      assert.deepEqual(single.phases.functional, [id]);
      assert.deepEqual(single.prerequisites, ["setup", "auth-prep"]);
      assert.ok(!extended.includes(id));
      for (const args of [[], ["--phase=functional"], ["--group=functional"]])
        assert.ok(
          selectScenarios(launchPlan(args, {}), inventory).requested.includes(
            id,
          ),
        );
    }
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
