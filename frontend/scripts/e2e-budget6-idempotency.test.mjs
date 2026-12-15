// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(
  new URL("../e2e/banking.spec.ts", import.meta.url),
  "utf8",
);
const original = source.slice(
  source.indexOf('test("release import measurements'),
  source.indexOf('test("standard import performance baseline'),
);
const standardStart = source.indexOf(
  'test("standard import performance baseline',
);
const standardEnd = source.indexOf("\n});", standardStart);
const standard = source.slice(standardStart, standardEnd + 4);

test("standard import sends one confirm and classifies an unknown outcome without replay", () => {
  assert.match(standard, /const confirmRequest = page\.request\.post\(/);
  assert.match(standard, /attempt:\s*1/);
  assert.match(
    standard,
    /confirm outcome requires inspection; no replay was sent/,
  );
  assert.match(standard, /INCONCLUSIVE: confirm was not replayed/);
  assert.equal(
    (standard.match(/const confirmRequest = page\.request\.post\(/g) ?? [])
      .length,
    1,
  );
  assert.match(standard, /HTTP|status/);
  for (const failure of [
    /503/,
    /504/,
    /cancel|cancellation/i,
    /lost/i,
    /connection/i,
  ]) {
    assert.match(
      source,
      failure,
      `scenario suite must retain coverage for ${failure}`,
    );
  }
});

test("mixed import keeps its explicit recovery attempt and retry assertions", () => {
  assert.match(original, /confirmed\s*=\s*await commit\(2,/);
  assert.match(original, /importObservation\([\s\S]*?"replay"/);
  assert.match(original, /replayMs/);
  assert.match(source, /const retry = async/);
  assert.match(source, /idempotency-key.*key/);
});
