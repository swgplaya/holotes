// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { profile } from "./e2e-x100.mjs";
import { verifyBudgets } from "./e2e-budgets.mjs";

const backend = new URL("../../backend/", import.meta.url);
const [postgres, routes, config] = await Promise.all([
  readFile(new URL("crates/postgres/src/banking.rs", backend), "utf8"),
  readFile(new URL("crates/postgres/src/baseline.rs", backend), "utf8"),
  readFile(new URL("crates/server/src/config.rs", backend), "utf8"),
]);

test("budget declarations retain scoped limits without widening shared pool defaults", async () => {
  await verifyBudgets();
  assert.equal(profile.timers.acquire.effectiveMs, 500);
  assert.equal(profile.timers.http.effectiveMs, 5_000);
  assert.equal(profile.timers.statement.effectiveMs, 3_000);
  assert.match(config, /HOLOTES_DB_ACQUIRE_MS", 500/);
  assert.match(config, /HOLOTES_DB_STATEMENT_MS", 3_000/);
  assert.match(
    routes,
    /set_config\('statement_timeout', \$1::bigint::text, true\)/,
  );
  assert.match(
    postgres,
    /set_config\('statement_timeout','3s',true\), set_config\('lock_timeout','0',true\)/,
  );
});

test("bulk limits are transaction-local and restored before revision, receipt, audit and commit", () => {
  const bulk = postgres.slice(
    postgres.indexOf("async fn confirm_on("),
    postgres.indexOf("pub async fn bank_batches"),
  );
  const restore = bulk.indexOf("set_config('statement_timeout','3s',true)");
  const revision = bulk.indexOf("UPDATE holotes.bank_import_revision");
  const receipt = bulk.indexOf("save_receipt(tx");
  const audit = bulk.indexOf("bank_import_confirmed");
  assert.ok(
    restore >= 0 && restore < revision,
    "local SQL budgets must be restored before revision update",
  );
  assert.ok(
    revision < receipt && receipt < audit,
    "receipt and audit must follow restoration in the transaction",
  );
  const outer = postgres.slice(
    postgres.indexOf("pub async fn confirm_import("),
    postgres.indexOf("async fn confirm_on("),
  );
  assert.ok(
    outer.indexOf("Self::confirm_on") < outer.indexOf("tx.commit()"),
    "commit must follow the restored transaction body",
  );
  assert.match(bulk, /set_config\('statement_timeout','3s',true\)/);
  assert.match(bulk, /set_config\('lock_timeout','0',true\)/);
  assert.match(
    routes,
    /set_config\('statement_timeout', \$1::bigint::text, true\)/,
  );
});
