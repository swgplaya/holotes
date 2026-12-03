// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { get } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const backend = fileURLToPath(new URL("../../backend/", import.meta.url));
const npmRoot = fileURLToPath(new URL("../", import.meta.url));
const docker = process.env.HOLOTES_DOCKER ?? "docker";
const endpoint = execFileSync(
  docker,
  ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
  { encoding: "utf8" },
).trim();
if (
  !/^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/dockerDesktopLinuxEngine$)/.test(
    endpoint,
  )
) {
  throw new Error("This test requires a local Docker Engine");
}
const listener = createServer();
await new Promise((resolve, reject) => {
  listener.once("error", reject);
  listener.listen(0, "127.0.0.1", resolve);
});
const port = listener.address().port;
await new Promise((resolve) => listener.close(resolve));

const fixture = () => randomBytes(24).toString("hex");
const id = `holotes-e2e-${randomBytes(6).toString("hex")}`;
const origin = `https://localhost:${port}`;
const prebuiltBackend = process.env.HOLOTES_E2E_BACKEND_IMAGE;
const previous = process.env.HOLOTES_E2E_PREVIOUS_BACKEND_IMAGE;
const certificatesOnly = process.env.HOLOTES_BROWSER_TLS_ONLY === "1";
if (certificatesOnly && !process.env.HOLOTES_BROWSER_TLS_IMAGE) {
  throw new Error(
    "Provide HOLOTES_BROWSER_TLS_IMAGE for the certificate check",
  );
}
if (previous && !prebuiltBackend)
  throw new Error("Provide both backend images for the upgrade check");
