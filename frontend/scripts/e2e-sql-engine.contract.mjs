// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { boundedSql } from "./e2e-postgres.mjs";
import { multiplexed, socketFor } from "./e2e-sql-engine.mjs";
import { stage } from "./e2e-process.mjs";
import { ControlConflict, scenarioSql } from "./e2e-control.mjs";
import {
  ipcEngine,
  fixtureOwner,
  origin,
  execId,
  frame,
  upgrade,
} from "./e2e-sql-ipc.fixture.mjs";

const statement = "SELECT 'private-test-value'";
const limit = 1024 * 1024;
const phases = (f) => f.calls.map((c) => c.phase);
async function setup(t) {
  const f = await ipcEngine(t),
    owner = fixtureOwner();
  const transport = await f.prepare();
  const { db } = owner.handle;
  const connection = {
    id: owner.handle.runId,
    origin,
    engine: f.engine,
    currentDbContainer: () => db,
    sqlEngine: transport,
  };
  const query = (
    sql = statement,
    budget = stage(55000),
    handle = { ...owner.handle },
  ) => scenarioSql(owner, { handle, statement: sql }, budget, connection);
  return Object.assign(f, { query, owner, transport });
}

test("LOAD.4 local endpoint allowlist on both hosts", async () => {
  for (const platform of ["linux", "win32"]) {
    const parse = (endpoint) => socketFor(endpoint, platform);
    const unix = "unix:///run/user/1000/docker.sock";
    const pipe = "npipe:////./pipe/";
    if (platform === "linux")
      assert.equal(parse(unix), "/run/user/1000/docker.sock");
    else
      for (const name of ["docker_engine", "dockerDesktopLinuxEngine"])
        assert.equal(parse(pipe + name), "\\\\.\\pipe\\" + name);
    for (const endpoint of [
      "tcp://localhost:2375",
      "https://example.test",
      "ssh://remote",
      "unix://host/docker.sock",
      "unix:///foo/../docker.sock",
      "unix:///a//docker.sock",
      "unix:///" + "x".repeat(108) + ".sock",
      "npipe:////host/pipe/docker_engine",
      pipe + "other",
      platform === "linux" ? pipe + "docker_engine" : unix,
    ])
      assert.throws(() => parse(endpoint), /Unsupported/);
  }
});

test("LOAD.4 incompatible or malformed version fails without negotiation or retry", async (t) => {
  const f = await ipcEngine(t);
  for (const [MinAPIVersion, ApiVersion] of [
    ["1.48", "1.57"],
    ["1.40", "1.46"],
    ["1.40", "1.47-beta"],
    [undefined, "1.47"],
  ]) {
    f.version = { MinAPIVersion, ApiVersion };
    await assert.rejects(f.prepare(), /version/);
  }
  assert.deepEqual(phases(f), Array(4).fill("version"));
});

