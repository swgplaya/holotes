// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Unit/contract only: these assertions do not establish Docker or PostgreSQL state.
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import { artifactLedger } from "./e2e-postgres.mjs";
import { checks, runCheck } from "./e2e-infrastructure.mjs";
import { ScenarioControl, ControlConflict } from "./e2e-control.mjs";
import {
  Ownership,
  inspectProject,
  removalConfirmed,
  projectResources,
} from "./e2e-ownership.mjs";
import { execute, stage, processError } from "./e2e-process.mjs";
import {
  aclResult,
  serverNetworkReadiness,
  windowsAclCommand,
} from "./e2e-platform.mjs";
import fs, { mkdir, mkdtemp, writeFile, rm, readFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  expectCommittedJob,
  ruleJobBarrier,
  uuidPattern,
} from "../e2e/rule-worker.ts";
import { observationWindow } from "../e2e/scenario.ts";

test("ARCH 14: IPv6 readiness is scoped to the two reciprocally bound bridge peers", async () => {
  const database = "d".repeat(64),
    web = "b".repeat(64);
  const networks = ["2", database, "e".repeat(64), web, "f".repeat(64)];
  const dbBridge = `br-${database.slice(0, 12)}`;
  const webBridge = `br-${web.slice(0, 12)}`;
  const db = `/sys/class/net/${dbBridge}/brif`;
  const https = `/sys/class/net/${webBridge}/brif`;
  const ipv6 = "/proc/sys/net/ipv6/conf";
  const addresses = "/proc/net/if_inet6";
  const devices = "/proc/net/dev";
  const row = (index, flags, name) =>
    `fe800000000000000000000000000001 ${index} 40 20 ${flags} ${name}\n`;
  const foreign = row("58", "48", "foreign");
  const dbReady = row("29", "80", "vethA");
  const webReady = row("2a", "80", "vethB");
  const files = new Map(
    Object.entries({
      [devices]: `${dbBridge}: 0\n${webBridge}: 0\nvethA: 0\nvethB: 0\nforeign: 0\n`,
      [`${db}/foreign/../ifindex`]: "88",
      [`${db}/vethA/../ifindex`]: "41",
      [`${db}/vethA/../iflink`]: "3",
      [`${db}/vethA/../carrier`]: "1",
      [`${https}/vethB/../ifindex`]: "42",
      [`${https}/vethB/../iflink`]: "2",
      [`${https}/vethB/../carrier`]: "1",
      [`${ipv6}/vethA/disable_ipv6`]: "0",
      [`${ipv6}/vethA/addr_gen_mode`]: "0",
      [`${ipv6}/vethB/disable_ipv6`]: "0",
      [`${ipv6}/vethB/addr_gen_mode`]: "0",
    }),
  );
  const fs = {
    readdir(path) {
      assert.ok([db, https].includes(path));
      return path === db ? ["foreign", "vethA"] : ["vethB"];
    },
    async readFile(path) {
      if (!files.has(path))
        throw Object.assign(new Error("unavailable"), { code: "ENOENT" });
      return files.get(path);
    },
  };
  const budget = stage(60_000);
  const observe = (bindings = networks) =>
    serverNetworkReadiness(
      "server",
      bindings,
      budget,
      (child, args) => {
        assert.ok(child.deadline <= budget.deadline);
        assert.deepEqual(args.slice(0, 4), ["exec", "server", "sh", "-c"]);
        return "2 42\n3 41"; // Container order differs from database/web order.
      },
      fs,
    );
  for (const [rows, ready] of [
    [foreign, false],
    [foreign + row("29", "44", "vethA"), false],
    [foreign + dbReady, false],
    [foreign + dbReady + row("2a", "84", "vethB"), false],
    [foreign + dbReady + webReady, true],
  ]) {
    files.set(addresses, rows);
    assert.deepEqual(await observe(), { ready, peers: "41/3 42/2" });
  }
  files.set(addresses, dbReady);
  for (const setting of ["disable_ipv6", "addr_gen_mode"]) {
    files.set(`${ipv6}/vethB/${setting}`, "1");
    assert.equal((await observe()).ready, true);
    files.set(addresses, dbReady + row("2a", "c0", "vethB"));
    assert.equal((await observe()).ready, false);
    files.set(`${ipv6}/vethB/${setting}`, "0");
    files.set(addresses, dbReady);
  }
  files.set(addresses, dbReady + webReady + row("2a", "88", "vethB"));
  await assert.rejects(observe(), /duplicate address detection failed/);
  files.set(addresses, dbReady + webReady);
  await assert.rejects(
    observe(["3", ...networks.slice(1)]),
    /network endpoints/,
  );
  files.set(`${https}/vethB/../iflink`, "3");
  await assert.rejects(observe(), /indices do not match/);
  files.set(`${https}/vethB/../iflink`, "2");
  files.delete(`${ipv6}/vethB/addr_gen_mode`);
  await assert.rejects(observe(), /Cannot read server network/);
  files.set(`${ipv6}/vethB/addr_gen_mode`, "0");
  files.delete(`${https}/vethB/../ifindex`);
  await assert.rejects(observe(), /no unique peer/);
  files.set(`${https}/vethB/../ifindex`, "42");
  files.set(devices, `${dbBridge}: 0\nvethA: 0\nvethB: 0\n`);
  await assert.rejects(observe(), /bridge is outside the runner namespace/);
});

test("D2-R07/R16 one deadline, cancellation reserve and marker identity", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "holotes-d2-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runId = randomUUID(),
    job = randomUUID(),
    wait = randomUUID();
  const published = 1800000000000;
  const line = `${runId} ${job} ${wait} 321 ${published} 10000 45 2 2\n`;
  let now = 100;
  t.mock.method(Date, "now", () => published + 500);
  t.mock.method(performance, "now", () => now);
  async function create(contents = line) {
    const directory = await mkdtemp(join(root, "case-"));
    await mkdir(`${directory}.pending`);
    await writeFile(join(directory, "ready"), contents);
    return ruleJobBarrier({ directory, runId }, async () => {});
  }
  for (const invalid of [
    line.replace(runId, randomUUID()),
    line.replace(job, randomUUID()),
    line.replace(wait, "0".repeat(36)),
    line.trim(),
    line + "x",
    line.replace("10000 ", "10001 "),
    line.replace("321 ", "2147483648 "),
    line.replace(String(published), String(published + 501)),
  ]) {
    await assert.rejects(
      (await create(invalid)).waitReady(job),
      /marker|clock|PID/,
    );
  }
  const barrier = await create();
  assert.equal(await barrier.waitReady(job), 321);
  assert.equal(barrier.remaining("sql"), 8500);
  now += 3000;
  assert.equal(barrier.remaining("http"), 5500);
  const sent = [];
  const handle = { runId, generation, epoch: 1 };
  const sql = await declarations(
    "../e2e/scenario.ts",
    ["control", "executeScenarioSql"],
    {
      activeHandle: handle,
      process: {
        env: {
          HOLOTES_E2E_CONTROL: "http://localhost",
          HOLOTES_E2E_CONTROL_TOKEN: "synthetic",
        },
      },
      fetch: async (_url, { headers }) => {
        sent.push(headers["x-holotes-control-budget-ms"]);
        return { ok: true, json: async () => ({ sql: "idle|t|t" }) };
      },
    },
    "executeScenarioSql",
  );
  assert.equal(await sql(handle, "SELECT 1", barrier.workDeadline), "idle|t|t");
  assert.deepEqual(sent, ["3500"]);
  now += 5499;
  assert.equal(barrier.remaining("commit"), 1);
  now++;
  assert.throws(() => barrier.remaining("release"), /budget exhausted/);
  await assert.rejects(sql(handle, "SELECT 1", now), /deadline elapsed/);
  assert.equal(sent.length, 1);
  await assert.rejects(barrier.release(), /budget exhausted/);
  await assert.rejects(readFile(join(barrier.directory, "release")), {
    code: "ENOENT",
  });
  const conflict = await create();
  const missing = await create();
  await missing.waitReady(job);
  const stale = await create();
  await writeFile(join(stale.directory, "cancel"), line);
  await assert.rejects(stale.waitReady(job));
  await conflict.waitReady(job);
  await Promise.all(
    ["release", "cancel"].map((name) =>
      writeFile(join(conflict.directory, name), line),
    ),
  );
  await assert.rejects(conflict.release());
  for (const ack of [
    line.replace(wait, randomUUID()) + "released 2\n",
    line + "released -1\n",
    line + "cancelled 2\n",
  ]) {
    const sample = await create();
    await sample.waitReady(job);
    await writeFile(join(sample.directory, "ack"), ack);
    await assert.rejects(sample.release(), /acknowledgement|release failed/);
    assert.equal(sample.diagnosticsSafe, false);
  }
  const collision = await create();
  await collision.waitReady(job);
  await writeFile(
    join(`${collision.directory}.pending`, `release.${wait}.tmp`),
    "stale",
  );
  await assert.rejects(collision.release(), { code: "EEXIST" });
  const pending = missing.rejection();
  now += 12000;
  await assert.rejects(pending, /Missing worker acknowledgement/);
  const timeout = await create();
  await timeout.waitReady(job);
  const ackPath = join(timeout.directory, "ack");
  await writeFile(ackPath, line + "timeout 10000\n");
  await assert.rejects(timeout.rejection(), /Premature/);
  now += 9498;
  await assert.rejects(timeout.rejection(), /Premature worker timeout/);
  now++;
  await writeFile(ackPath, line + "timeout 1\n");
  await assert.rejects(timeout.rejection(), /Premature/);
  await writeFile(ackPath, line + "timeout 10000\n");
  assert.equal(await timeout.rejection(), "timeout");
  assert.equal(await timeout.stopAndObserve(), "timeout");
});