const env = {
  ...process.env,
  HOLOTES_DB_ADMIN_PASSWORD: fixture(),
  HOLOTES_DB_MIGRATOR_PASSWORD: fixture(),
  HOLOTES_DB_RUNTIME_PASSWORD: fixture(),
  HOLOTES_E2E_PASSWORD: fixture(),
  HOLOTES_HOST_PORT: String(port),
  HOLOTES_E2E_URL: origin,
  HOLOTES_E2E_PROJECT: id,
  HOLOTES_SESSION_ABSOLUTE_SECONDS: "43200",
  HOLOTES_SESSION_IDLE_SECONDS: "1800",
  HOLOTES_ARGON2_PARALLELISM: "2",
  HOLOTES_BACKEND_IMAGE:
    previous ?? prebuiltBackend ?? "holotes-identity:local",
};
const args = (...args) => [
  "compose",
  "--env-file",
  ".env.example",
  "-p",
  id,
  "-f",
  "compose.yaml",
  ...args,
];
const options = { cwd: backend, env };
function run(...command) {
  return execFileSync(docker, args(...command), {
    ...options,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}
function stream(...command) {
  execFileSync(docker, args(...command), { ...options, stdio: "inherit" });
}
function browserCertificates() {
  const image = process.env.HOLOTES_BROWSER_TLS_IMAGE;
  if (!image) return;
  const web = run("ps", "-q", "web").trim();
  const ca = run(
    "exec",
    "-T",
    "web",
    "cat",
    "/data/caddy/pki/authorities/local/root.crt",
  );
  const source = readFileSync(
    new URL("./verify-browser-tls.sh", import.meta.url),
    "utf8",
  );
  execFileSync(
    docker,
    [
      "run",
      "--rm",
      "-i",
      "--network",
      `container:${web}`,
      image,
      "sh",
      "-ec",
      source,
    ],
    { ...options, input: ca, stdio: ["pipe", "inherit", "inherit"] },
  );
}
function trustedStatus(ca) {
  return new Promise((resolve, reject) => {
    const req = get(
      `${origin}/health/ready`,
      {
        ca,
        lookup: (_name, options, callback) => {
          if (options.all)
            callback(null, [{ address: "127.0.0.1", family: 4 }]);
          else callback(null, "127.0.0.1", 4);
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.setTimeout(1500, () =>
      req.destroy(new Error("HTTPS readiness timeout")),
    );
    req.on("error", reject);
  });
}
async function initialize() {
  const cmd =
    "holotes-server initialize 'Бюро Северный Свет — Équipe Международных Финансов' e2e-admin";
  const child = spawn(
    docker,
    args(
      "run",
      "--rm",
      "-T",
      "--no-deps",
      "--entrypoint",
      "script",
      "migrate",
      "-q",
      "-e",
      "-E",
      "never",
      "-c",
      cmd,
      "/dev/null",
    ),
    { ...options, stdio: ["pipe", "pipe", "pipe"] },
  );
  let captured = "";
  let sent = 0;
  const timer = setTimeout(() => child.kill(), 30_000);
  function output(chunk) {
    captured += chunk.toString();
    if (sent === 0 && captured.includes("Пароль:")) {
      sent += 1;
      child.stdin.write(env.HOLOTES_E2E_PASSWORD + "\n");
    }
    if (sent === 1 && captured.includes("Повторите пароль:")) {
      sent += 1;
      child.stdin.write(env.HOLOTES_E2E_PASSWORD + "\n");
    }
  }
  child.stdout.on("data", output);
  child.stderr.on("data", output);
  child.stdin.on("error", () => {});
  try {
    const exit = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (
      exit !== 0 ||
      sent !== 2 ||
      captured.includes(env.HOLOTES_E2E_PASSWORD)
    ) {
      throw new Error(
        `CLI bootstrap failed or echoed its password (code ${exit}, prompts ${sent})`,
      );
    }
  } finally {
    clearTimeout(timer);
  }
}
function browser(...flags) {
  execFileSync(
    process.execPath,
    ["node_modules/@playwright/test/cli.js", "test", ...flags],
    { cwd: npmRoot, env, stdio: "inherit" },
  );
}
function installedState() {
  return run(
    "exec",
    "-T",
    "db",
    "psql",
    "-XAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "holotes_bootstrap",
    "-d",
    "holotes_dev",
    "-c",
    "SELECT md5((SELECT string_agg(row_to_json(c)::text, '') FROM holotes.company_settings c) || (SELECT string_agg(row_to_json(u)::text, '' ORDER BY u.id) FROM holotes.users u) || (SELECT string_agg((to_jsonb(e) - 'bank_batch_id')::text, '' ORDER BY e.id) FROM holotes.audit_events e))",
  ).trim();
}
async function waitReady() {
  let readiness;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const ca = run(
        "exec",
        "-T",
        "web",
        "cat",
        "/data/caddy/pki/authorities/local/root.crt",
      );
      readiness = await trustedStatus(ca);
      if (readiness === 200) break;
    } catch {
      /* Wait for the scoped TLS server and temporary DB. */
    }
    await delay(500);
  }
  if (readiness !== 200)
    throw new Error("The disposable HTTPS stand is not ready");
}
async function waitDatabase() {
  // A new volume can take longer to fsync on a development machine.
  // Wait for the configured healthcheck before Compose evaluates dependencies.
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const status = JSON.parse(run("ps", "--format", "json", "db"));
    if (status.Health === "healthy") return;
    if (status.State === "exited" || status.State === "dead") break;
    await delay(1_000);
  }
  throw new Error("The disposable PostgreSQL container did not become healthy");
}
async function exerciseUi() {
  browser("--grep", "setup is informational");
  await initialize();
  if (previous) {
    const before = installedState();
    env.HOLOTES_BACKEND_IMAGE = prebuiltBackend;
    stream("run", "--rm", "-T", "--no-deps", "migrate");
    stream("up", "--no-build", "--no-deps", "--force-recreate", "-d", "server");
    await waitReady();
    if (!/^[0-9a-f]{32}$/.test(before) || installedState() !== before) {
      throw new Error(
        "Existing organization, users, or audit rows changed during the upgrade",
      );
    }
    console.log(
      "Upgrade retained existing organization, users, password hashes and audit rows.",
    );
  }
  const repeat = spawn(
    docker,
    args(
      "run",
      "--rm",
      "-T",
      "--no-deps",
      "migrate",
      "initialize",
      "E2E Fixture",
      "repeat-admin",
    ),
    { ...options, stdio: "ignore" },
  );
  const result = await new Promise((resolve, reject) => {
    repeat.on("error", reject);
    repeat.on("close", resolve);
  });
  if (result !== 1)
    throw new Error("Repeated CLI initialization was not rejected");
  stream("restart", "server");
  await waitReady();
  browser(
    "--grep-invert",
    "setup is informational|release import measurements",
  );
  const createdViewer = run(
    "exec",
    "-T",
    "db",
    "psql",
    "-XAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "holotes_bootstrap",
    "-d",
    "holotes_dev",
    "-c",
    "SELECT count(*) FROM holotes.users u JOIN holotes.audit_events e ON e.target_id=u.id WHERE u.login='e2e-viewer' AND e.action='user_created'",
  ).trim();
  if (createdViewer !== "1") {
    throw new Error("Expected one persisted user_created event for e2e-viewer");
  }
  // The benchmark adds audit events and users. Run it after assertions that
  // inspect the first page of the functional fixture's audit history.
  if (["1", "heavy"].includes(process.env.HOLOTES_BANK_BENCH))
    browser("--grep", "release import measurements");
  const logs = run("logs", "--no-color", "server");
  if (
    logs.includes(env.HOLOTES_E2E_PASSWORD) ||
    logs.includes("__Host-holotes_") ||
    logs.includes("$argon2id")
  ) {
    throw new Error("A secret appeared in backend logs");
  }
}
try {
  stream("config", "--quiet");
  stream("up", "--no-deps", "-d", "db");
  await waitDatabase();
  if (prebuiltBackend) {
    stream("build", "web");
    stream("up", "--no-build", "-d");
  } else {
    stream("up", "--build", "-d");
  }
  await waitReady();
  browserCertificates();
  if (!certificatesOnly) await exerciseUi();
} finally {
  stream("down", "--volumes", "--remove-orphans");
}