test("LOAD.4 direct attached exec protocol, guard, fresh identity and original deadline", async (t) => {
  const f = await setup(t),
    { handle: h } = f.owner;
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const budget = {
    deadline: 10100,
    signal: new AbortController().signal,
    trace: { correlation: "corr" },
  };
  now += 2000; // already spent in the queue
  f.intercept = () => {
    now += 100;
  };
  assert.equal(await f.query(statement, budget), "ok");
  const list =
    "/v1.47/containers/json?all=1&filters=" +
    encodeURIComponent(
      JSON.stringify({
        label: [
          "com.docker.compose.project=test-run",
          "com.docker.compose.service=server",
          "com.docker.compose.config-hash",
        ],
      }),
    );
  const sequence = [
    "GET /v1.47/info",
    "GET " + list,
    "GET /v1.47/containers/" + h.server + "/json",
    "GET /v1.47/info",
    "POST /v1.47/containers/" + h.db + "/exec",
    "POST /v1.47/exec/" + execId + "/start",
    "GET /v1.47/exec/" + execId + "/json",
  ];
  const create = f.calls[5].body,
    guard = create.Cmd[11];
  assert.deepEqual(create, {
    AttachStdout: true,
    AttachStderr: true,
    AttachStdin: false,
    Tty: false,
    Privileged: false,
    Cmd: [
      "psql",
      "-XqAt",
      "-h",
      "/var/run/postgresql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "holotes_e2e_observer",
      "-d",
      h.database,
      "-c",
      guard,
      "-c",
      statement,
    ],
    Env: ["PGOPTIONS=-c statement_timeout=7100"],
  });
  for (const clause of [
    "current_database() <> '" + h.database + "'",
    "session_user <> '" + h.role + "'",
    "current_user <> '" + h.role + "'",
    "shobj_description",
    "IS DISTINCT FROM '" + f.owner.marker + "'",
    "RAISE EXCEPTION",
  ])
    assert.ok(guard.includes(clause), clause);
  assert.deepEqual(f.calls[6].body, { Detach: false, Tty: false });
  assert.match(f.calls[6].headers, /Connection: Upgrade/i);
  assert.match(f.calls[6].headers, /Upgrade: tcp/i);
  assert.deepEqual(f.diagnostic.observedImages, [
    {
      service: "server",
      container: h.server,
      expected: h.image,
      actual: h.image,
    },
  ]);
  assert.deepEqual(
    f.diagnostic.sqlEngine
      .slice(1)
      .map((e) => [e.correlation, e.epoch, e.phase, e.state, e.remainingMs]),
    phases(f)
      .slice(1)
      .map((phase, i) => ["corr", 1, phase, "passed", 7900 - i * 100]),
  );
  f.intercept = undefined;
  await f.query(statement, { ...budget, deadline: now + 400 });
  assert.deepEqual(f.calls[12].body.Env, ["PGOPTIONS=-c statement_timeout=1"]);
  assert.deepEqual(
    f.calls.map((c) => c.method + " " + c.url),
    ["GET /version", ...sequence, ...sequence],
  );
  assert.ok(f.paths.every((path) => path === f.socketFor(f.engine.endpoint)));
  assert.equal(f.owner.execs.size, 0);
  assert.equal(f.owner.sql.size, 0);
  assert.equal(f.clients.size, 0);
  assert.doesNotMatch(
    JSON.stringify(f.diagnostic),
    /private-test-value|PGOPTIONS|HOLOTES_DB/,
  );
});

test("LOAD.4 stale or altered handle, invalid database and fifth SQL never reach transport", async (t) => {
  const f = await setup(t),
    o = f.owner;
  for (const key of [...Object.keys(o.handle), "extra"])
    assert.throws(
      () => f.query(statement, undefined, { ...o.handle, [key]: "stale" }),
      ControlConflict,
    );
  for (const change of [
    { ready: false },
    { marker: "other" },
    { epoch: 2 },
    { generation: "other" },
    { sqlIncomplete: true },
    { sqlUnconfirmed: new Error() },
  ]) {
    const before = { ...o };
    Object.assign(o, change);
    assert.throws(() => f.query(), ControlConflict);
    for (const key of Object.keys(change)) o[key] = before[key];
  }
  for (const change of [
    { db: "f".repeat(64) },
    { engineId: "other" },
    { role: "holotes_bootstrap" },
    { runId: "other" },
  ]) {
    const before = o.handle;
    o.handle = { ...before, ...change };
    assert.throws(() => f.query(), ControlConflict);
    o.handle = before;
  }
  const db = o.database;
  o.handle.database = o.database = "unknown";
  assert.throws(() => f.query(), /Invalid disposable database/);
  o.handle.database = o.database = db;
  assert.deepEqual(phases(f), ["version"]);
  const abort = new AbortController();
  const pending = Array.from({ length: 4 }, () =>
    f.query(statement, { ...stage(55000), signal: abort.signal }),
  );
  assert.equal(o.sql.size, 4);
  assert.throws(() => f.query(), ControlConflict);
  abort.abort();
  const results = await Promise.allSettled(pending);
  assert.ok(results.every((r) => r.status === "rejected"));
  assert.equal(o.sql.size, 0);
  assert.ok(f.calls.every((c) => c.method === "GET"));
});