async function workerMarkers(t) {
  const root = await mkdtemp(join(tmpdir(), "holotes-markers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, "barrier");
  await mkdir(directory);
  await mkdir(`${directory}.pending`);
  const runId = randomUUID(),
    job = randomUUID();
  const line = `${runId} ${job} ${randomUUID()} 321 ${Date.now()} 10000 45 2 2\n`;
  await writeFile(join(directory, "ready"), line);
  return { directory, runId, job, line, ack: join(directory, "ack") };
}

function interceptRename(t, intercept) {
  const { rename } = fs;
  const mock = t.mock.method(fs, "rename", (source, target) =>
    intercept(source, target, rename),
  );
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
}

test("D2-R16 a matching acknowledgement cannot precede release", async (t) => {
  const { directory, runId, job, line, ack } = await workerMarkers(t);
  const barrier = ruleJobBarrier({ directory, runId }, async () => {});
  await barrier.waitReady(job);
  await writeFile(ack, line + "released 1\n");
  await assert.rejects(barrier.release(), /acknowledgement evidence/);
  assert.match(
    await readFile(join(directory, "release"), "utf8"),
    / release\n$/,
  );
});

for (const fault of [
  "timeout",
  "stop",
  "cancel",
  "invalid-release",
  "abort",
  "abort-during-write",
]) {
  test("worker decision order: " + fault, async (t) => {
    const { directory, runId, job: id, line, ack } = await workerMarkers(t);
    const signalId = randomUUID();
    const barrier = ruleJobBarrier({ directory, runId }, async () => ({
      signalId,
    }));
    const controller = new AbortController();
    const abort = fault.startsWith("abort");
    if (fault === "abort-during-write") {
      t.mock.method(console, "log", (message) => {
        if (JSON.parse(message).name === "publish_release") controller.abort();
      });
    }
    const response = (status) => ({
      status: () => status,
      json: () => ({ id }),
    });
    const exercise = checks["c2-worker-stop"]({
      name: "c2-worker-" + (abort ? "release-stop" : fault),
      api: {
        get: async () => response(200),
        post: async (path) =>
          response(
            path.endsWith("previews")
              ? 201
              : path.endsWith("apply")
                ? 202
                : 200,
          ),
      },
      budget: {
        deadline: performance.now() + 180000,
        signal: controller.signal,
      },
      barrier,
      sql: async (statement) => {
        if (statement.includes("json_build_object")) return "{}";
        assert.match(statement, /xact_start/);
        if (fault === "abort") controller.abort();
        if (!abort) {
          const reason = {
            stop: "stopped",
            cancel: "cancelled",
            "invalid-release": "invalid_release",
            timeout: "timeout",
          }[fault];
          await writeFile(ack, line + reason + " 1\n");
        }
        return "idle|t|t";
      },
    });
    await assert.rejects(exercise, (error) => {
      if (abort) return error.name === "AbortError";
      assert.match(
        error.errors?.[0]?.message ?? error.message,
        fault === "timeout"
          ? /Premature worker timeout/
          : /acknowledgement evidence/,
      );
      return true;
    });
    if (fault !== "invalid-release")
      await assert.rejects(readFile(join(directory, "release")), {
        code: "ENOENT",
      });
  });
}

for (const [phase, reason, marker] of [
  ["cancel publication", "cancelled", "cancel"],
  ["invalid release publication", "invalid_release", "release"],
  ["stop request", "stopped"],
  ["the stop signal", "stopped"],
]) {
  test("HOL-122 rejects a matching ack before " + phase, async (t) => {
    const { directory, runId, job, line, ack } = await workerMarkers(t);
    const earlyAck = line + reason + " 1\n";
    let stops = 0;
    const barrier = ruleJobBarrier({ directory, runId }, async (_, observe) => {
      stops++;
      assert.equal(Boolean(observe), marker === undefined);
      if (phase === "the stop signal")
        await writeFile(ack, earlyAck, { flag: "wx" });
      return { signalId: randomUUID() };
    });
    await barrier.waitReady(job);
    if (marker) {
      interceptRename(t, async (source, target, rename) => {
        if (target === join(directory, marker)) {
          await assert.rejects(readFile(target), { code: "ENOENT" });
          await writeFile(ack, earlyAck, { flag: "wx" });
        }
        return rename(source, target);
      });
    } else if (phase === "stop request") {
      await writeFile(ack, earlyAck, { flag: "wx" });
    }
    const result =
      marker === "cancel"
        ? barrier.cancel()
        : marker
          ? barrier.rejection(true)
          : barrier.stopAndObserve();
    await assert.rejects(result, (error) => {
      assert.match(
        error.errors?.[0]?.message ?? error.message,
        /acknowledgement evidence/,
      );
      return true;
    });
    assert.equal(await readFile(ack, "utf8"), earlyAck);
    if (marker)
      assert.match(
        await readFile(join(directory, marker), "utf8"),
        / (cancel|invalid)\n$/,
      );
    assert.equal(stops, marker === "release" ? 0 : 1);
  });
}

for (const [command, reason] of [
  ["release", "released"],
  ["invalid", "invalid_release"],
  ["cancel", "cancelled"],
  ["stop", "stopped"],
  ["release with a foreign ID", "released"],
  ["stop without a signal", "stopped"],
]) {
  test("HOL-125 verifies evidence for " + command, async (t) => {
    const { directory, runId, job, line, ack } = await workerMarkers(t);
    const record = (id) =>
      writeFile(ack, line + reason + " 1 " + id + "\n", { flag: "wx" });
    const barrier = ruleJobBarrier({ directory, runId }, async (_, observe) => {
      if (!observe) return;
      const signalId = randomUUID();
      await record(signalId);
      if (command === "stop") return { signalId };
    });
    await barrier.waitReady(job);
    if (reason === "stopped") {
      if (command === "stop")
        assert.equal(await barrier.stopAndObserve(), reason);
      else
        await assert.rejects(
          barrier.stopAndObserve(),
          /Missing rule-job termination signal evidence/,
        );
      return;
    }

    interceptRename(t, async (source, target, rename) => {
      assert.equal(dirname(source), `${directory}.pending`);
      await rename(source, target);
      const published = await readFile(target, "utf8");
      assert.ok(published.startsWith(line));
      const [id, decision] = published.slice(line.length).trimEnd().split(" ");
      assert.match(id, uuidPattern);
      assert.equal(decision, reason === "released" ? "release" : command);
      await record(command === "release with a foreign ID" ? randomUUID() : id);
    });
    if (command === "release") {
      await barrier.release();
      await barrier.verifyReleased();
      assert.equal(await barrier.stopAndObserve(), reason);
    } else if (command === "invalid") {
      assert.equal(await barrier.rejection(true), reason);
      assert.equal(await barrier.stopAndObserve(), reason);
    } else if (command === "cancel") {
      await barrier.cancel();
      assert.equal(barrier.diagnosticsSafe, true);
    } else {
      await assert.rejects(barrier.release(), /acknowledgement evidence/);
    }
  });
}

test("HOL-125 binds stop evidence to the log of the pinned server", async () => {
  const container = "a".repeat(64),
    runId = randomUUID(),
    signalId = randomUUID();
  const owner = {
    handle: { server: container },
    cleanStop: container,
    barrier: { runId },
  };
  const event = JSON.stringify({
    fields: {
      message: "rule barrier termination signal",
      run_id: runId,
      signal_id: signalId,
    },
  });
  let output = { outcome: "passed", stdout: event, stderr: "" };
  const readSignal = await declarations(
    "./e2e.mjs",
    ["readBarrierSignal"],
    {
      execute: async (_, args) => {
        assert.deepEqual(args, ["logs", container]);
        return output;
      },
      docker: "synthetic",
      dockerArgs: (args) => args,
      options: {},
      uuidPattern,
    },
    "readBarrierSignal",
  );
  assert.equal(await readSignal(owner, {}), signalId);
  for (const stdout of [
    "",
    event.replace(runId, randomUUID()),
    event + "\n" + event,
  ]) {
    output = { ...output, stdout };
    await assert.rejects(readSignal(owner, {}), /Missing or unrelated/);
  }
  output = { ...output, outcome: "failed" };
  await assert.rejects(readSignal(owner, {}), /Could not read/);
  await assert.rejects(
    readSignal({ ...owner, cleanStop: "b".repeat(64) }, {}),
    /Cannot bind/,
  );
});

test("D2-R18 missing, rejected and hung collectors invalidate observations", async (t) => {
  for (const [reads, samples] of [
    [[], [1]],
    [[1], []],
  ]) {
    const results = await observationWindow().finish([], reads, samples);
    assert.match(results.at(-1).reason.message, /Missing profile/);
  }
  const failure = new Error("sample failed");
  const failed = await observationWindow().finish(
    [Promise.reject(failure)],
    [1],
    [1],
  );
  assert.equal(failed[0].reason, failure);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const window = observationWindow();
  const result = window.finish([new Promise(() => {})], [1], [1]);
  assert.equal(window.finish([], [], []), result);
  t.mock.timers.tick(10000);
  assert.match((await result)[0].reason.message, /drain timed out/);
});

test(
  "D2-R06 abort reaps a real descendant after its PID is observed",
  { timeout: 20000 },
  () => cancelTree({}),
);

async function cancelTree(options) {
  const abort = new AbortController();
  const budget = stage(12000, { signal: abort.signal, deadline: Infinity });
  let output = "";
  const child = `const { spawn }=require("node:child_process");
    const descendant=spawn(process.execPath,["-e","setTimeout(()=>{},15000)"],{stdio:"ignore"});
    descendant.once("spawn",()=>console.log("pid="+descendant.pid));`;
  const result = await execute(
    process.execPath,
    ["-e", child],
    {
      ...options,
      onOutput(name, chunk) {
        if (name === "stdout") output += chunk;
        if (/pid=\d+\r?\n/.test(output)) abort.abort();
      },
    },
    budget,
    "synthetic mutation",
  );
  assert.equal(result.outcome, "cancelled");
  assert.equal(result.firstFailure, "cancelled");
  assert.equal(result.interruption, "cancelled");
  assert.equal(result.closed, true);
  const pid = Number(/pid=(\d+)/.exec(output)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail("descendant survived cancellation");
}

test("D2-R08 unknown mutation, late resource and incomplete inventory require reconciliation", async () => {
  const owner = new Ownership();
  const project = "holotes-e2e-123456789abc";
  const label = "label=com.docker.compose.project=" + project;
  const inspect = (probe) => inspectProject(probe, label, owner);
  const primary = new Error("lost acknowledgement");
  await assert.rejects(
    owner.mutate("create", project, async () => {
      throw primary;
    }),
    (e) => e === primary,
  );
  const empty = await inspect(async () => "");
  assert.equal(removalConfirmed(empty, owner, project), false);
  owner.reconciled("different-project", ["create"]);
  assert.equal(removalConfirmed(empty, owner, project), false);
  const late = await inspect(async (args) =>
    args[0] === "ps" ? "a".repeat(64) : "",
  );
  owner.reconciled(project, ["create"]);
  assert.equal(removalConfirmed(late, owner, project), false);
  const unknown = await inspect(async (args) => {
    assert.equal(args.at(-1), label);
    if (args[0] === "volume") throw new Error("engine offline");
    return "";
  });
  assert.equal(removalConfirmed(unknown, owner, project), false);
  assert.deepEqual(owner.snapshot().lastKnownInventory, late);
  assert.equal(
    removalConfirmed(await inspect(async () => ""), owner, project),
    true,
  );
});

const image = `sha256:${"a".repeat(64)}`;
const source = "b".repeat(64);
const hash = "c".repeat(96);
const archive = `${source}  archive`;
const ledger = (...rows) => `${archive}\n${rows.join("\n")}`;

test("C2-R05-01: ledger is ordered numerically and binds image and source", () => {
  assert.deepEqual(
    artifactLedger(image, source, ledger(`10|${hash}`, `2|${hash}`)),
    {
      image,
      sourceHash: source,
      version: "10",
      rows: [`2|${hash}|t`, `10|${hash}|t`],
    },
  );
});

test("C2-R05-02: ledger rejects unconfirmed artifacts and malformed entries", () => {
  const invalid = [
    ["tag", source, ledger(`1|${hash}`)],
    [image, "d".repeat(64), ledger(`1|${hash}`)],
    [image, source, archive],
    [image, source, ledger(`0|${hash}`)],
    [image, source, ledger(`9223372036854775808|${hash}`)],
    [image, source, ledger(`1|${hash}`, `01|${hash}`)],
    [image, source, ledger("1|bad")],
  ];
  for (const args of invalid) assert.throws(() => artifactLedger(...args));
});

test("R3.SQL.2: startControl wires all ScenarioControl actions", async () => {
  // Importing the runner would start the Docker workflow.
  const file = ts.createSourceFile(
    "e2e.mjs",
    await readFile(new URL("./e2e.mjs", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const start = file.statements.find(
    (node) => node.name?.text === "startControl",
  );
  const assignment = start.body.statements[0].expression;
  assert.equal(assignment.left.getText(), "lifecycle");
  assert.equal(assignment.operatorToken.kind, ts.SyntaxKind.EqualsToken);
  const controller = assignment.right;
  assert.ok(ts.isNewExpression(controller));
  assert.equal(controller.expression.getText(), "ScenarioControl");
  const actions = controller.arguments?.[1];
  assert.ok(actions && ts.isObjectLiteralExpression(actions));

  const actionsByName = {
    open: "openScenario",
    close: "closeScenario",
    query: "scenarioSql",
    stop: "requireGracefulStop",
    restart: "startScenarioBackend",
    audit: "scenarioSql",
  };
  assert.deepEqual(
    actions.properties.map((property) => property.name.getText()).sort(),
    Object.keys(actionsByName).sort(),
  );
  for (const property of actions.properties) {
    const name = property.name.getText();
    if (["open", "close", "query"].includes(name)) {
      assert.ok(ts.isPropertyAssignment(property), name);
      assert.equal(property.initializer.getText(), actionsByName[name], name);
    } else {
      assert.ok(ts.isMethodDeclaration(property), name);
      const calls = [];
      property.body.forEachChild(function visit(node) {
        if (ts.isCallExpression(node)) calls.push(node.expression.getText());
        node.forEachChild(visit);
      });
      assert.ok(calls.includes(actionsByName[name]), name);
    }
  }
});

const runId = "test-run";
const generation = "12345678-1234-1234-1234-123456789abc";
const otherGeneration = "12345678-1234-1234-1234-123456789abd";
const budget = () => stage(5000);
const request = (operation, extra = {}) => ({
  runId,
  operation,
  generation,
  epoch: "0",
  ...extra,
});
function fixture(overrides = {}, project = runId) {
  const calls = [];
  const actions = Object.fromEntries(
    ["open", "close", "query", "restart", "stop", "audit"].map((name) => [
      name,
      async (...args) => {
        calls.push(name);
        return overrides[name]?.(...args);
      },
    ]),
  );
  return { calls, control: new ScenarioControl(project, actions, () => {}) };
}

test("C2-R24-01: controller rejects wrong run, stale epoch and closed generation", async () => {
  const { control, calls } = fixture();
  await assert.rejects(
    control.submit(request("generation"), budget()),
    ControlConflict,
  );
  assert.throws(
    () => control.submit(request("open", { runId: "other" }), budget()),
    ControlConflict,
  );
  await control.submit(request("open"), budget());
  await assert.rejects(
    control.submit(request("sql", { query: "SELECT 1" }), budget()),
    ControlConflict,
  );
  await assert.rejects(
    control.submit(
      request("sql", { generation: otherGeneration, epoch: "1" }),
      budget(),
    ),
    ControlConflict,
  );
  await control.submit(request("close", { epoch: "1" }), budget());
  await assert.rejects(
    control.submit(request("open", { epoch: "1" }), budget()),
    ControlConflict,
  );
  assert.deepEqual(calls, ["open", "close"]);
});

test("C2-R24-02: failed open preserves primary error after compensation failure", async () => {
  const primary = new Error("open failed");
  const cleanup = new Error("cleanup failed");
  const { control, calls } = fixture({
    open: () => {
      throw primary;
    },
    close: () => {
      throw cleanup;
    },
  });
  await assert.rejects(
    control.submit(request("open"), budget()),
    (error) => error === primary,
  );
  assert.deepEqual(calls, ["open", "close"]);
});

test("C2-R24-05: failed close retains ownership and blocks another generation", async () => {
  const failure = new Error("stop unconfirmed");
  const { control, calls } = fixture({
    close: () => {
      throw failure;
    },
  });
  await control.submit(request("open"), budget());
  await assert.rejects(
    control.submit(request("close", { epoch: "1" }), budget()),
    (error) => error === failure,
  );
  await assert.rejects(
    control.submit(
      request("open", { generation: otherGeneration, epoch: "1" }),
      budget(),
    ),
    ControlConflict,
  );
  assert.deepEqual(calls, ["open", "close"]);
});

test("C2-R24-06: closed generation cannot issue SQL and close is idempotent", async () => {
  const { control, calls } = fixture();
  await control.submit(request("open"), budget());
  await control.submit(request("close", { epoch: "1" }), budget());
  await control.submit(request("close", { epoch: "1" }), budget());
  await assert.rejects(
    control.submit(request("sql", { epoch: "1", query: "SELECT 1" }), budget()),
    ControlConflict,
  );
  assert.deepEqual(calls, ["open", "close"]);
});

test("C2-R24-07: freeze rejects subsequent lifecycle operations", async () => {
  const { control, calls } = fixture();
  await control.submit(request("open"), budget());
  await control.freeze();
  assert.throws(
    () =>
      control.submit(
        request("sql", { epoch: "1", query: "SELECT 1" }),
        budget(),
      ),
    ControlConflict,
  );
  assert.deepEqual(calls, ["open"]);
});

test("C2-R04-01 upgrade plan binds distinct immutable image IDs and previous source set", async () => {
  const { launchPlan } = await import("./e2e-plan.mjs");
  const previous = `sha256:${"d".repeat(64)}`;
  const env = {
    HOLOTES_E2E_BACKEND_IMAGE: image,
    HOLOTES_E2E_PREVIOUS_BACKEND_IMAGE: previous,
    HOLOTES_E2E_PREVIOUS_SOURCE_SET: source,
  };
  const plan = launchPlan(["--phase=upgrade"], env);
  assert.equal(plan.mode, "upgrade");
  assert.equal(plan.ids.runtime, image);
  assert.equal(plan.ids.previous, previous);
  assert.equal(plan.previousSourceSet, source);
  assert.throws(() =>
    launchPlan(["--phase=upgrade"], {
      ...env,
      HOLOTES_E2E_PREVIOUS_BACKEND_IMAGE: image,
    }),
  );
  assert.throws(() =>
    launchPlan(["--phase=upgrade"], {
      ...env,
      HOLOTES_E2E_PREVIOUS_SOURCE_SET: "",
    }),
  );
  assert.throws(() =>
    launchPlan(["--phase=upgrade"], {
      ...env,
      HOLOTES_E2E_PREVIOUS_SOURCE_SET: "bad",
    }),
  );
  assert.throws(() =>
    launchPlan(["--phase=upgrade"], {
      ...env,
      HOLOTES_E2E_BACKEND_IMAGE: "latest",
    }),
  );
});

test("C2-R24-08: freeze propagates cancellation to registered SQL", async () => {
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const { control } = fixture({
    query: (_owner, _query, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
        entered();
      }),
  });
  await control.submit(request("open"), budget());
  const { result } = await control.submit(
    request("sql", { epoch: "1", query: "SELECT 1" }),
    budget(),
  );
  await started;
  const rejected = assert.rejects(result, /Controller is shutting down/);
  await control.freeze();
  await rejected;
});

test("C2-R21-02 published HTTPS binding rejects foreign and non-loopback routes", async () => {
  const { publishedHttpsPort } = await import("./e2e-platform.mjs");
  const project = "holotes-e2e-123456789abc";
  const binding = (ports) => `${project} web ${JSON.stringify(ports)}`;
  const valid = {
    "443/tcp": [{ HostIp: "127.0.0.1", HostPort: "32443" }],
    "80/tcp": null,
  };
  assert.equal(publishedHttpsPort(binding(valid), project), 32443);
  assert.throws(() => publishedHttpsPort(binding(valid), "another-project"));
  assert.throws(() =>
    publishedHttpsPort(
      binding({ "443/tcp": [{ HostIp: "0.0.0.0", HostPort: "32443" }] }),
      project,
    ),
  );
  assert.throws(() =>
    publishedHttpsPort(
      binding({
        "443/tcp": [
          { HostIp: "127.0.0.1", HostPort: "32443" },
          { HostIp: "::1", HostPort: "32443" },
        ],
      }),
      project,
    ),
  );
  assert.throws(() =>
    publishedHttpsPort(
      binding({
        ...valid,
        "80/tcp": [{ HostIp: "127.0.0.1", HostPort: "80" }],
      }),
      project,
    ),
  );
  assert.throws(() =>
    publishedHttpsPort(
      binding({ "443/tcp": [{ HostIp: "127.0.0.1", HostPort: "65536" }] }),
      project,
    ),
  );
});

test("C2-R05-04 ledger parser preserves independently hashed migration bytes", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const directory = new URL(
    "../../backend/crates/postgres/migrations/",
    import.meta.url,
  );
  const files = (await readdir(directory)).filter(
    (name) => /^\d+_.+\.sql$/.test(name) && !name.endsWith(".down.sql"),
  );
  const independent = await Promise.all(
    files.map(async (name) => ({
      version: BigInt(name.split("_")[0]),
      checksum: createHash("sha384")
        .update(await readFile(new URL(name, directory)))
        .digest("hex"),
    })),
  );
  independent.sort((a, b) =>
    a.version < b.version ? -1 : a.version > b.version ? 1 : 0,
  );
  assert.ok(independent.length > 0);
  assert.equal(
    new Set(independent.map((entry) => String(entry.version))).size,
    independent.length,
  );
  const entries = independent.map(
    (entry) => `${entry.version}|${entry.checksum}`,
  );
  const parsed = artifactLedger(image, source, ledger(...entries));
  assert.deepEqual(
    parsed.rows,
    entries.map((entry) => `${entry}|t`),
  );
  assert.equal(parsed.version, String(independent.at(-1).version));
});

// R3.LC.3. Load only named declarations from the local sources. The runner's
// module body starts a stand and must never execute in a contract test.
import { declarations } from "./e2e-test-declarations.mjs";
import { fixtureOwner, ipcEngine } from "./e2e-sql-ipc.fixture.mjs";
import "./e2e-sql-engine.contract.mjs";
import { createServer } from "node:http";
import { OpenRejected } from "./e2e-control.mjs";

test("R3.LC.3: slow open leaves an independent owner budget shared by all teardown steps", async () => {
  let now = 0;
  const sent = [];
  const containers = {
    server: "a".repeat(64),
    db: "b".repeat(64),
    web: "c".repeat(64),
  };
  const fixtures = await declarations(
    "../e2e/scenario.ts",
    ["activeHandle", "OpenRejected", "control", "fixturePhase", "test"],
    {
      base: { extend: (definitions) => definitions },
      randomUUID: () => {
        now += 10;
        return generation;
      },
      performance: { now: () => now },
      process: {
        env: {
          HOLOTES_E2E_CONTROL: "http://localhost",
          HOLOTES_E2E_CONTROL_TOKEN: "synthetic",
          HOLOTES_E2E_PROJECT: runId,
          HOLOTES_E2E_ENGINE_ID: "engine",
        },
      },
      fetch: async (url, { headers }) => {
        const operation = new URL(url).pathname.slice(1);
        sent.push([operation, Number(headers["x-holotes-control-budget-ms"])]);
        if (operation === "begin") now += 1000;
        if (operation === "open") now += 52000;
        if (operation === "audit") now += 300;
        return {
          ok: true,
          json: async () => ({
            epoch: 0,
            containers,
            handle: {
              ...containers,
              runId,
              generation,
              epoch: 1,
              database: "holotes_e2e_123456789abc",
              engineId: "engine",
              role: "holotes_e2e_observer",
              image: "sha256:" + "d".repeat(64),
            },
          }),
        };
      },
    },
    "test",
  );
  const [owner, ownerOptions] = fixtures.scenarioOwner;
  const [scenario, scenarioOptions] = fixtures.scenario;
  assert.equal(ownerOptions.timeout, 60000);
  assert.deepEqual(scenarioOptions, { auto: true, timeout: 60000 });
  const browser = {
    contexts: () => [
      {
        close: async () => {
          now += 500;
        },
      },
    ],
  };
  const info = {
    config: { workers: 1 },
    tags: ["@case-identity-admin"],
    status: "passed",
    expectedStatus: "passed",
  };
  await owner(
    { browser },
    async (scenarioOwner) => {
      await scenario(
        { browser, scenarioOwner },
        async () => {
          now += 90000;
          scenarioOwner.barrier = {
            cancel: async (deadline) => {
              assert.equal(deadline - now, 54690);
              now += 200;
            },
          };
        },
        info,
      );
    },
    info,
  );
  assert.deepEqual(sent, [
    ["begin", 55000],
    ["open", 54000],
    ["audit", 52990],
    ["close", 51990],
  ]);
});

// Exercise the real HTTP handler, SQL registry, cleanup and pinned-container
// checks. Only the external stand operations and initial clone are synthetic.
async function lifecycleStand(
  t,
  {
    listen = true,
    inspect,
    sql,
    transport,
    listed,
    checkServerLogs = async () => {},
  } = {},
) {
  const env = {};
  const diagnostic = {};
  const events = [];
  const owners = [];
  const engineReserves = [];
  const httpDone = Promise.withResolvers();
  const phaseFailure = new AbortController();
  const server = "a".repeat(64);
  const db = "b".repeat(64);
  const ownershipStates = [];
  const barriers = [];
  let stopped;
  const main = stage(55000);
  const start = await declarations(
    "./e2e.mjs",
    [
      "controlBudgetMs",
      "firstScenarioLogError",
      "failed",
      "failure",
      "stopBudgetMs",
      "beginPhase",
      "measured",
      "startControl",
      "readSqlRequest",
      "closeScenario",
      "cleanupScenario",
      "requireGracefulStop",
      "stopScenarioServer",
      "drainScenarioSql",
      "scenarioSql",
      "sqlCommand",
      "knownDatabase",
      "cloneName",
      "standDatabase",
      "template",
      "observerRole",
    ],
    {
      id: runId,
      main,
      env,
      phaseFailure,
      diagnostic,
      stage,
      randomUUID,
      ScenarioControl,
      ControlConflict,
      OpenRejected,
      createControlServer: (options, handler) =>
        createServer(options, (req, res) => {
          handler(req, res).then(httpDone.resolve, httpDone.reject);
        }),
      fixture: () => "synthetic",
      redact: String,
      describeError: (error) => ({ message: error.message }),
      docker: null,
      engine: { id: "engine" },
      origin: "https://example.test",
      sqlEngine: transport ?? {
        async execute(owner, budget, _origin, command) {
          const { argv } = command();
          events.push([owner.database, argv.at(-1), owner.marker]);
          return sql ? sql(budget) : owner.database;
        },
      },
      options: {},
      dbContainer: db,
      assertEngine: async (_docker, _engine, _options, _budget, followUpMs) => {
        engineReserves.push(followUpMs);
      },
      checkServerLogs,
      delay,
      join,
      removeBarrier: async (owner) => {
        if (owner) barriers.push(owner.epoch);
      },
      ownership: {
        set(database, state, details) {
          if (details.type === "database")
            ownershipStates.push([database, state]);
        },
        flush() {},
        reconciled() {},
        unresolved: () => [],
        snapshot: () => [],
        mutate: async (_name, _database, action) => action(),
      },
      openScenario: async (owner) => {
        stopped = false;
        owners.push(owner);
        owner.database = "holotes_e2e_" + String(owner.epoch).padStart(12, "0");
        owner.marker = runId + "/" + owner.generation + "/" + owner.epoch;
        owner.cloneStart = "acknowledged";
        owner.ready = true;
        owner.sql = new Set();
        owner.execs = new Map();
        owner.handle = {
          runId,
          engineId: "engine",
          image: "sha256:" + "d".repeat(64),
          web: "c".repeat(64),
          database: owner.database,
          generation: owner.generation,
          epoch: owner.epoch,
          server,
          db,
          role: "holotes_e2e_observer",
        };
        return { handle: owner.handle };
      },
      backendIdentity: async () => ({ container: server }),
      boundedCompose: async () => {
        events.push("stop");
        stopped = true;
      },
      engineCommand: async (budget, [command]) => {
        events.push(command);
        if (command === "ps") return stopped ? (listed ?? server) : server;
        assert.equal(command, "inspect");
        return stopped && inspect
          ? inspect(server, budget)
          : server + (stopped ? " exited 0 0" : " running 0 42");
      },
      assertNoClients: async (_budget, db) => events.push("clients " + db),
      boundedSql: async (budget, db, statement, marker, role) => {
        events.push([db, statement, marker]);
        assert.equal(role, undefined);
        return db;
      },
    },
    (file) => {
      // Keep the runner's finally and process exit in the same scope as cleanupScenario.
      const finalizers = file.statements.filter(
        (node) =>
          ts.isTryStatement(node) &&
          node.finallyBlock?.getText().includes("diagnostic.cleanup") &&
          node.finallyBlock.getText().includes("reportName") &&
          node.finallyBlock.getText().includes("savePublicDiagnostic"),
      );
      assert.equal(finalizers.length, 1);
      const finalizer = finalizers[0];
      const finalizerIndex = file.statements.indexOf(finalizer);
      const finalBlock = finalizer.finallyBlock;
      const exit = file.statements[finalizerIndex + 1];
      assert.ok(finalBlock);
      assert.ok(ts.isIfStatement(exit));
      assert.match(exit.expression.getText(), /failure\s*!==\s*undefined/);
      assert.match(exit.thenStatement.getText(), /process\.exitCode/);
      return `async () => {
        await startControl(${listen});
        const finalize = async (process, writeFile, removeProject, scenario) => {
          const console = { log() {}, error() {} };
          const standAttempted = true, secondaryErrors = [], temporaryImages = new Map();
          const outputDirectory = "synthetic";
          let finalCleanupErrors = [];
          const savePublicDiagnostic = async () => {};
          const extended = false, x1 = false, reportName = "acceptance.json";
          const checkpoint = () => {};
          let selection, pendingRuleJobProbe, ruleJobProbeCleanupError;
          ${finalBlock.getText()}
          ${exit.getText()}
        };
        return { lifecycle, control, controlErrors, finalize };
      }`;
    },
    "let lifecycle, control, scenario, sequence = 0; const controlErrors = [];",
  );
  const { lifecycle, control, controlErrors, finalize } = await start();
  t.after(async () => {
    if (control?.listening) {
      control.closeAllConnections();
      await new Promise((resolve) => control.close(resolve));
    }
    await lifecycle.freeze();
  });
  const send = (operation, extra = {}) =>
    lifecycle.submit(request(operation, extra), stage(55000));
  const post = (signal, query) =>
    fetch(env.HOLOTES_E2E_CONTROL + (query ? "/sql" : "/close"), {
      method: "POST",
      signal,
      body: JSON.stringify(query),
      headers: {
        "x-holotes-epoch": "1",
        authorization: "Bearer " + env.HOLOTES_E2E_CONTROL_TOKEN,
        "x-holotes-run": runId,
        "x-holotes-generation": generation,
        "x-holotes-control-budget-ms": "30000",
      },
    });
  return {
    send,
    finalize,
    env,
    closeHttp: (signal) => post(signal),
    sqlHttp: post,
    ownershipStates,
    barriers,
    httpDone: httpDone.promise,
    engineReserves,
    lifecycle,
    owners,
    events,
    diagnostic,
    controlErrors,
    phaseFailure,
  };
}

function clock(t) {
  let now = 0;
  const timers = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    timers.push({ end: now + ms, controller });
    return controller.signal;
  });
  return (ms) => {
    now += ms;
    for (const { end, controller } of timers)
      if (end <= now)
        controller.abort(new DOMException("Deadline elapsed", "TimeoutError"));
  };
}

test("INFRA.5 queued SQL consumes the same deadline and expires before dispatch", async (t) => {
  const advance = clock(t);
  const gate = Promise.withResolvers();
  const seen = [];
  const { control } = fixture({
    open: () => gate.promise,
    query: (_owner, query, budget) =>
      seen.push([query, budget.deadline, budget.trace]),
  });
  const opening = control.submit(request("open"), stage(55000));
  const submit = (query, ms) =>
    control.submit(request("sql", { epoch: "1", query }), {
      ...stage(ms),
      trace: { correlation: query },
    });
  const expired = assert.rejects(submit("expired", 900), {
    name: "TimeoutError",
  });
  const pending = submit("live", 3500);
  advance(1200);
  gate.resolve();
  await Promise.all([expired, opening, pending]);
  assert.deepEqual(seen, [
    ["live", 3500, { correlation: "live", queueMs: 1200, epoch: 1 }],
  ]);
  await control.submit(request("close"), stage(55000));
});

test(
  "INFRA.5 local cap interrupts a process under a live parent and preserves the first failure",
  { timeout: 20000 },
  async (t) => {
    const advance = clock(t);
    const parent = stage(55000);
    parent.trace = { correlation: generation, epoch: 1, queueMs: 1200 };
    const cap = stage(4000, parent);
    const result = await execute(
      process.execPath,
      ["-e", "console.log('started');setTimeout(()=>{},15000)"],
      {
        onOutput: (name) => {
          if (name === "stdout") advance(4000);
        },
      },
      cap,
      "identity",
    );
    assert.equal(parent.signal.aborted, false);
    assert.equal(result.outcome, "timeout");
    assert.equal(result.interruption, "timeout");
    assert.equal(result.closed, true);
    assert.equal(result.correlation, generation);
    assert.equal(result.epoch, 1);
    assert.equal(result.queueMs, 1200);
    assert.equal(result.parentRemainingMs, 51000);
    assert.equal(result.capRemainingMs, 0);
    assert.equal(result.budgetStartMs, 4000);
    const secondary = await execute(
      process.execPath,
      ["-e", "process.exit(2)"],
      {},
      stage(55000, parent),
      "cleanup",
    );
    assert.equal(secondary.outcome, "failed");
    assert.equal(secondary.budgetStartMs, 51000);
    assert.deepEqual(parent.trace.firstFailure, {
      phase: "identity",
      reason: "timeout",
      elapsedMs: 4000,
    });
  },
);

test("INFRA.10 no SQL spawn after Engine rejection or exhausted identity budget", async (t) => {
  const advance = clock(t);
  let actual = "foreign";
  let captures = 0;
  let spawns = 0;
  const assertEngine = await declarations(
    "./e2e-platform.mjs",
    ["assertEngine"],
    {
      capture: async (_docker, args, _options, _phase, parent, cap) => {
        captures++;
        assert.deepEqual(args, [
          "--host",
          "pinned",
          "info",
          "--format",
          "{{.ID}}",
        ]);
        assert.equal(cap, 4000);
        assert.equal(parent.deadline - performance.now(), 900);
        if (actual === "owned") advance(900);
        return actual;
      },
    },
    "assertEngine",
  );
  const run = await declarations(
    "./e2e.mjs",
    [
      "boundedSql",
      "sqlCommand",
      "engineCommand",
      "boundedCommand",
      "dockerArgs",
    ],
    {
      knownDatabase() {},
      docker: "synthetic",
      engine: { endpoint: "pinned", id: "owned" },
      options: {},
      endpoint: null,
      dbContainer: "a".repeat(64),
      assertEngine,
      execute: await declarations(
        "./e2e-process.mjs",
        ["execute", "remaining"],
        {
          windows: false,
          cache: undefined,
          spawn: () => {
            spawns++;
            throw new Error("unexpected spawn");
          },
        },
        "execute",
      ),
    },
    "boundedSql",
  );
  const sql = (budget = stage(900)) =>
    run(budget, "clone", "SELECT 1", "marker", "observer");
  // Only SQL exec and reap fit. Even the identity command must not start.
  const exhausted = { ...stage(2500), infrastructure: true };
  advance(500);
  await assert.rejects(
    sql(exhausted),
    /Deadline elapsed before Engine identity/,
  );
  assert.equal(captures, 0);
  assert.equal(exhausted.signal.aborted, false);
  assert.equal(exhausted.deadline, 2500);
  await assert.rejects(sql(), /Docker Engine identity changed/);
  actual = "owned";
  await assert.rejects(sql(), { name: "TimeoutError" });
  // The monotonic deadline may expire before the abort callback runs.
  await assert.rejects(
    sql({
      deadline: performance.now() + 900,
      signal: new AbortController().signal,
    }),
    /Deadline elapsed before spawn/,
  );
  assert.equal(captures, 3);
  assert.equal(spawns, 0);
});

test(
  "INFRA.5 HTTP disconnect cancels SQL, records correlation and leaves no pending reader",
  { timeout: 20000 },
  async (t) => {
    const entered = Promise.withResolvers();
    const stand = await lifecycleStand(t, {
      sql: (budget) =>
        new Promise((_resolve, reject) => {
          budget.signal.addEventListener(
            "abort",
            () => reject(budget.signal.reason),
            { once: true },
          );
          entered.resolve(budget);
        }),
    });
    const { handle } = await stand.send("open");
    const client = new AbortController();
    const disconnected = assert.rejects(
      stand.sqlHttp(client.signal, { handle, statement: "SELECT 1" }),
      { name: "AbortError" },
    );
    const operation = await entered.promise;
    client.abort();
    await Promise.all([disconnected, stand.httpDone]);
    assert.equal(operation.signal.aborted, true);
    assert.equal(stand.owners[0].sql.size, 0);
    const http = stand.diagnostic.lifecycle.find((e) => e.phase === "http");
    assert.equal(http.state, "disconnected");
    assert.equal(http.interruption, "cancelled");
    assert.equal(http.epoch, 1);
    assert.ok(http.queueMs >= 0);
    assert.deepEqual(stand.controlErrors, [
      {
        operation: "sql",
        correlation: http.correlation,
        message: "Worker disconnected",
      },
    ]);
    await stand.send("close");
  },
);

test(
  "INFRA.5 pinned Windows launcher reaps descendants and refuses invalid pins and replaced bytes",
  { skip: process.platform !== "win32", timeout: 60000 },
  async (t) => {
    const project =
      "holotes-e2e-" + randomUUID().replaceAll("-", "").slice(0, 12);
    const root = fileURLToPath(
      new URL("../../backend/.test-data/", import.meta.url),
    );
    await mkdir(root, { recursive: true });
    const directory = join(root, project);
    await mkdir(directory);
    t.after(() => rm(directory, { recursive: true, force: true }));
    const scratch = await mkdtemp(join(directory, "permissions-"));
    const command = windowsAclCommand(process.env, scratch);
    // Keep the controller's module cache private to this test.
    const controller = await declarations(
      "./e2e-process.mjs",
      ["cache", "digestPattern", "prepareLauncher", "launcherEnvironment"],
      { execute, processError, join, basename },
      "({prepareLauncher,launcherEnvironment})",
    );
    const proof = await controller.prepareLauncher(
      scratch,
      Buffer.from(command.args.at(-1), "base64").toString("utf16le"),
      command.env,
      stage(15000),
    );
    assert.match(aclResult(proof, 0), /^winps:/);
    const dll = join(scratch, "job.dll");
    const digest = createHash("sha256")
      .update(await readFile(dll))
      .digest("base64");
    const pin = basename(scratch) + ":" + digest;
    assert.deepEqual(controller.launcherEnvironment(), {
      HOLOTES_E2E_JOB_PIN: pin,
    });
    const env = {
      ...command.env,
      HOLOTES_E2E_PROJECT: project,
      HOLOTES_E2E_JOB_PIN: pin,
    };
    const worker = (overrides = {}) =>
      execute(
        process.execPath,
        [
          "-e",
          "console.log(process.env.HOLOTES_E2E_JOB_PIN || process.env.HOLOTES_PROCESS_REQUEST ? 'leaked' : 'started')",
        ],
        { env: { ...env, ...overrides }, joinedGroup: true },
        stage(12000),
        "worker",
      );
    for (const bad of [
      "",
      "../" + pin,
      pin + ":extra",
      basename(scratch) + ":invalid",
    ])
      await assert.rejects(
        worker({ HOLOTES_E2E_JOB_PIN: bad }),
        /invalid worker launcher pin/,
      );
    await assert.rejects(
      worker({ HOLOTES_E2E_PROJECT: "../" + project }),
      /invalid worker launcher pin/,
    );
    const ok = await worker();
    assert.equal(ok.outcome, "passed");
    assert.equal(ok.stdout.trim(), "started");
    for (const field of [
      "launcherSpawnMs",
      "launcherSetupMs",
      "childSpawnMs",
      "childRunMs",
      "drainMs",
    ])
      assert.ok(ok[field] >= 0, field);
    await cancelTree({ env, joinedGroup: true });
    const wrongPin =
      basename(scratch) + ":" + Buffer.alloc(32).toString("base64");
    const mismatch = await worker({ HOLOTES_E2E_JOB_PIN: wrongPin });
    assert.equal(mismatch.code, 125);
    assert.equal(mismatch.stdout, "");
    const changed = Buffer.from("synthetic replacement");
    await writeFile(dll, changed);
    const rejected = await worker();
    assert.equal(rejected.code, 125);
    assert.equal(rejected.outcome, "failed");
    assert.equal(rejected.stdout, "");
    assert.equal(rejected.timingIncomplete, true);
    assert.deepEqual(await readFile(dll), changed);
  },
);

test("INFRA.5 readiness retries only a correlated transient failure and rechecks the route and backend", async (t) => {
  const advance = clock(t);
  t.mock.method(Date, "now", () => performance.now());
  const temporary = {
    status: 503,
    body: '{"code":"database_unavailable"}',
    requestId: "a".repeat(32),
  };
  const ready = {
    status: 200,
    body: '{"status":"ready"}',
    requestId: "b".repeat(32),
  };
  const tls = new Error("TLS rejected");
  async function probe(
    responses,
    { badEvent = false, changeAt = 0, connection = "t" } = {},
  ) {
    const diagnostic = {};
    const calls = [];
    let attempt = 0,
      identities = 0;
    const owner = { epoch: 1, server: "server" };
    const budget = stage(55000);
    budget.trace = { correlation: generation };
    const wait = await declarations(
      "./e2e.mjs",
      ["waitReady"],
      {
        diagnostic,
        process: { platform: "win32" },
        stage,
        webContainer: "web",
        dbContainer: "db",
        engine: { id: "engine" },
        origin: "https://localhost",
        docker: "synthetic",
        options: {},
        dockerArgs: (a) => a,
        resolveWebPort: async () => {
          calls.push("route");
        },
        backendIdentity: async () => {
          calls.push("identity");
          return {
            container: ++identities === changeAt ? "foreign" : "server",
            address: "127.0.0.1",
          };
        },
        engineCommand: async () => {
          calls.push("ca");
          return "ca";
        },
        trustedHealth: async () => {
          calls.push("https");
          const response = responses[attempt++];
          if (response instanceof Error) throw response;
          return response;
        },
        execute: async (_docker, args) => {
          calls.push("logs:" + args.at(-1));
          const response = responses[attempt - 1];
          return {
            outcome: "passed",
            stderr: "",
            stdout: JSON.stringify({
              fields: { message: "http response", status: response.status },
              span: {
                request_id: badEvent ? "c".repeat(32) : response.requestId,
              },
            }),
          };
        },
        delay: async (ms) => {
          calls.push(ms);
          advance(ms);
        },
        boundedSql: async () => {
          calls.push("sql");
          return connection;
        },
      },
      "waitReady",
    );
    const run = () => wait("clone", image, budget, owner);
    return { calls, diagnostic, run };
  }
  const success = await probe([temporary, ready]);
  assert.equal(await success.run(), "server");
  const path = ["route", "identity", "ca", "https", "logs:server"];
  assert.deepEqual(
    success.calls,
    path.concat(500, path, "sql", "identity", "route"),
  );
  assert.deepEqual(success.diagnostic.readinessRetries, [
    {
      correlation: generation,
      epoch: 1,
      attempt: 1,
      requestId: temporary.requestId,
      reason: "database_unavailable",
      elapsedMs: 0,
    },
  ]);
  assert.equal(success.diagnostic.readiness[0].requestId, ready.requestId);
  for (const [response, options, error] of [
    [tls, {}, /TLS rejected/],
    [
      { ...temporary, body: '{"code":"schema_incompatible"}' },
      {},
      /without a valid/,
    ],
    [{ ...temporary, requestId: "invalid" }, {}, /without a valid/],
    [temporary, { badEvent: true }, /no matching event/],
    [ready, { badEvent: true }, /no matching event/],
    [ready, { changeAt: 1 }, /Backend changed/],
    [ready, { changeAt: 2 }, /Backend changed/],
    [ready, { connection: "f" }, /no matching PostgreSQL/],
  ]) {
    const failure = await probe([response, ready], options);
    await assert.rejects(failure.run(), error);
    assert.ok(!failure.calls.includes(500));
    assert.ok(failure.calls.filter((call) => call === "https").length <= 1);
    assert.equal(failure.diagnostic.readiness, undefined);
  }
  const mixed = await probe([temporary, tls]);
  await assert.rejects(mixed.run(), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /database_unavailable/);
    assert.equal(error.errors[1], tls);
    return true;
  });
  const exhausted = await probe(Array(60).fill(temporary));
  await assert.rejects(exhausted.run(), (error) => {
    assert.match(error.cause.message, /database_unavailable/);
    return true;
  });
  assert.equal(exhausted.diagnostic.readinessRetries.length, 60);
  assert.ok(!exhausted.calls.includes("sql"));
});

