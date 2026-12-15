// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Docker/PostgreSQL/HTTPS integration: read-only observations of this scenario.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { get } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity, rootCertificates } from "node:tls";
import {
  test,
  expect,
  scenarioDatabase,
  executeScenarioSql,
  restartScenarioBackend,
} from "./scenario";

const exec = promisify(execFile);

test("C2-R21-01 exact web CA, backend request and postgres peer survive restart @case-c2-readiness @phase-functional", async () => {
  const handle = scenarioDatabase();
  const endpoint = process.env.HOLOTES_E2E_DOCKER_ENDPOINT;
  const url = process.env.HOLOTES_E2E_URL;
  if (!endpoint || !url)
    throw new Error("Missing pinned test engine or origin");
  const origin = new URL(url);
  expect(origin.hostname).toBe("localhost");
  const docker = async (...args: string[]) =>
    (
      await exec(
        process.env.HOLOTES_DOCKER || "docker",
        ["--host", endpoint, ...args],
        { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true },
      )
    ).stdout.trim();
  const inspect = async (id: string) =>
    JSON.parse(await docker("inspect", id))[0];
  const verify = async () => {
    expect(await docker("info", "--format", "{{.ID}}")).toBe(handle.engineId);
    const web = await inspect(handle.web);
    expect(web.Id).toBe(handle.web);
    expect(web.Config.Labels["com.docker.compose.project"]).toBe(handle.runId);
    expect(web.Config.Labels["com.docker.compose.service"]).toBe("web");
    const bindings = web.NetworkSettings.Ports["443/tcp"];
    expect(bindings).toEqual([{ HostIp: "127.0.0.1", HostPort: origin.port }]);
    expect(
      Object.entries(web.NetworkSettings.Ports).filter(
        ([key, value]) =>
          key !== "443/tcp" && Array.isArray(value) && value.length,
      ),
    ).toEqual([]);
    const backend = await inspect(handle.server);
    expect(backend.Id).toBe(handle.server);
    expect(backend.Image).toBe(handle.image);
    for (const binding of [
      `HOLOTES_DB_NAME=${handle.database}`,
      "HOLOTES_DB_HOST=db",
      `HOLOTES_WEB_ORIGIN=${origin.origin}`,
    ]) {
      // Avoid exposing unrelated configuration values on failure.
      expect(backend.Config.Env.includes(binding), binding).toBe(true);
    }
    expect(backend.State.Running).toBe(true);
    expect(backend.Config.Labels["com.docker.compose.project"]).toBe(
      handle.runId,
    );
    expect(backend.Config.Labels["com.docker.compose.service"]).toBe("server");
    const address: string =
      backend.NetworkSettings.Networks[`${handle.runId}_database`].IPAddress;
    expect(isIP(address)).not.toBe(0);
    const ca = await docker(
      "exec",
      handle.web,
      "cat",
      "/data/caddy/pki/authorities/local/root.crt",
    );
    const requestId = await new Promise<string>((resolve, reject) => {
      const req = get(
        `${origin.origin}/health/ready`,
        {
          ca,
          family: 4,
          lookup: (_name, _options, callback) => callback(null, "127.0.0.1", 4),
          signal: AbortSignal.timeout(5000),
        },
        (response) => {
          const id = response.headers["x-request-id"];
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk) => {
            body += chunk;
            if (body.length > 4096)
              req.destroy(new Error("Oversized readiness response"));
          });
          response.on("error", reject);
          response.on("end", () => {
            try {
              expect(response.statusCode).toBe(200);
              expect(JSON.parse(body)).toEqual({ status: "ready" });
              if (typeof id !== "string")
                throw new Error("Missing readiness request ID");
              resolve(id);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on("error", reject);
    });
    expect(requestId).toMatch(/^[a-f0-9]{32}$/);
    const output = await exec(
      process.env.HOLOTES_DOCKER || "docker",
      ["--host", endpoint, "logs", "--tail", "200", handle.server],
      { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true },
    );
    const logs = `${output.stdout}\n${output.stderr}`;
    const match = logs.split(/\r?\n/).some((line) => {
      try {
        const entry = JSON.parse(line);
        return (
          entry.fields?.message === "http response" &&
          entry.fields?.status === 200 &&
          (entry.span?.request_id === requestId ||
            entry.spans?.some(
              (span: { request_id?: string }) => span.request_id === requestId,
            ))
        );
      } catch {
        return false;
      }
    });
    expect(match).toBe(true);
    expect(
      await executeScenarioSql(
        handle,
        `SELECT count(*)>0 AND bool_and(client_addr IS NOT DISTINCT FROM '${address}'::inet)
         FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime' AND backend_type='client backend'`,
      ),
    ).toBe("t");
    expect(await docker("info", "--format", "{{.ID}}")).toBe(handle.engineId);
    expect((await inspect(handle.web)).Id).toBe(handle.web);
    expect((await inspect(handle.server)).Id).toBe(handle.server);
    return ca;
  };
  const trustedCa = await verify();
  await restartScenarioBackend();
  expect(await verify()).toBe(trustedCa);
});

test("C2-R25-02 real web rejects wrong trust and hostname and wrong route lacks readiness proof @case-c2-readiness-negative @phase-functional", async () => {
  const h = scenarioDatabase();
  const endpoint = process.env.HOLOTES_E2E_DOCKER_ENDPOINT;
  const origin = process.env.HOLOTES_E2E_URL;
  if (!endpoint || !origin) throw new Error("Missing isolated stand");
  const root = new URL(origin);
  expect(root.hostname).toBe("localhost");
  const read = await exec(
    process.env.HOLOTES_DOCKER || "docker",
    [
      "--host",
      endpoint,
      "exec",
      h.web,
      "cat",
      "/data/caddy/pki/authorities/local/root.crt",
    ],
    { timeout: 10000, maxBuffer: 65536, windowsHide: true },
  );
  const ca = read.stdout;
  async function probe(
    cert: string | readonly string[],
    path: string,
    verifyIdentity = checkServerIdentity,
  ) {
    return new Promise<{
      status: number | undefined;
      id: string | string[] | undefined;
    }>((resolve, reject) => {
      const req = get(
        `https://${root.hostname}:${root.port}${path}`,
        {
          agent: false,
          servername: root.hostname,
          checkServerIdentity: verifyIdentity,
          ca: typeof cert === "string" ? cert : [...cert],
          family: 4,
          lookup: (_name, _options, callback) => callback(null, "127.0.0.1", 4),
          signal: AbortSignal.timeout(5000),
        },
        (response) => {
          response.resume();
          response.on("end", () =>
            resolve({
              status: response.statusCode,
              id: response.headers["x-request-id"],
            }),
          );
        },
      );
      req.on("error", reject);
    });
  }
  await expect(probe(rootCertificates, "/health/ready")).rejects.toMatchObject({
    code: expect.stringMatching(/CERT|SELF_SIGNED/),
  });
  // Keep localhost SNI so the web server presents its actual certificate.
  let checkedServer: string | undefined;
  await expect(
    probe(ca, "/health/ready", (servername, certificate) => {
      checkedServer = servername;
      return checkServerIdentity("wrong.invalid", certificate);
    }),
  ).rejects.toMatchObject({ code: "ERR_TLS_CERT_ALTNAME_INVALID" });
  expect(checkedServer).toBe("localhost");
  const wrong = await probe(ca, "/health/c2-not-ready");
  expect(
    wrong.status === 200 &&
      typeof wrong.id === "string" &&
      /^[a-f0-9]{32}$/.test(wrong.id),
  ).toBe(false);
  const good = await probe(ca, "/health/ready");
  expect(good.status).toBe(200);
  expect(good.id).toMatch(/^[a-f0-9]{32}$/);
});
