// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Test-only orchestration for the v9 SQLx -> current image fallback.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { inspectUpgradeState } from "./c2-upgrade-observer.mjs";
const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const postgresImage =
  "sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241";
const dockerPattern =
  /^npipe:\/\/\/\/\.\/pipe\/(dockerDesktopLinuxEngine|docker_engine)$/;

export async function runV9Upgrade(config) {
  if (
    !/^sha256:[a-f0-9]{64}$/.test(config.runtime ?? "") ||
    !/^[a-zA-Z0-9:-]+$/.test(config.engine ?? "") ||
    !dockerPattern.test(config.endpoint ?? "")
  )
    throw new Error("Invalid pinned image or local Engine");
  const project = `holotes-e2e-${randomBytes(6).toString("hex")}`;
  const network = `${project}_database`;
  const names = {
    db: `${project}-db`,
    old: `${project}-old`,
    migrator: `${project}-migrate`,
    server: `${project}-server`,
  };
  const owned = new Map();
  const attempted = new Set();
  const output = resolve(root, "backend/.test-data", `p16-${project}`);
  await mkdir(output, { recursive: false });
  await writeFile(
    join(output, "intent.json"),
    JSON.stringify(
      {
        project,
        network,
        names,
        engine: config.engine,
        runtime: config.runtime,
      },
      null,
      2,
    ),
  );
  const env = {
    ...process.env,
    POSTGRES_USER: "holotes_bootstrap",
    POSTGRES_DB: "holotes_dev",
    POSTGRES_PASSWORD: randomBytes(24).toString("hex"),
    HOLOTES_DB_MIGRATOR_PASSWORD: randomBytes(24).toString("hex"),
    HOLOTES_DB_RUNTIME_PASSWORD: randomBytes(24).toString("hex"),
  };
  const started = Math.floor(Date.now() / 1000) - 1;
  const startClock = performance.now();
  const phases = [];
  const mark = (phase) =>
    phases.push({
      phase,
      at: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - startClock),
    });
  const docker = async (...args) =>
    (
      await exec(config.docker, ["--host", config.endpoint, ...args], {
        env,
        timeout: 60000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      })
    ).stdout.trim();
  const engine = async () => {
    if ((await docker("info", "--format", "{{.ID}}")) !== config.engine)
      throw new Error("Engine changed");
  };
  const assertContainer = async (id, service, image) => {
    const value = await docker(
      "inspect",
      "--format",
      '{{.Id}} {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}',
      id,
    );
    if (value !== `${id} ${image} ${project} ${service}`)
      throw new Error(`Unconfirmed ${service} identity`);
  };
  const sql = async (db, query) =>
    docker(
      "exec",
      "-e",
      "PGOPTIONS=-c statement_timeout=5000",
      owned.get("db"),
      "psql",
      "-XqAt",
      "-h",
      "/var/run/postgresql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "holotes_bootstrap",
      "-d",
      db,
      "-c",
      query,
    );
  const observer = (previous) =>
    inspectUpgradeState(
      {
        docker: config.docker,
        endpoint: config.endpoint,
        engineId: config.engine,
        project,
        dbContainer: owned.get("db"),
        database: "holotes_dev",
      },
      previous,
    );
  let primary;
  const cleanupErrors = [];
  let networkId;
  let networkAttempted = false;
  let ownedVolumes = [];
  try {
    await engine();
    for (const id of [
      postgresImage,
      config.runtime,
      ...(config.old ? [config.old] : []),
    ])
      if ((await docker("image", "inspect", "--format", "{{.Id}}", id)) !== id)
        throw new Error("Pinned image missing");
    networkAttempted = true;
    networkId = await docker(
      "network",
      "create",
      "--label",
      `com.docker.compose.project=${project}`,
      network,
    );
    if (!/^[a-f0-9]{64}$/.test(networkId))
      throw new Error("Invalid network ID");
    const networkIdentity = await docker(
      "network",
      "inspect",
      "--format",
      '{{.Id}} {{index .Labels "com.docker.compose.project"}}',
      networkId,
    );
    if (networkIdentity !== `${networkId} ${project}`)
      throw new Error("Network ownership unconfirmed");
    await engine();
    attempted.add("db");
    const db = await docker(
      "create",
      "--name",
      names.db,
      "--label",
      `com.docker.compose.project=${project}`,
      "--label",
      "com.docker.compose.service=db",
      "--network",
      networkId,
      "--network-alias",
      "db",
      "-p",
      "127.0.0.1::5432",
      "-e",
      "POSTGRES_USER",
      "-e",
      "POSTGRES_DB",
      "-e",
      "POSTGRES_PASSWORD",
      "-e",
      "HOLOTES_DB_MIGRATOR_PASSWORD",
      "-e",
      "HOLOTES_DB_RUNTIME_PASSWORD",
      postgresImage,
    );
    owned.set("db", db);
    await assertContainer(db, "db", postgresImage);
    const mounts = JSON.parse(
      await docker("inspect", "--format", "{{json .Mounts}}", db),
    );
    ownedVolumes = mounts
      .filter((mount) => mount.Type === "volume")
      .map((mount) => mount.Name);
    if (ownedVolumes.some((name) => !/^[a-f0-9]{64}$/.test(name)))
      throw new Error("Unexpected database volume identity");
    await writeFile(join(output, "volumes.json"), JSON.stringify(ownedVolumes));
    await engine();
    await docker("start", db);
    const deadline = Date.now() + 60000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        await docker(
          "exec",
          db,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "holotes_bootstrap",
          "-d",
          "holotes_dev",
        );
        ready = true;
        break;
      } catch {
        await delay(500);
      }
    }
    if (!ready) throw new Error("PostgreSQL TCP readiness timed out");
    await docker(
      "cp",
      join(root, "backend/infra/bootstrap.sql"),
      `${db}:/tmp/bootstrap.sql`,
    );
    await docker(
      "exec",
      db,
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "holotes_bootstrap",
      "-d",
      "holotes_dev",
      "-f",
      "/tmp/bootstrap.sql",
    );
    const port = (await docker("port", db, "5432/tcp")).match(
      /^127\.0\.0\.1:(\d{1,5})$/,
    )?.[1];
    if (!port) throw new Error("Invalid loopback DB binding");
    const seedEnv = {
      ...env,
      HOLOTES_TEST_DB_PORT: port,
      HOLOTES_C2_PREPARE_V9: "1",
    };
    for (const key of Object.keys(seedEnv))
      if (/^PG/i.test(key)) delete seedEnv[key];
    const seed = await exec(
      "cargo",
      [
        "test",
        "--offline",
        "--locked",
        "-p",
        "holotes-server",
        "--test",
        "postgres",
        "c2_p16_prepare_v9",
        "--",
        "--exact",
        "--ignored",
      ],
      {
        cwd: join(root, "backend"),
        env: seedEnv,
        timeout: 300000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
    );
    await writeFile(join(output, "sqlx-v9.log"), seed.stdout + seed.stderr);
    await docker(
      "cp",
      join(root, "frontend/scripts/c2-upgrade-v9-fixture.sql"),
      `${db}:/tmp/fixture.sql`,
    );
    await docker(
      "exec",
      db,
      "psql",
      "-X",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "holotes_bootstrap",
      "-d",
      "holotes_dev",
      "-f",
      "/tmp/fixture.sql",
    );
    const before = await observer(true);
    mark("v9-observed");
    await writeFile(
      join(output, "snapshot-v9.json"),
      JSON.stringify(before, null, 2),
    );
    if (before.marker !== "9" || before.clients !== "0")
      throw new Error("v9 marker or DB quiescence mismatch");
    const manifest = JSON.parse(
      await readFile(
        join(root, "frontend/scripts/c2-migration-manifest.json"),
        "utf8",
      ),
    );
    const expected = manifest.map(
      (item) =>
        `${BigInt(item.path.split("/").at(-1).split("_")[0])}|${item.checksum}|true`,
    );
    if (before.ledger !== expected.slice(0, 9).join("\n"))
      throw new Error("v9 ledger differs from independent manifest");
    let old;
    if (config.old) {
      if (
        !/^sha256:[a-f0-9]{64}$/.test(config.old) ||
        config.old === config.runtime
      )
        throw new Error("Invalid OLD image identity");
      // An expired synthetic queued job exercises the OLD worker's deadline
      // sweep without modifying the preserved business fixture.
      const probeId = "10000000-0000-4000-8000-000000000099";
      await sql(
        "holotes_dev",
        `INSERT INTO holotes.background_jobs(id,kind,actor_id,session_id,security_version,idempotency_key,request_hash,parameter_version,parameters,status,deadline_at) SELECT '${probeId}',kind,actor_id,session_id,security_version,'10000000-0000-4000-8000-000000000098',request_hash,parameter_version,parameters,'queued','2000-01-01' FROM holotes.background_jobs WHERE id='10000000-0000-4000-8000-000000000006'`,
      );
      const probeBefore = await sql(
        "holotes_dev",
        `SELECT status FROM holotes.background_jobs WHERE id='${probeId}'`,
      );
      if (probeBefore !== "queued")
        throw new Error("OLD worker probe not queued");
      attempted.add("old");
      old = await docker(
        "create",
        "--name",
        names.old,
        "--label",
        `com.docker.compose.project=${project}`,
        "--label",
        "com.docker.compose.service=old",
        "--network",
        networkId,
        "-e",
        "HOLOTES_DB_RUNTIME_PASSWORD",
        "-e",
        "HOLOTES_DB_HOST=db",
        "-e",
        "HOLOTES_DB_NAME=holotes_dev",
        "-e",
        "HOLOTES_DB_TLS=disable",
        "-e",
        "HOLOTES_PUBLIC_BIND=0.0.0.0:8080",
        "-e",
        "HOLOTES_WEB_ORIGIN=https://localhost:18080",
        config.old,
        "serve",
      );
      owned.set("old", old);
      await assertContainer(old, "old", config.old);
      await engine();
      await docker("start", old);
      const deadline = Date.now() + 60000;
      let ready = false;
      while (Date.now() < deadline) {
        try {
          const body = await docker(
            "exec",
            old,
            "curl",
            "--fail",
            "--silent",
            "--max-time",
            "2",
            "http://127.0.0.1:8080/health/ready",
          );
          if (body.includes("ready")) {
            ready = true;
            break;
          }
        } catch {}
        await delay(500);
      }
      if (!ready) throw new Error("OLD runtime readiness failed");
      let probeAfter = "";
      const workerDeadline = Date.now() + 30000;
      while (Date.now() < workerDeadline) {
        probeAfter = await sql(
          "holotes_dev",
          `SELECT status || '|' || coalesce(error_code,'') FROM holotes.background_jobs WHERE id='${probeId}'`,
        );
        if (probeAfter === "failed|deadline") break;
        await delay(500);
      }
      if (probeAfter !== "failed|deadline")
        throw new Error("OLD worker deadline sweep not observed");
      await writeFile(
        join(output, "old-worker-probe.json"),
        JSON.stringify(
          { id: probeId, before: probeBefore, after: probeAfter },
          null,
          2,
        ),
      );
      await sql(
        "holotes_dev",
        `DELETE FROM holotes.background_jobs WHERE id='${probeId}' AND status='failed' AND error_code='deadline'`,
      );
      if (
        (await sql(
          "holotes_dev",
          `SELECT count(*) FROM holotes.background_jobs WHERE id='${probeId}'`,
        )) !== "0"
      )
        throw new Error("OLD worker probe cleanup failed");
      const state = await docker(
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.Pid}}",
        old,
      );
      if (!/^running [1-9][0-9]*$/.test(state))
        throw new Error("OLD process identity unconfirmed");
      const ip = await docker(
        "inspect",
        "--format",
        `{{with index .NetworkSettings.Networks "${network}"}}{{.IPAddress}}{{end}}`,
        old,
      );
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip))
        throw new Error("OLD runtime IP invalid");
      const peer = await sql(
        "postgres",
        `SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname='holotes_dev' AND usename='holotes_runtime' AND client_addr='${ip}'::inet)`,
      );
      if (peer !== "t") throw new Error("OLD database peer mismatch");
      const running = await observer(true);
      await writeFile(
        join(output, "snapshot-old-running.json"),
        JSON.stringify({ state, ip, peer, observation: running }, null, 2),
      );
      if (
        running.business !== before.business ||
        running.ledger !== before.ledger ||
        running.marker !== "9"
      )
        throw new Error("OLD runtime changed business state or ledger");
      mark("old-running-observed");
      await docker("stop", old);
      const stopped = await docker(
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.Pid}}",
        old,
      );
      if (stopped !== "exited 0")
        throw new Error("OLD runtime stop unconfirmed");
      const quiescent = await observer(true);
      await writeFile(
        join(output, "snapshot-pre-ddl.json"),
        JSON.stringify({ stopped, observation: quiescent }, null, 2),
      );
      if (
        quiescent.clients !== "0" ||
        quiescent.business !== before.business ||
        quiescent.ledger !== before.ledger ||
        quiescent.marker !== "9"
      )
        throw new Error("OLD runtime stop or pre-DDL state mismatch");
      mark("old-stopped-observed");
    }
    await engine();
    attempted.add("migrator");
    const migrator = await docker(
      "create",
      "--name",
      names.migrator,
      "--label",
      `com.docker.compose.project=${project}`,
      "--label",
      "com.docker.compose.service=migrate",
      "--network",
      networkId,
      "-e",
      "HOLOTES_DB_MIGRATOR_PASSWORD",
      "-e",
      "HOLOTES_DB_HOST=db",
      "-e",
      "HOLOTES_DB_NAME=holotes_dev",
      "-e",
      "HOLOTES_DB_TLS=disable",
      config.runtime,
      "migrate",
    );
    owned.set("migrator", migrator);
    await assertContainer(migrator, "migrate", config.runtime);
    const plan = await docker(
      "inspect",
      "--format",
      '{{.State.Status}} {{json .Config.Cmd}}{{range .Config.Env}}{{if or (eq . "HOLOTES_DB_NAME=holotes_dev") (eq . "HOLOTES_DB_HOST=db")}} {{.}}{{end}}{{end}}',
      migrator,
    );
    if (
      plan !==
      'created ["migrate"] HOLOTES_DB_HOST=db HOLOTES_DB_NAME=holotes_dev'
    )
      throw new Error("Unexpected migrator plan");
    await engine();
    await docker("start", migrator);
    const migratorExit = await docker("wait", migrator);
    if (
      migratorExit !== "0" ||
      (await docker(
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.ExitCode}} {{.State.Pid}}",
        migrator,
      )) !== "exited 0 0"
    )
      throw new Error("Migrator failed or exit not confirmed");
    const afterMigration = await observer(false);
    mark("migration-observed");
    await writeFile(
      join(output, "snapshot-post-migration.json"),
      JSON.stringify(afterMigration, null, 2),
    );
    if (
      afterMigration.marker !== expected.at(-1).split("|")[0] ||
      afterMigration.ledger !== expected.join("\n") ||
      afterMigration.business !== before.business ||
      afterMigration.clients !== "0"
    )
      throw new Error("Post-migration oracle/ledger/quiescence mismatch");
    await engine();
    attempted.add("server");
    const server = await docker(
      "create",
      "--name",
      names.server,
      "--label",
      `com.docker.compose.project=${project}`,
      "--label",
      "com.docker.compose.service=server",
      "--network",
      networkId,
      "-e",
      "HOLOTES_DB_RUNTIME_PASSWORD",
      "-e",
      "HOLOTES_DB_HOST=db",
      "-e",
      "HOLOTES_DB_NAME=holotes_dev",
      "-e",
      "HOLOTES_DB_TLS=disable",
      "-e",
      "HOLOTES_PUBLIC_BIND=0.0.0.0:8080",
      "-e",
      "HOLOTES_WEB_ORIGIN=https://localhost:18080",
      config.runtime,
      "serve",
    );
    owned.set("server", server);
    await assertContainer(server, "server", config.runtime);
    await engine();
    await docker("start", server);
    const end = Date.now() + 60000;
    let healthy = false;
    while (Date.now() < end) {
      try {
        const body = await docker(
          "exec",
          server,
          "curl",
          "--fail",
          "--silent",
          "--max-time",
          "2",
          "http://127.0.0.1:8080/health/ready",
        );
        if (body.includes("ready")) {
          healthy = true;
          break;
        }
      } catch {}
      await delay(500);
    }
    if (!healthy) throw new Error("NEW runtime readiness failed");
    mark("new-runtime-ready");
    const ip = await docker(
      "inspect",
      "--format",
      `{{with index .NetworkSettings.Networks "${network}"}}{{.IPAddress}}{{end}}`,
      server,
    );
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip))
      throw new Error("Unexpected runtime IP");
    const runtimePeer = await sql(
      "postgres",
      `SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname='holotes_dev' AND usename='holotes_runtime' AND client_addr='${ip}'::inet)`,
    );
    if (runtimePeer !== "t")
      throw new Error("Runtime PostgreSQL peer mismatch");
    const afterRuntime = await observer(false);
    await writeFile(
      join(output, "snapshot-post-runtime.json"),
      JSON.stringify(afterRuntime, null, 2),
    );
    if (
      afterRuntime.business !== before.business ||
      afterRuntime.ledger !== expected.join("\n") ||
      afterRuntime.marker !== expected.at(-1).split("|")[0]
    )
      throw new Error("Post-runtime oracle or ledger mismatch");
    const raw = await docker(
      "events",
      "--since",
      String(started),
      "--until",
      String(Math.floor(Date.now() / 1000) + 1),
      "--filter",
      `label=com.docker.compose.project=${project}`,
      "--format",
      '{{.TimeNano}}|{{.Actor.ID}}|{{.Action}}|{{index .Actor.Attributes "image"}}|{{index .Actor.Attributes "com.docker.compose.project"}}|{{index .Actor.Attributes "exitCode"}}',
    );
    const events = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [timeNano, id, action, image, eventProject, exitCode] =
          line.split("|");
        return { timeNano, id, action, image, project: eventProject, exitCode };
      })
      .filter((event) => [old, migrator, server].includes(event.id))
      .filter((event) => event.project === project);
    const find = (id, action) =>
      events.find((event) => event.id === id && event.action === action);
    const migrationStart = find(migrator, "start"),
      migrationEnd = find(migrator, "die"),
      serverStart = find(server, "start");
    if (old) {
      const oldStart = find(old, "start"),
        oldEnd = find(old, "die");
      if (
        !oldStart ||
        !oldEnd ||
        !migrationStart ||
        !(
          BigInt(oldStart.timeNano) < BigInt(oldEnd.timeNano) &&
          BigInt(oldEnd.timeNano) < BigInt(migrationStart.timeNano)
        )
      )
        throw new Error("OLD stop before DDL not confirmed by Docker events");
    }
    if (
      !migrationStart ||
      !migrationEnd ||
      !serverStart ||
      migrationEnd.exitCode !== "0" ||
      !(
        BigInt(migrationStart.timeNano) < BigInt(migrationEnd.timeNano) &&
        BigInt(migrationEnd.timeNano) < BigInt(serverStart.timeNano)
      )
    )
      throw new Error("Independent Docker event chronology incomplete");
    await writeFile(
      join(output, "events.json"),
      JSON.stringify(events, null, 2),
    );
    await writeFile(
      join(output, "snapshots.json"),
      JSON.stringify({ before, afterMigration, afterRuntime }, null, 2),
    );
    await writeFile(
      join(output, "result.json"),
      JSON.stringify(
        {
          project,
          engine: config.engine,
          runtime: config.runtime,
          old,
          oldImage: config.old,
          db,
          migrator,
          server,
          sourceSet: config.sourceSet,
          migratorPlan: plan,
          migratorExit,
          runtimeIp: ip,
          runtimePeer,
          phases,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    let message = String(error?.message ?? error);
    for (const secret of [
      env.POSTGRES_PASSWORD,
      env.HOLOTES_DB_RUNTIME_PASSWORD,
      env.HOLOTES_DB_MIGRATOR_PASSWORD,
    ])
      message = message.replaceAll(secret, "[redacted]");
    primary = new Error(message);
    try {
      await writeFile(join(output, "failure.txt"), message);
    } catch (e) {
      cleanupErrors.push(e);
    }
  }
  try {
    await writeFile(
      join(output, "phases.json"),
      JSON.stringify(phases, null, 2),
    );
  } catch (error) {
    cleanupErrors.push(error);
  }
  for (const service of ["server", "migrator", "old", "db"]) {
    if (!attempted.has(service)) continue;
    try {
      await engine();
      let id;
      try {
        id = await docker("inspect", "--format", "{{.Id}}", names[service]);
      } catch (error) {
        if (
          typeof error.stderr === "string" &&
          /No such (object|container)/i.test(error.stderr) &&
          !owned.has(service)
        )
          continue;
        throw error;
      }
      if (
        !/^[a-f0-9]{64}$/.test(id) ||
        (owned.has(service) && owned.get(service) !== id)
      )
        throw new Error("Container identity changed");
      await assertContainer(
        id,
        service === "migrator" ? "migrate" : service,
        service === "db"
          ? postgresImage
          : service === "old"
            ? config.old
            : config.runtime,
      );
      await docker("rm", "-f", "-v", id);
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (networkAttempted) {
    try {
      await engine();
      let found;
      try {
        found = await docker(
          "network",
          "inspect",
          "--format",
          "{{.Id}}",
          network,
        );
      } catch (error) {
        if (
          typeof error.stderr === "string" &&
          /no such network/i.test(error.stderr) &&
          !networkId
        )
          found = undefined;
        else throw error;
      }
      if (
        found &&
        (!/^[a-f0-9]{64}$/.test(found) || (networkId && networkId !== found))
      )
        throw new Error("Network identity changed");
      if (found) {
        const info = await docker(
          "network",
          "inspect",
          "--format",
          '{{.Id}} {{index .Labels "com.docker.compose.project"}}',
          found,
        );
        if (info !== `${found} ${project}`)
          throw new Error("Network ownership unconfirmed");
        await docker("network", "rm", found);
      }
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  try {
    await engine();
    const containers = await docker(
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    );
    const networks = await docker(
      "network",
      "ls",
      "-q",
      "--no-trunc",
      "--filter",
      `label=com.docker.compose.project=${project}`,
    );
    const volumes = (await docker("volume", "ls", "-q"))
      .split(/\r?\n/)
      .filter(Boolean);
    const remainingVolumes = ownedVolumes.filter((name) =>
      volumes.includes(name),
    );
    await writeFile(
      join(output, "cleanup.json"),
      JSON.stringify({ containers, networks, remainingVolumes }, null, 2),
    );
    if (containers || networks || remainingVolumes.length)
      throw new Error("Owned Docker resources remain after cleanup");
  } catch (error) {
    cleanupErrors.push(error);
  }
  if (primary && cleanupErrors.length)
    throw new AggregateError(
      [primary, ...cleanupErrors],
      `P1.6 failed; evidence ${output}`,
    );
  if (primary) throw primary;
  if (cleanupErrors.length)
    throw new AggregateError(
      cleanupErrors,
      `P1.6 cleanup failed; evidence ${output}`,
    );
  return { project, output };
}