async function cleanupProbe(advance, mode) {
  const ownership = new Ownership();
  const id = "holotes-e2e-123456789abc";
  const projectLabel = "label=com.docker.compose.project=" + id;
  const errors = [],
    events = [];
  const primary = new Error("down timed out");
  const parent = stage(65000, stage(mode === "short" ? 52500 : 110000));
  const remove = await declarations(
    "./e2e.mjs",
    ["stopBudgetMs", "inspectProject", "removeProject"],
    {
      stage,
      ownership,
      id,
      projectLabel,
      projectResources,
      inventoryProject: inspectProject,
      removalConfirmed,
      docker: "synthetic",
      engine: { endpoint: "pinned", id: "owned" },
      options: {},
      assertEngine: await declarations(
        "./e2e-platform.mjs",
        ["assertEngine"],
        {
          capture: async (_docker, _args, _options, _phase, budget, cap) => {
            events.push(["engine", budget.deadline, cap]);
            if (budget === parent && mode === "engine") return "foreign";
            advance(4000);
            return "owned";
          },
        },
        "assertEngine",
      ),
      boundedCompose: async (budget, args) => {
        events.push(["down", budget.deadline, ...args]);
        advance(35000);
        if (mode === "initial") return;
        throw primary;
      },
      engineCommand: async (budget, args, label) => {
        events.push([label, budget.deadline, args.at(-1)]);
        if (label.startsWith("remove")) {
          advance(3500);
          return "";
        }
        const final = budget.deadline > parent.deadline - 8000;
        if (label === "list project volumes") {
          advance(4000);
          if (final && mode === "late") advance(10000);
          if (final && mode === "missing")
            throw new Error("volume inventory missing");
          if (final && mode === "residual") return "remaining";
          if (
            !final &&
            mode === "initial" &&
            !events.some((e) => e[0] === "down")
          )
            throw new Error("initial volume inventory missing");
          if (!final && mode !== "initial") return "owned";
        }
        return "";
      },
      delay: async (ms) => advance(ms),
    },
    "removeProject",
  );
  if (mode === "unknown")
    await assert.rejects(
      ownership.mutate("create", id, async () => {
        throw primary;
      }),
    );
  return {
    run: () => remove(parent, errors),
    events,
    errors,
    primary,
    ownership,
    id,
    projectLabel,
  };
}

