// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// PostgreSQL integration, using the existing disposable scenario controller.
import {
  test,
  expect,
  scenarioDatabase,
  executeScenarioSql,
  restartScenarioBackend,
} from "./scenario";

const sql = (statement: string) =>
  executeScenarioSql(scenarioDatabase(), statement);

test("C2-R12-01 observer identity and effective privileges @case-c2-acl @phase-functional", async () => {
  const handle = scenarioDatabase();
  const identity = await sql(
    "SELECT current_database() || '|' || current_user",
  );
  expect(identity).toBe(`${handle.database}|${handle.role}`);
  expect(
    await sql(`SELECT
    NOT has_schema_privilege(current_user, 'holotes', 'CREATE')
    AND NOT has_table_privilege(current_user, 'holotes.classifications', 'UPDATE')
    AND NOT has_table_privilege(current_user, 'holotes.classifications', 'DELETE')
    AND has_table_privilege(current_user, 'holotes.classifications', 'SELECT')`),
  ).toBe("t");
  for (const statement of [
    "CREATE TABLE holotes.c2_forbidden (id integer)",
    "UPDATE holotes.classifications SET source=source WHERE false",
    "DELETE FROM holotes.classifications WHERE false",
  ])
    await expect(sql(statement)).rejects.toThrow();
  expect(await sql("SELECT to_regclass('holotes.c2_forbidden') IS NULL")).toBe(
    "t",
  );
});

test("C2-R12-02 clear observer grants only specified insert columns @case-c2-insert-columns @phase-functional", async () => {
  expect(
    await sql(`SELECT
    has_column_privilege(current_user, 'holotes.classifications', 'transaction_id', 'INSERT')
    AND has_column_privilege(current_user, 'holotes.classifications', 'source', 'INSERT')
    AND has_column_privilege(current_user, 'holotes.classifications', 'pnl_include', 'INSERT')
    AND has_column_privilege(current_user, 'holotes.classifications', 'cf_include', 'INSERT')
    AND NOT has_column_privilege(current_user, 'holotes.classifications', 'comment', 'INSERT')
    AND NOT has_table_privilege(current_user, 'holotes.classifications', 'UPDATE')
    AND NOT has_table_privilege(current_user, 'holotes.classifications', 'DELETE')`),
  ).toBe("t");
  await expect(
    sql(
      "INSERT INTO holotes.classifications (transaction_id, comment) VALUES (-1, 'forbidden')",
    ),
  ).rejects.toThrow();
});

