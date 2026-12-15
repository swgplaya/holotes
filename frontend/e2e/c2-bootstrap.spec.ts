// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Docker integration; each probe owns only its labelled, disposable container.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test, expect, scenarioDatabase, executeScenarioSql } from "./scenario";

const exec = promisify(execFile);
test("C2-R17-02 repeat bootstrap is distinguished from argument, config and connection errors @case-c2-bootstrap-errors @phase-functional", async () => {
  test.setTimeout(120000);
  const h = scenarioDatabase();
  const endpoint = process.env.HOLOTES_E2E_DOCKER_ENDPOINT;
  if (!endpoint || !process.env.HOLOTES_DB_MIGRATOR_PASSWORD)
    throw new Error("Missing isolated engine or migrator credentials");
  expect(h.runId).toMatch(/^holotes-e2e-[a-f0-9]{12}$/);
  expect(h.database).toMatch(/^holotes_e2e_[a-f0-9]{12}$/);
  const docker = async (...args: string[]) =>
    exec(
      process.env.HOLOTES_DOCKER || "docker",
      ["--host", endpoint, ...args],
      { timeout: 20000, maxBuffer: 1024 * 1024, windowsHide: true },
    );
  const before = await executeScenarioSql(
    h,
    "SELECT jsonb_build_array((SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM (SELECT id,login FROM holotes.users) u),(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM holotes.audit_events a))::text",
  );
  const cases = [
    {
      name: "repeat",
      host: "db",
      tls: "disable",
      args: ["initialize", "Fixture", "repeat-admin"],
      expected: /Организация уже настроена\./,
    },
    {
      name: "argument",
      host: "db",
      tls: "disable",
      args: ["invalid-command"],
      expected: /Команды: serve, migrate, initialize/,
    },
    {
      name: "configuration",
      host: "db",
      tls: "invalid",
      args: ["initialize", "Fixture", "repeat-admin"],
      expected: /invalid configuration/,
    },
    {
      name: "connection",
      host: "not-a-real-db",
      tls: "disable",
      args: ["initialize", "Fixture", "repeat-admin"],
      expected: /База данных недоступна\./,
    },
  ];
  for (const probe of cases) {
    const nonce = randomUUID();
    const name = `${h.runId}-c2-${nonce}`;
    const label = `org.holotes.c2-probe=${nonce}`;
    let primary: unknown;
    try {
      expect((await docker("info", "--format", "{{.ID}}")).stdout.trim()).toBe(
        h.engineId,
      );
      const created = await docker(
        "create",
        "--name",
        name,
        "--label",
        label,
        "--network",
        `${h.runId}_database`,
        "-e",
        "HOLOTES_DB_MIGRATOR_PASSWORD",
        "-e",
        `HOLOTES_DB_HOST=${probe.host}`,
        "-e",
        `HOLOTES_DB_NAME=${h.database}`,
        "-e",
        `HOLOTES_DB_TLS=${probe.tls}`,
        h.image,
        ...probe.args,
      );
      const id = created.stdout.trim();
      expect(id).toMatch(/^[a-f0-9]{64}$/);
      const info = (
        await docker(
          "inspect",
          "--format",
          '{{.Id}} {{.Image}} {{index .Config.Labels "org.holotes.c2-probe"}}',
          id,
        )
      ).stdout.trim();
      expect(info).toBe(`${id} ${h.image} ${nonce}`);
      await docker("start", id);
      expect((await docker("wait", id)).stdout.trim()).toBe("1");
      const logs = await docker("logs", id);
      const text = `${logs.stdout}\n${logs.stderr}`.trim();
      expect(text).toMatch(probe.expected);
      if (probe.name !== "repeat")
        expect(text).not.toContain("Организация уже настроена.");
      else expect(text).toBe("Организация уже настроена.");
    } catch (error) {
      primary = error;
    }
    let cleanup: unknown;
    try {
      expect((await docker("info", "--format", "{{.ID}}")).stdout.trim()).toBe(
        h.engineId,
      );
      const result = await docker(
        "inspect",
        "--format",
        '{{.Id}} {{.Image}} {{index .Config.Labels "org.holotes.c2-probe"}}',
        name,
      ).catch((error) => {
        if (
          typeof error.stderr === "string" &&
          /No such (object|container)/i.test(error.stderr)
        )
          return undefined;
        throw error;
      });
      if (result) {
        const [id, image, owner] = result.stdout.trim().split(" ");
        if (
          !id ||
          !/^[a-f0-9]{64}$/.test(id) ||
          image !== h.image ||
          owner !== nonce
        )
          throw new Error("Probe ownership unconfirmed");
        await docker("rm", "-f", id);
      }
    } catch (error) {
      cleanup = error;
    }
    if (primary && cleanup)
      throw new AggregateError(
        [primary, cleanup],
        "Bootstrap probe and cleanup failed",
      );
    if (primary) throw primary;
    if (cleanup) throw cleanup;
  }
  expect(
    await executeScenarioSql(
      h,
      "SELECT jsonb_build_array((SELECT jsonb_agg(to_jsonb(u) ORDER BY u.id) FROM (SELECT id,login FROM holotes.users) u),(SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM holotes.audit_events a))::text",
    ),
  ).toBe(before);
});
