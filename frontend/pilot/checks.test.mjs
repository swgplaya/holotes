// SPDX-License-Identifier: AGPL-3.0-only
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withinResponses } from "../e2e/job-stories.ts";
import {
  pilotOwner,
  registerUp,
  readResults,
  tabs,
  clear,
  checkReport,
  checkInventory,
  owned,
  committed,
} from "./checks.mjs";
import { Ownership, removalConfirmed } from "../scripts/e2e-ownership.mjs";
test("one complete result per story in the requested order", async (t) => {
  const job = () => ({
    actor: randomUUID(),
    session: randomUUID(),
    id: randomUUID(),
    key: randomUUID(),
  });
  const jobs = {
    [tabs]: job(),
    [clear]: {
      ...job(),
      currentSession: randomUUID(),
      requestId: "a".repeat(32),
      revision: "0",
    },
  };
  const result = {
    retry: 0,
    workerIndex: 0,
    startTime: new Date(1).toISOString(),
    status: "passed",
    errors: [],
  };
  const project = { id: "chromium", name: "chromium" };
  const file = "jobs.spec.ts";
  const attempt = {
    projectName: "chromium",
    projectId: "chromium",
    expectedStatus: "passed",
    status: "expected",
    results: [result],
  };
  const spec = { file, title: tabs, ok: true, tests: [attempt] };
  const second = structuredClone({ ...spec, title: clear });
  const secondResult = second.tests[0].results[0];
  secondResult.startTime = new Date(2).toISOString();
  const suite = { file, specs: [spec, second] };
  const report = {
    config: { projects: [project] },
    suites: [suite],
    errors: [],
    stats: { expected: 2, skipped: 0, flaky: 0, unexpected: 0 },
  };
  const check = (patch = {}, data = jobs) =>
    checkReport({ ...report, ...patch }, [tabs, clear], data);
  check();
  secondResult.startTime = new Date(0).toISOString();
  assert.throws(() => check());
  checkReport(
    { ...report, suites: [{ file, specs: [second, spec] }] },
    [clear, tabs],
    jobs,
  );
  secondResult.startTime = new Date(2).toISOString();
  const single = {
    ...report,
    suites: [{ file, specs: [spec] }],
    stats: { ...report.stats, expected: 1 },
  };
  checkReport(single, [tabs], { [tabs]: jobs[tabs] });
  const dir = await mkdtemp(join(tmpdir(), "pilot-check-"));
  t.after(() => rm(dir, { recursive: true }));
  const save = (name, value) =>
    writeFile(join(dir, name + ".json"), JSON.stringify(value));
  await save("report", single);
  await save(tabs, jobs[tabs]);
  await readResults(dir, [tabs]);
  await save(clear, jobs[clear]);
  await assert.rejects(readResults(dir, [tabs]));
  await save("report", { ...single, suites: [{ file, specs: [second] }] });
  await assert.rejects(readResults(dir, [clear]));
  for (const data of [
    { [tabs]: jobs[tabs] },
    { [tabs]: jobs[clear], [clear]: jobs[tabs] },
    ...["actor", "session", "id", "key"].map((k) => ({
      ...jobs,
      [clear]: { ...jobs[clear], [k]: jobs[tabs][k] },
    })),
    ...[
      { key: "" },
      { key: undefined },
      { key: "invalid" },
      { revision: "1" },
      { requestId: "" },
      { currentSession: undefined },
      { currentSession: jobs[tabs].session },
      { currentSession: jobs[clear].session },
    ].map((patch) => ({ ...jobs, [clear]: { ...jobs[clear], ...patch } })),
  ])
    assert.throws(() => check({}, data));
  for (const change of [
    { suites: [] },
    { suites: [{ ...suite, file: "other.spec.ts" }] },
    ...[
      [spec],
      [spec, spec],
      [second, spec],
      [spec, second, spec],
      [spec, { ...second, file: "other" }],
    ].map((specs) => ({ suites: [{ file, specs }] })),
    { config: { projects: [{ ...project, id: "other" }] } },
    { config: { projects: [{ ...project, name: "other" }] } },
    { config: { projects: [project, project] } },
    { errors: { message: "failure" } },
    { errors: [{}] },
    { stats: { ...report.stats, skipped: 1 } },
  ])
    assert.throws(() => check(change));
  for (const projectId of ["other", undefined]) {
    spec.tests = [{ ...attempt, projectId }];
    assert.throws(() => check());
  }
  spec.tests = [attempt];
  for (const change of [
    { status: "skipped" },
    { workerIndex: 1 },
    { retry: 1 },
    { error: {} },
    { errors: { message: "failure" } },
    { errors: [{}] },
  ]) {
    attempt.results = [{ ...result, ...change }];
    assert.throws(() => check());
  }
});
test("second up is never repeated after an observation failure", async () => {
  const owner = new Ownership();
  const inventory = {
    containers: { resources: ["db", "web"] },
    networks: { resources: ["net"] },
    volumes: { resources: ["data"] },
  };
  await owner.mutate("up", "second", async () => {});
  let reads = 0;
  await assert.rejects(
    registerUp(
      async () => {
        owner.set("db", "created", { type: "container" });
        if (++reads === 1) {
          assert.throws(() => checkInventory(owner, inventory));
          throw Error("web observation");
        }
        owner.set("web", "created", { type: "container" });
      },
      async () => {
        owner.set("net", "created", { type: "network" });
        owner.set("data", "created", { type: "volume" });
      },
      async () => {},
    ),
    /web observation/,
  );
  assert.equal(owner.operations.length, 1);
  checkInventory(owner, inventory);
  assert.throws(() =>
    checkInventory(owner, {
      ...inventory,
      volumes: { resources: ["data", "foreign"] },
    }),
  );
});