test("INFRA.5 delayed down leaves a fresh Engine check and all three final lists, retaining the original error", async (t) => {
  const probe = await cleanupProbe(clock(t), "empty");
  await probe.run();
  const { events, errors, primary, ownership, id, projectLabel } = probe;
  assert.deepEqual(errors, [primary]);
  assert.deepEqual(
    events.filter(([name]) => !name.startsWith("list")),
    [
      // Work ends at 57000. Reserve lists, down and reap before the first check.
      ["engine", 17000, 6000],
      ["down", 43000, "down", "--volumes", "--remove-orphans"],
      ["engine", 52000, 6000],
      ["remove project volumes", 54500, "owned"],
      ["engine", 65000, 4000],
    ],
  );
  assert.deepEqual(
    events.slice(-3),
    projectResources.map(({ type }) => [
      "list project " + type,
      62750,
      projectLabel,
    ]),
  );
  assert.equal(ownership.resources.get(id).state, "removed");
  assert.deepEqual(ownership.unresolved(), []);
});

test("INFRA.5 short parent skips fallback but still verifies after down", async (t) => {
  const probe = await cleanupProbe(clock(t), "short");
  await probe.run();
  assert.deepEqual(
    probe.events.filter(([name]) => name === "engine"),
    [
      // 52500 - 8000 final verification - 35000 down - 4000 lists - 1000 reap.
      ["engine", 4500, 4500],
      ["engine", 52500, 4000],
    ],
  );
  assert.ok(!probe.events.some(([name]) => name.startsWith("remove")));
  assert.deepEqual(probe.errors, [probe.primary]);
  assert.equal(probe.ownership.resources.get(probe.id).state, "removed");
});

