// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Test-only, read-only Docker/PostgreSQL observer for the R04 runner.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
const exec = promisify(execFile);

export function snapshotSql(source, previous) {
  const match =
    /let state_query = "(SELECT jsonb_build_object\([\s\S]*?\))";/.exec(source);
  if (!match) throw new Error("C2-R04-02 snapshot SQL is unavailable");
  const sql = match[1].replace(/\\\r?\n\s*/g, "");
  if (
    (sql.match(/to_jsonb\(j\)/g) ?? []).length !== 1 ||
    !sql.includes("'transactions'") ||
    !sql.includes("'audit'")
  )
    throw new Error("Unexpected business oracle shape");
  // 0010 adds a nullable column without backfill. Do not ignore request_id.
  return previous
    ? sql.replace(
        "to_jsonb(j)",
        "to_jsonb(j) || jsonb_build_object('request_id',NULL)",
      )
    : sql;
}

export function validateObserver(config) {
  if (
    !/^holotes-e2e-[a-f0-9]{12}$/.test(config.project ?? "") ||
    !/^[a-f0-9]{64}$/.test(config.dbContainer ?? "") ||
    !/^[a-zA-Z0-9:-]+$/.test(config.engineId ?? "") ||
    config.database !== "holotes_dev" ||
    !(
      /^npipe:\/\/\/\/\.\/pipe\/(dockerDesktopLinuxEngine|docker_engine)$/.test(
        config.endpoint ?? "",
      ) ||
      /^unix:\/\/\/(?:[^/\s]+\/)*[^/\s]+\.sock$/.test(config.endpoint ?? "")
    )
  )
    throw new Error("Invalid isolated observer identity");
}

export async function inspectUpgradeState(config, previous = false) {
  validateObserver(config);
  const docker = async (...args) =>
    (
      await exec(
        config.docker || "docker",
        ["--host", config.endpoint, ...args],
        { timeout: 10000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      )
    ).stdout.trim();
  const verify = async () => {
    if ((await docker("info", "--format", "{{.ID}}")) !== config.engineId)
      throw new Error("Observer engine changed");
    const db = await docker(
      "inspect",
      "--format",
      '{{.Id}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}',
      config.dbContainer,
    );
    if (db !== `${config.dbContainer} ${config.project} db true`)
      throw new Error("Observer database ownership changed");
  };
  const sql = async (database, statement) =>
    docker(
      "exec",
      "-e",
      "PGOPTIONS=-c statement_timeout=5000",
      config.dbContainer,
      "psql",
      "-XqAt",
      "-h",
      "/var/run/postgresql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "holotes_bootstrap",
      "-d",
      database,
      "-c",
      statement,
    );
  await verify();
  const source = await readFile(
    new URL("../../backend/crates/server/tests/postgres.rs", import.meta.url),
    "utf8",
  );
  const business = await sql(config.database, snapshotSql(source, previous));
  const ledger = await sql(
    config.database,
    "SELECT version || '|' || encode(checksum,'hex') || '|' || success FROM holotes._sqlx_migrations ORDER BY version",
  );
  const marker = await sql(
    config.database,
    "SELECT schema_version FROM holotes.system_metadata WHERE singleton",
  );
  const clients = await sql(
    "postgres",
    `SELECT count(*) FROM pg_stat_activity WHERE datname='${config.database}' AND backend_type='client backend'`,
  );
  await verify();
  return { business, ledger, marker, clients };
}