test("C2-R24-03 rejects each altered handle before SQL @case-c2-handle @phase-functional", async () => {
  const handle = scenarioDatabase();
  const endpoint = process.env.HOLOTES_E2E_CONTROL!;
  const token = process.env.HOLOTES_E2E_CONTROL_TOKEN!;
  const changes = {
    runId: "other-run",
    generation: "12345678-1234-1234-1234-123456789abc",
    epoch: handle.epoch + 1,
    database: "holotes_e2e_000000000000",
    role: "holotes_runtime",
    engineId: "other-engine",
    server: "0".repeat(64),
    db: "0".repeat(64),
    web: "0".repeat(64),
    image: `sha256:${"0".repeat(64)}`,
  };
  for (const [field, value] of Object.entries(changes)) {
    const response = await fetch(`${endpoint}/sql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "x-holotes-run": handle.runId,
        "x-holotes-generation": handle.generation,
        "x-holotes-epoch": String(handle.epoch),
        "x-holotes-control-budget-ms": "10000",
      },
      body: JSON.stringify({
        handle: { ...handle, [field]: value },
        statement: "SELECT 1",
      }),
      signal: AbortSignal.timeout(12000),
    });
    expect(response.status, field).toBe(409);
  }
  const missing = await fetch(`${endpoint}/sql`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-holotes-run": handle.runId,
      "x-holotes-generation": handle.generation,
      "x-holotes-epoch": String(handle.epoch),
      "x-holotes-control-budget-ms": "10000",
    },
    body: JSON.stringify({ statement: "SELECT 1" }),
    signal: AbortSignal.timeout(12000),
  });
  expect(missing.status).toBe(409);
  expect(await sql("SELECT 1")).toBe("1");
});

test("C2-R24-04 SQL error is propagated and restart preserves the bound identity @case-c2-sql @phase-functional", async () => {
  const before = scenarioDatabase();
  await expect(sql("SELECT 1/0; SELECT 42")).rejects.toThrow();
  expect(await sql("SELECT 42")).toBe("42");
  await restartScenarioBackend();
  expect(scenarioDatabase()).toBe(before);
  expect(await sql("SELECT current_database() || '|' || current_user")).toBe(
    `${before.database}|${before.role}`,
  );
});

test("C2-R12-03 clone marker and sealed template ACL @case-c2-template @phase-functional", async () => {
  const handle = scenarioDatabase();
  expect(handle.runId).toMatch(/^holotes-e2e-[a-f0-9]{12}$/);
  const template = `holotes_e2e_template_${handle.runId.slice(-12)}`;
  const marker = `${handle.runId}/${handle.generation}/${handle.epoch}`;
  expect(
    await sql(
      `SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname=current_database()`,
    ),
  ).toBe(marker);
  expect(
    await sql(`SELECT NOT datallowconn AND pg_get_userbyid(datdba)='holotes_bootstrap'
    AND shobj_description(oid,'pg_database')='${handle.runId}/template'
    AND NOT has_database_privilege(current_user, oid, 'CONNECT')
    FROM pg_database WHERE datname='${template}'`),
  ).toBe("t");
  expect(
    await sql(`SELECT has_database_privilege(current_user, current_database(), 'CONNECT')
    AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
    AND NOT has_database_privilege(current_user, current_database(), 'TEMPORARY')`),
  ).toBe("t");
});

test("C2-R17-01 bootstrap fixture persists administrator and audit @case-c2-bootstrap-state @phase-functional", async () => {
  expect(
    await sql("SELECT count(*) FROM holotes.users WHERE login='e2e-admin'"),
  ).toBe("1");
  expect(
    await sql(
      "SELECT count(*) FROM holotes.audit_events WHERE action='company_initialized'",
    ),
  ).toBe("1");
});

test("C2-R12-04 observer cannot assume migrator or grant privileges @case-c2-role-isolation @phase-functional", async () => {
  expect(
    await sql(
      "SELECT NOT pg_has_role(current_user, 'holotes_migrator', 'MEMBER') AND NOT pg_has_role(current_user, 'holotes_runtime', 'MEMBER')",
    ),
  ).toBe("t");
  await expect(sql("SET ROLE holotes_migrator")).rejects.toThrow();
  const readAcl = async () => {
    const row = await sql(`SELECT session_user, current_user,
      has_table_privilege(current_user, c.oid, 'SELECT'),
      has_table_privilege(current_user, c.oid, 'SELECT WITH GRANT OPTION'),
      EXISTS (SELECT FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
              WHERE a.grantee=0 AND a.privilege_type='SELECT'),
      c.relacl::text
      FROM pg_class c WHERE c.oid='holotes.classifications'::regclass`);
    const [session, current, select, grantOption, publicSelect, acl] =
      row.split("|");
    expect(session).toBe("holotes_e2e_observer");
    expect(current).toBe("holotes_e2e_observer");
    expect(select).toBe("t");
    expect(grantOption).toBe("f");
    expect(publicSelect).toBe("f");
    expect(acl).toBeTruthy();
    return row;
  };
  const before = await readAcl();
  // PostgreSQL can warn and complete GRANT without changing the ACL.
  await sql("GRANT SELECT ON holotes.classifications TO PUBLIC");
  expect(await readAcl()).toBe(before);
});