for (const mode of ["missing", "residual", "unknown", "engine", "late"]) {
  test("INFRA.5 cleanup unconfirmed after delayed down: " + mode, async (t) => {
    const probe = await cleanupProbe(clock(t), mode);
    await assert.rejects(probe.run(), /Project cleanup unconfirmed/);
    assert.ok(
      probe.events.some(([name, end]) => name === "engine" && end === 65000),
    );
    assert.equal(probe.errors[0], probe.primary);
    assert.notEqual(probe.ownership.resources.get(probe.id)?.state, "removed");
  });
}

test("INFRA.5 initial inventory error survives an empty final inventory", async (t) => {
  const probe = await cleanupProbe(clock(t), "initial");
  await probe.run().catch((error) => probe.errors.push(error));
  assert.ok(
    probe.events.some(
      ([name, end]) => name === "list project volumes" && end > 57000,
    ),
  );
  assert.ok(
    probe.errors.some((error) =>
      error.message.includes("initial volume inventory missing"),
    ),
  );
});

test("direct lifecycle freezes and drains without a listener or bearer", async (t) => {
  const { env, send, finalize, lifecycle } = await lifecycleStand(t, {
    listen: false,
  });
  assert.equal(env.HOLOTES_E2E_CONTROL, undefined);
  assert.equal(env.HOLOTES_E2E_CONTROL_TOKEN, undefined);
  const abort = new AbortController();
  const result = new Promise((resolve) =>
    abort.signal.addEventListener("abort", resolve),
  );
  const freeze = t.mock.method(lifecycle, "freeze");
  await finalize(
    {},
    async () => {},
    async () => assert.ok(abort.signal.aborted),
    { sql: [{ abort, result }] },
  );
  assert.ok(abort.signal.aborted);
  assert.equal(freeze.mock.callCount(), 1);
  assert.throws(() => send("begin"), ControlConflict);
});

