// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, mkdtemp, appendFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import {
  assertEngine,
  assertComposeContract,
  publishedHttpsPort,
} from "./e2e-platform.mjs";
import { capture, execute, stage } from "./e2e-process.mjs";
import { trustedHealth, ledgerQuery } from "./e2e-postgres.mjs";
import { inspectProject, removalConfirmed } from "./e2e-ownership.mjs";
import {
  pilotOwner,
  tabs,
  clear,
  readResults,
  registerUp,
  checkInventory,
  owned,
  committed,
} from "../pilot/checks.mjs";

const root = resolve(import.meta.dirname, "../.."),
  cwd = join(root, "backend"),
  pilot = join(root, "frontend/pilot");
export async function runJobs(expected, inputs, parent, browser) {
  const runBudget = stage(180000, parent);
  const seed = await readFile(join(pilot, "seed.sql"), "utf8");
  const query = await readFile(join(pilot, "effect.sql"), "utf8");
  const context = { ...inputs, seed, query, runBudget };
  if (expected.length === 1)
    await install(context, (target) => play({ [expected[0]]: target }));
  else
    await install(context, (first) =>
      install(context, (second) => {
        assert.notEqual(first.origin, second.origin);
        return play({ [tabs]: first, [clear]: second });
      }),
    );
  runBudget.signal.throwIfAborted();

  async function play(targets) {
    const dir = await mkdtemp(join(tmpdir(), "holotes-results-"));
    try {
      const bindings = {};
      for (const [name, { origin, password }] of Object.entries(targets))
        bindings[name] = { origin, password };
      await browser(false, "functional", expected, stage(60000, runBudget), {
        PILOT_DIR: dir,
        PILOT_TARGETS: JSON.stringify(bindings),
        ...(expected[0] === clear ? { PILOT_REVERSE: "1" } : {}),
      });
      const jobs = await readResults(dir, expected);
      if (targets[tabs])
        await targets[tabs].verify(jobs[tabs], jobs[clear], false);
      if (targets[clear])
        await targets[clear].verify(jobs[clear], jobs[tabs], true);
    } finally {
      await rm(dir, { recursive: true });
    }
  }
}

