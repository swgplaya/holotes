// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { incomplete } from "./e2e-x100.mjs";

const runner = await readFile(new URL("./e2e.mjs", import.meta.url), "utf8");
const baseline = await readFile(
  new URL("./e2e-baseline.mjs", import.meta.url),
  "utf8",
);

test("early ×100 report is diagnostic, incomplete and has no acceptance pass", () => {
  const report = incomplete();
  assert.equal(report.diagnostic, true);
  assert.equal(report.acceptance, false);
  assert.equal(report.multiplier, 100);
  assert.equal(report.correctness, "INCONCLUSIVE");
  assert.equal(report.performance, "INCOMPLETE");
  assert.equal(report.infrastructure, "FAIL");
  assert.equal(report.completeness, "INCOMPLETE");
  assert.equal(report.collector, "NOT RUN");
  assert.equal(report.cleanup, "NOT RUN");
  assert.match(
    runner,
    /reportName = x1 \? "baseline\.json" : "acceptance\.json"/,
  );
  assert.match(runner, /baseline\.json/);
  assert.doesNotMatch(
    runner.slice(
      runner.indexOf("if (extended)"),
      runner.indexOf("try {\n  await preflight"),
    ),
    /acceptance\.json/,
  );
});

test("report reducer keeps infrastructure, collector, completeness and cleanup separate", () => {
  assert.match(baseline, /infrastructure:\s*status\(/);
  assert.match(baseline, /completeness:\s*complete\s*\?/);
  assert.match(baseline, /collector:\s*collectorFailed\s*\?/);
  assert.match(baseline, /cleanup:\s*d\.cleanup/);
  assert.match(baseline, /NOT RUN/);
});
