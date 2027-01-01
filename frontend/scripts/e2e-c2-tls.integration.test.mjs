// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// HTTPS/TLS integration against a disposable loopback server, not Caddy or Docker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:https";
import { trustedHealth } from "./e2e-postgres.mjs";
import { checks } from "./e2e-infrastructure.mjs";
import { stage } from "./e2e-process.mjs";

const run = promisify(execFile);
test(
  "C2-R25-01 TLS validates CA and hostname on loopback",
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "holotes-c2-tls-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    async function certificate(name) {
      const key = join(dir, `${name}.key`);
      const cert = join(dir, `${name}.crt`);
      await run(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "1",
          "-subj",
          "/CN=localhost",
          "-addext",
          "subjectAltName=DNS:localhost",
          "-keyout",
          key,
          "-out",
          cert,
        ],
        { timeout: 10000 },
      );
      return { key: await readFile(key), cert: await readFile(cert) };
    }
    const valid = await certificate("valid");
    const wrong = await certificate("wrong");
    const server = createServer(valid, (req, res) => {
      if (req.url !== "/health/ready") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "x-request-id": "a".repeat(32) }).end("ready");
    });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    t.after(
      () =>
        new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    );
    const port = server.address().port;
    const probe = (hostname, ca, path = "/health/ready") =>
      trustedHealth(
        `https://${hostname}:${port}${path}`,
        ca,
        AbortSignal.timeout(3000),
      );
    assert.deepEqual(await probe("localhost", valid.cert), {
      status: 200,
      requestId: "a".repeat(32),
      body: "ready",
    });
    await assert.rejects(probe("localhost", wrong.cert), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    await assert.rejects(probe("wrong.example", valid.cert), {
      code: "ERR_TLS_CERT_ALTNAME_INVALID",
    });
    assert.equal((await probe("localhost", valid.cert, "/wrong")).status, 404);
    await checks["c2-readiness-negative"]({
      origin: `https://localhost:${port}`,
      ca: () => valid.cert,
      budget: stage(15000),
    });
  },
);