// Each installation stays alive through the shared run. Nested finally blocks
// also close the first one if preparing the second one fails.
async function install(context, use) {
  const { engine, runtime, web, rows, seed, query, runBudget, cli } = context;
  const env = { ...context.host, DOCKER_HOST: engine.endpoint };
  const local = { cwd, env };
  let budget = stage(57000, runBudget);
  let phase = "prepare";
  const project = "pilot-" + randomUUID(),
    token = randomUUID(),
    password = "Aa1!" + randomUUID();
  const dir = await mkdtemp(join(tmpdir(), "holotes-pilot-"));
  const owner = pilotOwner((e) =>
    appendFile(join(dir, "ownership.jsonl"), JSON.stringify(e) + "\n"),
  );
  const labels = { "holotes.pilot": token };
  const marked = (names) =>
    Object.fromEntries(names.map((name) => [name, { labels }]));
  const override = join(dir, "labels.json");
  await writeFile(
    override,
    JSON.stringify({
      services: marked(["db", "web", "migrate", "server"]),
      networks: marked(["database", "web"]),
      volumes: marked(["pgdata", "web_tls"]),
    }),
  );
  Object.assign(env, {
    COMPOSE_DISABLE_ENV_FILE: "1",
    HOLOTES_E2E_RUNTIME_ID: runtime,
    HOLOTES_E2E_WEB_ID: web,
    HOLOTES_E2E_DATABASE: "holotes_dev",
    HOLOTES_DB_ADMIN_PASSWORD: randomUUID(),
    HOLOTES_DB_RUNTIME_PASSWORD: randomUUID(),
    HOLOTES_DB_MIGRATOR_PASSWORD: randomUUID(),
  });
  const compose = [
    "compose",
    "-p",
    project,
    ...[
      "compose.yaml",
      "infra/compose.e2e.yaml",
      "infra/compose.test-port.yaml",
      override,
    ].flatMap((f) => ["-f", f]),
  ];
  const docker = (args, label = phase, extra = {}) =>
    capture(cli, args, { ...local, ...extra }, label, budget, 60000);
  const filter = "label=com.docker.compose.project=" + project;
  const inventory = () => inspectProject(docker, filter, owner);
  const engineCheck = () => assertEngine(cli, engine, local, budget);
  const inspect = async (type, id) => {
    const [obj] = JSON.parse(await docker([type, "inspect", id]));
    owned(obj.Config?.Labels ?? obj.Labels, project, token);
    assert.equal(obj.Id ?? obj.Name, id);
    return obj;
  };
  const ids = {};
  async function service(name) {
    const id = await docker([...compose, "ps", "-aq", "--no-trunc", name]);
    assert.match(id, /^[a-f0-9]{64}$/);
    const obj = await inspect("container", id);
    assert.equal(obj.Config.Labels["com.docker.compose.service"], name);
    assert.equal(obj.Image, expected[name]);
    if (ids[name]) assert.equal(id, ids[name]);
    else {
      ids[name] = id;
      owner.set(id, "created", { type: "container", service: name });
      await owner.flush();
    }
    return obj;
  }
  const model = await docker([...compose, "config", "--format", "json"]);
  const { databaseImage } = assertComposeContract(model, env, { runtime, web });
  const expected = {
    web,
    server: runtime,
    migrate: runtime,
    db: await docker(["image", "inspect", "-f", "{{.Id}}", databaseImage]),
  };
  const config = JSON.parse(model);
  assert(removalConfirmed(await inventory(), owner, project));
  // Compose may adopt an existing named volume without project labels.
  for (const kind of ["volume", "network"]) {
    const names = (await docker([kind, "ls", "--format", "{{.Name}}"])).split(
      "\n",
    );
    for (const item of Object.values(config[kind + "s"])) {
      assert(!item.external && item.name.startsWith(project + "_"));
      assert(!names.includes(item.name));
    }
  }
  owner.set(project, "intent", { engine: engine.id, token, expected });
  await owner.flush();
  console.log(project, dir, expected);
  const start = [
    ...compose,
    "up",
    "--no-build",
    "--pull",
    "never",
    "--no-deps",
    "-d",
  ];
  const up = async (...names) => {
    await engineCheck();
    await owner.mutate("up", project, () => docker([...start, ...names]));
    const observe = async () => {
      for (const name of names) await service(name);
    };
    if (names.includes("db"))
      await registerUp(observe, registerStorage, engineCheck);
    else await observe();
  };
  const sql = (input, user = "holotes_bootstrap", vars = {}) =>
    docker(
      [
        "exec",
        "-i",
        ids.db,
        "psql",
        "-XqAt",
        "-vON_ERROR_STOP=1",
        "-vmarker=" + token,
        ...Object.entries(vars).map(([k, v]) => "-v" + k + "=" + v),
        "holotes_dev",
        user,
      ],
      phase,
      { input: input + "\n" },
    );
  const port = async () => {
    const { Ports } = (await service("web")).NetworkSettings;
    return publishedHttpsPort(
      project + " web " + JSON.stringify(Ports),
      project,
    );
  };
  async function registerStorage() {
    const initial = await inventory();
    for (const type of ["network", "volume"]) {
      const resources = initial[type + "s"].resources;
      const names = new Set(
        Object.values(config[type + "s"]).map((item) => item.name),
      );
      assert.equal(names.size, 2);
      for (const id of resources) {
        const obj = await inspect(type, id);
        const created = obj.CreatedAt ?? obj.Created;
        assert(created && names.delete(obj.Name));
        owner.set(id, "created", { type, created });
        await owner.flush();
      }
      assert.equal(names.size, 0);
    }
  }
  try {
    phase = "database";
    await up("db", "web");
    while ((await service("db")).State.Health.Status !== "healthy")
      await delay(500);
    assert.equal(
      await sql("SELECT to_regclass('holotes._sqlx_migrations') IS NULL"),
      "t",
    );
    await up("migrate");
    assert.equal(await docker(["wait", ids.migrate]), "0");
    assert.equal(await sql(ledgerQuery), rows.join("\n"));
    assert.equal(
      await sql(
        "SELECT schema_version FROM holotes.system_metadata WHERE singleton",
      ),
      String(rows.length),
    );
    // Migration 0004: 28 ordered id|report_kind|builtin_code rows, LF, no trailing LF.
    const categories = await sql(seed);
    assert.equal(
      createHash("sha256").update(categories).digest("hex"),
      "a211c364973def15360c82623c6d25d81bc9d24f0c405bc787db1bab594af52f",
    );
    phase = "initialize";
    env.HOLOTES_HOST_PORT = String(await port());
    const origin = "https://localhost:" + env.HOLOTES_HOST_PORT;
    let output = "",
      sent = 0;
    const prompts = ["Пароль:", "Повторите пароль:"];
    await engineCheck();
    const init = [
      ...compose,
      ..."run --rm --no-deps -T --entrypoint script migrate -q -e -E never -c".split(
        " ",
      ),
      "holotes-server initialize 'Pilot' e2e-admin",
      "/dev/null",
    ];
    await owner.mutate("initialize", project, async () => {
      await capture(
        cli,
        init,
        {
          ...local,
          onOutput(stream, chunk, stdin) {
            if (stream !== "stdout") return;
            output += chunk.toString("latin1");
            if (
              sent < 2 &&
              output.includes(Buffer.from(prompts[sent]).toString("latin1"))
            ) {
              stdin.write(password + "\n");
              if (++sent === 2) stdin.end();
            }
          },
        },
        phase,
        budget,
        30000,
      );
      assert(sent === 2 && !output.includes(password));
    });
    phase = "readiness";
    await up("server");
    const ca = await docker([
      "exec",
      ids.web,
      "cat",
      "/data/caddy/pki/authorities/local/root.crt",
    ]);
    const server = await service("server");
    for (const binding of [
      "HOLOTES_WEB_ORIGIN=" + origin,
      "HOLOTES_DB_NAME=holotes_dev",
      "HOLOTES_DB_HOST=db",
    ])
      assert(server.Config.Env.includes(binding));
    const address =
      server.NetworkSettings.Networks[project + "_database"].IPAddress;
    for (let i = 0; ; i++) {
      assert(i < 60);
      budget.signal.throwIfAborted();
      await delay(250);
      let response;
      try {
        response = await trustedHealth(
          origin + "/health/ready",
          ca,
          budget.signal,
        );
      } catch (e) {
        if (["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"].includes(e.code))
          continue;
        throw e;
      }
      const { requestId, status, body } = response;
      assert.match(requestId, /^[a-f0-9]{32}$/);
      const logs = await execute(
        cli,
        ["logs", "--tail", "200", ids.server],
        local,
        budget,
        phase,
      );
      assert(
        logs.outcome === "passed" &&
          (logs.stdout + "\n" + logs.stderr).split("\n").some((line) => {
            try {
              const x = JSON.parse(line);
              return (
                x.fields.message === "http response" &&
                x.fields.status === status &&
                (x.span?.request_id === requestId ||
                  x.spans?.some((s) => s.request_id === requestId))
              );
            } catch {
              return false;
            }
          }),
      );
      if (status === 503 && body === '{"code":"database_unavailable"}')
        continue;
      assert.equal(status, 200);
      assert.deepEqual(JSON.parse(body), { status: "ready" });
      break;
    }
    await service("db");
    assert.equal(
      (await service("server")).NetworkSettings.Networks[project + "_database"]
        .IPAddress,
      address,
    );
    assert.equal(String(await port()), env.HOLOTES_HOST_PORT);
    assert.equal(
      await sql(
        "SELECT EXISTS(SELECT FROM pg_stat_activity WHERE usename='holotes_runtime' AND datname=current_database() AND client_addr=:'peer'::inet)",
        undefined,
        { peer: address },
      ),
      "t",
    );
    budget.signal.throwIfAborted();
    budget = runBudget;
    async function verify(job, other, isClear) {
      await engineCheck();
      await service("db");
      const vars = {
        actor: job.actor,
        session: job.session,
        current_session: isClear ? job.currentSession : job.session,
        other_current: other?.currentSession ?? "",
        id: job.id,
        key: job.key,
        other_actor: other?.actor ?? "",
        other_session: other?.session ?? "",
        kind: isClear ? "clear_bank" : "apply_classification_rules",
        action: isClear ? "bank_cleared" : "rules_applied",
        revision: job.revision ?? "",
        request: job.requestId ?? "",
      };
      while (!committed(await sql(query, "pilot_reader", vars)))
        await delay(200);
    }
    await use({ origin, password, verify });
  } finally {
    try {
      context.cleanupBudget ??= stage(110000);
      budget = stage(60000, context.cleanupBudget);
      await engineCheck();
      const all = await inventory();
      await owner.flush();
      checkInventory(owner, all);
      const verify = async (id) => {
        const { type, created } = owner.resources.get(id);
        const obj = await inspect(type, id);
        if (type !== "container")
          assert.equal(obj.CreatedAt ?? obj.Created, created);
        if (type === "network")
          for (const peer of Object.keys(obj.Containers ?? {}))
            assert(all.containers.resources.includes(peer));
        if (type === "volume") {
          const users = await docker([
            "ps",
            "-aq",
            "--no-trunc",
            "--filter",
            "volume=" + id,
          ]);
          for (const peer of users.split(/\s+/).filter(Boolean))
            assert(all.containers.resources.includes(peer));
        }
        return type;
      };
      const resources = Object.values(all).flatMap((group) => group.resources);
      for (const id of resources) await verify(id);
      if (ids.server) {
        await capture(
          cli,
          ["stop", "-t", "25", ids.server],
          local,
          "stop",
          budget,
          35000,
        );
        const { State } = await inspect("container", ids.server);
        assert(
          State.Status === "exited" && State.ExitCode === 0 && State.Pid === 0,
        );
      }
      for (const id of resources) {
        await engineCheck();
        const kind = await verify(id);
        await docker(
          kind === "container" ? ["rm", "-f", id] : [kind, "rm", id],
        );
      }
      assert(removalConfirmed(await inventory(), owner, project));
      await owner.flush();
      await rm(dir, { recursive: true });
      console.log(project, "cleanup passed");
    } catch {
      console.error(
        "cleanup unconfirmed, check journal manually",
        project,
        dir,
      );
      context.cleanupErrors.push(
        new Error("Job installation cleanup unconfirmed"),
      );
    }
  }
}