const stopEvents = ["ps", "inspect", "stop", "ps", "inspect"];

test("R3.LC.6: first generation log failure survives successful final logs and cleanup", async (t) => {
  const failure = new Error("synthetic first generation log failure");
  const checks = [];
  const { send, lifecycle, events, finalize, engineReserves } =
    await lifecycleStand(t, {
      checkServerLogs: async (_budget, suffix) => {
        checks.push(suffix);
        if (checks.length === 1) throw failure;
      },
    });
  await send("open");
  await send("close");
  await lifecycle.finishPhase(stage(5000));
  const child = { exitCode: 0 };
  let report;
  await finalize(
    child,
    async (_path, content) => {
      report = JSON.parse(content);
    },
    async () => events.push("remove project"),
  );
  assert.deepEqual(checks, ["-holotes_e2e_000000000001-0", "-final"]);
  // Normal stop reserves Compose and confirmation. Final logs use short identity.
  assert.deepEqual(engineReserves, [2000 + 7500, undefined]);
  assert.deepEqual(events, [
    ...stopEvents,
    ["holotes_e2e_000000000001", "SELECT 1", runId + "/" + generation + "/1"],
    "clients holotes_e2e_000000000001",
    ["postgres", "DROP DATABASE holotes_e2e_000000000001", undefined],
    "remove project",
  ]);
  assert.deepEqual(
    report.lifecycle
      .filter((e) => ["logs", "barrier", "close"].includes(e.phase))
      .map((e) => [e.phase, e.state]),
    [
      ["close", "passed"],
      ["logs", "failed"],
      ["barrier", "passed"],
    ],
  );
  assert.deepEqual(report.controlErrors, [
    { generation, phase: "scenario-logs", message: failure.message },
  ]);
  assert.deepEqual(report.primaryError, { message: failure.message });
  assert.equal(report.status, "failed");
  assert.equal(report.exitCode, 1);
  assert.equal(child.exitCode, report.exitCode);
  assert.equal(report.cleanup, "passed");
  assert.deepEqual(report.cleanupErrors, []);
});