test("LOAD.4 identity, bindings and SQL validation fail before any POST", async (t) => {
  const f = await setup(t);
  for (const [name, change, error] of [
    ["first engine", (s) => (s.info.ID = "foreign"), /identity changed/],
    [
      "second engine",
      (s) =>
        (s.intercept = (c) => {
          if (c.phase === "server") s.info.ID = "foreign";
        }),
      /identity changed/,
    ],
    ["missing", (s) => (s.list = []), /one bound/],
    [
      "duplicate",
      (s) => s.list.push({ Id: "b".repeat(64), State: "exited" }),
      /one bound/,
    ],
    ["short", (s) => (s.list[0].Id = "a"), /object identity/],
    ["foreign list", (s) => (s.list[0].Id = "b".repeat(64)), /one bound/],
    ["foreign inspect", (s) => (s.server.Id = "b".repeat(64)), /ownership/],
    [
      "image",
      (s) => (s.server.Image = "sha256:" + "a".repeat(64)),
      /ownership/,
    ],
    ...["project", "service", "config-hash"].map((key) => [
      key,
      (s) => (s.server.Config.Labels["com.docker.compose." + key] = " "),
      /ownership/,
    ]),
    [
      "DB IP",
      (s) =>
        (s.server.NetworkSettings.Networks["test-run_database"].IPAddress =
          "invalid"),
      /binding/,
    ],
    [
      "web",
      (s) =>
        (s.server.NetworkSettings.Networks["test-run_web"].NetworkID = "bad"),
      /identity/,
    ],
    ...[0, 1, 2].map((i) => [
      "env " + i,
      (s) => (s.server.Config.Env[i] += "x"),
      /binding/,
    ]),
    [
      "duplicate env",
      (s) => s.server.Config.Env.push(s.server.Config.Env[0]),
      /binding/,
    ],
    ["not running", (s) => (s.server.State.Status = "exited"), /binding/],
    ["not exited", (s) => (s.owner.stopped = true), /unconfirmed/],
    [
      "live pid",
      (s) => {
        s.owner.stopped = true;
        s.server.State.Status = "exited";
      },
      /unconfirmed/,
    ],
  ]) {
    const saved = structuredClone({
      info: f.info,
      list: f.list,
      server: f.server,
    });
    change(f);
    await assert.rejects(f.query(), error, name);
    Object.assign(f, saved, { intercept: undefined });
    f.owner.stopped = false;
  }
  for (const sql of ["", " \n ", "  \\! echo forbidden"])
    await assert.rejects(f.query(sql), /Invalid disposable SQL/);
  assert.ok(f.calls.every((c) => c.method === "GET"));
  f.owner.ready = false;
  f.owner.stopped = true;
  f.list[0].State = "exited";
  f.server.State = { Status: "exited", Pid: 0 };
  assert.equal(await f.query(), "ok");
});

test("LOAD.4 deterministic frame boundaries including partial upgrade head and cumulative stream caps", async () => {
  const bytes = Buffer.concat([
    frame(1, "Пр"),
    frame(2, "private-stderr"),
    frame(1, ""),
    frame(1, "ивет"),
  ]);
  for (let i = 0; i <= bytes.length; i++) {
    const frames = multiplexed();
    frames.push(bytes.subarray(0, i));
    frames.push(bytes.subarray(i));
    assert.equal(frames.finish().toString(), "Привет");
  }
  for (const stream of [1, 2]) {
    const full = multiplexed();
    full.push(frame(stream, Buffer.alloc(limit)));
    assert.equal(full.finish().length, stream === 1 ? limit : 0);
    assert.throws(() => full.push(frame(stream, "", 1)), /frame/);
  }
  const both = multiplexed();
  both.push(frame(2, Buffer.alloc(limit)));
  both.push(frame(1, Buffer.alloc(limit)));
  assert.equal(both.finish().length, limit);
});

test("LOAD.4 real upgrade head, glued frames, stderr and UTF-8 trim", async (t) => {
  const f = await setup(t);
  f.start = Buffer.concat([
    Buffer.from(upgrade),
    frame(1, " \nодин"),
    frame(2, "private-stderr"),
    frame(1, " два\n"),
  ]);
  assert.equal(await f.query(), "один два");
  assert.doesNotMatch(JSON.stringify(f.diagnostic), /private/);
});

