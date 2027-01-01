// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { request, expect } from "@playwright/test";
import {
  ruleJobBarrier,
  uuidPattern,
  remaining,
  recordScope,
  expectCommittedJob,
} from "../e2e/rule-worker.ts";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { checkServerIdentity, rootCertificates } from "node:tls";
import { trustedHealth } from "./e2e-postgres.mjs";
import { stage } from "./e2e-process.mjs";
import { scenarios, timers } from "./e2e-budgets.mjs";

const identity = "SELECT current_database() || '|' || current_user";
const sqlFailure = { message: "Scenario SQL failed" };
const initialized =
  "SELECT count(*) FROM holotes.users WHERE login='e2e-admin'";
const marker = "shobj_description(oid,'pg_database')";
const state =
  "SELECT jsonb_build_array((SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM (SELECT id,login FROM holotes.users) u),(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM holotes.audit_events a))::text";

// These checks own their functional IDs. Opening and closing still go through
// the same serial controller as the browser fixtures.
export const checks = {
  "c2-worker-cancel": checkWorker,
  "c2-worker-stop": checkWorker,
  "c2-worker-timeout": checkWorker,
  "c2-worker-invalid-release": checkWorker,
  "c2-worker-release-stop": checkWorker,
  async "c2-acl"({ h, sql }) {
    assert.equal(await sql(identity), `${h.database}|${h.role}`);
    assert.equal(
      await sql(`SELECT NOT has_schema_privilege(current_user,'holotes','CREATE')
      AND NOT has_table_privilege(current_user,'holotes.classifications','UPDATE')
      AND NOT has_table_privilege(current_user,'holotes.classifications','DELETE')
      AND has_table_privilege(current_user,'holotes.classifications','SELECT')`),
      "t",
    );
    for (const statement of [
      "CREATE TABLE holotes.c2_forbidden (id integer)",
      "UPDATE holotes.classifications SET source=source WHERE false",
      "DELETE FROM holotes.classifications WHERE false",
    ])
      await assert.rejects(sql(statement), sqlFailure);
    assert.equal(
      await sql("SELECT to_regclass('holotes.c2_forbidden') IS NULL"),
      "t",
    );
  },

  async "c2-insert-columns"({ sql }) {
    assert.equal(
      await sql(`SELECT
      has_column_privilege(current_user,'holotes.classifications','transaction_id','INSERT')
      AND has_column_privilege(current_user,'holotes.classifications','source','INSERT')
      AND has_column_privilege(current_user,'holotes.classifications','pnl_include','INSERT')
      AND has_column_privilege(current_user,'holotes.classifications','cf_include','INSERT')
      AND NOT has_column_privilege(current_user,'holotes.classifications','comment','INSERT')
      AND NOT has_table_privilege(current_user,'holotes.classifications','UPDATE')
      AND NOT has_table_privilege(current_user,'holotes.classifications','DELETE')`),
      "t",
    );
    await assert.rejects(
      sql(
        "INSERT INTO holotes.classifications (transaction_id, comment) VALUES (-1, 'forbidden')",
      ),
      sqlFailure,
    );
  },

  async "c2-role-isolation"({ sql }) {
    assert.equal(
      await sql(
        "SELECT NOT pg_has_role(current_user, 'holotes_migrator', 'MEMBER') AND NOT pg_has_role(current_user, 'holotes_runtime', 'MEMBER')",
      ),
      "t",
    );
    await assert.rejects(sql("SET ROLE holotes_migrator"), sqlFailure);
    const acl = () =>
      sql(`SELECT session_user, current_user,
      has_table_privilege(current_user, c.oid, 'SELECT'),
      has_table_privilege(current_user, c.oid, 'SELECT WITH GRANT OPTION'),
      EXISTS (SELECT FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) a
              WHERE a.grantee=0 AND a.privilege_type='SELECT'), c.relacl::text
      FROM pg_class c WHERE c.oid='holotes.classifications'::regclass`);
    const before = await acl();
    assert.match(
      before,
      /^holotes_e2e_observer\|holotes_e2e_observer\|t\|f\|f\|.+$/,
    );
    // GRANT may only warn. Compare the effective permissions and the ACL.
    await sql("GRANT SELECT ON holotes.classifications TO PUBLIC");
    assert.equal(await acl(), before);
  },

  async "c2-bootstrap-state"({ sql }) {
    assert.equal(await sql(initialized), "1");
    assert.equal(
      await sql(
        "SELECT count(*) FROM holotes.audit_events WHERE action='company_initialized'",
      ),
      "1",
    );
  },

  async "c2-handle"({ h, status }) {
    const zero = "0".repeat(64);
    for (const [field, value] of Object.entries({
      runId: "other-run",
      generation: randomUUID(),
      epoch: h.epoch + 1,
      database: "holotes_e2e_000000000000",
      role: "holotes_runtime",
      engineId: "other-engine",
      server: zero,
      db: zero,
      web: zero,
      image: "sha256:" + zero,
    }))
      assert.equal(await status({ ...h, [field]: value }), 409, field);
    assert.equal(await status(), 409);
    assert.equal(await status(h), 200);
  },

  async "c2-sql"({ h, sql, restart }) {
    await assert.rejects(sql("SELECT 1/0; SELECT 42"), sqlFailure);
    assert.equal(await sql("SELECT 42"), "42");
    await restart();
    assert.equal(await sql(identity), `${h.database}|${h.role}`);
  },

  async "c2-template"({ h, sql, template }) {
    assert.equal(
      await sql(
        `SELECT ${marker} FROM pg_database WHERE datname=current_database()`,
      ),
      `${h.runId}/${h.generation}/${h.epoch}`,
    );
    assert.equal(
      await sql(`SELECT NOT datallowconn AND pg_get_userbyid(datdba)='holotes_bootstrap'
      AND ${marker}='${h.runId}/template'
      AND NOT has_database_privilege(current_user, oid, 'CONNECT')
      FROM pg_database WHERE datname='${template}'`),
      "t",
    );
    assert.equal(
      await sql(`SELECT has_database_privilege(current_user, current_database(), 'CONNECT')
      AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
      AND NOT has_database_privilege(current_user, current_database(), 'TEMPORARY')`),
      "t",
    );
  },

  async "c2-close"({ h, sql, close, status, admin, docker }) {
    const exists = () =>
      admin(
        `SELECT EXISTS(SELECT FROM pg_database WHERE datname='${h.database}')`,
      );
    assert.equal(await exists(), "t");
    assert.equal(await sql("SELECT current_database()"), h.database);
    await close();
    assert.equal(
      await docker(
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.Pid}} {{.State.ExitCode}}",
        h.server,
      ),
      "exited 0 0",
    );
    assert.equal(await exists(), "f");
    assert.equal(await status(h), 409);
  },

  async "c2-readiness"({ h, sql, restart, ca, backend }) {
    // open and restart each run waitReady (web binding, TLS, ready JSON,
    // request ID in the bound server log and a PostgreSQL connection).
    const verify = async () => {
      const { container, address } = await backend();
      assert.equal(container, h.server);
      assert.equal(
        await sql(`SELECT count(*)>0 AND bool_and(client_addr IS NOT DISTINCT FROM '${address}'::inet)
        FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime' AND backend_type='client backend'`),
        "t",
      );
      return ca();
    };
    const before = await verify();
    await restart();
    assert.equal(await verify(), before);
  },

  async "c2-readiness-negative"({ origin, ca, budget }) {
    const root = await ca();
    assert.equal(new URL(origin).hostname, "localhost");
    const probe = (cert, path = "/health/ready", verify) =>
      trustedHealth(origin + path, cert, stage(5000, budget).signal, {
        checkServerIdentity: verify,
        timeout: 5000,
      });
    await assert.rejects(probe(rootCertificates), { code: /CERT|SELF_SIGNED/ });
    let checked;
    await assert.rejects(
      probe(root, undefined, (name, cert) => {
        checked = name;
        return checkServerIdentity("wrong.invalid", cert);
      }),
      { code: "ERR_TLS_CERT_ALTNAME_INVALID" },
    );
    assert.equal(checked, "localhost");
    const wrong = await probe(root, "/health/c2-not-ready");
    assert.ok(wrong.status !== 200 || !/^[a-f0-9]{32}$/.test(wrong.requestId));
    const good = await probe(root);
    assert.equal(good.status, 200);
    assert.match(good.requestId, /^[a-f0-9]{32}$/);
  },

  async "c2-clone-isolation"(stand) {
    const { h, template, admin, sql, psql, release } = stand;
    const foreign = "holotes_c2_" + randomBytes(8).toString("hex");
    const tag = `${h.runId}/c2/${randomUUID()}`;
    const current = `${h.runId}/${h.generation}/${h.epoch}`;
    const read = (db, query = admin) =>
      query(
        `SELECT COALESCE(${marker},'') FROM pg_database WHERE datname='${db}'`,
      );
    assert.equal(await sql("SELECT current_database()"), h.database);
    assert.equal(
      await admin(
        `SELECT NOT datallowconn AND ${marker}='${h.runId}/template' FROM pg_database WHERE datname='${template}'`,
      ),
      "t",
    );
    try {
      await admin(
        `CREATE DATABASE ${foreign} OWNER holotes_bootstrap TEMPLATE ${template} ALLOW_CONNECTIONS false`,
      );
      await admin(`COMMENT ON DATABASE ${foreign} IS '${tag}'`);
      await admin(
        `REVOKE ALL ON DATABASE ${foreign} FROM PUBLIC, holotes_e2e_observer; ALTER DATABASE ${foreign} ALLOW_CONNECTIONS true`,
      );
      assert.equal(
        await admin(
          `SELECT datallowconn AND ${marker}='${tag}' AND NOT has_database_privilege('holotes_e2e_observer',oid,'CONNECT') FROM pg_database WHERE datname='${foreign}'`,
        ),
        "t",
      );
      assert.equal(await sql(initialized), "1");
      assert.equal(
        await psql(
          foreign,
          "holotes_bootstrap",
          `SELECT
        (SELECT count(*) FROM holotes.users), (SELECT count(*) FROM holotes.audit_events),
        (SELECT count(*) FROM holotes.background_jobs), (SELECT count(*) FROM holotes.bank_transactions)`,
        ),
        "0|0|0|0",
      );
      await assert.rejects(psql(foreign, h.role, "SELECT 1"), {
        stderr: /permission denied for database/i,
      });
      await assert.rejects(psql(template, h.role, "SELECT 1"), {
        stderr: /not currently accepting connections/i,
      });
      assert.equal(await sql("SELECT current_database()"), h.database);
      assert.equal(await read(h.database), current);
      let restored;
      try {
        await admin(`COMMENT ON DATABASE ${h.database} IS '${tag}'`);
        assert.equal(await read(h.database), tag);
        await assert.rejects(sql("SELECT 1"), sqlFailure);
      } finally {
        restored = await release("restore marker", async (cleanup) => {
          const observed = await read(h.database, cleanup.admin);
          if (observed === tag)
            await cleanup.admin(
              `COMMENT ON DATABASE ${h.database} IS '${current}'`,
            );
          else assert.equal(observed, current);
        });
      }
      if (restored) assert.equal(await sql("SELECT 1"), "1");
    } finally {
      await release("drop adjacent clone", async (cleanup) => {
        const observed = await read(foreign, cleanup.admin);
        if (observed) {
          assert.equal(observed, tag);
          assert.equal(
            await cleanup.admin(
              `SELECT count(*) FROM pg_stat_activity WHERE datname='${foreign}' AND backend_type='client backend'`,
            ),
            "0",
          );
          await cleanup.admin(`DROP DATABASE ${foreign}`);
        } else
          assert.equal(
            await cleanup.admin(
              `SELECT EXISTS(SELECT FROM pg_database WHERE datname='${foreign}')`,
            ),
            "f",
          );
      });
    }
  },

  async "c2-bootstrap-errors"({ h, sql, docker, command, ownership, release }) {
    const before = await sql(state);
    const initialize = ["initialize", "Fixture", "repeat-admin"];
    const repeat = "Организация уже настроена.";
    for (const [host, tls, args, expected] of [
      ["db", "disable", initialize, repeat],
      [
        "db",
        "disable",
        ["invalid-command"],
        "Команды: serve, migrate, initialize COMPANY LOGIN [TIME_ZONE], recover-admin LOGIN.",
      ],
      ["db", "invalid", initialize, "invalid configuration"],
      ["not-a-real-db", "disable", initialize, "База данных недоступна."],
    ]) {
      const nonce = randomUUID();
      const name = h.runId + "-c2-" + nonce;
      const inspect = (ref, run = docker) =>
        run(
          "inspect",
          "--format",
          '{{.Id}} {{.Image}} {{index .Config.Labels "org.holotes.c2-probe"}}',
          ref,
        );
      let id, removed;
      try {
        id = await ownership.mutate("create CLI probe", name, () =>
          docker(
            "create",
            "--name",
            name,
            "--label",
            "org.holotes.c2-probe=" + nonce,
            "--network",
            h.runId + "_database",
            "-e",
            "HOLOTES_DB_MIGRATOR_PASSWORD",
            "-e",
            "HOLOTES_DB_HOST=" + host,
            "-e",
            "HOLOTES_DB_NAME=" + h.database,
            "-e",
            "HOLOTES_DB_TLS=" + tls,
            h.image,
            ...args,
          ),
        );
        assert.match(id, /^[a-f0-9]{64}$/);
        assert.equal(await inspect(id), [id, h.image, nonce].join(" "));
        await docker("start", id);
        assert.equal(await docker("wait", id), "1");
        const logs = await command("logs", id);
        if (tls === "invalid") {
          assert.equal(logs.stderr.trim(), "");
          assert.equal(JSON.parse(logs.stdout).fields.message, expected);
        } else {
          assert.equal(logs.stdout.trim(), "");
          assert.equal(logs.stderr.trim(), expected);
        }
        assert.equal(await sql(state), before);
      } finally {
        removed = await release("remove CLI probe", async (cleanup) => {
          // A lost create reply can precede a late creation. Absence alone
          // cannot settle it. Only remove the exact labelled container.
          await ownership.mutate("remove CLI probe", name, async () => {
            const found = await inspect(name, cleanup.docker);
            const [container, image, owner] = found.split(" ");
            assert.match(container, /^[a-f0-9]{64}$/);
            if (id !== undefined) assert.equal(container, id);
            assert.equal(image, h.image);
            assert.equal(owner, nonce);
            assert.equal(
              await cleanup.docker("rm", "-f", container),
              container,
            );
          });
          ownership.reconciled(name, ["create CLI probe"]);
        });
      }
      if (!removed) return;
    }
  },
};

