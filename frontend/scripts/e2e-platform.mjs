// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { constants } from "node:fs";
import {
  access,
  chmod,
  chown,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { trustedHealth } from "./e2e-postgres.mjs";
import { isAbsolute, join } from "node:path";
import { childEnvironment } from "./e2e-plan.mjs";
import { capture, prepareLauncher, stage } from "./e2e-process.mjs";

const containerLinks = `set -eu
for link in /sys/class/net/*; do
  [ "\${link##*/}" != lo ] || continue
  read -r index < "$link/ifindex"
  read -r peer < "$link/iflink"
  printf '%s %s\\n' "$index" "$peer"
done`;

export async function serverNetworkReadiness(
  container,
  networks,
  budget,
  command,
  fs = { readFile, readdir },
) {
  const [count, database, databaseEndpoint, web, webEndpoint] = networks;
  if (
    count !== "2" ||
    ![database, databaseEndpoint, web, webEndpoint].every((id) =>
      /^[a-f0-9]{64}$/.test(id ?? ""),
    ) ||
    database.slice(0, 12) === web.slice(0, 12) ||
    databaseEndpoint === webEndpoint
  )
    throw new Error("Unexpected server network endpoints during readiness");

  const { signal, deadline } = budget;
  signal.throwIfAborted();
  const output = await command(
    stage(3500, budget),
    ["exec", container, "sh", "-c", containerLinks],
    "read server interface indices",
  );
  const links = output.split("\n").map((line) => line.split(" "));
  if (
    links.length !== 2 ||
    links.some(
      (pair) =>
        pair.length !== 2 || pair.some((n) => !/^[1-9]\d{0,9}$/.test(n)),
    ) ||
    links[0][0] === links[1][0] ||
    links[0][1] === links[1][1]
  )
    throw new Error("Unexpected server interface indices during readiness");

  const read = async (path) =>
    (await fs.readFile(path, { encoding: "utf8", signal })).trim();
  try {
    // Docker's default bridges carry the network ID prefix. Check visibility
    // in the runner's netns too: a sysfs mount can expose a different netns.
    const visible = new Set(
      (await read("/proc/net/dev"))
        .split("\n")
        .map((line) => line.split(":")[0].trim()),
    );
    const peers = await Promise.all(
      [database, web].map(async (network) => {
        const bridge = `br-${network.slice(0, 12)}`;
        if (!visible.has(bridge))
          throw new Error(
            "Server network bridge is outside the runner namespace",
          );
        const ports = `/sys/class/net/${bridge}/brif`;
        const matches = (
          await Promise.all(
            (await fs.readdir(ports)).map(async (port) => {
              // brif links point to brport, under the peer netdevice.
              const path = `${ports}/${port}/..`;
              const host = await read(`${path}/ifindex`).catch((error) => {
                if (error.code !== "ENOENT") throw error;
                return null; // An unrelated port may disappear during enumeration.
              });
              const pair = links.find(([, index]) => index === host);
              return pair && { port, path, host, inner: pair[0] };
            }),
          )
        ).filter(Boolean);
        if (matches.length !== 1 || !visible.has(matches[0].port))
          throw new Error(
            "Server network has no unique peer in the runner namespace",
          );
        const peer = matches[0];
        if ((await read(`${peer.path}/iflink`)) !== peer.inner)
          throw new Error(
            "Server network interface indices do not match its peer",
          );
        return peer;
      }),
    );
    if (peers[0].host === peers[1].host)
      throw new Error("Server networks share a host peer during readiness");

    const addresses = (await read("/proc/net/if_inet6")).split("\n");
    const ready = await Promise.all(
      peers.map(async ({ port, host, path }) => {
        const config = `/proc/sys/net/ipv6/conf/${port}`;
        const [carrier, disabled, mode] = await Promise.all([
          read(`${path}/carrier`),
          read(`${config}/disable_ipv6`),
          read(`${config}/addr_gen_mode`),
        ]);
        if (
          !/^[01]$/.test(carrier) ||
          !/^[01]$/.test(disabled) ||
          !/^[0-3]$/.test(mode)
        )
          throw new Error("Invalid server peer link or IPv6 configuration");
        let local = false,
          tentative = false;
        for (const line of addresses) {
          const [address, index, prefix, scope, flags, name, extra] = line
            .trim()
            .split(/\s+/);
          const sameIndex = String(Number.parseInt(index, 16)) === host;
          if (name !== port && !sameIndex) continue;
          if (
            name !== port ||
            !sameIndex ||
            extra !== undefined ||
            !/^[a-f0-9]{32}$/.test(address) ||
            ![index, prefix, scope, flags].every((value) =>
              /^[a-f0-9]{2,8}$/.test(value ?? ""),
            )
          )
            throw new Error("Conflicting server peer IPv6 state");
          const state = Number.parseInt(flags, 16);
          if (state & 0x08)
            throw new Error(
              "Server peer IPv6 duplicate address detection failed",
            );
          tentative ||= Boolean(state & 0x44); // IFA_F_TENTATIVE or IFA_F_OPTIMISTIC
          local ||= /^fe[89ab]/.test(address);
        }
        return (
          carrier === "1" &&
          !tentative &&
          (local || disabled === "1" || mode === "1")
        );
      }),
    );
    signal.throwIfAborted();
    if (performance.now() >= deadline)
      throw new Error("Server network readiness deadline elapsed");
    return {
      peers: peers.map(({ host, inner }) => `${host}/${inner}`).join(" "),
      ready: ready.every(Boolean),
    };
  } catch (error) {
    signal.throwIfAborted();
    if (error.code)
      throw new Error(
        "Cannot read server network readiness in the runner namespace",
      );
    throw error;
  }
}

export async function localEngine(docker, plan, options, budget) {
  const cli = (args, label) => capture(docker, args, options, label, budget);
  const context =
    plan.context ?? (await cli(["context", "show"], "Docker context"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(context))
    throw new Error("Invalid Docker context name");
  const endpoint = await cli(
    ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", context],
    "Docker context endpoint",
  );
  const localSocket =
    process.platform === "win32"
      ? /^npipe:\/\/\/\/\.\/pipe\/(dockerDesktopLinuxEngine|docker_engine)$/
      : /^unix:\/\/\/(?:[^/\s]+\/)*[^/\s]+\.sock$/;
  if (!localSocket.test(endpoint))
    throw new Error("Expected a local Docker Engine socket");
  const pinned = (args, label) => cli(["--host", endpoint, ...args], label);
  const info = JSON.parse(
    await pinned(["info", "--format", "{{json .}}"], "Docker Engine info"),
  );
  const contextualId = await cli(
    ["--context", context, "info", "--format", "{{.ID}}"],
    "Docker context Engine ID",
  );
  if (
    !/^[a-zA-Z0-9:-]+$/.test(info.ID ?? "") ||
    info.ID !== contextualId ||
    (plan.engineId && info.ID !== plan.engineId) ||
    info.OSType !== "linux" ||
    !["x86_64", "aarch64", "amd64", "arm64"].includes(info.Architecture)
  )
    throw new Error(
      "Docker context and endpoint must identify the same supported Linux Engine",
    );
  const platform = ["x86_64", "amd64"].includes(info.Architecture)
    ? "linux/amd64"
    : "linux/arm64";
  if (plan.platform && plan.platform !== platform)
    throw new Error("Requested platform differs from the native Docker Engine");
  const versions = await pinned(
    ["version", "--format", "{{.Client.Version}} {{.Server.Version}}"],
    "Docker versions",
  );
  const compose = await pinned(
    ["compose", "version", "--short"],
    "Docker Compose version",
  );
  const buildx = (
    await pinned(["buildx", "version"], "Docker Buildx version")
  ).match(/\bv?\d+\.\d+\.\d+(?:[-+.][\w.-]+)?\b/)?.[0];
  if (
    !/^\d+\.\d+\.\d+(?:[-+.][\w.-]+)? \d+\.\d+\.\d+(?:[-+.][\w.-]+)?$/.test(
      versions,
    ) ||
    !/^v?\d+\.\d+\.\d+(?:[-+.][\w.-]+)?$/.test(compose) ||
    !buildx
  )
    throw new Error("Unrecognized Docker, Compose or Buildx version");
  return Object.freeze({
    context,
    endpoint,
    id: info.ID,
    platform,
    versions,
    compose,
    buildx,
  });
}

export async function assertEngine(
  docker,
  engine,
  options,
  budget,
  followUpMs,
  readIdentity = capture,
) {
  let cap = 4000;
  if (followUpMs !== undefined) {
    // Long stages only. Leave room for process reaping and the next commands.
    const reapMs = 1000;
    const deadline = budget.deadline - followUpMs - reapMs;
    cap = Math.min(6000, Math.floor(deadline - performance.now()));
    if (cap <= 0) throw new Error("Deadline elapsed before Engine identity");
    // Keep the reservation absolute even if dispatch is delayed.
    budget = { ...budget, deadline };
  }
  const id = await readIdentity(
    docker,
    ["--host", engine.endpoint, "info", "--format", "{{.ID}}"],
    options,
    "Docker Engine identity",
    budget,
    cap,
  );
  if (id !== engine.id) throw new Error("Docker Engine identity changed");
}

const aclScript = String.raw`
$ErrorActionPreference = 'Stop'
$stage = 'executable'
try {
  if ($PSVersionTable.PSEdition -ne 'Desktop' -or
      $PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1 -or
      [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName -ine $env:HOLOTES_WINPS) {
    throw 'Expected system Windows PowerShell 5.1'
  }
  $stage = 'module'
  $manifest = [IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Security.psd1')
  if (![IO.File]::Exists($manifest)) { throw 'System Security module manifest is missing' }
  $stage = 'import'
  $module = Import-Module $manifest -PassThru -ErrorAction Stop
  if ($module.Version -ne [version]'3.0.0.0' -or $module.Path -ine $manifest) {
    throw 'Unexpected system Security module version or path'
  }
  $stage = 'acl'
  $path = $env:HOLOTES_OWNED_BARRIER_DIR
  if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Unexpected ACL target'
  }
  $acl = Microsoft.PowerShell.Security\Get-Acl -LiteralPath $path
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in $acl.Access) { $acl.RemoveAccessRuleSpecific($rule) }
  $sids = @([Security.Principal.WindowsIdentity]::GetCurrent().User,
            [Security.Principal.SecurityIdentifier]::new('S-1-5-18'))
  foreach ($sid in $sids) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  }
  Microsoft.PowerShell.Security\Set-Acl -LiteralPath $path -AclObject $acl
  $applied = Microsoft.PowerShell.Security\Get-Acl -LiteralPath $path
  $rules = $applied.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  if (!$applied.AreAccessRulesProtected -or $rules.Count -ne @($sids.Value | Select-Object -Unique).Count) { throw 'ACL did not persist' }
  foreach ($rule in $rules) {
    if ($rule.IsInherited -or $rule.IdentityReference.Value -notin $sids.Value -or
        $rule.FileSystemRights -ne 'FullControl' -or $rule.AccessControlType -ne 'Allow') {
      throw 'Unexpected effective ACL'
    }
  }
  [Console]::WriteLine(('winps:{0} security:{1}' -f $PSVersionTable.PSVersion, $module.Version))
} catch {
  $id = ($_.FullyQualifiedErrorId -replace '[^a-zA-Z0-9.,_+-]', '') -replace '^(.{120}).*$', '$1'
  $type = ($_.Exception.GetBaseException().GetType().Name -replace '[^a-zA-Z0-9_]', '')
  [Console]::WriteLine(('failed:{0}:{1}:{2}' -f $stage, $id, $type))
  exit 1
}
`;

export function windowsAclCommand(parent, directory) {
  const env = childEnvironment(parent, true);
  if (!/^[a-zA-Z]:[\\/][^\r\n]+$/.test(env.SYSTEMROOT ?? ""))
    throw new Error(
      "Missing Windows system root for the PowerShell ACL launcher",
    );
  const executable = join(
    env.SYSTEMROOT,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return {
    executable,
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(aclScript, "utf16le").toString("base64"),
    ],
    env: {
      ...env,
      HOLOTES_WINPS: executable,
      HOLOTES_OWNED_BARRIER_DIR: directory,
    },
  };
}

export function aclResult(output, status) {
  const line = output.trim();
  if (status === 0 && /^winps:5\.1\.[\d.]+ security:3\.0\.0\.0$/.test(line))
    return line;
  if (
    /^failed:(executable|module|import|acl):[a-zA-Z0-9.,_+-]{0,120}:[a-zA-Z0-9_]{1,120}$/.test(
      line,
    )
  )
    throw new Error(`Windows PowerShell ${line.slice(7)}`);
  throw new Error(
    `Windows PowerShell ACL launcher failed (${status ?? "no exit code"})`,
  );
}

export async function scratchCheck(parent, env, budget, onResult, run) {
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await access(parent, constants.W_OK);
  const scratch = await mkdtemp(join(parent, "permissions-"));
  try {
    let acl = "posix";
    if (process.platform === "win32") {
      const { env: child } = windowsAclCommand(env, scratch);
      run.disposeLauncher = () => rm(scratch, { recursive: true });
      const proof = await prepareLauncher(
        scratch,
        aclScript,
        child,
        stage(15_000, budget),
        onResult,
      );
      acl = aclResult(proof, 0);
    } else await chmod(scratch, 0o700);
    const bytes = "holotes-preflight\n";
    await writeFile(join(scratch, "original"), bytes, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(join(scratch, "original"), join(scratch, "renamed"));
    if ((await readFile(join(scratch, "renamed"), "utf8")) !== bytes)
      throw new Error("Workspace rename verification failed");
    const { bavail, bsize } = await statfs(scratch);
    return { acl, availableBytes: bavail * bsize };
  } finally {
    if (!run?.disposeLauncher) await rm(scratch, { recursive: true });
  }
}

export async function barrierUser(directory) {
  if (process.platform === "win32") return "10001:10001";
  const uid = process.getuid();
  if (uid === 0) await chown(directory, 10001, 10001);
  await chmod(directory, 0o700);
  return uid === 0 ? "10001:10001" : `${uid}:${process.getgid()}`;
}

export async function browserContract(browser) {
  if (browser && !isAbsolute(browser))
    throw new Error("HOLOTES_BROWSER_PATH must be absolute");
  const { chromium } = await import("playwright");
  const bundled = chromium.executablePath();
  const executable = await realpath(browser ?? bundled).catch(() => {
    throw new Error("Required Chromium artifact is unavailable");
  });
  await access(executable, constants.X_OK);
  if (!browser) {
    const shell = bundled.replace(
      /([\\/])chromium-(\d+)([\\/]).*$/,
      (_, slash, revision) =>
        [
          `chromium_headless_shell-${revision}`,
          process.platform === "win32"
            ? "chrome-headless-shell-win64"
            : process.platform === "darwin"
              ? `chrome-headless-shell-mac-${process.arch === "arm64" ? "arm64" : "x64"}`
              : `chrome-headless-shell-linux${process.arch === "arm64" ? "-arm64" : "64"}`,
          process.platform === "win32"
            ? "chrome-headless-shell.exe"
            : "chrome-headless-shell",
        ].reduce((path, part) => path + slash + part, ""),
    );
    if (shell === bundled)
      throw new Error("Could not locate the bundled Chromium headless shell");
    await access(shell, constants.X_OK).catch(() => {
      throw new Error("Required Chromium headless shell is unavailable");
    });
    if (process.platform === "linux") return realpath(shell);
  }
  return executable;
}

export async function composeContract(
  docker,
  command,
  options,
  expected,
  override,
  budget,
) {
  const raw = await capture(
    docker,
    [...command, "config", "--format", "json"],
    options,
    "Compose config",
    budget,
  );
  if (options.env.HOLOTES_BASELINE_OWNER)
    (await import("./e2e-x100.mjs")).model(JSON.parse(raw), options.env);
  return assertComposeContract(raw, options.env, expected, override);
}

export function publishedHttpsPort(binding, project) {
  const prefix = `${project} web `;
  if (!binding.startsWith(prefix))
    throw new Error("Published port belongs to a different stand");
  const ports = JSON.parse(binding.slice(prefix.length));
  const https = ports?.["443/tcp"];
  const port = Number(https?.[0]?.HostPort);
  if (
    https?.length !== 1 ||
    https[0].HostIp !== "127.0.0.1" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    Object.values(ports).some((entries) => entries !== https && entries?.length)
  )
    throw new Error("Expected one ephemeral loopback HTTPS binding");
  return port;
}

export function assertComposeContract(model, env, expected, override) {
  const config = JSON.parse(model);
  const { db, migrate, server, web } = config.services;
  const bind = server.volumes?.find(
    (volume) => volume.target === "/run/holotes-rule-job-barrier",
  );
  const normalizedPath = (path) =>
    path
      ?.replaceAll("\\", "/")
      .replace(/^([a-z]):/i, (_, drive) => drive.toUpperCase() + ":");
  if (
    !/^postgres:[a-zA-Z0-9._-]+@sha256:[a-f0-9]{64}$/.test(db.image) ||
    db.ports?.length ||
    !config.networks.database?.internal ||
    [migrate, web, server].some(
      (service) => service.build || service.pull_policy !== "never",
    ) ||
    migrate.image !== expected.runtime ||
    web.image !== expected.web ||
    server.image !== (override?.image ?? expected.runtime) ||
    [migrate, server].some(
      (service) =>
        service.environment.HOLOTES_DB_NAME !== env.HOLOTES_E2E_DATABASE,
    ) ||
    web.ports?.length !== 1 ||
    web.ports[0].host_ip !== "127.0.0.1" ||
    ![undefined, "", "0", 0].includes(web.ports[0].published) ||
    Number(web.ports[0].target) !== 443 ||
    web.ports[0].protocol !== "tcp" ||
    (override
      ? bind?.type !== "bind" ||
        bind.bind?.create_host_path !== false ||
        normalizedPath(bind.source) !== normalizedPath(override.directory) ||
        server.user !== override.user ||
        server.entrypoint?.join(" ") !== "/usr/local/bin/holotes-server-test" ||
        server.command?.join(" ") !==
          "--ignored --exact rule_job_test_server::serve_with_rule_job_barrier --nocapture" ||
        server.environment.HOLOTES_TEST_RUN_ID !== override.runId
      : bind)
  )
    throw new Error("Resolved Compose model differs from the acceptance plan");
  return {
    databaseImage: db.image,
    loopback: true,
    ruleJobOverride: Boolean(override),
  };
}

export async function waitReady(
  database,
  image,
  budget,
  owner,
  {
    diagnostic,
    currentBinding,
    resolveWebPort,
    backendIdentity,
    engineCommand,
    readLog,
    boundedSql,
    verifyBaseline,
    linux = process.platform === "linux",
    health = trustedHealth,
    networkReadiness = serverNetworkReadiness,
    pause = delay,
  },
) {
  budget = { ...budget, infrastructure: true };
  let first;
  let expected = owner?.server;
  let binding;
  let peers;
  let pending = false;
  const checkBinding = async ({ address, networks }) => {
    const ca = await engineCommand(
      stage(3500, budget),
      [
        "exec",
        currentBinding().web,
        "cat",
        "/data/caddy/pki/authorities/local/root.crt",
      ],
      "read CA from owned web container",
    );
    const { engine, web, db, origin } = currentBinding();
    const current = [engine, web, db, origin, address, ca, networks?.join(" ")];
    binding ??= current;
    if (!ca || current.some((value, i) => value !== binding[i]))
      throw new Error("Readiness binding changed");
    return ca;
  };
  const networkReady = async ({ container, networks }) => {
    const observed = await networkReadiness(
      container,
      networks,
      budget,
      engineCommand,
    );
    peers ??= observed.peers;
    if (peers !== observed.peers)
      throw new Error("Server network peers changed during readiness");
    pending = !observed.ready;
    return observed.ready;
  };
  const started = Date.now();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (attempt && !budget.signal.aborted)
      await pause(500, undefined, { signal: budget.signal }).catch(() => {});
    if (budget.signal.aborted) break;
    const retry = (reason, requestId) => {
      first ??= new Error("HTTPS readiness: " + reason);
      (diagnostic.readinessRetries ??= []).push({
        correlation: budget.trace?.correlation,
        epoch: owner?.epoch,
        requestId,
        attempt: attempt + 1,
        reason,
        elapsedMs: Date.now() - started,
      });
    };
    try {
      await resolveWebPort(budget);
      const backend = await backendIdentity(
        database,
        image,
        budget,
        false,
        linux,
      );
      const { container, address } = backend;
      expected ??= container;
      if (expected !== container)
        throw new Error("Backend changed during scenario readiness");
      if (owner) owner.server ??= container;
      const ca = await checkBinding(backend);
      if (linux && !(await networkReady(backend))) continue;
      let readiness;
      try {
        readiness = await health(
          `${currentBinding().origin}/health/ready`,
          ca,
          budget.signal,
        );
      } catch (error) {
        if (
          budget.signal.aborted ||
          !["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT"].includes(error.code)
        )
          throw error;
        retry(error.code);
        continue;
      }
      if (readiness.status === 200) {
        let payload;
        try {
          payload = JSON.parse(readiness.body);
        } catch {
          throw new Error("Invalid readiness JSON");
        }
        if (payload?.status !== "ready" || Object.keys(payload).length !== 1)
          throw new Error("Invalid readiness payload");
      }
      const temporary =
        readiness.status === 503 &&
        readiness.body === '{"code":"database_unavailable"}';
      if (
        (readiness.status !== 200 && !temporary) ||
        !/^[a-f0-9]{32}$/.test(readiness.requestId ?? "")
      )
        throw new Error(
          `HTTPS readiness returned HTTP ${readiness.status} without a valid readiness proof`,
        );
      let matches = false;
      for (let read = 0; read < 3 && !matches; read++) {
        if (read) await pause(100, undefined, { signal: budget.signal });
        const event = await readLog(container, budget);
        matches = `${event.stdout}\n${event.stderr}`
          .split(/\r?\n/)
          .some((line) => {
            try {
              const log = JSON.parse(line);
              return (
                log.fields?.message === "http response" &&
                log.fields.status === readiness.status &&
                (log.span?.request_id === readiness.requestId ||
                  log.spans?.some(
                    (span) => span.request_id === readiness.requestId,
                  ))
              );
            } catch {
              return false;
            }
          });
      }
      if (!matches)
        throw new Error(
          "HTTPS response has no matching event in the owned backend",
        );
      if (temporary) {
        retry("database_unavailable", readiness.requestId);
      } else {
        const connection = await boundedSql(
          budget,
          "postgres",
          `SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname='${database}'
              AND usename='holotes_runtime' AND backend_type='client backend'
              AND client_addr='${address}'::inet)`,
        );
        const confirmed = await backendIdentity(
          database,
          image,
          budget,
          false,
          linux,
        );
        await resolveWebPort(budget);
        if (
          connection !== "t" ||
          confirmed.container !== container ||
          confirmed.address !== address
        )
          throw new Error(
            "Backend changed or has no matching PostgreSQL connection",
          );
        if (linux) {
          await checkBinding(confirmed);
          if (!(await networkReady(confirmed)))
            throw new Error(
              "Server network interfaces lost readiness before admission",
            );
        }
        if (diagnostic.baselineX100) await verifyBaseline(budget, container);
        (diagnostic.readiness ??= []).push({
          database,
          image,
          container,
          ...currentBinding(),
          requestId: readiness.requestId,
        });
        return container;
      }
    } catch (error) {
      if (!first) throw error;
      throw new AggregateError([first, error], "Stand readiness failed");
    }
  }
  throw new Error(
    pending
      ? "Server network interfaces did not become ready"
      : "The disposable HTTPS stand is not ready",
    { cause: first },
  );
}
