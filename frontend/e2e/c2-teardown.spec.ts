// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Docker/PostgreSQL integration for one fixture-owned clone.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test, expect, scenarioDatabase, executeScenarioSql } from "./scenario";
const exec = promisify(execFile);

test("C2-R24-09 close stops exact backend and removes only its owned clone @case-c2-close @phase-functional", async () => {
  test.setTimeout(120000);
  const h = scenarioDatabase();
  const endpoint = process.env.HOLOTES_E2E_DOCKER_ENDPOINT;
  const control = process.env.HOLOTES_E2E_CONTROL;
  const token = process.env.HOLOTES_E2E_CONTROL_TOKEN;
  if (!endpoint || !control || !token)
    throw new Error("Missing isolated stand identity");
  expect(h.database).toMatch(/^holotes_e2e_[a-f0-9]{12}$/);
  const docker = async (...args: string[]) =>
    (
      await exec(
        process.env.HOLOTES_DOCKER || "docker",
        ["--host", endpoint, ...args],
        { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true },
      )
    ).stdout.trim();
  const exists = async () =>
    docker(
      "exec",
      h.db,
      "psql",
      "-XqAt",
      "-h",
      "/var/run/postgresql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "holotes_bootstrap",
      "-d",
      "postgres",
      "-c",
      `SELECT EXISTS(SELECT FROM pg_database WHERE datname='${h.database}')`,
    );
  expect(await docker("info", "--format", "{{.ID}}")).toBe(h.engineId);
  expect(await exists()).toBe("t");
  expect(await executeScenarioSql(h, "SELECT current_database()")).toBe(
    h.database,
  );
  const headers = {
    authorization: `Bearer ${token}`,
    "x-holotes-run": h.runId,
    "x-holotes-generation": h.generation,
    "x-holotes-control-budget-ms": "50000",
  };
  const closed = await fetch(`${control}/close`, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(55000),
  });
  expect(closed.status).toBe(200);
  expect(await docker("info", "--format", "{{.ID}}")).toBe(h.engineId);
  expect(
    await docker(
      "inspect",
      "--format",
      "{{.State.Status}} {{.State.Pid}}",
      h.server,
    ),
  ).toBe("exited 0");
  expect(await exists()).toBe("f");
  const stale = await fetch(`${control}/sql`, {
    method: "POST",
    headers: { ...headers, "x-holotes-epoch": String(h.epoch) },
    body: JSON.stringify({ handle: h, statement: "SELECT 1" }),
    signal: AbortSignal.timeout(10000),
  });
  expect(stale.status).toBe(409);
});
