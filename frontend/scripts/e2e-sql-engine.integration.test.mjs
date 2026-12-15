// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Explicit integration target. Requires the Compose PostgreSQL digest locally.
// No application, published ports, external networks, persistent data or pulls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { localEngine, assertEngine } from "./e2e-platform.mjs";
import { capture, stage } from "./e2e-process.mjs";
import { childEnvironment } from "./e2e-plan.mjs";
import { prepareSqlEngine } from "./e2e-sql-engine.mjs";
import { declarations } from "./e2e-test-declarations.mjs";
import { ControlConflict } from "./e2e-control.mjs";

test(
  "LOAD.4 local " +
    process.platform +
    " Engine upgrade, PostgreSQL guard and cancellation",
  async (t) => {
    const docker = process.env.HOLOTES_DOCKER ?? "docker";
    const context =
      process.env.HOLOTES_C2_DOCKER_CONTEXT ??
      (process.platform === "win32" ? "desktop-linux" : "default");
    const options = { env: childEnvironment(process.env) };
    const engine = await localEngine(
      docker,
      { context },
      options,
      stage(55000),
    );
    const diagnostic = {};
    const sqlEngine = await prepareSqlEngine(engine, stage(55000), diagnostic);
    const compose = await readFile(
      new URL("../../backend/compose.yaml", import.meta.url),
      "utf8",
    );
    const image = compose.match(
      /^\s*image:\s+(postgres:[\w.-]+@sha256:[a-f0-9]{64})\s*$/m,
    )?.[1];
    assert.ok(image, "Missing PostgreSQL digest");
    const generation = randomUUID(),
      suffix = generation.slice(-12);
    const id = "holotes-load4-" + suffix,
      database = "holotes_e2e_" + suffix;
    const marker = id + "/" + generation + "/1",
      role = "holotes_e2e_observer";
    const label = "holotes.load4=" + generation;
    const cli = async (...args) => {
      const budget = stage(55000);
      await assertEngine(docker, engine, options, budget);
      return capture(
        docker,
        ["--host", engine.endpoint, ...args],
        options,
        "LOAD.4 fixture",
        budget,
      );
    };
    const inventory = () =>
      cli("ps", "-aq", "--no-trunc", "--filter", "label=" + label);
    assert.equal(await inventory(), "");
    t.after(async () => {
      // Re-inventory by per-test capability even after lost create acknowledgement.
      const ids = (await inventory()).split(/\s+/).filter(Boolean);
      for (const container of ids) assert.match(container, /^[a-f0-9]{64}$/);
      if (ids.length) await cli("rm", "-fv", ...ids);
      assert.equal(await inventory(), "");
      for (const resource of ["network", "volume"])
        assert.equal(
          await cli(resource, "ls", "-q", "--filter", "label=" + label),
          "",
        );
    });
    const create = async (service, ...args) => {
      const container = await cli(
        "create",
        "--pull=never",
        "--network=none",
        "--tmpfs",
        "/var/lib/postgresql",
        "--label",
        label,
        "--label",
        "com.docker.compose.project=" + id,
        "--label",
        "com.docker.compose.service=" + service,
        "--label",
        "com.docker.compose.config-hash=" + suffix,
        ...args,
      );
      assert.match(container, /^[a-f0-9]{64}$/);
      assert.equal(
        await cli(
          "inspect",
          "--format",
          '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}}{{end}}{{end}}',
          container,
        ),
        "",
        "Unexpected persistent mount",
      );
      return container;
    };
    const db = await create(
      "db",
      "-e",
      "POSTGRES_HOST_AUTH_METHOD=trust",
      image,
      "-c",
      "listen_addresses=",
    );
    // The stopped-server branch still requires a genuine list, inspect, image,
    // Compose labels and Pid=0. No application credentials or migrations.
    const server = await create("server", "--entrypoint", "/bin/true", image);
    await cli("start", "-a", server);
    const imageId = await cli("image", "inspect", "--format", "{{.Id}}", image);
    assert.match(imageId, /^sha256:[a-f0-9]{64}$/);
    await cli("start", db);
    const admin = (sql, target = "postgres") =>
      cli(
        "exec",
        db,
        "psql",
        "-XqAt",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
        "-d",
        target,
        "-c",
        sql,
      );
    async function until(predicate, budget) {
      while (!(await predicate()))
        await delay(100, undefined, { signal: budget.signal });
    }
    // Wait for the final postmaster, not the temporary initdb server.
    await until(
      async () => (await cli("exec", db, "cat", "/proc/1/comm")) === "postgres",
      stage(55000),
    );
    await until(
      async () =>
        (await cli(
          "exec",
          db,
          "sh",
          "-c",
          "pg_isready -U postgres -q && echo ready || echo waiting",
        )) === "ready",
      stage(55000),
    );
    await admin(
      "CREATE ROLE " +
        role +
        " LOGIN NOINHERIT; CREATE ROLE other_observer LOGIN NOINHERIT",
    );
    await admin("CREATE DATABASE " + database);
    await admin("COMMENT ON DATABASE " + database + " IS '" + marker + "'");
    await admin(
      "CREATE TABLE probe(n int); GRANT INSERT ON probe TO " +
        role +
        ", other_observer; GRANT SELECT (n) ON probe TO " +
        role,
      database,
    );
    const handle = {
      runId: id,
      generation,
      epoch: 1,
      database,
      server,
      db,
      engineId: engine.id,
      image: imageId,
      role,
    };
    const owner = {
      handle,
      database,
      generation,
      epoch: 1,
      marker,
      stopped: true,
      sql: new Set(),
      execs: new Map(),
    };
    const origin = "https://example.test";
    const states = [];
    const { scenarioSql, sqlCommand, assertNoClients, drainScenarioSql } =
      await declarations(
        "./e2e.mjs",
        [
          "scenarioSql",
          "drainScenarioSql",
          "sqlCommand",
          "assertNoClients",
          "knownDatabase",
          "cloneName",
          "standDatabase",
          "template",
          "observerRole",
        ],
        {
          id,
          engine,
          dbContainer: db,
          origin,
          sqlEngine,
          ControlConflict,
          ownership: { set: (name, state) => states.push([name, state]) },
          boundedSql: (_budget, target, sql) => admin(sql, target),
        },
        "({scenarioSql,sqlCommand,assertNoClients,drainScenarioSql})",
      );
    const query = (statement, budget = stage(55000)) =>
      scenarioSql(owner, { handle: { ...handle }, statement }, budget);
    const pids = await Promise.all([
      query("SELECT pg_backend_pid()"),
      query("SELECT pg_backend_pid()"),
    ]);
    for (const pid of pids) assert.match(pid, /^\d+$/);
    assert.notEqual(...pids);
    assert.equal(
      await query("SELECT current_database(),session_user,current_user"),
      [database, role, role].join("|"),
    );
    assert.equal(
      diagnostic.sqlEngine.filter(
        (e) => e.phase === "start" && e.state === "passed",
      ).length,
      3,
    );
    for (const wrongRole of [false, true]) {
      const budget = stage(55000);
      await assert.rejects(
        sqlEngine.execute(owner, budget, origin, () => {
          const command = sqlCommand(
            budget,
            database,
            "INSERT INTO probe VALUES (1)",
            wrongRole ? marker : marker + "x",
            role,
          );
          // Connect successfully as a different login while retaining the expected guard.
          if (wrongRole)
            command.argv[command.argv.indexOf("-U") + 1] = "other_observer";
          return command;
        }),
        /Scenario SQL failed/,
      );
      assert.equal(owner.execs.size, 0);
      assert.equal(await admin("SELECT count(*) FROM probe", database), "0");
    }
    assert.equal(await query("INSERT INTO probe VALUES (1) RETURNING n"), "1");
    const abort = new AbortController();
    const budget = stage(30000);
    const pending = query("SELECT pg_sleep(60)", {
      ...budget,
      signal: AbortSignal.any([abort.signal, budget.signal]),
    });
    // Observe early failure immediately while the independent probe is running.
    const outcome = pending.then(
      () => null,
      (error) => error,
    );
    const activity =
      "SELECT count(*) FROM pg_stat_activity WHERE datname='" +
      database +
      "' AND usename='" +
      role +
      "' AND wait_event='PgSleep'";
    try {
      await until(async () => {
        const active = await admin(activity);
        assert.equal(owner.sql.size, 1, "SQL ended before cancellation");
        return active === "1";
      }, budget);
    } finally {
      abort.abort();
      await outcome;
    }
    assert.match((await outcome)?.message ?? "", /start cancelled/);
    assert.equal(owner.sql.size, 0);
    assert.equal(owner.execs.size, 1);
    const cleanup = stage(55000);
    // A closed channel alone says nothing about the remote psql. Observe
    // clients independently and leave uncertain clones to outer teardown.
    await sqlEngine.reconcile(owner, cleanup);
    await until(
      async () =>
        (await admin(
          "SELECT count(*) FROM pg_stat_activity WHERE datname='" +
            database +
            "'",
        )) === "0",
      cleanup,
    );
    await assertNoClients(cleanup, database);
    try {
      await drainScenarioSql(owner, cleanup);
    } catch (error) {
      assert.match(error.message, /Scenario SQL cleanup incomplete/);
      assert.deepEqual(states, [[database, "incomplete"]]);
      assert.equal(owner.sqlIncomplete, true);
      assert.equal(owner.execs.size, 1);
      assert.ok(owner.sqlUnconfirmed);
      assert.throws(() => query("SELECT 1"), ControlConflict);
      t.diagnostic(
        "Exec unresolved, retaining database for isolated container removal",
      );
      return;
    }
    assert.equal(owner.execs.size, 0);
    assert.equal(owner.sqlUnconfirmed, undefined);
    assert.equal(
      await admin(
        "SELECT shobj_description(oid,'pg_database') FROM pg_database WHERE datname='" +
          database +
          "'",
      ),
      marker,
    );
    await assertNoClients(cleanup, database);
    await admin("DROP DATABASE " + database);
    assert.equal(
      await admin(
        "SELECT count(*) FROM pg_database WHERE datname='" + database + "'",
      ),
      "0",
    );
  },
);
