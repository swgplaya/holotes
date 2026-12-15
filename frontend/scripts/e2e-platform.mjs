// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { constants } from "node:fs";
import {
  access,
  chmod,
  chown,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  statfs,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { childEnvironment } from "./e2e-plan.mjs";
import { capture, prepareLauncher, stage } from "./e2e-process.mjs";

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
  const id = await capture(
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
