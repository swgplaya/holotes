// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { profile } from "./e2e-x100.mjs";

const source = await readFile(
  new URL("./e2e-x100.mjs", import.meta.url),
  "utf8",
);
const runner = await readFile(new URL("./e2e.mjs", import.meta.url), "utf8");

test("watchdog has fixed work and cleanup reserves and preserves partial observations", () => {
  assert.deepEqual(profile.watchdog, {
    limitMs: 14_400_000,
    reserveMs: 180_000,
    workMs: 14_220_000,
  });
  assert.match(source, /const soft = setTimeout/);
  assert.match(source, /const hard = setTimeout/);
  assert.match(source, /unfinished:\s*unfinished\(\)/);
  assert.match(source, /cleanup:\s*"UNCONFIRMED"/);
  assert.match(source, /collector:\s*"FAIL"/);
  assert.match(runner, /const cleanup = stage\(110_000\)/);
});

test("cleanup requires verified ownership and does not use remove-orphans", () => {
  assert.match(source, /Unconfirmed disposable baseline project/);
  assert.match(source, /await verifyEngine\(budget\)/);
  assert.match(source, /removedContainers = true/);
  assert.match(source, /removedNetworks = true/);
  assert.doesNotMatch(source + runner, /down\s+--remove-orphans/);
});
