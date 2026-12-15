// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// PostgreSQL/Docker integration: create one test-owned foreign clone only.
import { randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test, expect, scenarioDatabase, executeScenarioSql } from "./scenario";
const exec = promisify(execFile);

test("C2-R12-05 independent clones and sealed template reject observer connections @case-c2-clone-isolation @phase-functional", async () => {
  test.setTimeout(120000);
  const h = scenarioDatabase();
  const endpoint = process.env.HOLOTES_E2E_DOCKER_ENDPOINT;
  if (!endpoint) throw new Error("Missing pinned test engine");
  expect(h.runId).toMatch(/^holotes-e2e-[a-f0-9]{12}$/);
  expect(h.database).toMatch(/^holotes_e2e_[a-f0-9]{12}$/);
  const template = `holotes_e2e_template_${h.runId.slice(-12)}`;
  const foreign = `holotes_c2_${randomBytes(8).toString("hex")}`;
  const marker = `${h.runId}/c2/${randomUUID()}`;
  const docker = async (...args: string[]) =>
    exec(
      process.env.HOLOTES_DOCKER || "docker",
      ["--host", endpoint, ...args],
      { timeout: 12000, maxBuffer: 1024 * 1024, windowsHide: true },
    );
  const psql = async (database: string, role: string, statement: string) =>
    (
      await docker(
        "exec",
        h.db,
        "psql",
        "-XqAt",
        "-h",
        "/var/run/postgresql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        role,
        "-d",
        database,
        "-c",
        statement,
      )
    ).stdout.trim();
  const admin = (statement: string) =>
    psql("postgres", "holotes_bootstrap", statement);
  const currentMarker = `${h.runId}/${h.generation}/${h.epoch}`;
  let primary: unknown;
  try {
    expect((await docker("info", "--format", "{{.ID}}")).stdout.trim()).toBe(
      h.engineId,
    );
    expect(await executeScenarioSql(h, "SELECT current_database()")).toBe(
      h.database,
    );
    expect(
      await admin(
        `SELECT NOT datallowconn AND shobj_description(oid,'pg_database')='${h.runId}/template' FROM pg_database WHERE datname='${template}'`,
      ),
    ).toBe("t");
    await admin(
      `CREATE DATABASE ${foreign} OWNER holotes_bootstrap TEMPLATE ${template} ALLOW_CONNECTIONS false`,
    );
    await admin(`COMMENT ON DATABASE ${foreign} IS '${marker}'`);
    await admin(
      `REVOKE ALL ON DATABASE ${foreign} FROM PUBLIC, holotes_e2e_observer; ALTER DATABASE ${foreign} ALLOW_CONNECTIONS true`,
    );
    expect(
      await admin(
        `SELECT datallowconn AND shobj_description(oid,'pg_database')='${marker}' AND NOT has_database_privilege('holotes_e2e_observer', oid, 'CONNECT') FROM pg_database WHERE datname='${foreign}'`,
      ),
    ).toBe("t");
    // The second clone was created after bootstrap of the first one.
    expect(
      await executeScenarioSql(
        h,
        "SELECT count(*) FROM holotes.users WHERE login='e2e-admin'",
      ),
    ).toBe("1");
    expect(
      await psql(
        foreign,
        "holotes_bootstrap",
        `SELECT
      (SELECT count(*) FROM holotes.users),
      (SELECT count(*) FROM holotes.audit_events),
      (SELECT count(*) FROM holotes.background_jobs),
      (SELECT count(*) FROM holotes.bank_transactions)`,
      ),
    ).toBe("0|0|0|0");
    await expect(psql(foreign, h.role, "SELECT 1")).rejects.toMatchObject({
      stderr: expect.stringMatching(/permission denied for database/i),
    });
    await expect(psql(template, h.role, "SELECT 1")).rejects.toMatchObject({
      stderr: expect.stringMatching(/not currently accepting connections/i),
    });
    expect(await executeScenarioSql(h, "SELECT current_database()")).toBe(
      h.database,
    );
    expect(
      await admin(
        `SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname='${h.database}'`,
      ),
    ).toBe(currentMarker);
    // Change only this fixture's marker, then restore it before normal close.
    expect(h.generation).toMatch(/^[a-f0-9-]{36}$/);
    expect(Number.isSafeInteger(h.epoch)).toBe(true);
    const readMarker = () =>
      admin(
        `SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname='${h.database}'`,
      );
    try {
      await admin(`COMMENT ON DATABASE ${h.database} IS '${marker}'`);
      expect(await readMarker()).toBe(marker);
      await expect(executeScenarioSql(h, "SELECT 1")).rejects.toThrow(
        /Scenario sql failed \(HTTP 500/,
      );
    } finally {
      expect((await docker("info", "--format", "{{.ID}}")).stdout.trim()).toBe(
        h.engineId,
      );
      const observed = await readMarker();
      if (observed === marker)
        await admin(`COMMENT ON DATABASE ${h.database} IS '${currentMarker}'`);
      else expect(observed).toBe(currentMarker);
    }
    expect(await executeScenarioSql(h, "SELECT 1")).toBe("1");
  } catch (error) {
    primary = error;
  }
  let cleanup: unknown;
  try {
    expect((await docker("info", "--format", "{{.ID}}")).stdout.trim()).toBe(
      h.engineId,
    );
    const status = await admin(
      `SELECT COALESCE(shobj_description(oid,'pg_database'),'') FROM pg_database WHERE datname='${foreign}'`,
    );
    if (status) {
      if (status !== marker)
        throw new Error("Foreign clone ownership unconfirmed");
      expect(
        await admin(
          `SELECT count(*) FROM pg_stat_activity WHERE datname='${foreign}' AND backend_type='client backend'`,
        ),
      ).toBe("0");
      await admin(`DROP DATABASE ${foreign}`);
    } else {
      expect(
        await admin(
          `SELECT EXISTS(SELECT FROM pg_database WHERE datname='${foreign}')`,
        ),
      ).toBe("f");
    }
  } catch (error) {
    cleanup = error;
  }
  if (primary && cleanup)
    throw new AggregateError(
      [primary, cleanup],
      "Isolation probe and cleanup failed",
    );
  if (primary) throw primary;
  if (cleanup) throw cleanup;
});
