// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(
  new URL("../e2e/banking.spec.ts", import.meta.url),
  "utf8",
);
const start = source.indexOf('test("standard import performance baseline');
const end = source.indexOf("\n});", start);
const standard = source.slice(start, end < 0 ? undefined : end);
const fixture = await readFile(
  new URL("../e2e/scenario.ts", import.meta.url),
  "utf8",
);

test("import profile sampling uses a separate reader session during each confirm", () => {
  assert.match(standard, /const context = await browser\.newContext/);
  assert.match(standard, /const reader = await context\.newPage\(\)/);
  assert.match(standard, /reader\.request\.get\("\/api\/v1\/profile"/);
  assert.match(
    standard,
    /await new Promise\(\(resolve\) => setTimeout\(resolve, 25\)\)/,
  );
  assert.match(standard, /Promise\.all\(\[\s*confirmRequest\.finally/);
  assert.match(standard, /finally\s*\{\s*await context\.close\(\)/);
  assert.match(fixture, /const accounts = hasCase/);
});

test("profile sampling does not extend client or temporal budgets", () => {
  assert.match(standard, /timeout: 10_000/);
  assert.match(standard, /setTimeout\(resolve, 25\)/);
});
