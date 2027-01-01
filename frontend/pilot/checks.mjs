// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Ownership } from "../scripts/e2e-ownership.mjs";
export { tabs, clear } from "../scripts/e2e-plan.mjs";
import { tabs, clear } from "../scripts/e2e-plan.mjs";

export async function readResults(dir, expected) {
  const files = (await readdir(dir)).filter((name) => name !== "output");
  assert.deepEqual(
    files.sort(),
    [...expected, "report"].map((n) => n + ".json").sort(),
  );
  const json = async (name) =>
    JSON.parse(await readFile(join(dir, name + ".json"), "utf8"));
  const jobs = {};
  for (const name of expected) jobs[name] = await json(name);
  checkReport(await json("report"), expected, jobs);
  return jobs;
}

export function checkReport(report, expected, jobs) {
  assert.deepEqual(
    report.config.projects.map(({ id, name }) => [id, name]),
    [["chromium", "chromium"]],
  );
  assert.deepEqual(report.errors, []);
  const stats = report.stats;
  assert.deepEqual(
    [stats.expected, stats.unexpected, stats.skipped, stats.flaky],
    [expected.length, 0, 0, 0],
  );
  assert.equal(report.suites.length, 1);
  const [{ file, specs, suites = [] }] = report.suites;
  assert.deepEqual(suites, []);
  assert.equal(file, "jobs.spec.ts");
  assert.deepEqual(
    specs.map((s) => s.title),
    expected,
  );
  assert.deepEqual(Object.keys(jobs).sort(), [...expected].sort());
  const identity = ["actor", "id", "key", "session"];
  if (jobs[tabs] && jobs[clear])
    for (const field of identity)
      assert.notEqual(jobs[tabs][field], jobs[clear][field]);
  let last = -1;
  for (const spec of specs) {
    assert.equal(spec.file, file);
    assert.equal(spec.ok, true);
    assert.equal(spec.tests.length, 1);
    const [test] = spec.tests;
    assert.deepEqual(
      [test.projectName, test.projectId, test.expectedStatus, test.status],
      ["chromium", "chromium", "passed", "expected"],
    );
    assert.equal(test.results.length, 1);
    const [r] = test.results;
    assert.deepEqual(
      [r.workerIndex, r.retry, r.status, r.errors],
      [0, 0, "passed", []],
    );
    assert(!r.error);
    const start = Date.parse(r.startTime);
    assert(start > last);
    last = start;
    const job = jobs[spec.title];
    for (const field of identity)
      assert.match(job[field], /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);

    if (spec.title === clear) {
      assert.match(
        job.currentSession,
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
      );
      assert.notEqual(job.currentSession, job.session);
      assert.notEqual(job.currentSession, jobs[tabs]?.session);
      assert.equal(job.revision, "0");
      assert.match(job.requestId, /^[a-f0-9]{32}$/);
    } else {
      assert.equal(job.requestId, undefined);
      assert.equal(job.revision, undefined);
    }
  }
}
// Repeat only observation. A failed run stays failed even if cleanup is now possible.
export async function registerUp(observe, storage, engineCheck) {
  try {
    await observe();
  } catch (error) {
    await engineCheck();
    await observe();
    await storage();
    throw error;
  }
  await storage();
}
// Ownership.flush() only reports the latest write. A gap invalidates this run's journal.
export function pilotOwner(persist) {
  const owner = new Ownership(async (event) => {
    try {
      await persist(event);
    } catch (error) {
      owner.journalFailed = true;
      throw error;
    }
  });
  return owner;
}
export function checkInventory(owner, inventory) {
  assert(!owner.journalFailed, "Incomplete ownership journal");
  assert.equal(owner.unresolved().length, 0);
  for (const type of ["container", "network", "volume"]) {
    const recorded = [...owner.resources.values()]
      .filter((r) => r.type === type)
      .map((r) => r.name);
    assert.deepEqual(
      [...inventory[type + "s"].resources].sort(),
      recorded.sort(),
    );
  }
}
export function owned(labels, project, token) {
  assert.equal(labels["com.docker.compose.project"], project);
  assert.equal(labels["holotes.pilot"], token);
}
export function committed(row) {
  if (["queued|0", "running|0"].includes(row)) return false;
  assert.equal(row, "succeeded|1");
  return true;
}