async function checkWorker({
  name,
  api,
  password,
  origin,
  sql,
  barrier,
  budget,
}) {
  const fault = name.slice("c2-worker-".length);
  function timeout() {
    budget.signal.throwIfAborted();
    return Math.min(30000, remaining(budget.deadline));
  }
  async function get(path) {
    const response = await api.get(path, { timeout: timeout() });
    expect(response.status()).toBe(200);
    return response.json();
  }
  const csrf = async () => ({
    origin,
    "x-csrf-token": (await get("/api/v1/auth/csrf")).csrf_token,
  });
  const login = await api.post("/api/v1/auth/login", {
    headers: await csrf(),
    data: { login: "e2e-admin", password },
    timeout: timeout(),
  });
  expect(login.status()).toBe(200);
  const profile = await get("/api/v1/profile");
  const headers = {
    ...(await csrf()),
    "x-expected-user-id": profile.id,
    "x-expected-session-id": profile.current_session_id,
  };
  const preview = await api.post("/api/v1/imports/previews", {
    timeout: timeout(),
    headers: {
      ...headers,
      "content-type": "application/octet-stream",
      "x-filename": "worker.csv",
    },
    data: Buffer.from(
      "Номер счёта;Дебет/Кредит;Дата проведения;Сумма в валюте счёта;Валюта счёта;Описание операции\n1;Кредит;01.08.2024;1;643;worker\n",
    ),
  });
  expect(preview.status()).toBe(201);
  const previewId = (await preview.json()).id;
  expect(previewId).toMatch(uuidPattern);
  const imported = await api.post(
    `/api/v1/imports/previews/${previewId}/confirm`,
    {
      timeout: timeout(),
      headers: { ...headers, "idempotency-key": randomUUID() },
    },
  );
  expect(imported.status()).toBe(200);
  const before = await recordScope(sql, "controlled-before");
  const response = await api.post("/api/v1/rules/apply", {
    timeout: timeout(),
    headers: { ...headers, "idempotency-key": randomUUID() },
    data: {},
  });
  expect(response.status()).toBe(202);
  const { id } = await response.json();
  expect(id).toMatch(uuidPattern);
  const pid = await barrier.waitReady(id, budget);

  expect(
    await sql(
      `SELECT state,xact_start IS NULL,
      NOT EXISTS(SELECT FROM pg_locks WHERE pid=${pid})
      FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime'
        AND pid=${pid}`,
      barrier.workDeadline,
    ),
  ).toBe("idle|t|t");
  if (fault === "release-stop") {
    await barrier.release(budget.signal);
    await barrier.verifyReleased();
    // Ack is a decision, not a commit. Establish the order with an independent reader.
    const commitDeadline = Math.min(budget.deadline, performance.now() + 30000);
    await expectCommittedJob(sql, id, commitDeadline);
    expect(await barrier.stopAndObserve()).toBe("released");
    expect(
      await sql(
        `SELECT attempts,lease_token IS NULL,lease_until IS NULL,
        result=jsonb_build_object('checked',1,'matched',0,'unmatched',1,'skipped_deleted',0,'skipped_changed',0),
        (SELECT count(*) FROM holotes.audit_events WHERE action='rules_applied' AND actor_id=j.actor_id),
        (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime')
        FROM holotes.background_jobs j WHERE id='${id}' AND status='succeeded'`,
      ),
    ).toBe("1|t|t|t|1|0");
    const after = await recordScope(sql, "controlled-committed");
    expect(after.classification_job_candidates?.rows).toBe("1");
    expect(after).toEqual({
      ...before,
      rules_audit: 1,
      classification_job_candidates: after.classification_job_candidates,
    });
    return;
  }
  if (fault === "cancel") await barrier.cancel();
  else {
    const expected = fault === "stop" ? "stopped" : fault.replace("-", "_");
    if (fault !== "stop")
      expect(await barrier.rejection(fault === "invalid-release")).toBe(
        expected,
      );
    expect(await barrier.stopAndObserve()).toBe(expected);
  }
  expect(
    await sql(
      `SELECT status,attempts,lease_token IS NULL,lease_until IS NULL,
      snapshot_at IS NOT NULL,result IS NULL,finished_at IS NULL,
      (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime')
      FROM holotes.background_jobs WHERE id='${id}'`,
    ),
  ).toBe("queued|1|t|t|t|t|t|0");
  const after = await recordScope(sql, "controlled-stopped");
  expect(after.classification_job_candidates?.rows).toBe("1");
  expect(after).toEqual({
    ...before,
    classification_job_candidates: after.classification_job_candidates,
  });
}

