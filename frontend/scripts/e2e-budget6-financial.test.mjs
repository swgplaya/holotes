// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const spec = new URL("../e2e/banking.spec.ts", import.meta.url);
const source = await readFile(spec, "utf8");
const helperStart = source.indexOf(
  "function assertSuccessfulImportFinancials(",
);
const helperEnd = source.indexOf("\n}\n\n// Collector budgets", helperStart);
assert.ok(
  helperStart >= 0 && helperEnd > helperStart,
  "financial assertion helper must remain discoverable",
);
let body = source.slice(
  source.indexOf("\n  const result", helperStart),
  helperEnd,
);
body = body.replace("payload as ConfirmImportResult", "payload");
const syntheticAssertion = new Function(
  "expect",
  "financial",
  "payload",
  "candidate",
  "rows",
  "cumulativeRows",
  "cumulativeBatches",
  body,
);

const uuid = "11111111-1111-4111-8111-111111111111";
function fixture() {
  return {
    financial: {
      facts: {
        count: "5",
        unique: "5",
        minor: "500",
        currency: "RUB",
        series_count: "5",
      },
      batch: { preview: uuid, received: 5, inserted: 5 },
      links: "5",
      receipt_count: "1",
      audit_count: "1",
      history_count: "1",
    },
    payload: { id: uuid, received: 5, inserted: 5, duplicates: 0 },
    candidate: { id: uuid, raw_rows: 5, received: 5, errors: [] },
    rows: 5,
    cumulativeRows: 5,
    cumulativeBatches: 1,
  };
}
function expect(actual) {
  return {
    toBe: (expected) => assert.strictEqual(actual, expected),
    toEqual: (expected) => assert.deepStrictEqual(actual, expected),
    toMatch: (expected) => assert.match(actual, expected),
    toMatchObject: (expected) => {
      for (const [key, value] of Object.entries(expected))
        assert.deepStrictEqual(actual?.[key], value);
    },
  };
}
function run(value) {
  syntheticAssertion(
    expect,
    value.financial,
    value.payload,
    value.candidate,
    value.rows,
    value.cumulativeRows,
    value.cumulativeBatches,
  );
}

test("the original and standard import paths share the financial assertion helper", () => {
  const observation = source.slice(
    source.indexOf("async function importObservation("),
    source.indexOf("async function workloadJson("),
  );
  const original = source.slice(
    source.indexOf('test("release import measurements'),
    source.indexOf('test("standard import performance baseline'),
  );
  const standard = source.slice(
    source.indexOf('test("standard import performance baseline'),
  );
  assert.match(observation, /assertSuccessfulImportFinancials\(/);
  assert.match(observation, /if \(financial\)/);
  assert.match(
    original,
    /const financial\s*=\s*\{[\s\S]*?cumulativeBatches:\s*1/,
  );
  assert.match(original, /importObservation\([\s\S]*?financial\s*,\s*\)/);
  assert.match(standard, /importObservation\([\s\S]*?cumulativeBatches:\s*run/);
});

test("synthetic financial fixture passes and each financial invariant rejects an isolated mutation", () => {
  run(fixture());
  const mutations = [
    (x) => (x.candidate.raw_rows += 1),
    (x) => (x.candidate.received += 1),
    (x) => (x.candidate.errors = ["synthetic parse error"]),
    (x) => (x.payload.received += 1),
    (x) => (x.payload.inserted += 1),
    (x) => (x.payload.duplicates += 1),
    (x) => (x.financial.facts.count = "6"),
    (x) => (x.financial.facts.unique = "4"),
    (x) => (x.financial.facts.minor = "499"),
    (x) => (x.financial.facts.currency = "USD"),
    (x) => (x.financial.facts.series_count = "4"),
    (x) => (x.financial.history_count = "2"),
    (x) => (x.financial.batch.preview = "22222222-2222-4222-8222-222222222222"),
    (x) => (x.financial.batch.received += 1),
    (x) => (x.financial.batch.inserted += 1),
    (x) => (x.financial.links = "4"),
    (x) => (x.financial.receipt_count = "2"),
    (x) => (x.financial.audit_count = "0"),
    (x) => (x.cumulativeRows += 1),
    (x) => (x.cumulativeBatches += 1),
  ];
  for (const mutate of mutations) {
    const changed = fixture();
    mutate(changed);
    assert.throws(
      () => run(changed),
      "each isolated synthetic invariant mutation must fail",
    );
  }
});
