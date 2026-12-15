// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(
  new URL("./e2e-baseline.mjs", import.meta.url),
  "utf8",
);
const start = source.indexOf(
  "// A timing assertion alone cannot establish a financial mismatch.",
);
const end = source.indexOf("\n  }\n  if (\n    d.status", start);
assert.ok(
  start >= 0 && end > start,
  "report correctness reducer must remain identifiable",
);
const reducer = new Function(
  "attempts",
  "samples",
  "result",
  "gaps",
  "id",
  "status",
  "results",
  source.slice(start, end).replace(/^.*\n/, "") +
    "\nreturn results[id].correctness;",
);
const performanceStart = source.indexOf("performance: exceeded");
const performanceEnd = source.indexOf(
  ",\n    infrastructure:",
  performanceStart,
);
assert.ok(
  performanceStart >= 0 && performanceEnd > performanceStart,
  "report performance reducer must remain identifiable",
);
const performanceReducer = new Function(
  "exceeded",
  "complete",
  "raw",
  "valid",
  "return " +
    source.slice(performanceStart + "performance: ".length, performanceEnd),
);

test("correctness and performance verdicts remain independent in all four combinations", () => {
  const cases = [
    {
      correctnessFailure: false,
      exceeded: false,
      correctness: "PASS",
      performance: "WITHIN",
    },
    {
      correctnessFailure: false,
      exceeded: true,
      correctness: "PASS",
      performance: "EXCEEDED",
    },
    {
      correctnessFailure: true,
      exceeded: false,
      correctness: "FAIL",
      performance: "WITHIN",
    },
    {
      correctnessFailure: true,
      exceeded: true,
      correctness: "FAIL",
      performance: "EXCEEDED",
    },
  ];
  for (const [index, item] of cases.entries()) {
    const results = {};
    const actual = reducer(
      [
        {
          assertion: item.correctnessFailure,
          performanceAssertion: false,
          outcome: item.correctnessFailure ? "failed" : "passed",
        },
      ],
      item.exceeded ? [{ operation: "confirm", lost: false }] : [],
      { executed: true, status: item.correctnessFailure ? "failed" : "passed" },
      { add() {} },
      "synthetic-import-" + index,
      (failed, complete) =>
        failed ? "FAIL" : complete ? "PASS" : "INCONCLUSIVE",
      results,
    );
    assert.equal(
      actual,
      item.correctness,
      "financial verdict must depend on assertions, not timing",
    );
    assert.equal(
      performanceReducer(
        item.exceeded,
        true,
        [{ originalMs: 1 }],
        Number.isFinite,
      ),
      item.performance,
      "performance verdict must depend on the observed SLO independently",
    );
  }
});

test("missing execution evidence stays inconclusive and lost commit stays ambiguous", () => {
  const attempt = {
    assertion: false,
    performanceAssertion: false,
    outcome: "passed",
  };
  const actual = reducer(
    [attempt],
    [{ operation: "confirm.commit_ms", lost: true }],
    { executed: true, status: "passed" },
    { add() {} },
    "synthetic-import-ambiguous",
    (failed, complete) =>
      failed ? "FAIL" : complete ? "PASS" : "INCONCLUSIVE",
    {},
  );
  assert.equal(
    actual,
    "INCONCLUSIVE",
    "unknown commit must not become a correctness pass",
  );
});
