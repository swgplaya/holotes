// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { assertSuccessfulImportFinancials } from "../e2e/banking-evidence.ts";

test("both import scenarios supply financial expectations to the shared assertion", async () => {
  const source = await readFile(
    new URL("../e2e/banking.spec.ts", import.meta.url),
    "utf8",
  );
  // Keep each match within its top-level declaration.
  const beforeClose = String.raw`(?:(?!^}(?:\);)?\r?$).)*?`;
  const observeSuccess = String.raw`^      const unexpected = await importObservation\(\s*confirmed,\s*candidate\.id,\s*key,\s*"normal",\s*principal\.id,\s*undefined,\s*`;

  assert.ok(
    new RegExp(
      String.raw`^async function importObservation\(${beforeClose}^  if \(status === 200\) \{(?:(?!^  }).)*?` +
        String.raw`^    if \(financial\)\s+assertSuccessfulImportFinancials\(\s*observation\.financial,\s*payload,\s*financial\.candidate,` +
        String.raw`\s*financial\.rows,\s*financial\.cumulativeRows,\s*financial\.cumulativeBatches,\s*\);`,
      "ms",
    ).test(source),
    "importObservation must pass the successful response and financial data to the assertion",
  );
  assert.ok(
    new RegExp(
      String.raw`^test\("release import measurements ${beforeClose}` +
        String.raw`^      const financial = \{\s*candidate,\s*rows: count,\s*cumulativeRows: count,\s*cumulativeBatches: 1,\s*marker,\s*\};\s*` +
        observeSuccess +
        String.raw`financial,\s*\);`,
      "ms",
    ).test(source),
    "release import must pass the single batch's financial expectations",
  );
  assert.ok(
    new RegExp(
      String.raw`^test\("standard import performance baseline ${beforeClose}` +
        observeSuccess +
        String.raw`\{\s*candidate,\s*rows: count,\s*cumulativeRows,\s*cumulativeBatches: run,\s*marker,\s*\},\s*\);`,
      "ms",
    ).test(source),
    "standard import must pass cumulative rows and the current batch count",
  );
});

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
function run(value) {
  assertSuccessfulImportFinancials(
    value.financial,
    value.payload,
    value.candidate,
    value.rows,
    value.cumulativeRows,
    value.cumulativeBatches,
  );
}

test("a later import tracks batch counts independently of cumulative facts", () => {
  const value = fixture();
  value.cumulativeRows = 12;
  value.cumulativeBatches = 2;
  Object.assign(value.financial.facts, {
    count: "12",
    unique: "12",
    minor: "1200",
  });
  value.financial.history_count = "2";
  run(value);
  value.financial.facts.minor = "500";
  assert.throws(() => run(value));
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