test(
  "R3.LC.3: HTTP disconnect during inspect keeps one close and isolates the next generation",
  { timeout: 10000 },
  async (t) => {
    const inspecting = Promise.withResolvers();
    const release = Promise.withResolvers();
    const stand = await lifecycleStand(t, {
      inspect: async (server, budget) => {
        inspecting.resolve(budget);
        await release.promise;
        budget.signal.throwIfAborted();
        return server + " exited 0 0";
      },
    });
    const { send, events, diagnostic, lifecycle } = stand;
    assert.deepEqual(await send("begin"), { epoch: 0 });
    const first = await send("open");
    const client = new AbortController();
    const disconnected = assert.rejects(stand.closeHttp(client.signal), {
      name: "AbortError",
    });
    try {
      const inspection = await inspecting.promise;
      client.abort();
      await disconnected;
      await stand.httpDone;
      assert.equal(
        diagnostic.lifecycle.find((e) => e.phase === "http").state,
        "disconnected",
      );
      assert.equal(inspection.signal.aborted, false);
      assert.deepEqual(events, stopEvents);
      // Fill the four lifecycle slots including the accepted close. A retry
      // must join it even when a separate queued operation would be refused.
      const begin = () => send("begin", { generation: otherGeneration });
      const queued = [begin(), begin(), begin()];
      assert.throws(begin, /queue is full/);
      const repeat = send("close");
      release.resolve();
      assert.deepEqual(await repeat, {});
      assert.deepEqual(await Promise.all(queued), Array(3).fill({ epoch: 1 }));
    } finally {
      client.abort();
      release.resolve();
    }
    assert.deepEqual(events, [
      ...stopEvents,
      ["holotes_e2e_000000000001", "SELECT 1", runId + "/" + generation + "/1"],
      "clients holotes_e2e_000000000001",
      ["postgres", "DROP DATABASE holotes_e2e_000000000001", undefined],
    ]);
    const second = await send("open", {
      generation: otherGeneration,
      epoch: "1",
    });
    assert.equal(second.handle.epoch, 2);
    assert.notEqual(second.handle.database, first.handle.database);
    await send("close");
    const current = { generation: otherGeneration, epoch: "2" };
    const query = {
      handle: first.handle,
      statement: "SELECT current_database()",
    };
    await assert.rejects(send("sql", { epoch: "1", query }), ControlConflict);
    await assert.rejects(send("sql", { ...current, query }), ControlConflict);
    const { result } = await send("sql", {
      ...current,
      query: { ...query, handle: second.handle },
    });
    assert.equal(await result, "holotes_e2e_000000000002");
    await send("close", current);
    await lifecycle.finishPhase(stage(5000));
    assert.deepEqual(
      diagnostic.lifecycle
        .filter((e) => e.phase === "close")
        .map((e) => [e.generation, e.state]),
      [
        [generation, "passed"],
        [otherGeneration, "passed"],
      ],
    );
    assert.deepEqual(events.at(-1), [
      "postgres",
      "DROP DATABASE holotes_e2e_000000000002",
      undefined,
    ]);
    assert.deepEqual(stand.controlErrors, [
      {
        operation: "close",
        message: "Worker disconnected",
        correlation: diagnostic.lifecycle.find(
          (e) => e.phase === "http" && e.state === "disconnected",
        ).correlation,
      },
    ]);
    assert.equal(stand.phaseFailure.signal.aborted, false);
  },
);

test(
  "R3.LC.3: close cancels registered SQL and waits for settlement before stop",
  { timeout: 10000 },
  async (t) => {
    const started = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { send, events, owners } = await lifecycleStand(t, {
      sql: async ({ signal }) => {
        signal.addEventListener(
          "abort",
          () => cancelled.resolve(signal.reason),
          { once: true },
        );
        started.resolve();
        await release.promise;
        signal.throwIfAborted();
      },
    });
    const { handle } = await send("open");
    const query = { handle, statement: "SELECT pending" };
    const { result } = await send("sql", { epoch: "1", query });
    await started.promise;
    const rejected = assert.rejects(result, /Scenario lifecycle changed/);
    const closing = send("close");
    const late = assert.rejects(
      send("sql", { epoch: "1", query }),
      ControlConflict,
    );
    try {
      assert.match(
        (await cancelled.promise).message,
        /Scenario lifecycle changed/,
      );
      assert.equal(owners[0].sql.size, 1);
      assert.equal(events.length, 1);
    } finally {
      release.resolve();
    }
    await Promise.all([closing, rejected, late]);
    assert.equal(owners[0].sql.size, 0);
    assert.deepEqual(events.slice(1, 6), stopEvents);
    assert.deepEqual(events.at(-1), [
      "postgres",
      "DROP DATABASE holotes_e2e_000000000001",
      undefined,
    ]);
  },
);

for (const replacement of [false, true]) {
  test(`R3.LC.3: abandoned worker, replacement=${replacement}, recovery remains a phase failure`, async (t) => {
    const { send, lifecycle, phaseFailure, events, controlErrors, owners } =
      await lifecycleStand(t);
    await send("open");
    if (replacement) {
      await assert.rejects(
        send("begin", { generation: otherGeneration }),
        /Previous scenario was not closed/,
      );
      assert.equal(phaseFailure.signal.aborted, true);
      assert.equal(controlErrors[0].phase, "worker-lost");
      assert.throws(
        () => send("open", { generation: otherGeneration, epoch: "1" }),
        OpenRejected,
      );
    }
    assert.deepEqual(events, []);
    await assert.rejects(
      lifecycle.finishPhase(stage(55000)),
      /Recovered an abandoned scenario/,
    );
    assert.equal(owners.length, 1);
    assert.deepEqual(events.at(-1), [
      "postgres",
      "DROP DATABASE holotes_e2e_000000000001",
      undefined,
    ]);
    assert.throws(
      () => send("begin", { generation: otherGeneration }),
      ControlConflict,
    );
  });
}

test("R3.LC.3: exited foreign backend cannot confirm stop, no DROP, retry or cascading open", async (t) => {
  const { send, lifecycle, phaseFailure, events, controlErrors, owners } =
    await lifecycleStand(t, {
      listed: "b".repeat(64),
      inspect: () => "b".repeat(64) + " exited 0 0",
    });
  await send("open");
  const failure = assert.rejects(send("close"), (error) => {
    assert.equal(error, phaseFailure.signal.reason);
    assert.match(error.errors[0].message, /Owned server is still running/);
    return true;
  });
  const blocked = assert.rejects(
    send("begin", { generation: otherGeneration }),
    /Scenario phase failed/,
  );
  await Promise.all([failure, blocked]);
  await assert.rejects(send("close"), /Scenario phase failed/);
  await assert.rejects(
    send("open", { generation: otherGeneration, epoch: "1" }),
    OpenRejected,
  );
  await assert.rejects(
    lifecycle.finishPhase(stage(5000)),
    /cleanup unconfirmed/,
  );
  assert.equal(owners.length, 1);
  assert.equal(owners[0].database, "holotes_e2e_000000000001");
  assert.deepEqual(events, stopEvents);
  assert.deepEqual(
    controlErrors.map((e) => [e.generation, e.phase]),
    [[generation, "close"]],
  );
});

function directStand(actions = {}) {
  const runId = "holotes-e2e-0123456789ab";
  const { handle } = fixtureOwner();
  const { control: lifecycle, calls } = fixture(
    {
      async open(owner) {
        const { generation, epoch } = owner;
        owner.handle = { ...handle, runId, generation, epoch };
        return { containers: handle, handle: owner.handle };
      },
      ...actions,
    },
    runId,
  );
  return {
    calls,
    lifecycle,
    ownership: new Ownership(),
    cleanupErrors: [],
    env: { HOLOTES_E2E_PROJECT: runId },
    engine: { id: handle.engineId },
    parent: stage(5000),
    observe: () => {},
  };
}

test("direct worker rejects missing barrier and closes the clone", async () => {
  const stand = directStand();
  stand.ruleJobImage = fixtureOwner().handle.image;
  await assert.rejects(runCheck("c2-worker-stop", stand), {
    code: "ERR_ASSERTION",
  });
  assert.deepEqual(stand.calls, ["open", "close"]);
});

test("direct stop failure cannot be hidden by a matching ack", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "holotes-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runId = randomUUID(),
    job = randomUUID();
  const line = `${runId} ${job} ${randomUUID()} 321 ${Date.now()} 10000 45 2 2\n`;
  await writeFile(join(directory, "ready"), line);
  const gate = ruleJobBarrier({ directory, runId }, async () => {
    await writeFile(join(directory, "ack"), line + "stopped 1\n");
    throw new Error("stop failed");
  });
  await gate.waitReady(job);
  await assert.rejects(gate.stopAndObserve(), /stop failed/);
  assert.equal(gate.diagnosticsSafe, false);
});

test("release still requires independent visibility of succeeded", async () => {
  let reads = 0;
  await assert.rejects(
    expectCommittedJob(
      async () => {
        reads++;
        return "running";
      },
      randomUUID(),
      performance.now() + 100,
    ),
    /succeeded/,
  );
  assert.ok(reads > 0);
});