for (const [name, change, error, remaining] of [
  [
    "redirect",
    (f) =>
      (f.intercept = (c, s) =>
        c.phase === "info" &&
        s.end("HTTP/1.1 302 Found\r\nLocation: /version\r\n\r\n")),
    /info failed/,
    0,
  ],
  [
    "oversize JSON",
    (f) => (f.info.padding = "x".repeat(limit)),
    /info failed/,
    0,
  ],
  [
    "create status",
    (f) =>
      (f.intercept = (c, s) =>
        c.phase === "create" &&
        s.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")),
    /create failed/,
    0,
  ],
  ["short exec", (f) => (f.create.Id = "short"), /object identity/, 0],
  [
    "missing upgrade",
    (f) => (f.start = "HTTP/1.1 200 OK\r\n\r\n"),
    /start failed/,
    1,
  ],
  [
    "wrong protocol",
    (f) => (f.start = upgrade.replace("tcp", "other")),
    /start failed/,
    1,
  ],
  [
    "wrong type",
    (f) => (f.start = upgrade.replace("multiplexed", "raw")),
    /start failed/,
    1,
  ],
  ...[
    frame(3, "bad"),
    Buffer.from([1, 1, 0, 0, 0, 0, 0, 0]),
    frame(1, "").subarray(0, 7),
    frame(2, "a", 2),
    frame(1, "", 0xffffffff),
    frame(2, "", limit + 1),
  ].map((bytes, i) => [
    "frame " + i,
    (f) => (f.start = Buffer.concat([Buffer.from(upgrade), bytes])),
    /start failed/,
    1,
  ]),
  ["wrong exec", (f) => (f.inspect.ID = "a".repeat(64)), /exec identity/, 1],
  [
    "wrong DB",
    (f) => (f.inspect.ContainerID = "a".repeat(64)),
    /exec identity/,
    1,
  ],
  ["still running", (f) => (f.inspect.Running = true), /unconfirmed/, 1],
  ["no exit", (f) => (f.inspect.ExitCode = null), /unconfirmed/, 1],
  ["psql failure", (f) => (f.inspect.ExitCode = 3), /Scenario SQL failed/, 0],
]) {
  test("LOAD.4 rejects " + name, async (t) => {
    const f = await setup(t);
    change(f);
    await assert.rejects(f.query(), error);
    assert.equal(f.owner.execs.size, remaining);
    assert.equal(Boolean(f.owner.sqlUnconfirmed), !!remaining);
    assert.equal(f.clients.size, 0);
    assert.equal(
      phases(f).filter((p) => p === "start").length,
      remaining || name === "psql failure" ? 1 : 0,
    );
    if (name === "redirect" || name === "oversize JSON")
      assert.deepEqual(phases(f), ["version", "info"]);
    if (remaining) assert.throws(() => f.query(), ControlConflict);
  });
}

for (const phase of ["info", "create", "start", "inspect"]) {
  test(
    "LOAD.4 expired absolute deadline during " +
      phase +
      " suppresses next step and late success",
    async (t) => {
      const f = await setup(t);
      let now = 0;
      t.mock.method(performance, "now", () => now);
      f.intercept = (c) => {
        if (c.phase === phase) now = 10000;
      };
      await assert.rejects(
        f.query(statement, {
          deadline: 10000,
          signal: new AbortController().signal,
        }),
        new RegExp(phase + " timeout"),
      );
      assert.equal(phases(f).at(-1), phase);
      assert.equal(f.clients.size, 0);
      assert.equal(f.diagnostic.sqlEngine.at(-1).remainingMs, 0);
      assert.equal(
        f.owner.execs.size,
        ["start", "inspect"].includes(phase) ? 1 : 0,
      );
    },
  );
}
for (const phase of ["create", "start"]) {
  for (const cancel of [true, false]) {
    test(
      "LOAD.4 stalled " + phase + (cancel ? " cancelled" : " times out"),
      { timeout: 10000 },
      async (t) => {
        const f = await setup(t),
          abort = new AbortController();
        const entered = Promise.withResolvers();
        f.onUpgrade = () => entered.resolve();
        const budget = {
          deadline: performance.now() + (cancel ? 55000 : 1500),
          signal: abort.signal,
        };
        f.intercept = (c, s) => {
          if (c.phase !== phase) return;
          if (phase === "start") s.write(f.start);
          else entered.resolve();
          return true;
        };
        const operation = f.transport.execute(f.owner, budget, origin, () => ({
          argv: ["psql"],
          pgOptions: "PGOPTIONS=",
        }));
        const rejected = assert.rejects(
          operation,
          new RegExp(phase + (cancel ? " cancelled" : " timeout")),
        );
        await Promise.race([entered.promise, operation]);
        if (cancel) abort.abort();
        await rejected;
        assert.equal(f.clients.size, 0);
        assert.deepEqual(getEventListeners(abort.signal, "abort"), []);
        assert.equal(phases(f).at(-1), phase);
        assert.equal(f.owner.execs.size, phase === "start" ? 1 : 0);
      },
    );
  }
}

test("LOAD.4 reconciliation pins Engine and requires evidence of launch followed by exit", async (t) => {
  const f = await setup(t);
  f.intercept = (c, s) => {
    if (c.phase === "start") {
      s.destroy();
      return true;
    }
  };
  await assert.rejects(f.query(), /start failed/);
  const reconcile = () => f.transport.reconcile(f.owner, stage(55000));
  f.info.ID = "foreign";
  await reconcile();
  assert.equal(phases(f).at(-1), "info");
  assert.equal(f.owner.execs.size, 1);
  f.info.ID = "engine";
  await reconcile();
  assert.equal(f.owner.execs.size, 1);
  f.inspect.Running = true;
  await reconcile();
  assert.equal(f.owner.execs.get(execId).started, true);
  f.inspect.Running = false;
  await reconcile();
  assert.equal(f.owner.execs.size, 0);
  assert.equal(phases(f).filter((p) => p === "start").length, 1);
});

test("LOAD.4 local 4000 ms cap preserves the longer parent budget", async (t) => {
  const f = await setup(t);
  let now = 0;
  t.mock.method(performance, "now", () => now);
  f.intercept = (c) => {
    if (c.phase === "list") now = 4000;
  };
  await assert.rejects(
    f.query(statement, {
      deadline: 55000,
      signal: new AbortController().signal,
    }),
    /list timeout/,
  );
  assert.deepEqual(phases(f), ["version", "info", "list"]);
  assert.equal(f.diagnostic.sqlEngine.at(-1).remainingMs, 51000);
  assert.equal(f.clients.size, 0);
});

test("LOAD.4 infrastructure boundedSql keeps pinned CLI and the same guarded command", async (t) => {
  const f = await setup(t);
  const { database, marker, handle } = f.owner;
  const calls = [];
  t.mock.method(performance, "now", () => 100);
  const budget = {
    deadline: 10100,
    signal: new AbortController().signal,
    infrastructure: true,
  };
  await boundedSql(
    {
      id: handle.runId,
      currentDbContainer: () => handle.db,
      verifyEngine: async (_budget, reserve) =>
        calls.push(["identity", reserve]),
      engineCommand: async (_budget, args) => calls.push(args),
    },
    budget,
    database,
    statement,
    marker,
  );
  assert.deepEqual(calls[0], ["identity", 1000]);
  assert.equal(calls.length, 2);
  const [operation, option, pgOptions, target, ...argv] = calls[1];
  assert.deepEqual(
    [operation, option, pgOptions, target],
    ["exec", "-e", "PGOPTIONS=-c statement_timeout=9500", handle.db],
  );
  assert.deepEqual(argv.slice(0, -3), [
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
  ]);
  assert.match(argv.at(-3), /current_database\(\).*session_user/);
  for (const guard of [
    "current_database() <> '" + database + "'",
    "session_user <> 'holotes_bootstrap'",
    "current_user <> 'holotes_bootstrap'",
    "IS DISTINCT FROM '" + marker + "'",
  ]) {
    assert.ok(argv.at(-3).includes(guard), guard);
  }
  assert.deepEqual(argv.slice(-2), ["-c", statement]);
  assert.deepEqual(phases(f), ["version"]);
});
