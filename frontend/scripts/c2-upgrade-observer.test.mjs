// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Unit tests for observer input validation; no Docker or database access.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { snapshotSql, validateObserver } from "./c2-upgrade-observer.mjs";

test("C2-R04-05 business observer reuses existing SQL and accounts for v9 request_id", async () => {
  const source = await readFile(
    new URL("../../backend/crates/server/tests/postgres.rs", import.meta.url),
    "utf8",
  );
  const after = snapshotSql(source, false);
  const before = snapshotSql(source, true);
  assert.ok(after.includes("'transactions'"));
  assert.ok(after.includes("'jobs'"));
  assert.ok(after.includes("'receipts'"));
  assert.ok(after.includes("'audit'"));
  assert.equal(
    before,
    after.replace(
      "to_jsonb(j)",
      "to_jsonb(j) || jsonb_build_object('request_id',NULL)",
    ),
  );
  assert.throws(() => snapshotSql("unrelated source", true));
});

test("C2-R04-06 observer rejects unbound or nonlocal identities", () => {
  const valid = {
    project: "holotes-e2e-123456789abc",
    dbContainer: "a".repeat(64),
    engineId: "engine-1",
    database: "holotes_dev",
    endpoint: "unix:///var/run/docker.sock",
  };
  assert.doesNotThrow(() => validateObserver(valid));
  for (const change of [
    { project: "production" },
    { dbContainer: "tag" },
    { engineId: "" },
    { database: "other" },
    { endpoint: "tcp://example.test:2375" },
  ]) {
    assert.throws(() => validateObserver({ ...valid, ...change }));
  }
});