test("direct handle requires a working HTTP control after all conflicts", async (t) => {
  let valid = 409,
    sql = "1",
    calls = 0;
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    assert.ok(url.endsWith("/sql"));
    const { handle, statement } = JSON.parse(body);
    assert.equal(statement, "SELECT 1");
    if (++calls % 12) return new Response(null, { status: 409 });
    assert.equal(handle.role, "holotes_e2e_observer");
    return Response.json({ sql }, { status: valid });
  });
  const run = () =>
    runCheck("c2-handle", directStand({ query: async () => "1" }));
  await assert.rejects(run(), { code: "ERR_ASSERTION" });
  valid = 200;
  await run();
  sql = "0";
  await assert.rejects(run(), { code: "ERR_ASSERTION" });
  assert.equal(calls, 36);
});

test("direct bootstrap cleanup survives cancellation and preserves primary failure", async () => {
  for (const fault of ["cancel", "rm", "foreign", "unknown", "lost reply"]) {
    const stand = directStand({ query: async () => "state" });
    const abort = new AbortController();
    stand.parent.signal = abort.signal;
    const primary = new Error("probe interrupted");
    const id = "e".repeat(64);
    let identity,
      removed = false;
    stand.command = async (limit, op, ...args) => {
      limit.signal.throwIfAborted();
      if (op === "create") {
        const label = args[args.indexOf("--label") + 1].split("=")[1];
        identity = [
          id,
          fixtureOwner().handle.image,
          fault === "foreign" ? "other" : label,
        ].join(" ");
        if (fault === "unknown" || fault === "lost reply") throw primary;
        abort.abort(primary);
        return { stdout: id };
      }
      if (op === "inspect") {
        if (fault === "unknown" || removed)
          throw Object.assign(new Error(), { stderr: "No such container" });
        return { stdout: identity };
      }
      assert.equal(op, "rm");
      assert.deepEqual(args, ["-f", id]);
      if (fault === "rm") throw new Error("remove failed");
      removed = true;
      return { stdout: id };
    };
    await assert.rejects(
      runCheck("c2-bootstrap-errors", stand),
      (error) => error === primary,
    );
    assert.equal(removed, fault === "cancel" || fault === "lost reply");
    assert.equal(stand.cleanupErrors.length, removed ? 0 : 1);
    assert.equal(stand.ownership.unresolved().length > 0, !removed);
    assert.equal(stand.calls.at(-1), "close");
  }
});

test("direct close failure is reported separately from the original error", async () => {
  for (const failQuery of [true, false]) {
    const stand = directStand({
      async query() {
        if (failQuery) throw new Error("primary");
        return "1";
      },
      async close() {
        throw new Error("private details");
      },
    });
    await assert.rejects(
      runCheck("c2-bootstrap-state", stand),
      failQuery ? /primary/ : /close failed/,
    );
    assert.deepEqual(
      stand.cleanupErrors.map((e) => e.message),
      ["c2-bootstrap-state: close failed"],
    );
  }
});

test("direct SQL checks the original database after restart and closes on failure", async () => {
  let fault;
  const stand = directStand({
    restart(owner) {
      if (fault === "changed")
        owner.handle.database = "holotes_e2e_000000000002";
    },
    async query({ handle }, { statement }) {
      if (statement.includes("1/0"))
        throw new Error(fault === "transport" ? fault : "Scenario SQL failed");
      return statement === "SELECT 42"
        ? "42"
        : handle.database + "|" + handle.role;
    },
  });
  const { lifecycle, calls } = stand;
  const run = () => runCheck("c2-sql", stand);
  await run();
  const normal = ["open", "query", "query", "restart", "query", "close"];
  fault = "changed";
  await assert.rejects(run, { code: "ERR_ASSERTION" });
  fault = "transport";
  await assert.rejects(run, /transport/);
  await lifecycle.finishPhase(stage(5000));
  assert.deepEqual(calls, [...normal, ...normal, "open", "query", "close"]);
});

test("R3.LC.3: phase failure interrupts the browser and cleanup retains the primary failure", async () => {
  const file = ts.createSourceFile(
    "e2e.mjs",
    await readFile(new URL("./e2e.mjs", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const body = file.statements.find(
    (node) =>
      ts.isFunctionDeclaration(node) && node.name?.text === "exerciseUi",
  ).body;
  const loop = body.statements.find(
    (node) =>
      ts.isForOfStatement(node) && node.expression.getText() === "workload",
  );
  const parent = body.statements.find(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (item) => item.name.getText() === "parent",
      ),
  );
  // Only the workload loop, after setup and auth-prep. Simulate a process
  // exit distinct from the lifecycle error and a secondary recovery error.
  const executeWorkload = new Function(
    "checks",
    "infrastructure",
    "main",
    "phaseFailure",
    "browser",
    "lifecycle",
    "stage",
    "controlErrors",
    "describeError",
    "diagnostic",
    `return async (phases, workload, controlBudgetMs) => {
      ${parent.getText()}
      ${loop.getText()}
    };`,
  );
  const phaseFailure = new AbortController();
  const primary = new Error("worker lost");
  const events = [];
  const run = executeWorkload(
    checks,
    async (name) => events.push(name),
    stage(55000),
    phaseFailure,
    async (_list, phase, ids, parent) => {
      assert.deepEqual(ids, ["banking-statement"]);
      events.push(phase);
      phaseFailure.abort(primary);
      events.push(parent.signal.reason);
      throw new Error("browser exited");
    },
    {
      async finishPhase(budget) {
        events.push(budget.signal.aborted);
        throw new Error("recovery failed");
      },
    },
    stage,
    [],
    (error) => ({ message: error.message }),
    {},
  );
  const phases = {
    functional: ["banking-statement", "c2-close"],
    rules: ["rules"],
  };
  await assert.rejects(
    run(phases, Object.keys(phases), 55000),
    (error) => error === primary,
  );
  assert.deepEqual(events, ["c2-close", "functional", primary, false]);
});

for (const lostStart of [false, true]) {
  test(
    "LOAD.4 close drains IPC before stop, lost start=" + lostStart,
    { timeout: 10000 },
    async (t) => {
      const f = await ipcEngine(t);
      const transport = await f.prepare();
      const stand = await lifecycleStand(t, { transport });
      const { send, events, owners, barriers, ownershipStates } = stand;
      const { handle } = await send("open");
      const owner = owners[0];
      const entered = Promise.withResolvers();
      f.intercept = (c, s) => {
        if (c.phase === (lostStart ? "start" : "create")) {
          if (lostStart) s.write(f.start);
          else entered.resolve();
          return true;
        }
        if (c.phase === "inspect") events.push(["reconcile", owner.sql.size]);
      };
      const query = { handle, statement: "SELECT pending" };
      f.onUpgrade = () => entered.resolve();
      const { result } = await send("sql", { epoch: "1", query });
      await Promise.race([entered.promise, result]);
      assert.equal(owner.execs.size, lostStart ? 1 : 0);
      const cancelled = assert.rejects(
        result,
        lostStart ? /start cancelled/ : /create cancelled/,
      );
      const closing = send("close");
      if (lostStart) {
        await assert.rejects(closing, (error) => {
          assert.match(error.errors[0].message, /SQL cleanup incomplete/);
          return true;
        });
        assert.equal(stand.phaseFailure.signal.reason, owner.sqlUnconfirmed);
        assert.match(owner.sqlUnconfirmed.message, /start cancelled/);
        assert.equal(owner.sqlIncomplete, true);
        assert.equal(owner.execs.size, 1);
        assert.equal(owner.database, handle.database);
        assert.deepEqual(ownershipStates, [[handle.database, "incomplete"]]);
        assert.deepEqual(events, [["reconcile", 0], ...stopEvents]);
        await assert.rejects(
          send("open", { generation: otherGeneration, epoch: "1" }),
          OpenRejected,
        );
        await assert.rejects(send("close"), /phase failed/);
      } else {
        await closing;
        assert.deepEqual(events, [
          ...stopEvents,
          [handle.database, "SELECT 1", owner.marker],
          "clients " + handle.database,
          ["postgres", "DROP DATABASE " + handle.database, undefined],
        ]);
      }
      await cancelled;
      assert.deepEqual(barriers, [1]);
      assert.equal(owner.sql.size, 0);
      assert.equal(f.clients.size, 0);
      assert.equal(
        f.calls.filter((c) => c.phase === "start").length,
        lostStart ? 1 : 0,
      );
    },
  );
}

test(
  "LOAD.4 HTTP disconnect after EOF discards stdout and reconciles before DROP",
  { timeout: 10000 },
  async (t) => {
    const f = await ipcEngine(t);
    const stand = await lifecycleStand(t, { transport: await f.prepare() });
    const { handle } = await stand.send("open");
    const owner = stand.owners[0],
      entered = Promise.withResolvers();
    let inspections = 0;
    f.intercept = (c) => {
      if (c.phase !== "inspect") return;
      if (++inspections === 1) {
        entered.resolve();
        return true;
      }
      stand.events.push(["reconcile", owner.sql.size]);
    };
    const client = new AbortController();
    const pending = stand.sqlHttp(client.signal, {
      handle,
      statement: "SELECT 'never deliver'",
    });
    await Promise.race([entered.promise, pending]);
    const disconnected = assert.rejects(pending, { name: "AbortError" });
    client.abort();
    await Promise.all([disconnected, stand.httpDone]);
    assert.equal(owner.sql.size, 0);
    assert.equal(owner.execs.size, 1);
    assert.match(owner.sqlUnconfirmed.message, /inspect cancelled/);
    const http = stand.diagnostic.lifecycle.find((e) => e.phase === "http");
    assert.equal(http.state, "disconnected");
    assert.equal(http.interruption, "cancelled");
    assert.deepEqual(stand.controlErrors, [
      {
        operation: "sql",
        correlation: http.correlation,
        message: "SQL Engine inspect cancelled",
      },
    ]);
    assert.equal(f.diagnostic.sqlEngine.at(-1).correlation, http.correlation);
    await assert.rejects(
      stand.send("sql", {
        epoch: "1",
        query: { handle, statement: "SELECT 1" },
      }),
      ControlConflict,
    );
    await stand.send("close");
    assert.equal(inspections, 2);
    assert.equal(owner.execs.size, 0);
    assert.equal(owner.sqlUnconfirmed, undefined);
    assert.equal(f.calls.filter((c) => c.phase === "start").length, 1);
    assert.deepEqual(stand.events, [
      ["reconcile", 0],
      ...stopEvents,
      [handle.database, "SELECT 1", owner.marker],
      "clients " + handle.database,
      ["postgres", "DROP DATABASE " + handle.database, undefined],
    ]);
  },
);