export function inventoryWithChecks(tests) {
  return tests
    .map(({ id, phase }) => ({ id, phase }))
    .concat(Object.keys(checks).map((id) => ({ id, phase: "functional" })));
}

export async function runCheck(name, stand) {
  const { lifecycle, env, engine, origin, parent, observe } = stand;
  const runId = env.HOLOTES_E2E_PROJECT;
  const generation = randomUUID();
  const submit = (operation, budget, epoch, query, observeSignal) =>
    lifecycle.submit(
      { operation, runId, generation, epoch, query, observeSignal },
      budget,
    );
  const start = performance.now();
  const setup = stage(57000, parent);
  const { epoch } = await submit("begin", setup);
  const worker = checks[name] === checkWorker;
  const operation = worker
    ? "open-rules-concurrent"
    : name === "c2-insert-columns"
      ? "open-clear-classified"
      : "open";
  const { handle, containers, barrier } = await submit(
    operation,
    stage(55000, setup),
    String(epoch),
  );
  // Keep the original binding even if restart mutates the controller's handle.
  const h = { ...handle };
  let cleanupFailure;
  // Keep the original assertion/transport failure if a finally block also fails.
  async function release(operation, action) {
    try {
      await action();
      return true;
    } catch {
      const error = new Error(name + ": " + operation + " failed");
      stand.cleanupErrors.push(error);
      cleanupFailure ??= error;
      return false;
    }
  }
  let gate, api;
  let closed = false;
  async function close(request, deadline = Infinity) {
    const start = performance.now();
    if (request) assert.equal(await request(), 200);
    else
      await submit(
        "close",
        stage(Math.min(55000, deadline - performance.now())),
      );
    closed = true;
    await observe("fixture-close", start, generation);
  }
  try {
    await observe("fixture-open", start, generation);
    assert.equal(h.runId, runId);
    assert.match(runId, /^holotes-e2e-[a-f0-9]{12}$/);
    assert.equal(h.generation, generation);
    assert.equal(h.epoch, epoch + 1);
    assert.ok(Number.isSafeInteger(h.epoch));
    assert.equal(h.engineId, engine.id);
    assert.equal(h.role, "holotes_e2e_observer");
    assert.match(h.database, /^holotes_e2e_[a-f0-9]{12}$/);
    assert.match(h.image, /^sha256:[a-f0-9]{64}$/);
    const budget = stage(timers[scenarios[name].body].originalMs, parent);
    if (worker) {
      assert.equal(h.image, stand.ruleJobImage);
      assert.ok(barrier?.directory && uuidPattern.test(barrier.runId));
      gate = ruleJobBarrier(barrier, (limit = Infinity, observeSignal) =>
        submit(
          "stop-rules-concurrent",
          stage(
            Math.min(35000, limit - performance.now()),
            limit === Infinity ? budget : undefined,
          ),
          undefined,
          undefined,
          observeSignal,
        ),
      );
    } else assert.ok(!barrier);
    for (const key of ["server", "web", "db"]) {
      assert.match(h[key], /^[a-f0-9]{64}$/);
      assert.equal(containers[key], h[key]);
    }
    const sql = async (statement, deadline = Infinity) => {
      const query = { handle: h, statement };
      const response = await submit(
        "sql",
        stage(Math.min(45000, deadline - performance.now()), budget),
        String(h.epoch),
        query,
      );
      return response.result;
    };
    // Exercise the HTTP boundary only where its response is under test.
    async function status(handle, operation = "sql") {
      const closing = operation === "close";
      const response = await fetch(env.HOLOTES_E2E_CONTROL + "/" + operation, {
        method: "POST",
        headers: {
          authorization: "Bearer " + env.HOLOTES_E2E_CONTROL_TOKEN,
          "x-holotes-run": runId,
          "x-holotes-generation": generation,
          ...(!closing && { "x-holotes-epoch": String(h.epoch) }),
          "x-holotes-control-budget-ms": closing ? "50000" : "10000",
        },
        body: closing
          ? undefined
          : JSON.stringify({ handle, statement: "SELECT 1" }),
        signal: stage(closing ? 55000 : 12000, budget).signal,
      });
      if (!closing && response.status === 200)
        assert.equal((await response.json()).sql, "1");
      else await response.text();
      return response.status;
    }
    function tools(limit) {
      const command = (...args) => stand.command(limit, ...args);
      const docker = async (...args) => (await command(...args)).stdout.trim();
      const psql = (db, role, statement) => {
        const { argv, pgOptions } = stand.sqlCommand(
          stage(12000, limit),
          db,
          statement,
          undefined,
          role,
        );
        return docker("exec", "-e", pgOptions, h.db, ...argv);
      };
      return {
        command,
        docker,
        psql,
        admin: (statement) => psql("postgres", "holotes_bootstrap", statement),
      };
    }
    if (worker) {
      api = await request.newContext({
        baseURL: origin,
        ignoreHTTPSErrors: true,
        maxRedirects: 0,
      });
    }
    const probe = tools(budget);
    await checks[name](
      worker
        ? {
            name,
            api,
            password: env.HOLOTES_E2E_PASSWORD,
            origin,
            sql,
            barrier: gate,
            budget,
          }
        : {
            h,
            sql,
            status,
            close: () => close(() => status(undefined, "close")),
            origin,
            budget,
            ...probe,
            ownership: stand.ownership,
            release: (operation, action) =>
              release(operation, () => action(tools(stage(55000)))),
            template: "holotes_e2e_template_" + runId.slice(-12),
            restart: () => submit("restart", stage(55000, budget)),
            backend: () => stand.backend(h.database, h.image, budget),
            ca: () =>
              probe.docker(
                "exec",
                h.web,
                "cat",
                "/data/caddy/pki/authorities/local/root.crt",
              ),
          },
    );
    budget.signal.throwIfAborted();
  } finally {
    const deadline = performance.now() + 55000;
    if (gate) await release("cancel", () => gate.cancel(deadline));
    if (api) await release("dispose", () => api.dispose());
    if (!closed) await release("close", () => close(undefined, deadline));
  }
  if (cleanupFailure) throw cleanupFailure;
}