test("a later flush cannot repair a missing ownership record", async () => {
  const inventory = {
    containers: { resources: ["web"] },
    networks: { resources: ["net"] },
    volumes: { resources: ["data"] },
  };
  for (const missing of ["web", "net", "data", null]) {
    const owner = pilotOwner((event) => {
      if (event.resource?.name === missing) throw Error("write failed");
    });
    await owner.mutate("up", "project", async () => {});
    for (const [group, { resources }] of Object.entries(inventory)) {
      owner.set(resources[0], "created", { type: group.slice(0, -1) });
      if (resources[0] === missing)
        await assert.rejects(owner.flush(), /write failed/);
      else await owner.flush();
    }
    owner.observe(inventory);
    await owner.flush();
    if (missing)
      assert.throws(
        () => checkInventory(owner, inventory),
        /Incomplete ownership journal/,
      );
    else checkInventory(owner, inventory);
  }
});

test("barrier and responses share five seconds", async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await assert.rejects(
    withinResponses(async () => {
      await wait(3000);
      await wait(3000);
    }),
    /Two responses deadline/,
  );
});

test("cleanup requires the exact recorded inventory and resolved operations", async () => {
  const owner = new Ownership();
  owner.set("db", "created", { type: "container" });
  const inventory = {
    containers: { resources: ["db"] },
    networks: { resources: [] },
    volumes: { resources: [] },
  };
  checkInventory(owner, inventory);
  for (const resources of [[], ["db", "extra"], ["replacement"], ["db", "db"]])
    assert.throws(() =>
      checkInventory(owner, { ...inventory, containers: { resources } }),
    );
  for (const operation of ["up", "initialize"]) {
    const partial = new Ownership();
    partial.set("db", "created", { type: "container" });
    await assert.rejects(
      partial.mutate(operation, "ours", async () => {
        throw Error("interrupted");
      }),
    );
    assert.throws(() => checkInventory(partial, inventory));
  }
});
test("terminal effect and ownership cannot be inferred from UI", () => {
  assert(committed("succeeded|1"));
  assert(!committed("queued|0"));
  for (const row of [
    "",
    "failed|0",
    "succeeded|0",
    "succeeded|2",
    "succeeded|1\nsucceeded|1",
  ])
    assert.throws(() => committed(row));
  const labels = { "com.docker.compose.project": "ours", "holotes.pilot": "a" };
  owned(labels, "ours", "a");
  assert.throws(() => owned(labels, "other", "a"));
  assert.throws(() => owned(labels, "ours", "b"));
  const inventory = {
    containers: { resources: [] },
    networks: { resources: [] },
    volumes: { resources: ["left"] },
  };
  assert(!removalConfirmed(inventory, new Ownership(), "ours"));
});
