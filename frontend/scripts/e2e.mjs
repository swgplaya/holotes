// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { randomBytes, randomUUID } from "node:crypto";
import {
  appendFile,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rmdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { createServer as createControlServer } from "node:http";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  formatDiagnosticSummary,
  observedFailureIds,
  projectDiagnostic,
  validObservation,
  writeDiagnostic,
} from "./e2e-diagnostics.mjs";
import {
  childEnvironment,
  imageIdPattern,
  launchPlan,
  jobStories,
  selectScenarios,
} from "./e2e-plan.mjs";
import { runJobs } from "./jobs.mjs";
import { uuidPattern } from "../e2e/rule-worker.ts";
import {
  checks,
  inventoryWithChecks,
  runCheck,
} from "./e2e-infrastructure.mjs";
import {
  aclResult,
  assertComposeContract,
  assertEngine,
  barrierUser,
  browserContract,
  composeContract,
  localEngine,
  publishedHttpsPort,
  scratchCheck,
  serverNetworkReadiness,
  windowsAclCommand,
} from "./e2e-platform.mjs";
import { prepareSqlEngine } from "./e2e-sql-engine.mjs";
import {
  collectInputs,
  pinnedImage,
  prepareArtifact,
  rememberArtifact,
  resolveArtifacts,
  verifyArtifactFiles,
} from "./e2e-artifacts.mjs";
import {
  capture,
  execute,
  interrupted,
  launcherEnvironment,
  processError,
  stage,
} from "./e2e-process.mjs";
import {
  inspectProject as inventoryProject,
  Ownership,
  projectResources,
  removalConfirmed,
} from "./e2e-ownership.mjs";
import {
  ControlConflict,
  OpenRejected,
  ScenarioControl,
} from "./e2e-control.mjs";
import {
  artifactLedger,
  artifactLedgerScript,
  ledgerQuery,
  trustedHealth,
} from "./e2e-postgres.mjs";

const backend = fileURLToPath(new URL("../../backend/", import.meta.url));
const npmRoot = fileURLToPath(new URL("../", import.meta.url));
const root = resolve(backend, "..");
const onWindows = process.platform === "win32";
const controlBudgetMs = 55_000; // The Playwright lifecycle fixture allows 60 s.
const stopBudgetMs = 35_000;

async function boundedCommand(executable, command, options, budget, label) {
  const result = await execute(executable, command, options, budget, label);
  if (result.outcome !== "passed") throw commandError(result);
  return result.stdout.trim();
}

const extended = process.argv.slice(2).includes("--diagnostic-x100")
  ? await import("./e2e-x100.mjs")
  : undefined;
const runName = `holotes-e2e-${randomBytes(6).toString("hex")}`;
if (extended && !process.send) {
  const code = await extended.supervise(
    join(backend, ".test-data", runName),
    runName,
  );
  process.exit(code);
}
const supervisor = extended && (await extended.receive(interrupted()));
const id = supervisor?.id ?? runName;
const outputDirectory = join(backend, ".test-data", id);
const artifactDirectory = join(backend, ".test-data", "acceptance-artifacts");
const main = supervisor?.main ?? interrupted();
const ownership = new Ownership((record) =>
  appendFile(
    join(outputDirectory, "ownership.jsonl"),
    JSON.stringify({ runId: id, ...record }) + "\n",
    { mode: 0o600 },
  ),
);
/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
function diagnosticPlan(argv, env) {
  const index = argv.indexOf("--diagnostic-x1");
  if (index < 0) throw new Error("Missing diagnostic x1 flag");
  const plan = launchPlan(
    argv.filter((_, i) => i !== index),
    env,
  );
  const host = childEnvironment(env);
  if (
    plan.mode === "upgrade" ||
    plan.bank === "heavy" ||
    plan.preflight ||
    plan.prepare ||
    plan.verifyArtifact ||
    plan.certificatesOnly ||
    host.CI ||
    host.GITHUB_ACTIONS
  )
    throw new Error("Diagnostic x1 requires a local standard scenario run");
  return plan;
}

/** @param {ReturnType<typeof diagnosticPlan>} plan
 * @param {Array<{id:string,phase:string}>} inventory */
function diagnosticSelection(plan, inventory, classify) {
  const classification = classify(inventory);
  const selection = selectScenarios(
    plan,
    inventory.filter(({ id }) => classification.baseline.includes(id)),
  );
  return { classification, selection };
}

let host;
let plan;
const x1 = process.argv.slice(2).some((arg) => arg.startsWith("--diagnostic"));
const eventFile = join(outputDirectory, "observations.jsonl");
const reportName = x1 ? "baseline.json" : "acceptance.json";
let classification;
try {
  host = childEnvironment(process.env);
  const argv = process.argv.slice(2);
  if (extended) {
    const args = [...argv];
    args[args.indexOf("--diagnostic-x100")] = "--diagnostic-x1";
    plan = { ...diagnosticPlan(args, process.env), baselineX100: true };
    if (
      plan.mode !== "fresh" ||
      Object.values(plan.references).some(Boolean) ||
      plan.defaults.some((phase) => phase !== "functional") ||
      Object.keys(process.env).some((k) =>
        /^(HOLOTES_BASELINE_|HOLOTES_E2E_URL$|HOLOTES_E2E_BASELINE_IMPORT$|CI$|GITHUB_ACTIONS$)/i.test(
          k,
        ),
      )
    )
      throw new Error("Expected isolated local fresh baseline");
  } else
    plan = x1
      ? diagnosticPlan(argv, process.env)
      : launchPlan(argv, process.env);
} catch (error) {
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(outputDirectory, reportName),
    JSON.stringify({
      ...(x1
        ? {
            diagnostic: true,
            acceptance: false,
            multiplier: 1,
            correctness: "INCONCLUSIVE",
            performance: "INCOMPLETE",
            infrastructure: "FAIL",
            completeness: "NOT RUN",
            collector: "NOT RUN",
            cleanup: "NOT RUN",
          }
        : {}),
      ...extended?.incomplete(),
      schema: 1,
      status: "failed",
      failedCheck: "launch-plan",
      exitCode: 1,
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  const stageName = process.argv.some(
    (arg) => arg === "--prepare=verify" || arg === "--verify-artifact=verify",
  )
    ? "verify"
    : process.argv.some(
          (arg) =>
            arg === "--prepare=runtime" || arg === "--verify-artifact=runtime",
        )
      ? "runtime"
      : "e2e";
  try {
    const value = projectDiagnostic({
      schema: 1,
      stage: stageName,
      status: "failed",
      phase: "preflight",
      process: null,
      report: null,
      primary: {
        kind: "selection",
        id: null,
        retry: null,
        status: null,
        matcher: null,
        file: null,
        line: null,
        column: null,
        source: null,
        operation: null,
        service: null,
        exit: null,
        code: null,
        sqlState: null,
        health: null,
        oomKilled: null,
        expectedStatus: null,
        actualStatus: null,
        test: null,
      },
      secondary: [],
      cleanup: {
        status: "not-run",
        confirmed: false,
        remaining: null,
        unknownOperations: 0,
        errors: [],
      },
      evidence: { complete: true, truncated: false },
      runId: runName.slice(-12),
    });
    const target =
      process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP
        ? join(process.env.RUNNER_TEMP, "holotes-public", `${stageName}.json`)
        : join(outputDirectory, "diagnostics-v1.json");
    await writeDiagnostic(target, value);
    console.error(formatDiagnosticSummary(value));
  } catch {
    console.error("diagnostics-write-failed");
  }
  throw error;
}
const docker = plan.docker;
const diagnostic = {
  ...(extended ? { baselineX100: true } : {}),
  schema: 1,
  mode: plan.mode,
  intent:
    plan.preflight ??
    plan.prepare ??
    plan.verifyArtifact ??
    (plan.certificatesOnly ? "tls" : "acceptance"),
  node: process.version,
  requestedPhase: plan.selector === "phase" ? plan.value : undefined,
  upgrade: plan.mode === "upgrade" ? "skipped" : undefined,
  checks: {},
  currentPhase: "preflight",
};
let finalCleanupErrors = [];
const publicDiagnosticName = () => {
  const stageName = plan.prepare ?? plan.verifyArtifact;
  return ["verify", "runtime"].includes(stageName) ? stageName : "e2e";
};
async function savePublicDiagnostic() {
  const stageName = publicDiagnosticName();
  const processData = diagnostic.playwright?.process ?? null;
  const direct = diagnostic.results?.[diagnostic.failedCheckId];
  const primary =
    diagnostic.playwright?.primary ??
    (failure === undefined
      ? null
      : {
          kind:
            direct?.status === "timedOut" || processData?.outcome === "timeout"
              ? "timeout"
              : direct?.assertion
                ? "assertion"
                : "unknown",
          id: diagnostic.failedCheckId ?? null,
          retry: diagnostic.failedCheckId ? 0 : null,
          status: direct?.status ?? null,
          matcher: null,
          file: null,
          line: null,
          column: null,
          source: null,
          operation: null,
          service: null,
          exit: Number.isInteger(diagnostic.playwright?.process?.code)
            ? diagnostic.playwright.process.code
            : null,
          code: ["output-limit", "timeout", "spawn-error"].includes(
            diagnostic.playwright?.process?.outcome,
          )
            ? diagnostic.playwright.process.outcome
            : "unknown",
          sqlState: null,
          health: null,
          oomKilled: null,
          expectedStatus: null,
          actualStatus: null,
          test: null,
        });
  const cleanupConfirmed =
    diagnostic.cleanup === "passed" &&
    finalCleanupErrors.length === 0 &&
    ownership.unresolved().length === 0;
  const cleanupInventory = diagnostic.ownership?.inventory;
  const remaining =
    cleanupInventory &&
    ["containers", "networks", "volumes"].every((key) =>
      Array.isArray(cleanupInventory[key]?.resources),
    )
      ? {
          containers: cleanupInventory.containers.resources.length,
          networks: cleanupInventory.networks.resources.length,
          volumes: cleanupInventory.volumes.resources.length,
          images: temporaryImages.size,
        }
      : null;
  const cleanupCodes = [];
  if (ownership.unresolved().length) cleanupCodes.push("late-operation");
  if (!remaining) cleanupCodes.push("inventory-unknown");
  if (finalCleanupErrors.length && !cleanupCodes.length)
    cleanupCodes.push("docker-error");
  const input = {
    schema: 1,
    stage: stageName,
    status:
      failure === undefined && diagnostic.status === "passed"
        ? "passed"
        : failure === undefined
          ? "incomplete"
          : "failed",
    phase:
      diagnostic.failurePhase ??
      diagnostic.playwright?.phase ??
      diagnostic.currentPhase,
    process: processData,
    report: diagnostic.playwright?.report ?? null,
    primary,
    secondary: diagnostic.playwright?.secondary ?? [],
    cleanup: {
      status:
        diagnostic.cleanup === "passed"
          ? "passed"
          : diagnostic.cleanup === "failed"
            ? "failed"
            : !standAttempted
              ? "not-run"
              : "unknown",
      confirmed: cleanupConfirmed,
      remaining,
      unknownOperations: ownership.unresolved().length,
      errors: cleanupCodes,
    },
    evidence: {
      complete:
        failure === undefined
          ? diagnostic.collectionFailed !== true &&
            diagnostic.playwright?.truncated !== true
          : diagnostic.playwright?.evidenceComplete === true &&
            diagnostic.collectionFailed !== true,
      truncated: diagnostic.playwright?.truncated === true,
      ...(diagnostic.playwright?.evidenceCode
        ? { code: diagnostic.playwright.evidenceCode }
        : diagnostic.collectionFailed ||
            (failure !== undefined && !diagnostic.playwright)
          ? { code: "diagnostics-incomplete" }
          : {}),
    },
    runId: id.match(/[a-f0-9]{12}$/)?.[0],
    commit: process.env.GITHUB_SHA,
    sourceSetId: diagnostic.sourceSetId,
    images: {
      runtime:
        runtimeImage ??
        (plan.prepare === "runtime"
          ? (resolvedArtifacts?.runtime?.id ?? null)
          : null),
      web: webImage ?? null,
      verify:
        plan.prepare === "verify" || plan.verifyArtifact === "verify"
          ? (resolvedArtifacts?.verify?.id ?? null)
          : null,
    },
    versions: {
      node: process.version,
      playwright: diagnostic.checks?.playwright ?? null,
      os: process.platform,
      arch: process.arch,
    },
  };
  const target =
    process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_TEMP
      ? join(process.env.RUNNER_TEMP, "holotes-public", `${stageName}.json`)
      : join(outputDirectory, "diagnostics-v1.json");
  try {
    const projected = projectDiagnostic(input);
    await writeDiagnostic(target, projected);
    const summary = formatDiagnosticSummary(projected);
    if (summary) console.error(summary);
  } catch {
    diagnostic.diagnosticsWriteFailed = true;
    console.error("diagnostics-write-failed");
    if (failure === undefined) {
      failure = new Error("diagnostics-write-failed");
      diagnostic.status = "failed";
      diagnostic.exitCode = 1;
    }
  }
}
const secondaryErrors = [];
let engine;
let sqlEngine;
let endpoint;
let resolvedArtifacts;
let selection;
let snapshot;
let runtimeImage;
let webImage;
let dbContainer;
let webContainer;
let currentLedger;
let previousLedger;
let templateSeed;
const fixture = () => randomBytes(24).toString("hex");
let origin;
const env = {
  ...host,
  HOLOTES_DOCKER: docker,
  HOLOTES_VERSION: plan.version,
  HOLOTES_DB_ADMIN_PASSWORD: fixture(),
  HOLOTES_DB_MIGRATOR_PASSWORD: fixture(),
  HOLOTES_DB_RUNTIME_PASSWORD: fixture(),
  HOLOTES_E2E_PASSWORD: fixture(),
  HOLOTES_HOST_PORT: "18080",
  HOLOTES_E2E_URL: "https://localhost:18080", // Config validation during discovery only.
  HOLOTES_E2E_PROJECT: id,
  HOLOTES_E2E_DATABASE: "holotes_dev",
  HOLOTES_SESSION_ABSOLUTE_SECONDS: "43200",
  HOLOTES_SESSION_IDLE_SECONDS: "1800",
  HOLOTES_ARGON2_PARALLELISM: "2",
  ...(extended
    ? {
        HOLOTES_BASELINE_OWNER: randomUUID(),
        HOLOTES_BASELINE_PROFILE: extended.profile.fingerprint,
        HOLOTES_BASELINE_STOP_MS: supervisor.stop,
      }
    : {}),
};
const args = (...args) => [
  "compose",
  "--env-file",
  extended ? join(outputDirectory, "empty.env") : ".env.example",
  "-p",
  id,
  "-f",
  "compose.yaml",
  "-f",
  "infra/compose.e2e.yaml",
  "-f",
  "infra/compose.test-port.yaml",
  ...(extended ? ["-f", "infra/compose.e2e.baseline.yaml"] : []),
  ...args,
];
const options = { cwd: backend, env, onResult: recordProcess };
const isolation = extended?.guard(
  env,
  engineCommand,
  inspectProject,
  (budget) => assertEngine(docker, engine, options, budget, 1000),
);
let pinned;
let migrationId;
let replacementPending = false;
function checkpoint(phase) {
  if (extended && process.connected)
    process.send(
      {
        phase,
        sourceSetId: diagnostic.sourceSetId ?? null,
        images: { runtime: runtimeImage ?? null, web: webImage ?? null },
        observed: isolation.observed,
        results: diagnostic.results,
        engineId: engine?.id,
        sourceHashes: {
          runtime: resolvedArtifacts?.runtime?.metadata?.sourceSha256 ?? null,
          web: resolvedArtifacts?.web?.metadata?.sourceSha256 ?? null,
        },
      },
      () => {},
    );
}
const ruleJobOverride = "infra/compose.e2e.rule-job.yaml";
let ruleJobImage;
function needsRuleBarrier(selection) {
  return selection?.requested.some(
    (id) => id === "rules-concurrent" || id.startsWith("c2-worker-"),
  );
}
let pendingRuleJobProbe;
let ruleJobProbeCleanupError;
let lastKnownRuleJobServer;
let scenario;

function redact(text) {
  for (const secret of [
    env.HOLOTES_E2E_PASSWORD,
    env.HOLOTES_DB_ADMIN_PASSWORD,
    env.HOLOTES_DB_MIGRATOR_PASSWORD,
    env.HOLOTES_DB_RUNTIME_PASSWORD,
    env.HOLOTES_E2E_CONTROL_TOKEN,
    env.HOLOTES_BASELINE_OWNER,
  ]) {
    if (secret) text = text.replaceAll(secret, "[redacted]");
  }
  return text.replace(
    /^.*(?:__Host-holotes_|\$argon2id|authorization:|set-cookie:).*$/gim,
    "[redacted]",
  );
}

function commandError(result) {
  const error = processError(result);
  // Compose config, Docker info and SQL stdout can contain configuration or fixture data.
  const stall =
    !x1 && result.stderr && redact(result.stderr).trim().slice(-800);
  if (stall && !["Compose config", "Docker Engine info"].includes(result.phase))
    error.message += `: ${stall}`;
  return error;
}

async function recordProcess({ stdout, stderr, ...result }) {
  const entries = [
    appendFile(
      join(outputDirectory, "processes.jsonl"),
      JSON.stringify({ runId: id, ...result }) + "\n",
      { mode: 0o600 },
    ),
  ];
  if (
    !x1 &&
    result.phase !== "Playwright run jobs" &&
    (result.outcome !== "passed" ||
      /^build |^Playwright run/.test(result.phase) ||
      stderr) &&
    !/config|engine info|artifact image/i.test(result.phase)
  ) {
    for (const [stream, value] of Object.entries({ stdout, stderr })) {
      if (value)
        entries.push(
          appendFile(
            join(outputDirectory, `process-${stream}.log`),
            `[${result.phase}]\n${redact(value)}\n`,
            { mode: 0o600 },
          ),
        );
    }
  }
  const timer = new AbortController();
  try {
    const saved = await Promise.race([
      Promise.allSettled(entries).then((written) =>
        written.every((entry) => entry.status === "fulfilled"),
      ),
      delay(1500, false, { signal: timer.signal, ref: false }),
    ]);
    if (!saved) diagnostic.processLogWriteFailed = true;
  } finally {
    timer.abort();
  }
}

function dockerArgs(command) {
  return endpoint ? ["--host", endpoint, ...command] : command;
}

function engineCommand(budget, command, label, commandOptions = options) {
  return boundedCommand(
    docker,
    dockerArgs(command),
    commandOptions,
    budget,
    label,
  );
}

function composeMutation(command) {
  const index = command[0] === "-f" ? 2 : 0;
  return ["up", "run", "start", "restart"].includes(command[index])
    ? command[index]
    : undefined;
}

async function boundedCompose(budget, command, commandOptions = options) {
  const mutation = composeMutation(command);
  const action = () =>
    engineCommand(
      budget,
      args(...command),
      `compose ${mutation ?? command[0]}`,
      commandOptions,
    );
  if (!mutation) return action();
  await assertEngine(docker, engine, options, budget, 1000); // Compose
  budget.signal.throwIfAborted();
  return ownership.mutate(`compose ${mutation}`, id, async () => {
    const result = await action();
    ownership.set(id, "created", { type: "compose-project" });
    return result;
  });
}

async function ignoringMissing(operation) {
  try {
    return await operation();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function removeRuleJobProbe(probe, parent) {
  const budget = stage(stopBudgetMs, parent);
  await assertEngine(docker, engine, options, budget, 3500); // list
  for (;;) {
    const container = await engineCommand(
      stage(3500, budget),
      ["ps", "-aq", "--no-trunc", "--filter", probe.filter],
      "find rule-job probe container",
    );
    if (container) {
      if (
        !/^[a-f0-9]{64}$/.test(container) ||
        (probe.container && container !== probe.container)
      )
        throw new Error("Unexpected rule-job probe container identity");
      probe.container = container;
      await engineCommand(
        budget,
        ["rm", "-f", "-v", container],
        "remove rule-job probe container",
      );
    } else if (probe.container) {
      ownership.reconciled(probe.name, ["create probe", "start probe"]);
      ownership.set(probe.name, "removed", {
        type: "container",
        label: probe.filter,
      });
      return;
    } else {
      // The daemon may still complete an interrupted create. An empty
      // listing cannot confirm cleanup until that request is accounted for.
      if (budget.deadline - performance.now() <= 250)
        throw new Error("Rule-job probe creation could not be reconciled");
      await delay(250, undefined, { signal: budget.signal });
    }
  }
}

async function imageProbe(
  image,
  script,
  extra = [],
  { network = "none", input } = {},
) {
  const budget = stage(network === "none" ? 30_000 : 60_000, main);
  // Reserve one second per command without changing their own deadlines.
  await assertEngine(docker, engine, options, budget, 4000); // create, inspect, start, exit
  const name = `${id}-probe-${randomUUID()}`;
  const label = `org.holotes.e2e.artifact-probe=${name}`;
  const probe = { name, filter: `label=${label}`, container: undefined };
  ownership.set(name, "intent", { type: "container", label: probe.filter });
  pendingRuleJobProbe = probe;
  let attached = false;
  try {
    const container = await ownership.mutate("create probe", name, () =>
      boundedCommand(
        docker,
        dockerArgs([
          "create",
          "--name",
          name,
          "--label",
          label,
          "--pull",
          "never",
          "--network",
          network,
          ...(input === undefined ? [] : ["-i"]),
          "--read-only",
          "--security-opt",
          "no-new-privileges",
          ...(network === "none"
            ? ["--cap-drop", "ALL"]
            : [
                "--tmpfs",
                "/tmp:rw,noexec,nosuid",
                "--tmpfs",
                "/root:rw,nosuid",
              ]),
          "--entrypoint",
          "/bin/sh",
          ...extra,
          image,
          "-ec",
          script,
        ]),
        options,
        budget,
        "create artifact probe",
      ),
    );
    if (!/^[a-f0-9]{64}$/.test(container))
      throw new Error("Invalid artifact probe container ID");
    probe.container = container;
    ownership.set(name, "created", {
      type: "container",
      label: probe.filter,
      container,
    });
    const isolation = await boundedCommand(
      docker,
      dockerArgs([
        "inspect",
        "--format",
        "{{.Image}} {{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}}",
        container,
      ]),
      options,
      budget,
      "artifact probe isolation",
    );
    if (isolation !== `${image} ${network} true`)
      throw new Error("Artifact probe did not get the expected isolated image");
    const output = await ownership.mutate("start probe", name, () =>
      boundedCommand(
        docker,
        dockerArgs([
          "start",
          "--attach",
          ...(input === undefined ? [] : ["--interactive"]),
          container,
        ]),
        { ...options, input },
        budget,
        "run artifact probe",
      ),
    );
    const exit = await boundedCommand(
      docker,
      dockerArgs([
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.ExitCode}}",
        container,
      ]),
      options,
      budget,
      "artifact probe exit state",
    );
    if (exit !== "exited 0")
      throw new Error("Artifact probe did not exit successfully");
    attached = true;
    return output;
  } finally {
    try {
      await removeRuleJobProbe(probe);
      pendingRuleJobProbe = undefined;
    } catch (error) {
      ruleJobProbeCleanupError = error;
      if (attached) throw error;
    }
  }
}

async function protectBarrierParent(directory, budget) {
  if (!onWindows) {
    await chmod(directory, 0o700);
    return;
  }
  const command = windowsAclCommand(host, directory);
  const result = await execute(
    command.executable,
    command.args,
    { ...options, env: command.env, limit: 8192 },
    budget,
    "barrier ACL",
  );
  return aclResult(result.stdout, result.code);
}

async function removeBarrier(owner) {
  const directory = owner?.barrier?.directory;
  if (!directory) return;
  // Only remove known marker names from directories created by this runner.
  for (const path of [directory, owner.barrierPending].filter(Boolean)) {
    for (const entry of (await ignoringMissing(() => readdir(path))) ?? []) {
      if (!/^(ready|release|cancel|ack)(\.[a-f0-9-]{36}\.tmp)?$/.test(entry))
        throw new Error("Unexpected entry in the owned barrier directory");
      await ignoringMissing(() => unlink(join(path, entry)));
    }
    await ignoringMissing(() => rmdir(path));
    ownership.set(path, "removed", { type: "bind-directory" });
  }
  delete owner.barrier;
  delete owner.barrierPending;
}

async function startRuleJobServer(owner, budget) {
  if (!ruleJobImage)
    throw new Error("The rule-job test image was not verified");
  const parent = join(outputDirectory, "barriers");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await protectBarrierParent(parent, budget);
  budget.signal.throwIfAborted();
  const directory = join(parent, `rule-job-barrier-${owner.generation}`);
  const runId = randomUUID();
  owner.barrier = { directory, runId };
  ownership.set(directory, "intent", { type: "bind-directory" });
  await ownership.flush();
  budget.signal.throwIfAborted();
  await mkdir(directory, { mode: 0o700 });
  ownership.set(directory, "created", { type: "bind-directory" });
  const pending = `${directory}.pending`;
  ownership.set(pending, "intent", { type: "bind-directory" });
  await ownership.flush();
  budget.signal.throwIfAborted();
  // The worker sees only the mounted sibling, never an unpublished decision.
  await mkdir(pending, { mode: 0o700 });
  owner.barrierPending = pending;
  ownership.set(pending, "created", { type: "bind-directory" });
  const user = await barrierUser(directory);
  const barrierOptions = {
    ...options,
    env: {
      ...databaseOptions(owner.database).env,
      HOLOTES_E2E_RULE_JOB_IMAGE: ruleJobImage,
      HOLOTES_E2E_RULE_JOB_DIRECTORY: directory,
      HOLOTES_E2E_RULE_JOB_RUN_ID: runId,
      HOLOTES_E2E_RULE_JOB_USER: user,
    },
  };
  assertComposeContract(
    await boundedCompose(
      budget,
      ["-f", ruleJobOverride, "config", "--format", "json"],
      barrierOptions,
    ),
    barrierOptions.env,
    { runtime: runtimeImage, web: webImage },
    { image: ruleJobImage, directory, runId, user },
  );
  await startScenarioBackend(
    owner,
    budget,
    [
      "-f",
      ruleJobOverride,
      "up",
      "--no-build",
      "--no-deps",
      "--force-recreate",
      "-d",
      "server",
    ],
    barrierOptions,
  );
}

async function startScenarioBackend(owner, budget, command, commandOptions) {
  if (extended && command.includes("--force-recreate")) {
    await isolation.verify(budget, pinned);
    replacementPending = true;
  }
  owner.serverStart = "unknown";
  await measured(owner, "backend-start", budget, () =>
    boundedCompose(budget, command, commandOptions),
  );
  owner.serverStart = "acknowledged";
}

function run(...command) {
  return boundedCompose(
    stage(command[0] === "up" ? 240_000 : 60_000, main),
    command,
  );
}

async function checkServerLogs(
  budget,
  suffix = "",
  services = ["server", "db", "web", "migrate"],
) {
  const errors = [];
  await Promise.all(
    services.map(async (service) => {
      try {
        const result = await execute(
          docker,
          dockerArgs(args("logs", "--no-color", "--tail", "2000", service)),
          { ...options, limit: 4 * 1024 * 1024 },
          budget,
          `logs ${service}`,
        );
        for (const [stream, value] of Object.entries({
          stdout: result.stdout,
          stderr: result.stderr,
        })) {
          if (!x1 && value)
            await writeFile(
              join(outputDirectory, `${service}${suffix}.${stream}.log`),
              redact(value),
              { flag: "wx", mode: 0o600 },
            );
        }
        if (result.outcome !== "passed") throw commandError(result);
        if (
          [result.stdout, result.stderr].some((text) => redact(text) !== text)
        )
          throw new Error(`Redacted sensitive material in ${service} logs`);
      } catch (error) {
        errors.push(error);
      }
    }),
  );
  if (errors.length) throw new AggregateError(errors, "Log collection failed");
}

async function browserCertificates() {
  const image = resolvedArtifacts.tls?.id;
  if (!image) return;
  const budget = stage(15_000, main);
  const web = await assertServiceImage("web", webImage, budget);
  const ca = await boundedCompose(budget, [
    "exec",
    "-T",
    "web",
    "cat",
    "/data/caddy/pki/authorities/local/root.crt",
  ]);
  const source = await readFile(
    new URL("./verify-browser-tls.sh", import.meta.url),
    "utf8",
  );
  await imageProbe(image, source, [], {
    network: `container:${web}`,
    input: ca + "\n",
  });
}

async function resolveWebPort(budget) {
  const web = await assertServiceImage("web", webImage, budget);
  const binding = await engineCommand(
    budget,
    [
      "inspect",
      "--format",
      '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{json .NetworkSettings.Ports}}',
      web,
    ],
    "inspect web port binding",
  );
  const port = publishedHttpsPort(binding, id);
  if (
    webContainer &&
    (web !== webContainer || port !== diagnostic.binding.port)
  )
    throw new Error("Published web identity changed during stand startup");
  env.HOLOTES_HOST_PORT = String(port);
  origin = env.HOLOTES_E2E_URL = `https://localhost:${port}`;
  diagnostic.binding = { web, port };
  webContainer = web;
}
async function initialize(database, image, parent) {
  const budget = stage(30_000, parent ?? main);
  await assertEngine(docker, engine, options, budget, 1000); // run
  const cmd =
    "holotes-server initialize 'Бюро Северный Свет — Équipe Международных Финансов' e2e-admin";
  const name = `${id}-bootstrap-${randomUUID()}`;
  ownership.set(name, "intent", { type: "compose-container" });
  const command = args(
    "run",
    "--rm",
    "--name",
    name,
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
  );
  let captured = "";
  let sent = 0;
  const decoders = { stdout: new StringDecoder(), stderr: new StringDecoder() };
  const result = await ownership.mutate("bootstrap", id, async () => {
    const result = await execute(
      docker,
      dockerArgs(command),
      {
        ...databaseOptions(database, image),
        onOutput(stream, chunk, stdin) {
          captured += decoders[stream].write(chunk);
          if (sent === 0 && captured.includes("Пароль:")) {
            sent += 1;
            stdin.write(env.HOLOTES_E2E_PASSWORD + "\n");
          }
          if (sent === 1 && captured.includes("Повторите пароль:")) {
            sent += 1;
            stdin.end(env.HOLOTES_E2E_PASSWORD + "\n");
          }
        },
      },
      budget,
      "bootstrap",
    );
    if (result.outcome !== "passed") throw commandError(result);
    return result;
  });
  ownership.set(name, "removed", { type: "compose-container" });
  if (
    sent !== 2 ||
    captured.includes(env.HOLOTES_E2E_PASSWORD) ||
    !captured.includes("Административная операция выполнена.")
  ) {
    throw new Error(
      `CLI bootstrap did not complete securely (exit ${result.code}, prompts ${sent})`,
    );
  }
}
async function browser(discovery, phase, expected, parent = main, jobs) {
  const phaseName = discovery ? "preflight" : phase;
  const workload = jobs ? "jobs" : phase;
  if (
    !discovery &&
    !["setup", "auth-prep", "functional", "import", "rules", "clear"].includes(
      phase,
    )
  )
    throw new Error("Unknown browser phase");
  diagnostic.currentPhase = phaseName;
  if (extended && !discovery) {
    const ready = diagnostic.readiness.at(-1);
    // prepareTemplate has stopped the server. Each clone is checked in waitReady.
    await isolation.verify(
      stage(15_000, parent),
      pinned,
      phase === "functional"
        ? undefined
        : { ...ready, server: ready.container },
    );
    checkpoint(phase);
  }
  const reportPath = join(
    outputDirectory,
    `playwright-${discovery ? "list" : "run"}-${workload}.json`,
  );
  const eventsPath = `${reportPath}.events.jsonl`;
  const grep = expected?.map((id) => `(?:^|\\s)@case-${id}(?=\\s|$)`).join("|");
  const command = [
    process.platform === "linux" && !discovery
      ? "scripts/e2e-browser-cli.mjs"
      : "node_modules/@playwright/test/cli.js",
    "test",
    "--workers=1",
    ...(discovery ? ["--list"] : []),
    ...(grep ? ["--grep", grep] : []),
  ];
  const playOptions = {
    cwd: npmRoot,
    env: {
      ...(jobs
        ? {
            ...host,
            DOCKER_CONFIG: undefined,
            HOLOTES_BROWSER_PATH: env.HOLOTES_BROWSER_PATH,
            HOLOTES_E2E_BROWSER_BINARY: env.HOLOTES_E2E_BROWSER_BINARY,
            HOLOTES_E2E_URL: env.HOLOTES_E2E_URL,
            ...jobs,
          }
        : env),
      ...launcherEnvironment(),
      HOLOTES_E2E_PLAYWRIGHT_REPORT: reportPath,
      ...(!discovery ? { HOLOTES_E2E_DIAGNOSTICS_EVENTS: eventsPath } : {}),
      ...(x1 && !discovery ? { HOLOTES_E2E_X1_EVENTS: eventFile } : {}),
      ...(extended &&
      !discovery &&
      phase === "import" &&
      selection?.requested.length === 1 &&
      selection.requested[0] === "import-performance-standard"
        ? { HOLOTES_E2E_BASELINE_IMPORT: "1" }
        : {}),
      ...(discovery ? { HOLOTES_E2E_DISCOVERY: "1" } : {}),
    },
    onResult: recordProcess,
    limit: 8 * 1024 * 1024,
  };
  // Standard benchmark body plus setup/teardown; x100 import is watchdog-bounded.
  if (extended && !discovery && ["functional", "import"].includes(phase)) {
    if (
      phase === "import" &&
      (selection?.requested.length !== 1 ||
        selection.requested[0] !== "import-performance-standard")
    )
      throw new Error("x100 import requires the approved standard scenario");
    for (const key of Object.keys(playOptions.env))
      if (key.startsWith("HOLOTES_BASELINE_")) delete playOptions.env[key];
    // Let Playwright flush the reporter before the watchdog reserve.
    const remaining = Math.floor(parent.deadline - performance.now()) - 10_000;
    if (remaining <= 0) throw new Error("No baseline workload budget left");
    command.push("--global-timeout", String(remaining));
    diagnostic.globalTimeoutMs = remaining;
  }
  const result = await execute(
    process.execPath,
    command,
    playOptions,
    stage(
      discovery
        ? 30_000
        : (expected.length * (phase === "functional" ? 300 : 600) + 30) *
            1000 *
            (extended && ["functional", "import"].includes(phase)
              ? extended.profile.multiplier
              : 1),
      parent,
    ),
    `Playwright ${discovery ? "list" : "run"} ${workload}`,
  );
  const code = result.code;
  const processSummary = {
    outcome: [
      "passed",
      "failed",
      "timeout",
      "output-limit",
      "process-error",
      "termination-unconfirmed",
    ].includes(result.outcome)
      ? result.outcome
      : result.outcome === "cancelled"
        ? "interrupted"
        : result.signal
          ? "signaled"
          : "unknown",
    code:
      !result.signal &&
      Number.isSafeInteger(code) &&
      code >= 0 &&
      code <= 2147483647
        ? code
        : null,
    signal: [
      "SIGTERM",
      "SIGKILL",
      "SIGINT",
      "SIGHUP",
      "SIGQUIT",
      "SIGABRT",
      "SIGSEGV",
    ].includes(result.signal)
      ? result.signal
      : result.signal
        ? "unknown"
        : null,
    durationMs: Number.isSafeInteger(result.durationMs)
      ? Math.min(86400000, Math.max(0, result.durationMs))
      : 0,
    closed: result.closed === true,
    firstFailure: [
      "timeout",
      "output-limit",
      "process-error",
      "termination-unconfirmed",
    ].includes(result.outcome)
      ? result.outcome === "timeout"
        ? "timeout"
        : "process"
      : result.firstFailure
        ? "process"
        : result.signal
          ? "process"
          : null,
    interruption:
      result.outcome === "timeout"
        ? "timeout"
        : result.outcome === "output-limit"
          ? "output-limit"
          : result.outcome === "cancelled"
            ? "cancelled"
            : result.signal
              ? "signal"
              : null,
  };
  let report;
  let reportState = "valid";
  try {
    const raw = await readFile(reportPath, "utf8");
    try {
      report = JSON.parse(raw);
    } catch {
      reportState = "invalid-json";
    }
    if (
      reportState === "valid" &&
      (!report ||
        !Array.isArray(report.tests) ||
        report.tests.some(
          (test) =>
            !test ||
            !Array.isArray(test.attempts) ||
            test.attempts.some((attempt) => !attempt),
        ) ||
        !Array.isArray(report.failureEvents) ||
        !Array.isArray(report.globalErrors) ||
        !["passed", "failed", "timedout", "interrupted", "unknown"].includes(
          report.status,
        ))
    )
      reportState = "invalid-schema";
  } catch (error) {
    reportState = error?.code === "ENOENT" ? "missing" : "unreadable";
  }
  const observationContext = (failureId, failurePhase, status) =>
    ["failed", "timedOut", "interrupted"].includes(status) &&
    ((failureId === "auth-prep" && failurePhase === "auth-prep") ||
      (failureId !== "auth-prep" &&
        observedFailureIds.has(failureId) &&
        failurePhase === "functional"));
  if (reportState === "valid" && report) {
    let malformedObservation = false;
    const sanitizeFailure = (failure, failureId, failurePhase, status) => {
      if (
        failure &&
        failure.observation !== undefined &&
        (!observationContext(failureId, failurePhase, status) ||
          failure.status !== status ||
          !validObservation(failure.observation))
      ) {
        delete failure.observation;
        malformedObservation = true;
      }
    };
    for (const event of report.failureEvents ?? []) {
      const item = report.tests.find((test) => test?.id === event?.id);
      const attempt = item?.attempts.find(
        (candidate) => candidate.retry === event?.retry,
      );
      sanitizeFailure(
        event,
        event?.id,
        item?.phase,
        attempt?.status === event?.status ? event?.status : null,
      );
    }
    for (const item of report.tests)
      for (const attempt of item.attempts)
        sanitizeFailure(attempt.failure, item.id, item.phase, attempt.status);
    if (malformedObservation) report.collectionFailed = true;
  }
  if (
    reportState === "valid" &&
    expected &&
    JSON.stringify(report.tests.map((test) => test.id).sort()) !==
      JSON.stringify([...expected].sort())
  )
    reportState = "id-mismatch";
  if (reportState === "valid") {
    const shapeOkay = report.tests.every(
      (test) =>
        typeof test.id === "string" &&
        /^[a-z0-9][a-z0-9_-]{0,95}$/.test(test.id) &&
        [
          "functional",
          "setup",
          "auth-prep",
          "import",
          "rules",
          "clear",
          "baseline",
        ].includes(test.phase) &&
        (discovery || test.phase === phase) &&
        test.attempts.every(
          (attempt) =>
            ["passed", "failed", "timedOut", "skipped", "interrupted"].includes(
              attempt.status,
            ) &&
            typeof attempt.executed === "boolean" &&
            Number.isInteger(attempt.retry) &&
            attempt.retry >= 0 &&
            attempt.retry <= 20 &&
            Number.isSafeInteger(attempt.durationMs) &&
            attempt.durationMs >= 0 &&
            (attempt.failure === null ||
              (attempt.failure &&
                [
                  "assertion",
                  "timeout",
                  "fixture",
                  "hook",
                  "worker",
                  "global",
                  "browser-launch",
                  "process",
                  "report",
                  "selection",
                  "cargo",
                  "postgres",
                  "compose",
                  "readiness",
                  "tls",
                  "cleanup",
                  "unknown",
                ].includes(attempt.failure.kind) &&
                (attempt.failure.observation === undefined ||
                  (test.id &&
                    observationContext(test.id, test.phase, attempt.status) &&
                    validObservation(attempt.failure.observation))))),
        ),
    );
    const knownFailureIds = report.failureEvents.every(
      (item) => item && (item.id === null || expected?.includes(item.id)),
    );
    const uniqueIds = new Set(report.tests.map((test) => test?.id));
    if (
      !shapeOkay ||
      uniqueIds.size !== report.tests.length ||
      !knownFailureIds ||
      report.globalErrors.some((item) => !item || item.id !== null) ||
      (report.status === "passed" && report.globalErrors.length > 0) ||
      (report.status === "passed" &&
        (discovery
          ? report.tests.some((test) => test.attempts.length !== 0) ||
            report.failureEvents.length !== 0 ||
            report.lastStarted != null
          : report.failureEvents.length !== 0 ||
            report.tests.some(
              (test) =>
                test.attempts.length !== 1 ||
                test.attempts[0].retry !== 0 ||
                !test.attempts[0].executed ||
                test.attempts[0].failure !== null ||
                test.attempts[0].status !== "passed",
            )))
    )
      reportState = "invalid-schema";
  }
  const actualReportIds = Array.isArray(report?.tests)
    ? report.tests
        .map((test) => test?.id)
        .filter(
          (value) =>
            typeof value === "string" &&
            /^[a-z0-9][a-z0-9_-]{0,95}$/.test(value),
        )
    : [];
  const extraReportCount = expected
    ? actualReportIds.filter((id) => !expected.includes(id)).length
    : 0;
  let lastStartedId =
    reportState === "valid" &&
    typeof report?.lastStarted === "string" &&
    expected?.includes(report.lastStarted)
      ? report.lastStarted
      : null;
  const reportValid = reportState === "valid";
  let sidecarIncomplete = false;
  let sidecarTruncated = false;
  let sidecarEvents = [];
  let sidecarLastStarted = null;
  const recovered = new Map();
  const recover = (event) => {
    if (!expected?.includes(event.id)) {
      sidecarIncomplete = true;
      return;
    }
    const previous = recovered.get(event.id);
    const start = event.event === "start";
    if (
      event.retry !== 0 ||
      (start ? previous : previous?.status !== "started") ||
      (!start &&
        (event.phase !== phase ||
          typeof event.executed !== "boolean" ||
          !["passed", "failed", "timedOut", "interrupted", "skipped"].includes(
            event.status,
          ) ||
          (event.status === "passed" && !event.executed) ||
          (event.status === "skipped" && event.executed) ||
          (event.failure && ["passed", "skipped"].includes(event.status))))
    ) {
      sidecarIncomplete = true;
      recovered.set(event.id, { status: "unknown", executed: false });
      return;
    }
    recovered.set(
      event.id,
      start
        ? { status: "started", executed: false }
        : { status: event.status, executed: event.executed },
    );
  };
  if (!reportValid) {
    try {
      const info = await lstat(eventsPath);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024) {
        sidecarIncomplete = true;
        sidecarTruncated = info.size > 1024 * 1024;
      } else {
        const content = await readFile(eventsPath, "utf8");
        const lines = content.split("\n");
        if (lines.at(-1) !== "") sidecarIncomplete = true;
        for (const line of lines.slice(0, -1)) {
          if (!line) continue;
          try {
            const event = JSON.parse(line);
            if (event.event === "start" || event.event === "end")
              recover(event);
            if (event.event === "truncated") {
              sidecarIncomplete = true;
              sidecarTruncated = true;
            } else if (
              event.event === "start" &&
              typeof event.id === "string" &&
              expected?.includes(event.id)
            )
              sidecarLastStarted = event.id;
            else if (
              event.event === "end" &&
              event.failure &&
              (event.id === null || expected?.includes(event.id))
            ) {
              const failure = { ...event.failure, id: event.id };
              if (
                failure.observation !== undefined &&
                (!observationContext(event.id, event.phase, failure.status) ||
                  failure.status !== event.status ||
                  !observationContext(event.id, event.phase, event.status) ||
                  !validObservation(failure.observation))
              ) {
                delete failure.observation;
                sidecarIncomplete = true;
              }
              if (Number.isInteger(event.sequence) && event.sequence > 0)
                failure.sequence = event.sequence;
              else if (
                Number.isInteger(failure.sequence) &&
                failure.sequence > 0
              )
                event.sequence = failure.sequence;
              failure.phase = event.phase;
              sidecarEvents.push(failure);
            } else if (event.event === "global" && event.failure?.id === null)
              sidecarEvents.push(event.failure);
          } catch {
            sidecarIncomplete = true;
          }
        }
      }
    } catch (error) {
      if (error?.code !== "ENOENT") sidecarIncomplete = true;
    }
  }
  lastStartedId ??= sidecarLastStarted;
  if (!reportValid) report = undefined;
  const attempts =
    report?.tests?.flatMap((test) =>
      Array.isArray(test.attempts) ? test.attempts : [],
    ) ?? [];
  const byId = new Map(report?.tests.map((test) => [test.id, test.attempts]));
  const results = new Map(
    (expected ?? []).map((id) => {
      const entries = byId.get(id);
      const result = entries
        ? {
            status: entries.at(-1)?.status ?? "not-started",
            executed: entries.some((a) => a.executed),
          }
        : (recovered.get(id) ?? { status: "unknown", executed: false });
      if (!discovery) diagnostic.results[id] = result;
      return [id, result];
    }),
  );
  // Validate each browser report separately but count all functional owners.
  if (!discovery && phase === "functional" && selection)
    for (const id of selection.phases.functional)
      results.set(
        id,
        diagnostic.results[id] ?? { status: "not-started", executed: false },
      );
  const finalAttempts = [...results.values()];
  const unexecutedIds = [...results]
    .filter(
      ([, a]) => !a.executed && !["unknown", "started"].includes(a.status),
    )
    .map(([id]) => id);
  const failureEvents = report
    ? report.failureEvents.map((event) => ({
        ...event,
        phase: report.tests.find((test) => test.id === event.id)?.phase,
      }))
    : sidecarEvents;
  const asPrimary = (event) =>
    event
      ? {
          kind: event.kind,
          id: event.id ?? null,
          retry: event.retry ?? null,
          ...(Number.isInteger(event.sequence) && event.sequence > 0
            ? { sequence: event.sequence }
            : {}),
          status: event.status ?? null,
          matcher: event.matcher ?? null,
          ...(event.observation &&
          observationContext(event.id, event.phase, event.status) &&
          validObservation(event.observation)
            ? { observation: event.observation }
            : {}),
          file: event.file ?? null,
          line: event.line ?? null,
          column: event.column ?? null,
          source: event.source ?? null,
          operation: null,
          service: null,
          exit: null,
          code: null,
          sqlState: null,
          health: null,
          oomKilled: null,
          expectedStatus: null,
          actualStatus: null,
          test: null,
        }
      : null;
  const reportProjection = {
    state: reportState,
    status: report?.status ?? null,
    selected: expected ? results.size : null,
    executed: finalAttempts.filter((a) => a.executed).length,
    started: finalAttempts.filter((a) => a.status === "started").length,
    unknown: finalAttempts.filter((a) => a.status === "unknown").length,
    passed: finalAttempts.filter(
      (attempt) => attempt.status === "passed" && attempt.executed,
    ).length,
    failed: finalAttempts.filter((attempt) =>
      ["failed", "timedOut", "interrupted"].includes(attempt.status),
    ).length,
    skipped: finalAttempts.filter((attempt) => attempt.status === "skipped")
      .length,
    unexecuted: expected ? unexecutedIds.length : null,
    unexecutedIds,
    lastStarted: lastStartedId,
    extra: reportState === "id-mismatch" ? extraReportCount : 0,
    failures: (report?.tests ?? [])
      .flatMap((test) =>
        (test.attempts ?? [])
          .filter(
            (attempt) =>
              attempt.failure ||
              ["skipped", "interrupted"].includes(attempt.status),
          )
          .map((attempt) => ({
            id: test.id,
            attempts: test.attempts.length,
            status: attempt.status,
            executed: attempt.executed,
            retry: attempt.retry,
            durationMs: attempt.durationMs,
          })),
      )
      .slice(0, 10000),
  };
  const fallbackPrimary = () => ({
    kind:
      processSummary.outcome === "timeout"
        ? "timeout"
        : reportState !== "valid" || report?.status !== "passed"
          ? "report"
          : "process",
    id: null,
    retry: null,
    status: null,
    matcher: null,
    file: null,
    line: null,
    column: null,
    source: null,
    operation: null,
    service: null,
    exit: processSummary.code,
    code:
      processSummary.interruption ??
      (processSummary.outcome === "passed" ? null : "unknown"),
    sqlState: null,
    health: null,
    oomKilled: null,
    expectedStatus: null,
    actualStatus: null,
    test: null,
  });
  const processFirst =
    Boolean(processSummary.interruption) ||
    [
      "timeout",
      "output-limit",
      "process-error",
      "termination-unconfirmed",
      "signaled",
      "interrupted",
    ].includes(processSummary.outcome);
  const reportFailure =
    reportValid &&
    (report.status !== "passed" ||
      report.collectionFailed ||
      report.sidecarTruncated);
  const processFallback = () => ({
    ...fallbackPrimary(),
    kind: processSummary.outcome === "timeout" ? "timeout" : "process",
  });
  const reportFallback = () => ({
    ...fallbackPrimary(),
    kind: "report",
    code: reportState === "valid" ? null : "unknown",
  });
  const primaryFailure = processFirst
    ? processFallback()
    : (asPrimary(failureEvents[0]) ??
      (reportFailure || !reportValid
        ? reportFallback()
        : processSummary.outcome === "passed"
          ? null
          : processFallback()));
  diagnostic.playwright = {
    phase: phaseName,
    process: processSummary,
    report: reportProjection,
    primary: primaryFailure,
    secondary: (processFirst ? failureEvents : failureEvents.slice(1))
      .slice(0, 32)
      .map(asPrimary),
    expected,
    evidenceComplete:
      reportValid &&
      !sidecarIncomplete &&
      !report?.collectionFailed &&
      !report?.sidecarTruncated,
    truncated: report?.sidecarTruncated === true || sidecarTruncated,
    evidenceCode:
      reportState !== "valid"
        ? reportState === "missing"
          ? "report-missing"
          : reportState === "unreadable"
            ? "report-unreadable"
            : "report-invalid"
        : sidecarIncomplete || report.sidecarTruncated
          ? "sidecar-incomplete"
          : report?.collectionFailed
            ? "diagnostics-incomplete"
            : null,
  };
  if (
    !discovery &&
    (result.outcome !== "passed" ||
      !diagnostic.playwright.evidenceComplete ||
      report.status !== "passed" ||
      attempts.some((a) =>
        ["failed", "timedOut", "interrupted"].includes(a.status),
      ))
  ) {
    {
      const current = projectDiagnostic({
        schema: 1,
        stage: "e2e",
        status: "failed",
        phase: phaseName,
        process: processSummary,
        report: reportProjection,
        primary: diagnostic.playwright.primary,
        secondary: diagnostic.playwright.secondary,
        cleanup: {
          status: "not-run",
          confirmed: false,
          remaining: null,
          unknownOperations: 0,
          errors: [],
        },
        evidence: {
          complete: diagnostic.playwright.evidenceComplete,
          truncated: diagnostic.playwright.truncated,
          ...(diagnostic.playwright.evidenceCode
            ? { code: diagnostic.playwright.evidenceCode }
            : sidecarIncomplete
              ? { code: "sidecar-incomplete" }
              : {}),
        },
        runId: id,
      });
      console.error(formatDiagnosticSummary(current));
    }
  }
  if (!reportValid) {
    const error =
      result.outcome === "passed"
        ? new Error(`Playwright ${phase} report ${reportState}`)
        : commandError(result);
    error.cause = { process: processSummary, report: reportState };
    throw error;
  }
  if (report.collectionFailed) diagnostic.collectionFailed = true;
  if (
    !diagnostic.playwright.evidenceComplete ||
    result.outcome !== "passed" ||
    report.status !== "passed" ||
    (!discovery &&
      expected.some(
        (id) =>
          diagnostic.results[id].status !== "passed" ||
          !diagnostic.results[id].executed,
      ))
  )
    throw Object.assign(
      new Error(
        `Playwright ${phase} did not pass all selected scenarios (exit ${code})`,
      ),
      {
        cause: {
          process: processSummary,
          report: reportState,
          primary: diagnostic.playwright.primary,
        },
      },
    );
  return report.tests;
}
function installedState(budget) {
  return boundedSql(
    budget,
    standDatabase,
    "SELECT md5((SELECT string_agg(row_to_json(c)::text, '') FROM holotes.company_settings c) || (SELECT string_agg(row_to_json(u)::text, '' ORDER BY u.id) FROM holotes.users u) || (SELECT string_agg((to_jsonb(e) - 'bank_batch_id')::text, '' ORDER BY e.id) FROM holotes.audit_events e))",
  );
}
async function waitReady(database, image, budget = stage(60_000, main), owner) {
  budget = { ...budget, infrastructure: true };
  const linux = process.platform === "linux";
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
        webContainer,
        "cat",
        "/data/caddy/pki/authorities/local/root.crt",
      ],
      "read CA from owned web container",
    );
    const current = [
      engine.id,
      webContainer,
      dbContainer,
      origin,
      address,
      ca,
      networks?.join(" "),
    ];
    binding ??= current;
    if (!ca || current.some((value, i) => value !== binding[i]))
      throw new Error("Readiness binding changed");
    return ca;
  };
  const networkReady = async ({ container, networks }) => {
    const observed = await serverNetworkReadiness(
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
      await delay(500, undefined, { signal: budget.signal }).catch(() => {});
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
        readiness = await trustedHealth(
          `${origin}/health/ready`,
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
        if (read) await delay(100, undefined, { signal: budget.signal });
        const event = await execute(
          docker,
          dockerArgs(["logs", "--tail", "200", container]),
          options,
          budget,
          "read backend readiness evidence",
        );
        if (event.outcome !== "passed") throw commandError(event);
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
        if (diagnostic.baselineX100) {
          const confirmed = await isolation.verify(
            budget,
            pinned,
            { server: container, db: dbContainer, web: webContainer },
            replacementPending ? container : undefined,
          );
          if (confirmed.containers.migrate !== migrationId)
            throw new Error("Migrator identity changed");
          replacementPending = false;
          checkpoint("ready");
        }
        (diagnostic.readiness ??= []).push({
          database,
          image,
          container,
          web: webContainer,
          db: dbContainer,
          engine: engine.id,
          origin,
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
async function waitDatabase() {
  diagnostic.currentPhase = "readiness";
  // A new volume can take longer to fsync on a development machine.
  // Wait for the configured healthcheck before Compose evaluates dependencies.
  const budget = stage(180_000, main);
  while (!budget.signal.aborted) {
    const status = JSON.parse(
      await boundedCompose(stage(4000, budget), [
        "ps",
        "--format",
        "json",
        "db",
      ]),
    );
    if (status.Health === "healthy") return;
    if (status.State === "exited" || status.State === "dead") break;
    await delay(1_000, undefined, { signal: budget.signal });
  }
  throw new Error("The disposable PostgreSQL container did not become healthy");
}
const standDatabase = "holotes_dev";
const template = `holotes_e2e_template_${id.slice(-12)}`;
const cloneName = /^holotes_e2e_[a-f0-9]{12}$/;
const adminRole = "holotes_bootstrap";
const observerRole = "holotes_e2e_observer";
let control;
let lifecycle;
const controlErrors = [];
let firstScenarioLogError;
const phaseFailure = new AbortController();

function beginPhase(owner, phase, budget, entry = {}) {
  const start = performance.now();
  Object.assign(entry, {
    generation: owner.generation,
    correlation: budget.trace?.correlation ?? entry.correlation,
    epoch: owner.epoch,
    phase,
    startedAt: new Date().toISOString(),
    startedMs: Math.round(start),
    state: "running",
    budgetMs: Math.max(0, Math.floor(budget.deadline - start)),
  });
  (diagnostic.lifecycle ??= []).push(entry);
  const sequence = diagnostic.lifecycle.length;
  if (diagnostic.baselineX100 && process.connected)
    process.send(
      {
        lastOperation: {
          sequence,
          phase,
          generation: owner.generation,
          state: "running",
          startedMs: entry.startedMs,
        },
      },
      () => {},
    );
  const cancelled = () => finish("cancelled");
  function finish(state) {
    budget.signal.removeEventListener("abort", cancelled);
    const now = performance.now();
    entry.state = state;
    entry.durationMs = Math.round(now - start);
    entry.remainingMs = Math.max(0, Math.floor(budget.deadline - now));
    if (diagnostic.baselineX100 && process.connected)
      process.send(
        {
          lastOperation: {
            sequence,
            phase,
            generation: owner.generation,
            state,
            durationMs: entry.durationMs,
          },
        },
        () => {},
      );
    if (budget.signal.aborted) {
      entry.interruption =
        budget.signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
      entry.cancelled = redact(budget.signal.reason?.message ?? "aborted");
    }
  }
  if (budget.signal.aborted) cancelled();
  else budget.signal.addEventListener("abort", cancelled, { once: true });
  return finish;
}

async function measured(owner, phase, budget, action) {
  const end = beginPhase(owner, phase, budget);
  try {
    budget.signal.throwIfAborted();
    const result = await action();
    budget.signal.throwIfAborted();
    end("passed");
    return result;
  } catch (error) {
    end("failed");
    throw error;
  }
}
let sequence = 0;
function knownDatabase(database) {
  if (
    !["postgres", standDatabase, template].includes(database) &&
    !cloneName.test(database)
  )
    throw new Error("Invalid disposable database identity");
}

function databaseOptions(database, image = env.HOLOTES_E2E_RUNTIME_ID) {
  knownDatabase(database);
  if (!imageIdPattern.test(image ?? ""))
    throw new Error("Missing migration artifact");
  return {
    ...options,
    env: {
      ...env,
      HOLOTES_E2E_DATABASE: database,
      HOLOTES_E2E_RUNTIME_ID: image,
    },
  };
}

async function boundedSql(
  budget,
  database,
  statement,
  marker,
  role = adminRole,
) {
  knownDatabase(database);
  budget.signal.throwIfAborted();
  await assertEngine(
    docker,
    engine,
    options,
    budget,
    budget.infrastructure ? 1000 : undefined, // SQL exec
  );
  if (!/^[a-f0-9]{64}$/.test(dbContainer ?? ""))
    throw new Error("No pinned PostgreSQL container");
  const { argv, pgOptions } = sqlCommand(
    budget,
    database,
    statement,
    marker,
    role,
  );
  return engineCommand(
    budget,
    ["exec", "-e", pgOptions, dbContainer, ...argv],
    "execute disposable SQL",
  );
}

function sqlCommand(budget, database, statement, marker, role) {
  const remainingMs = Math.max(
    1,
    Math.floor(budget.deadline - performance.now() - 500),
  );
  const guard = `DO $guard$ BEGIN
    IF current_database() <> '${database}' OR session_user <> '${role}'
       OR current_user <> '${role}'${
         marker === undefined
           ? ""
           : ` OR shobj_description((SELECT oid FROM pg_database WHERE datname=current_database()), 'pg_database')
            IS DISTINCT FROM '${marker}'`
       }
    THEN RAISE EXCEPTION 'Unexpected disposable SQL connection'; END IF;
    END $guard$`;
  // Two -c arguments share the connection. ON_ERROR_STOP prevents executing
  // the statement after a failed guard. No psql startup or backslash command.
  if (
    typeof statement !== "string" ||
    !statement.trim() ||
    statement.trimStart().startsWith("\\")
  )
    throw new Error("Invalid disposable SQL statement");
  return {
    pgOptions: `PGOPTIONS=-c statement_timeout=${remainingMs}`,
    argv: [
      "psql",
      "-XqAt",
      "-h",
      "/var/run/postgresql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      role,
      "-d",
      database,
      "-c",
      guard,
      "-c",
      statement,
    ],
  };
}

async function assertLedger(budget, database, expected, marker) {
  const result = await boundedSql(budget, database, ledgerQuery, marker);
  if (
    result !== expected.rows.join("\n") ||
    (await boundedSql(
      budget,
      database,
      "SELECT schema_version FROM holotes.system_metadata WHERE singleton",
      marker,
    )) !== expected.version
  )
    throw new Error(
      `Migration ledger mismatch for ${database} (${expected.image})`,
    );
}

async function assertNoClients(budget, database) {
  knownDatabase(database);
  if (
    (await boundedSql(
      budget,
      "postgres",
      `SELECT count(*) FROM pg_stat_activity WHERE datname='${database}' AND backend_type='client backend'`,
    )) !== "0"
  )
    throw new Error(`Cannot establish PostgreSQL quiescence for ${database}`);
}

async function migrateDatabase(budget, database, ledger) {
  const migration = databaseOptions(database, ledger.image);
  await boundedCompose(
    budget,
    [
      "up",
      "--no-deps",
      "--no-build",
      "--force-recreate",
      "--no-start",
      "migrate",
    ],
    migration,
  );
  const container = await assertServiceImage("migrate", ledger.image, budget);
  if (extended) migrationId = container;
  const config = await engineCommand(
    budget,
    [
      "inspect",
      "--format",
      `{{.State.Status}} {{json .Config.Cmd}}{{range .Config.Env}}{{if or (eq . "HOLOTES_DB_NAME=${database}") (eq . "HOLOTES_DB_HOST=db")}} {{.}}{{end}}{{end}}`,
      container,
    ],
    "verify prepared migrator target",
  );
  const [state, command, ...bindings] = config.split(" ");
  if (
    state !== "created" ||
    command !== '["migrate"]' ||
    !bindings.includes(`HOLOTES_DB_NAME=${database}`) ||
    !bindings.includes("HOLOTES_DB_HOST=db")
  )
    throw new Error(
      "Prepared migrator has an unexpected command or database binding",
    );
  await assertNoClients(budget, database);
  await ownership.mutate("start migrator", id, () =>
    engineCommand(budget, ["start", container], "start confirmed migrator"),
  );
  const exit = await engineCommand(
    budget,
    ["wait", container],
    "wait for confirmed migrator",
  );
  if (exit !== "0")
    throw new Error(`Migrator for ${database} exited with code ${exit}`);
  if (
    (await engineCommand(
      budget,
      [
        "inspect",
        "--format",
        "{{.State.Status}} {{.State.ExitCode}} {{.State.Pid}}",
        container,
      ],
      "confirm migrator exit",
    )) !== "exited 0 0"
  )
    throw new Error("Migration process completion is unconfirmed");
  await assertLedger(budget, database, ledger);
}

async function backendIdentity(
  database,
  image,
  budget,
  stopped = false,
  observeNetworks = false,
) {
  knownDatabase(database);
  if (!stopped)
    await assertEngine(
      docker,
      engine,
      options,
      budget,
      // Readiness needs list and inspect, then CA (3500) or web checks.
      budget.infrastructure ? 2000 + 3500 : undefined,
    );
  // List all candidates, including exited containers. Never select by the
  // expected ID alone: a second server invalidates the scenario handle.
  const container = await engineCommand(
    budget,
    [
      "ps",
      "-aq",
      "--no-trunc",
      "--filter",
      projectLabel,
      "--filter",
      "label=com.docker.compose.service=server",
      "--filter",
      "label=com.docker.compose.config-hash",
    ],
    "list scenario backend",
  );
  const networkFields = observeNetworks
    ? " {{len .NetworkSettings.Networks}}" +
      ["database", "web"]
        .map(
          (network) =>
            ` {{with index .NetworkSettings.Networks "${id}_${network}"}}{{.NetworkID}} {{.EndpointID}}{{end}}`,
        )
        .join("")
    : "";
  const details = await inspectServiceImage(
    "server",
    image,
    budget,
    container,
    stopped
      ? "{{.State.Status}} {{.State.Pid}}"
      : `{{.State.Status}} {{with index .NetworkSettings.Networks "${id}_database"}}{{.IPAddress}}{{end}} {{with index .NetworkSettings.Networks "${id}_web"}}{{.NetworkID}}{{end}}{{range .Config.Env}}{{if or (eq . "HOLOTES_DB_NAME=${database}") (eq . "HOLOTES_DB_HOST=db") (eq . "HOLOTES_WEB_ORIGIN=${origin}")}} {{.}}{{end}}{{end}}${networkFields}`,
  );
  if (stopped) {
    if (details.join(" ") !== "exited 0")
      throw new ControlConflict("Scenario backend stop is unconfirmed");
    return { container };
  }
  const [status, address, webNetwork, ...bindings] = details;
  const networks = observeNetworks ? bindings.splice(-5) : undefined;
  if (
    status !== "running" ||
    !isIP(address) ||
    !/^[a-f0-9]{64}$/.test(webNetwork) ||
    !bindings.includes(`HOLOTES_DB_NAME=${database}`) ||
    !bindings.includes("HOLOTES_DB_HOST=db") ||
    !bindings.includes(`HOLOTES_WEB_ORIGIN=${origin}`)
  )
    throw new Error(
      "Backend database or origin binding differs from the launch plan",
    );
  return observeNetworks
    ? { container, address, networks }
    : { container, address };
}
async function prepareTemplate() {
  const budget = stage(90_000, main);
  budget.infrastructure = true;
  const sql = (database, statement) => boundedSql(budget, database, statement);
  await requireGracefulStop(stage(stopBudgetMs, budget));
  ownership.set(observerRole, "intent", { type: "postgres-role" });
  await ownership.mutate("create fixture observer", observerRole, () =>
    sql(
      "postgres",
      `
    CREATE ROLE ${observerRole} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    GRANT pg_read_all_stats TO ${observerRole} WITH INHERIT TRUE, SET FALSE`,
    ),
  );
  ownership.set(observerRole, "created", { type: "postgres-role" });
  ownership.set(template, "intent", { type: "database" });
  await ownership.mutate("create template", template, () =>
    sql(
      "postgres",
      `CREATE DATABASE ${template} OWNER holotes_bootstrap TEMPLATE template0 ALLOW_CONNECTIONS false`,
    ),
  );
  ownership.set(template, "created", { type: "database" });
  const marker = `${id}/template`;
  await configureDatabase(budget, template, marker, ["holotes_migrator"]);
  await sql(
    template,
    "REVOKE ALL ON SCHEMA public FROM PUBLIC; CREATE SCHEMA holotes AUTHORIZATION holotes_migrator; GRANT USAGE ON SCHEMA holotes TO holotes_runtime",
  );
  await migrateDatabase(budget, template, currentLedger);
  await sql(
    template,
    `
    GRANT USAGE ON SCHEMA holotes TO ${observerRole};
    GRANT SELECT (id, login) ON holotes.users TO ${observerRole};
    CREATE VIEW holotes.e2e_file_fingerprints AS
      SELECT 'original' AS kind, sha256 AS id,
        encode(sha256(content),'hex') AS digest, size, created_at
      FROM holotes.original_files
      UNION ALL
      SELECT 'preview', p.id::text, encode(sha256(convert_to(to_jsonb(p)::text,'UTF8')),'hex'),
        NULL::integer, created_at FROM holotes.import_previews p;
    GRANT SELECT ON holotes.e2e_file_fingerprints TO ${observerRole};
    GRANT SELECT (sha256) ON holotes.original_files TO ${observerRole};
    GRANT SELECT (id) ON holotes.import_previews TO ${observerRole};
    GRANT SELECT ON holotes.audit_events, holotes.background_jobs, holotes.bank_import_revision,
      holotes.bank_transactions, holotes.categories, holotes.classification_job_candidates,
      holotes.classification_rule_applications, holotes.classification_rules,
      holotes.classifications, holotes.command_receipts, holotes.import_batch_operations,
      holotes.import_batches TO ${observerRole}`,
  );
  await configureDatabase(budget, template, marker, []);
  templateSeed = await assertCleanDatabase(budget, template, marker, []);
  await assertNoClients(budget, template);
  await sql("postgres", `ALTER DATABASE ${template} ALLOW_CONNECTIONS false`);
}

async function configureDatabase(budget, database, marker, roles) {
  knownDatabase(database);
  await boundedSql(
    budget,
    "postgres",
    `REVOKE ALL ON DATABASE ${database} FROM PUBLIC, holotes_migrator, holotes_runtime, ${observerRole};
     ${roles.length ? `GRANT CONNECT ON DATABASE ${database} TO ${roles.join(", ")};` : ""}
     COMMENT ON DATABASE ${database} IS '${marker}';
     ALTER DATABASE ${database} ALLOW_CONNECTIONS true`,
  );
}

async function assertCleanDatabase(budget, database, marker, roles) {
  // One guarded admin connection and one snapshot. Compare the entire
  // ordered ledger, version and ACL result, leaving exactly one JSON row.
  const rows = (
    await boundedSql(
      budget,
      database,
      `
      BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
      ${ledgerQuery};
      SELECT schema_version FROM holotes.system_metadata WHERE singleton;
      SELECT pg_get_userbyid(d.datdba)='holotes_bootstrap'
       AND NOT d.datistemplate AND d.datallowconn
       AND NOT EXISTS (SELECT FROM pg_db_role_setting WHERE setdatabase=d.oid)
       AND NOT EXISTS (
         SELECT FROM aclexplode(d.datacl) a
         WHERE a.grantee<>d.datdba AND (
           pg_get_userbyid(a.grantee) NOT IN (${["", ...roles].map((role) => `'${role}'`).join(", ")})
           OR a.grantee=0 OR a.privilege_type<>'CONNECT' OR a.is_grantable
         ))
       AND (SELECT count(*) FROM aclexplode(d.datacl) a WHERE a.grantee<>d.datdba)=${roles.length}
       AND (SELECT count(*) FROM pg_roles WHERE rolname IN ('holotes_runtime','holotes_migrator')
            AND rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit))=2
       AND NOT EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member
                       WHERE r.rolname IN ('holotes_runtime','holotes_migrator'))
       AND (SELECT pg_get_userbyid(nspowner)='holotes_migrator' FROM pg_namespace WHERE nspname='holotes')
       AND has_schema_privilege('holotes_runtime','holotes','USAGE')
       AND NOT has_schema_privilege('holotes_runtime','holotes','CREATE')
       AND has_schema_privilege('${observerRole}','holotes','USAGE')
       AND NOT has_schema_privilege('${observerRole}','holotes','CREATE')
       AND EXISTS (SELECT FROM pg_authid WHERE rolname='${observerRole}' AND rolcanlogin AND rolpassword IS NULL
                   AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR rolinherit))
       AND NOT EXISTS (SELECT FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member
                       WHERE r.rolname='${observerRole}' AND
                         (pg_get_userbyid(m.roleid)<>'pg_read_all_stats' OR m.admin_option OR m.set_option))
       AND NOT EXISTS (SELECT FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
                       WHERE n.nspname IN ('holotes','public') AND a.grantee=0)
      FROM pg_database d WHERE d.datname=current_database();
    DO $clean$ DECLARE relation text; populated boolean; BEGIN
      IF EXISTS (SELECT FROM holotes.categories WHERE builtin_code IS NULL OR custom_name IS NOT NULL)
         OR (SELECT count(*) FROM holotes.bank_import_revision WHERE singleton AND import_revision=0) <> 1
      THEN RAISE EXCEPTION 'Scenario contains non-baseline seed data'; END IF;
      FOR relation IN SELECT tablename FROM pg_tables WHERE schemaname='holotes'
        AND tablename NOT IN ('_sqlx_migrations','system_metadata','categories','bank_import_revision')
      LOOP
        EXECUTE format('SELECT EXISTS (SELECT FROM holotes.%I)', relation) INTO populated;
        IF populated THEN RAISE EXCEPTION 'Scenario table is populated: %', relation; END IF;
      END LOOP;
    END $clean$;
    SELECT jsonb_build_array(
      (SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id) FROM holotes.categories c),
      (SELECT to_jsonb(m) FROM holotes.system_metadata m WHERE singleton),
      (SELECT to_jsonb(r) FROM holotes.bank_import_revision r WHERE singleton));
    COMMIT`,
      marker,
    )
  ).split(/\r?\n/);
  const seed = rows.pop();
  if (!seed || rows.pop() !== "t")
    throw new Error(
      "Unexpected scenario database ownership, roles, ACL or settings",
    );
  if (
    rows.pop() !== currentLedger.version ||
    rows.join("\n") !== currentLedger.rows.join("\n")
  )
    throw new Error(
      `Migration ledger mismatch for ${database} (${currentLedger.image})`,
    );
  return seed;
}

async function closeScenario(owner, budget) {
  return measured(owner, "close", budget, () => cleanupScenario(owner, budget));
}

async function cleanupScenario(owner, budget) {
  budget = { ...budget, infrastructure: true };
  const database = owner.database;
  const errors = [];
  let stopped = false;
  try {
    await measured(owner, "drain", budget, () =>
      drainScenarioSql(owner, budget),
    );
  } catch (error) {
    errors.push(error);
  }
  try {
    const stopMs = Math.max(0, budget.deadline - performance.now() - 6000);
    await requireGracefulStop(
      stage(Math.min(stopBudgetMs, stopMs), budget),
      owner.handle?.server ?? owner.server,
      owner,
    );
    if (owner.serverStart === "unknown" || (owner.serverStart && !owner.server))
      throw new Error("Unacknowledged scenario backend start");
    stopped = owner.stopped = true;
  } catch (error) {
    errors.push(error);
  }
  if (database && !owner.logsAttempted) {
    owner.logsAttempted = true;
    try {
      const remaining = Math.max(0, budget.deadline - performance.now() - 4000);
      const logs = stage(Math.min(8000, remaining), budget);
      await measured(owner, "logs", logs, () =>
        checkServerLogs(logs, `-${database}-${sequence++}`, ["server", "db"]),
      );
    } catch (error) {
      firstScenarioLogError ??= error;
      controlErrors.push({
        generation: owner.generation,
        phase: "scenario-logs",
        ...describeError(error),
      });
    }
  }
  if (database && stopped && !errors.length && !owner.sqlIncomplete) {
    try {
      if (owner.cloneStart !== "acknowledged" || owner.bootstrap === "unknown")
        throw new Error(
          "Scenario creation or bootstrap remains unacknowledged",
        );
      await measured(owner, "marker", budget, () =>
        boundedSql(budget, database, "SELECT 1", owner.marker),
      );
      await measured(owner, "clients", budget, () =>
        assertNoClients(budget, database),
      );
      await measured(owner, "drop", budget, () =>
        ownership.mutate("drop clone", database, () =>
          boundedSql(budget, "postgres", `DROP DATABASE ${database}`),
        ),
      );
      ownership.reconciled(database, ["drop clone"]);
      ownership.set(database, "removed", {
        type: "database",
        generation: owner.generation,
      });
      delete owner.database;
    } catch (error) {
      errors.push(error);
    }
  }
  if (stopped) {
    try {
      budget.signal.throwIfAborted();
      await measured(owner, "barrier", budget, () => removeBarrier(owner));
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length)
    throw new AggregateError(
      errors,
      `Cleanup of scenario ${owner.generation} failed`,
    );
}

async function requireGracefulStop(budget, requiredContainer, owner) {
  if (!(await stopScenarioServer(budget, requiredContainer, owner)))
    throw new Error("Unconfirmed graceful shutdown");
}

async function stopScenarioServer(budget, requiredContainer, owner = {}) {
  const extended = diagnostic.baselineX100;
  const confirmed =
    extended && (await isolation.verify(budget, pinned)).containers.server;
  if (
    extended &&
    (!confirmed || (requiredContainer && confirmed !== requiredContainer))
  )
    throw new Error("Unconfirmed baseline server");
  const confirmationMs = 7500;
  // One whole stop second plus the CLI margin used below.
  const composeMs = owner.stopped ? 0 : 2000;
  await assertEngine(
    docker,
    engine,
    options,
    budget,
    owner.barrier ? undefined : confirmationMs + composeMs,
  );
  const graceful = stage(
    Math.max(0, budget.deadline - performance.now() - confirmationMs),
    budget,
  );
  const filter = [
    "--filter",
    `label=com.docker.compose.project=${id}`,
    "--filter",
    "label=com.docker.compose.service=server",
  ];
  const states = async () => {
    const output = await engineCommand(
      stage(3500, budget),
      ["ps", "-aq", "--no-trunc", ...filter],
      "list owned servers",
    );
    const containers = output ? output.split(/\s+/) : [];
    if (containers.some((container) => !/^[a-f0-9]{64}$/.test(container)))
      throw new Error("Invalid owned server identity");
    if (!containers.length) return [];
    const observed = await engineCommand(
      stage(3500, budget),
      [
        "inspect",
        "--format",
        "{{.Id}} {{.State.Status}} {{.State.ExitCode}} {{.State.Pid}}",
        ...containers,
      ],
      "inspect scenario backend stop",
    );
    const values = observed.split(/\r?\n/).map((line) => {
      const value =
        /^([a-f0-9]{64}) (created|running|paused|restarting|removing|exited|dead) (\d+) (\d+)$/.exec(
          line,
        );
      if (!value) throw new Error("Unrecognized owned backend state");
      const [, container, status, exitCode, pid] = value;
      return {
        container,
        status,
        exitCode: Number(exitCode),
        pid: Number(pid),
      };
    });
    if (
      JSON.stringify(values.map(({ container }) => container).sort()) !==
      JSON.stringify(containers.sort())
    )
      throw new Error("Backend changed while verifying shutdown");
    return values;
  };
  const stopped = ({ status, pid }) =>
    pid === 0 && ["created", "exited", "dead"].includes(status);
  const before = owner.stopped ? [] : await states();
  if (
    !owner.stopped &&
    requiredContainer &&
    (before.length !== 1 || before[0].container !== requiredContainer)
  )
    throw new Error("Backend changed before shutdown");
  let gracefulError;
  if (!owner.stopped) {
    try {
      const seconds = Math.max(
        0,
        Math.min(
          25,
          Math.floor((graceful.deadline - performance.now()) / 1000) - 1,
        ),
      );
      await measured(owner, "stop", graceful, () =>
        extended
          ? engineCommand(
              graceful,
              ["stop", "--time", String(seconds), confirmed],
              "stop confirmed server",
            )
          : boundedCompose(graceful, [
              "stop",
              "--timeout",
              String(seconds),
              "server",
            ]),
      );
    } catch (error) {
      gracefulError = error;
      controlErrors.push({
        phase: "graceful-stop",
        message: redact(error.message),
      });
    }
  }
  const inspected = beginPhase(owner, "inspect", budget);
  try {
    let observed = await states();
    const forced = observed
      .filter((state) => !stopped(state))
      .map(({ container }) => container);
    if (owner.stopped && forced.length)
      throw new Error("Previously stopped backend became active");
    if (forced.length) {
      if (extended) throw new Error("Unconfirmed graceful shutdown");
      await engineCommand(budget, ["kill", ...forced], "kill scenario servers");
      observed = await states();
    }
    if (
      observed.some((state) => !stopped(state)) ||
      (requiredContainer &&
        !observed.some(
          ({ container, status }) =>
            container === requiredContainer && status === "exited",
        ))
    )
      throw new Error("Owned server is still running");
    const [exit] = observed;
    const clean =
      !gracefulError &&
      !forced.length &&
      observed.length === 1 &&
      exit.status === "exited" &&
      exit.pid === 0 &&
      exit.exitCode === 0 &&
      (owner.stopped
        ? owner.cleanStop === exit.container
        : before.length === 1 &&
          before[0].container === exit.container &&
          before[0].status === "running" &&
          before[0].pid > 0);
    owner.cleanStop = clean ? exit.container : undefined;
    (diagnostic.backendStops ??= []).push({
      before,
      forced,
      observed,
      graceful: clean,
    });
    inspected("passed");
    return clean;
  } catch (error) {
    inspected("failed");
    if (gracefulError)
      throw new AggregateError(
        [gracefulError, error],
        "Unable to verify scenario backend stop",
      );
    throw error;
  }
}

async function openScenario(owner, budget) {
  scenario = owner;
  return measured(owner, "setup", budget, () => setupScenario(owner, budget));
}

async function setupScenario(owner, budget) {
  budget = { ...budget, infrastructure: true };
  // boundedSql checks the Engine before the first access. No clone is
  // pending if that check or the template query fails.
  if (
    !templateSeed ||
    (await boundedSql(
      budget,
      "postgres",
      `
    SELECT EXISTS (SELECT FROM pg_database
      WHERE datname='${template}' AND NOT datallowconn
        AND pg_get_userbyid(datdba)='holotes_bootstrap'
        AND shobj_description(oid,'pg_database')='${id}/template')`,
    )) !== "t"
  )
    throw new Error(
      "The scenario template is missing, unsealed or belongs to a different run",
    );
  const database = `holotes_e2e_${randomBytes(6).toString("hex")}`;
  owner.database = database;
  owner.marker = `${id}/${owner.generation}/${owner.epoch}`;
  owner.sql = new Set();
  owner.execs = new Map();
  ownership.set(database, "intent", {
    type: "database",
    generation: owner.generation,
  });
  await measured(owner, "clone", budget, () =>
    ownership.mutate("create clone", database, () =>
      boundedSql(
        budget,
        "postgres",
        `CREATE DATABASE ${database} OWNER holotes_bootstrap TEMPLATE ${template} ALLOW_CONNECTIONS false`,
      ),
    ),
  );
  owner.cloneStart = "acknowledged";
  ownership.set(database, "created", {
    type: "database",
    generation: owner.generation,
  });
  const roles = ["holotes_migrator", "holotes_runtime", observerRole];
  await measured(owner, "configure", budget, () =>
    configureDatabase(budget, database, owner.marker, roles),
  );
  await measured(owner, "baseline", budget, async () => {
    if (
      (await assertCleanDatabase(budget, database, owner.marker, roles)) !==
      templateSeed
    )
      throw new Error("Scenario seed rows differ from the sealed template");
  });
  if (owner.seedClassifications)
    await boundedSql(
      budget,
      database,
      `
      GRANT INSERT (transaction_id, source, pnl_include, cf_include)
      ON holotes.classifications TO ${observerRole}`,
      owner.marker,
    );
  owner.bootstrap = "unknown";
  await measured(owner, "bootstrap", budget, () =>
    initialize(database, runtimeImage, budget),
  );
  owner.bootstrap = "acknowledged";
  if (owner.ruleJob) await startRuleJobServer(owner, budget);
  else
    await startScenarioBackend(
      owner,
      budget,
      ["up", "--no-build", "--no-deps", "--force-recreate", "-d", "server"],
      databaseOptions(database, runtimeImage),
    );
  const image = owner.ruleJob ? ruleJobImage : runtimeImage;
  const container = await measured(owner, "ready", budget, () =>
    waitReady(database, image, budget, owner),
  );
  if (owner.ruleJob) lastKnownRuleJobServer = container;
  owner.handle = {
    runId: id,
    generation: owner.generation,
    epoch: owner.epoch,
    database,
    role: observerRole,
    engineId: engine.id,
    server: container,
    db: dbContainer,
    web: webContainer,
    image,
  };
  owner.ready = true;
  return {
    handle: owner.handle,
    barrier: owner.barrier,
    containers: { server: container, db: dbContainer, web: webContainer },
  };
}

async function drainScenarioSql(owner, budget) {
  const active = [...(owner.sql ?? [])];
  for (const { abort } of active)
    abort.abort(new Error("Scenario lifecycle changed"));
  await Promise.allSettled(active.map(({ result }) => result));
  if (owner.execs?.size) await sqlEngine.reconcile(owner, budget);
  if (owner.execs?.size || owner.sqlIncomplete) {
    owner.sqlIncomplete = true;
    ownership.set(owner.database, "incomplete", {
      type: "database",
      generation: owner.generation,
    });
    throw new Error("Scenario SQL cleanup incomplete");
  }
  delete owner.sqlUnconfirmed;
}

function scenarioSql(owner, query, budget) {
  const handle = owner.handle;
  if (
    !handle ||
    !query?.handle ||
    owner.sqlIncomplete ||
    owner.sqlUnconfirmed ||
    handle.runId !== id ||
    handle.generation !== owner.generation ||
    handle.epoch !== owner.epoch ||
    handle.engineId !== engine.id ||
    handle.db !== dbContainer ||
    handle.database !== owner.database ||
    handle.role !== observerRole ||
    owner.marker !== `${id}/${owner.generation}/${owner.epoch}` ||
    (!owner.ready && !owner.stopped) ||
    Object.keys(handle).length !== Object.keys(query.handle).length ||
    Object.keys(handle).some((key) => handle[key] !== query.handle[key]) ||
    typeof query.statement !== "string" ||
    owner.sql.size >= 4
  )
    throw new ControlConflict(
      "Missing, stale or incompatible scenario DB handle",
    );
  knownDatabase(handle.database);
  const abort = new AbortController();
  const signal = AbortSignal.any([budget.signal, abort.signal]);
  const entry = { abort };
  owner.sql.add(entry);
  const operation = { ...budget, signal };
  entry.result = sqlEngine
    .execute(owner, operation, origin, () => {
      if (dbContainer !== handle.db || owner.sqlUnconfirmed)
        throw new ControlConflict("Scenario database is no longer available");
      return sqlCommand(
        operation,
        handle.database,
        query.statement,
        owner.marker,
        handle.role,
      );
    })
    .finally(() => owner.sql.delete(entry));
  return entry.result;
}

async function readSqlRequest(req, signal) {
  const chunks = [];
  let bytes = 0;
  signal.throwIfAborted();
  const cancel = () => req.destroy();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 32_768)
        throw new ControlConflict("Scenario SQL request is too large");
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new ControlConflict("Invalid scenario SQL request");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function readBarrierSignal(owner, budget) {
  const container = owner.handle?.server;
  if (
    !owner.barrier ||
    owner.cleanStop !== container ||
    !/^[a-f0-9]{64}$/.test(container ?? "")
  )
    throw new Error("Cannot bind signal evidence to the stopped server");
  const result = await execute(
    docker,
    dockerArgs(["logs", container]),
    options,
    budget,
    "read rule barrier signal",
  );
  if (result.outcome !== "passed")
    throw new Error("Could not read rule barrier signal evidence");
  const events = [];
  for (const stream of [result.stdout, result.stderr]) {
    for (const line of stream.split(/\r?\n/)) {
      let fields;
      try {
        fields = JSON.parse(line)?.fields;
      } catch {
        continue;
      }
      if (fields?.message === "rule barrier termination signal")
        events.push(fields);
    }
  }
  if (
    events.length !== 1 ||
    events[0].run_id !== owner.barrier.runId ||
    typeof events[0].signal_id !== "string" ||
    !uuidPattern.test(events[0].signal_id)
  )
    throw new Error("Missing or unrelated rule barrier signal evidence");
  return events[0].signal_id;
}

async function startControl(listen = true) {
  lifecycle = new ScenarioControl(
    id,
    {
      open: openScenario,
      close: closeScenario,
      query: scenarioSql,
      async stop(owner, budget, observeSignal) {
        owner.ready = false;
        await measured(owner, "drain", budget, () =>
          drainScenarioSql(owner, budget),
        );
        await requireGracefulStop(budget, owner.handle?.server, owner);
        owner.stopped = true;
        if (observeSignal)
          return { signalId: await readBarrierSignal(owner, budget) };
      },
      async restart(owner, budget) {
        owner.ready = false;
        await measured(owner, "drain", budget, () =>
          drainScenarioSql(owner, budget),
        );
        owner.stopped = false;
        owner.cleanStop = undefined;
        await startScenarioBackend(
          owner,
          budget,
          ["restart", "server"],
          databaseOptions(owner.database),
        );
        if (
          (await waitReady(
            owner.database,
            owner.handle.image,
            budget,
            owner,
          )) !== owner.handle.server
        )
          throw new ControlConflict(
            "Scenario restart replaced the bound backend",
          );
        owner.ready = true;
      },
      async audit(owner, budget) {
        const auditCount = await scenarioSql(
          owner,
          {
            handle: owner.handle,
            statement:
              "SELECT count(*) FROM holotes.users u JOIN holotes.audit_events e ON e.target_id=u.id WHERE u.login='e2e-viewer' AND e.action='user_created'",
          },
          budget,
        );
        if (auditCount !== "1")
          throw new Error(
            "Expected one persisted user_created event for e2e-viewer",
          );
      },
    },
    (owner, phase, error) => {
      controlErrors.push({
        generation: owner.generation,
        epoch: owner.epoch,
        phase,
        ...describeError(error),
      });
      phaseFailure.abort(owner.openFailure ?? owner.sqlUnconfirmed ?? error);
    },
    main.signal,
  );
  if (!listen) return;
  const token = fixture();
  control = createControlServer(
    { requestTimeout: 2500, headersTimeout: 2500 },
    async (req, res) => {
      if (
        req.method !== "POST" ||
        req.headers.authorization !== `Bearer ${token}`
      ) {
        res.writeHead(403).end();
        return;
      }
      const disconnected = new AbortController();
      res.once("close", () => {
        if (!res.writableFinished)
          disconnected.abort(new Error("Worker disconnected"));
      });
      const operation = req.url?.slice(1);
      const correlation = randomUUID();
      const requestedMs = Number(req.headers["x-holotes-control-budget-ms"]);
      const operationMs =
        operation === "stop-rules-concurrent" ? stopBudgetMs : controlBudgetMs;
      const budget = stage(
        Number.isSafeInteger(requestedMs) && requestedMs > 0
          ? Math.min(operationMs, requestedMs)
          : operationMs,
        {
          deadline: main.deadline,
          signal: AbortSignal.any([main.signal, disconnected.signal]),
        },
      );
      const generation = req.headers["x-holotes-generation"];
      const record = { correlation };
      budget.trace = record;
      const http = beginPhase(
        {
          generation: /^[a-f0-9-]{36}$/.test(generation)
            ? generation
            : undefined,
          epoch:
            scenario?.generation === generation ? scenario?.epoch : undefined,
        },
        "http",
        budget,
        record,
      );
      record.operation = /^[a-z-]{1,32}$/.test(operation)
        ? operation
        : "invalid";
      try {
        const query =
          operation === "sql"
            ? await readSqlRequest(req, budget.signal)
            : undefined;
        const value = await lifecycle.submit(
          {
            operation,
            runId: req.headers["x-holotes-run"],
            generation,
            epoch: req.headers["x-holotes-epoch"],
            query,
          },
          budget,
        );
        const response =
          operation === "sql" ? { sql: await value.result } : value;
        if (scenario?.generation === generation) record.epoch = scenario?.epoch;
        http(res.destroyed ? "disconnected" : "completed");
        if (!res.destroyed)
          res
            .writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify(response));
      } catch (error) {
        if (scenario?.generation === generation) record.epoch = scenario?.epoch;
        http(
          res.destroyed
            ? "disconnected"
            : error instanceof ControlConflict
              ? "conflict"
              : "failed",
        );
        if (error instanceof OpenRejected && !res.destroyed)
          res.setHeader("x-holotes-acquired", "no");
        if (!(error instanceof ControlConflict))
          controlErrors.push({
            operation,
            correlation,
            ...describeError(error),
          });
        if (!res.destroyed)
          res
            .writeHead(error instanceof ControlConflict ? 409 : 500)
            .end(`Scenario lifecycle failed (${correlation})`);
      }
    },
  );
  ownership.set("control", "intent", { type: "http-listener" });
  await ownership.flush();
  main.signal.throwIfAborted();
  await new Promise((resolve, reject) => {
    control.once("error", reject);
    control.listen(0, "127.0.0.1", resolve);
  });
  ownership.set("control", "created", { type: "http-listener" });
  env.HOLOTES_E2E_CONTROL = `http://127.0.0.1:${control.address().port}`;
  env.HOLOTES_E2E_CONTROL_TOKEN = token;
}
async function infrastructure(name, parent) {
  diagnostic.playwright = undefined;
  const start = performance.now();
  const result = (diagnostic.results[name] = {
    executed: true,
    status: "started",
  });
  const observe = async (operation, from, generation) => {
    if (x1)
      await appendFile(
        eventFile,
        JSON.stringify({
          scenario: name,
          operation,
          generation,
          retry: 0,
          durationMs: performance.now() - from,
          outcome: generation ? "passed" : result.status,
          assertion: generation ? undefined : result.assertion,
          lost:
            !generation && ["timedOut", "interrupted"].includes(result.status),
        }) + "\n",
      );
  };
  async function command(parentBudget, ...args) {
    const budget = stage(
      name === "c2-bootstrap-errors"
        ? 20000
        : name === "c2-clone-isolation"
          ? 12000
          : 10000,
      parentBudget,
    );
    await assertEngine(docker, engine, options, budget);
    const output = await execute(
      docker,
      dockerArgs(args),
      {
        env: {
          ...host,
          HOLOTES_DB_MIGRATOR_PASSWORD: env.HOLOTES_DB_MIGRATOR_PASSWORD,
        },
      },
      budget,
      name,
    );
    if (output.outcome !== "passed")
      throw Object.assign(processError(output), { stderr: output.stderr });
    return output;
  }
  try {
    await runCheck(name, {
      ruleJobImage,
      lifecycle,
      ownership,
      cleanupErrors: secondaryErrors,
      env,
      engine,
      origin,
      command,
      sqlCommand,
      backend: backendIdentity,
      parent,
      observe,
    });
    result.status = "passed";
  } catch (error) {
    diagnostic.failedCheckId = name;
    result.assertion =
      error.code === "ERR_ASSERTION" || error.matcherResult?.pass === false;
    result.status =
      error.name === "TimeoutError"
        ? "timedOut"
        : parent.signal.aborted
          ? "interrupted"
          : "failed";
    // Keep SQL, container output and compared values out of the report.
    throw new Error("Infrastructure check failed: " + name);
  } finally {
    await observe("scenario", start);
  }
}

async function exerciseUi() {
  const phases = { ...selection.phases };
  diagnostic.currentPhase = "setup";
  await browser(false, "setup", phases.setup);
  if (!phases["auth-prep"]) return;
  diagnostic.currentPhase = "bootstrap";
  await initialize(standDatabase, previousLedger?.image ?? runtimeImage);
  if (plan.mode === "upgrade") {
    diagnostic.upgrade = "failed";
    const budget = stage(240_000, main);
    budget.infrastructure = true;
    await assertLedger(budget, standDatabase, previousLedger);
    const old = await assertServiceImage(
      "server",
      previousLedger.image,
      budget,
    );
    const before = await installedState(budget);
    // The worker is part of this server process. Require its exact prior
    // container to have exited and every client of this DB to have drained.
    await requireGracefulStop(stage(stopBudgetMs, budget), old);
    await migrateDatabase(budget, standDatabase, currentLedger);
    env.HOLOTES_E2E_RUNTIME_ID = runtimeImage;
    await composeContract(
      docker,
      args(),
      options,
      {
        runtime: runtimeImage,
        web: webImage,
      },
      undefined,
      budget,
    );
    await boundedCompose(budget, [
      "up",
      "--no-build",
      "--no-deps",
      "--force-recreate",
      "-d",
      "server",
    ]);
    await waitReady(standDatabase, runtimeImage, stage(60_000, budget));
    if (
      !/^[0-9a-f]{32}$/.test(before) ||
      (await installedState(budget)) !== before
    ) {
      throw new Error(
        "Existing organization, users, or audit rows changed during the upgrade",
      );
    }
    console.log(
      "Upgrade retained existing organization, users, password hashes and audit rows.",
    );
    diagnostic.upgrade = "passed";
  }
  const repeatName = `${id}-bootstrap-${randomUUID()}`;
  ownership.set(repeatName, "intent", { type: "compose-container" });
  const repeatBudget = stage(30_000, main);
  const repeat = await boundedCompose(
    repeatBudget,
    [
      "run",
      "--detach",
      "--name",
      repeatName,
      "-T",
      "--no-deps",
      "migrate",
      "initialize",
      "E2E Fixture",
      "repeat-admin",
    ],
    databaseOptions(standDatabase, runtimeImage),
  );
  if (!/^[a-f0-9]{64}$/.test(repeat))
    throw new Error("Cannot identify the repeat bootstrap container");
  const repeatIdentity = await engineCommand(
    repeatBudget,
    [
      "inspect",
      "--format",
      '{{.Name}} {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}',
      repeat,
    ],
    "confirm repeat bootstrap ownership",
  );
  if (repeatIdentity !== `/${repeatName} ${runtimeImage} ${id} migrate`)
    throw new Error("Repeat bootstrap used a different artifact or project");
  ownership.set(repeatName, "created", {
    type: "compose-container",
    container: repeat,
  });
  const repeatExit = await engineCommand(
    repeatBudget,
    ["wait", repeat],
    "wait for repeat bootstrap",
  );
  const repeatLog = await execute(
    docker,
    dockerArgs(["logs", repeat]),
    options,
    repeatBudget,
    "read repeat bootstrap result",
  );
  if (repeatLog.outcome !== "passed") throw commandError(repeatLog);
  if (
    repeatExit !== "1" ||
    repeatLog.stderr.trim() !== "Организация уже настроена." ||
    repeatLog.stdout.trim() !== ""
  )
    throw new Error(
      `Repeated CLI initialization was not rejected for an existing organization (exit ${repeatExit})`,
    );
  diagnostic.repeatBootstrap = { exit: 1, reason: "already-initialized" };
  await ownership.mutate("remove repeat bootstrap", repeatName, () =>
    engineCommand(
      repeatBudget,
      ["rm", repeat],
      "remove repeat bootstrap container",
    ),
  );
  ownership.set(repeatName, "removed", { type: "compose-container" });
  await run("restart", "server");
  await assertServiceImage("server", runtimeImage);
  await waitReady(standDatabase, runtimeImage);
  diagnostic.currentPhase = "auth-prep";
  await browser(false, "auth-prep", phases["auth-prep"]);
  const jobs = (phases.functional ?? []).filter((id) =>
    jobStories.includes(id),
  );
  if (jobs.length) {
    phases.functional = phases.functional.filter(
      (id) => !jobStories.includes(id),
    );
    diagnostic.currentPhase = "functional";
    diagnostic.jobs = "started";
    diagnostic.playwright = undefined;
    try {
      await runJobs(
        jobs,
        {
          engine,
          cli: docker,
          host,
          runtime: runtimeImage,
          web: webImage,
          rows: currentLedger.rows,
          cleanupErrors: secondaryErrors,
        },
        main,
        browser,
      );
      if (secondaryErrors.length) throw new Error("Unconfirmed job cleanup");
    } catch {
      // Assertions against private SQL, browser and Docker data must stay local.
      diagnostic.jobs = "failed";
      throw new Error("Isolated job acceptance failed");
    }
    diagnostic.jobs = "passed";
  }
  const workload = ["functional", "import", "rules", "clear"].filter(
    (phase) => phases[phase]?.length,
  );
  if (!workload.length) return;
  diagnostic.currentPhase = "template";
  await prepareTemplate();
  diagnostic.currentPhase = "control";
  sqlEngine = await prepareSqlEngine(engine, main, diagnostic);
  await startControl(
    workload
      .flatMap((phase) => phases[phase])
      .some(
        (id) =>
          !Object.hasOwn(checks, id) || id === "c2-handle" || id === "c2-close",
      ),
  );
  // Benchmarks run after functional assertions that inspect the first audit page.
  const parent = {
    deadline: main.deadline,
    signal: AbortSignal.any([main.signal, phaseFailure.signal]),
  };
  for (const phase of workload) {
    let failure;
    try {
      diagnostic.currentPhase = phase;
      const ids = phases[phase];
      for (const name of ids.filter((id) => Object.hasOwn(checks, id)))
        await infrastructure(name, parent);
      const browserIds = ids.filter((id) => !Object.hasOwn(checks, id));
      if (browserIds.length) await browser(false, phase, browserIds, parent);
    } catch (error) {
      failure = diagnostic.failedCheckId
        ? error
        : (phaseFailure.signal.reason ?? error);
      diagnostic.failurePhase ??= diagnostic.currentPhase;
    }
    try {
      diagnostic.currentPhase = "finish";
      await lifecycle.finishPhase(stage(controlBudgetMs, main));
    } catch (error) {
      if (failure)
        controlErrors.push({ phase: "finish", ...describeError(error) });
      else {
        failure = error;
        diagnostic.failurePhase ??= "finish";
      }
    }
    if (failure) throw failure;
  }
}

async function assertServiceImage(
  service,
  expected,
  budget = stage(15_000, main),
) {
  const command = ["ps", "--all", "--quiet", service];
  const container = await boundedCompose(budget, command);
  await inspectServiceImage(service, expected, budget, container);
  return container;
}

async function inspectServiceImage(
  service,
  expected,
  budget,
  container,
  fields = "",
) {
  if (!/^[a-f0-9]{64}$/.test(container))
    throw new Error(`Expected one ${service} container`);
  const inspect = [
    "inspect",
    "--format",
    '{{.Id}} {{.Image}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' +
      (fields ? " " + fields : ""),
    container,
  ];
  const [observed, actual, project, label, ...details] = (
    await engineCommand(budget, inspect, `inspect ${service} image`)
  ).split(" ");
  diagnostic.observedImages ??= [];
  diagnostic.observedImages.push({
    service,
    container,
    expected,
    actual: imageIdPattern.test(actual) ? actual : null,
  });
  if (
    observed !== container ||
    actual !== expected ||
    project !== id ||
    label !== service
  )
    throw new Error(`Unexpected ${service} image or Compose ownership`);
  return details;
}
const projectLabel = `label=com.docker.compose.project=${id}`;
const temporaryImages = new Map();

function inspectProject(budget) {
  return inventoryProject(
    (command, label) => engineCommand(budget, command, label),
    projectLabel,
    ownership,
  );
}

async function removeProject(budget, errors) {
  const inventoryMs = 4000;
  const verificationMs = 4000 + inventoryMs; // Engine identity, then parallel lists.
  const work = stage(
    budget.deadline - performance.now() - verificationMs,
    budget,
  );
  const available = () => work.deadline - performance.now();
  async function verifiedInventory(parent, followUpMs) {
    await assertEngine(docker, engine, options, parent, followUpMs);
    const inventory = await inspectProject(stage(inventoryMs, parent));
    for (const { type } of projectResources) {
      if ("error" in inventory[type])
        errors.push(
          new Error(`list project ${type}: ${inventory[type].error}`),
        );
    }
    return inventory;
  }
  let verificationError;
  try {
    if (options.env?.HOLOTES_BASELINE_OWNER) {
      if (ownership.unresolved(id).length)
        throw new Error("Unsettled baseline project mutation");
      await isolation.remove(work, pinned);
    } else {
      await verifiedInventory(work, inventoryMs + stopBudgetMs);
      try {
        await boundedCompose(stage(stopBudgetMs, work), [
          "down",
          "--volumes",
          "--remove-orphans",
        ]);
      } catch (error) {
        errors.push(error);
      }
      for (
        let pass = 0;
        pass < 2 && available() > verificationMs + 250;
        pass++
      ) {
        const inventory = await verifiedInventory(work, inventoryMs);
        for (const { type, remove } of projectResources) {
          const resources = inventory[type].resources;
          if (!resources?.length) continue;
          if (available() <= 3500 + 250) break;
          try {
            await engineCommand(
              stage(3500, work),
              [...remove, ...resources],
              `remove project ${type}`,
            );
          } catch (error) {
            errors.push(error);
          }
        }
        if (available() <= 250) break;
        await delay(250, undefined, { signal: work.signal });
      }
    }
  } catch (error) {
    verificationError = error;
    errors.push(error);
  }
  let remaining;
  try {
    remaining = await verifiedInventory(budget);
    budget.signal.throwIfAborted();
    if (performance.now() >= budget.deadline)
      throw new Error("Deadline elapsed");
  } catch (error) {
    throw new Error("Project cleanup unconfirmed: final verification failed", {
      cause: error,
    });
  }
  if (verificationError || !removalConfirmed(remaining, ownership, id))
    throw new Error(
      "Project cleanup unconfirmed: inventory or late operations remain unresolved",
    );
  ownership.set(id, "removed", { type: "compose-project" });
  for (const resource of ownership.resources.values()) {
    if (resource.type === "database") {
      ownership.reconciled(resource.name, [
        "create clone",
        "create template",
        "drop clone",
      ]);
      ownership.set(resource.name, "removed", {
        type: "database",
        generation: resource.generation,
      });
    } else if (resource.type === "postgres-role") {
      ownership.reconciled(resource.name, ["create fixture observer"]);
      ownership.set(resource.name, "removed", { type: resource.type });
    } else if (resource.type.startsWith("compose-")) {
      ownership.reconciled(resource.name, ["remove repeat bootstrap"]);
      ownership.set(resource.name, "removed", { type: resource.type });
    }
  }
}

function describeError(error) {
  return {
    message: redact(error?.message ?? String(error)),
    ...(error instanceof AggregateError
      ? { errors: error.errors.map(describeError) }
      : {}),
    ...(error?.cause instanceof Error
      ? { cause: describeError(error.cause) }
      : {}),
  };
}

async function recordRecovery(errors) {
  const recovery = {
    runId: id,
    project: id,
    dockerEndpoint: endpoint,
    dockerEngineId: engine?.id,
    primaryError: failure === undefined ? undefined : describeError(failure),
    cleanupErrors: errors.map(describeError),
    controlErrors,
    lastKnownRuleJobServer,
    ...ownership.snapshot(),
    reason:
      "Confirm the pinned Engine and settle any incomplete requests before reconciling resources.",
    verifyEngine: [docker, "--host", endpoint, "info", "--format", "{{.ID}}"],
    recoveryCommands: projectResources.map(({ list, remove }) => ({
      list: [docker, "--host", endpoint, ...list, "--filter", projectLabel],
      remove: extended ? undefined : [docker, "--host", endpoint, ...remove],
      operands: extended
        ? "Reconfirm the run owner, IDs, mounts and Engine before any cleanup."
        : "Only use operands from this exact label-filtered listing. Remove containers first.",
    })),
    probe: pendingRuleJobProbe && {
      list: [
        docker,
        "--host",
        endpoint,
        "ps",
        "-aq",
        "--no-trunc",
        "--filter",
        pendingRuleJobProbe.filter,
      ],
      remove: [docker, "--host", endpoint, "rm", "-f", "-v"],
    },
    temporaryImageTags: [...temporaryImages.keys()],
    bindDirectory:
      scenario?.barrier?.directory ?? diagnostic.pendingBindDirectory,
    bindDirectoryCondition:
      "Remove only after confirming the owning containers and pending creates are gone.",
  };
  await writeFile(
    join(outputDirectory, "cleanup-recovery.json"),
    JSON.stringify(recovery, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
}

let standAttempted = false;
let failure;
let failed = false;

async function check(name, operation) {
  diagnostic.failedCheck = name;
  diagnostic.currentPhase =
    name === "docker"
      ? "engine"
      : /^(images|compose|compose-upgrade|compose-rule-job|prepare-|verify-)/.test(
            name,
          )
        ? "artifact"
        : /ledger/.test(name)
          ? "ledger"
          : "preflight";
  const result = await operation();
  diagnostic.checks[name] = result ?? true;
  delete diagnostic.failedCheck;
  return result;
}

async function extendedBindCheck(image) {
  const parent = await mkdtemp(join(outputDirectory, "bind probe проверка-"));
  let failed = false;
  ownership.set(parent, "created", { type: "bind-directory" });
  try {
    const acl = await protectBarrierParent(parent, stage(15_000, main));
    const directory = await mkdtemp(join(parent, "owned-"));
    const user = await barrierUser(directory);
    await writeFile(join(directory, "from-host"), "holotes-host\n", {
      flag: "wx",
      mode: 0o644,
    });
    const mount = `type=bind,"source=${directory.replaceAll('"', '""')}",target=/probe`;
    await imageProbe(
      image,
      'test "$(cat /probe/from-host)" = holotes-host; umask 077; printf "holotes-engine\\n" >/probe/pending; mv /probe/pending /probe/from-engine',
      ["--user", user, "--mount", mount],
    );
    if (
      (await readFile(join(directory, "from-engine"), "utf8")) !==
      "holotes-engine\n"
    )
      throw new Error("Docker bind probe changed data");
    await rename(
      join(directory, "from-engine"),
      join(directory, "renamed-by-host"),
    );
    return { acl: acl ?? "posix", user, bindRename: true };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    diagnostic.pendingBindDirectory = parent;
    if (!pendingRuleJobProbe) {
      try {
        await rm(parent, { recursive: true });
        ownership.set(parent, "removed", { type: "bind-directory" });
        delete diagnostic.pendingBindDirectory;
      } catch (error) {
        if (!failed) throw error;
        secondaryErrors.push(error);
      }
    }
  }
}

async function preflight() {
  diagnostic.currentPhase = "preflight";
  const budget = stage(240_000, main);
  if (Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("Acceptance requires Node.js 24 or newer");
  await check("workspace", () =>
    scratchCheck(outputDirectory, host, budget, recordProcess, main),
  );
  if (extended)
    await writeFile(join(outputDirectory, "empty.env"), "", {
      flag: "wx",
      mode: 0o600,
    });
  if (!plan.certificatesOnly && !plan.prepare && !plan.verifyArtifact) {
    await check("playwright", async () => {
      const version = await capture(
        process.execPath,
        ["node_modules/@playwright/test/cli.js", "--version"],
        { cwd: npmRoot, env: host, onResult: recordProcess },
        "Playwright version",
        budget,
      );
      if (!/^Version \d+\.\d+\.\d+(?:[-+.][\w.-]+)?$/.test(version))
        throw new Error("Unrecognized Playwright version");
      return version.slice("Version ".length);
    });
    const inventory = await check("discovery", async () => {
      const tests = await browser(true, "all", undefined, budget);
      if (
        jobStories.some(
          (id) =>
            !tests.some(
              (t) => t.id === id && t.phase === "functional" && t.jobStory,
            ),
        ) ||
        tests.some((t) => Boolean(t.jobStory) !== jobStories.includes(t.id))
      )
        throw new Error("Unexpected job story inventory");
      return inventoryWithChecks(tests);
    });
    if (x1) {
      await check("diagnostic-inventory", async () => {
        const { verifyBudgets, classify } = await import("./e2e-budgets.mjs");
        await verifyBudgets();
        ({ classification, selection } = extended
          ? extended.selectionFor(plan, inventory)
          : diagnosticSelection(plan, inventory, classify));
        await writeFile(eventFile, "", { flag: "wx", mode: 0o600 });
      });
    }
    selection = await check("selection", () =>
      x1 ? selection : selectScenarios(plan, inventory),
    );
    diagnostic.results = {};
    for (const [phase, ids] of Object.entries(selection.phases))
      await check(`selection-${phase}`, async () => {
        const browserIds = ids.filter((id) => !Object.hasOwn(checks, id));
        if (browserIds.length) await browser(true, phase, browserIds, budget);
        return ids;
      });
    if (selection.phases.import) {
      env.HOLOTES_BANK_BENCH = plan.bank;
      diagnostic.importMode = plan.bank === "heavy" ? "heavy" : "standard";
    }
    if (selection.phases.rules) env.HOLOTES_RULE_BENCH = "1";
    if (selection.phases.clear) env.HOLOTES_CLEAR_BENCH = "1";
    if (plan.preflight === "discovery") return;
    await check("chromium", async () => {
      const executable = await browserContract(plan.browser);
      if (process.platform === "linux") {
        const launcher = join(outputDirectory, "chromium");
        await writeFile(
          launcher,
          await readFile(new URL("./e2e-browser-linux.sh", import.meta.url)),
          { flag: "wx", mode: 0o700 },
        );
        env.HOLOTES_BROWSER_PATH = launcher;
        env.HOLOTES_E2E_BROWSER_BINARY = executable;
      } else if (plan.browser) env.HOLOTES_BROWSER_PATH = executable;
      return plan.browser
        ? "explicit executable"
        : "bundled Chromium and headless shell";
    });
  }
  diagnostic.currentPhase = "engine";
  engine = await check("docker", () =>
    localEngine(docker, plan, options, budget),
  );
  endpoint = engine.endpoint;
  env.DOCKER_HOST = endpoint;
  ownership.set("engine", "confirmed", {
    type: "docker-engine",
    engineId: engine.id,
    endpoint,
  });
  await ownership.flush();
  env.HOLOTES_E2E_DOCKER_ENDPOINT = endpoint;
  env.HOLOTES_E2E_ENGINE_ID = engine.id;
  env.HOLOTES_E2E_PROCESS_LOG = join(outputDirectory, "worker-processes.jsonl");
  const targets = new Set(
    plan.prepare || plan.verifyArtifact
      ? [plan.prepare ?? plan.verifyArtifact]
      : ["runtime", "web"],
  );
  if (needsRuleBarrier(selection)) targets.add("rule-job");
  for (const target of ["web", "verify", "rule-job"])
    if (plan.references[target]) targets.add(target);
  diagnostic.currentPhase = "artifact";
  snapshot = await collectInputs(root, targets, plan, engine);
  diagnostic.sourceSetId = snapshot.releaseSourceSet;
  checkpoint("snapshot");
  diagnostic.inputs = Object.fromEntries(
    Object.entries(snapshot.artifacts).map(([target, { inputs, key }]) => [
      target,
      { ...inputs, key },
    ]),
  );
  resolvedArtifacts = await check("images", () =>
    resolveArtifacts(
      docker,
      options,
      plan,
      engine,
      snapshot,
      artifactDirectory,
      budget,
    ),
  );
  if (!plan.prepare && !plan.verifyArtifact) {
    // Missing build outputs get syntactically valid placeholders for interpolation.
    // They never reach an Engine create or up command.
    const placeholder = (digit) => `sha256:${digit.repeat(64)}`;
    env.HOLOTES_E2E_WEB_ID = resolvedArtifacts.web.id ?? placeholder("2");
    env.HOLOTES_E2E_RUNTIME_ID =
      resolvedArtifacts.previous?.id ??
      resolvedArtifacts.runtime.id ??
      placeholder("1");
    const expected = {
      runtime: env.HOLOTES_E2E_RUNTIME_ID,
      web: env.HOLOTES_E2E_WEB_ID,
    };
    const compose = await check("compose", () =>
      composeContract(docker, args(), options, expected, undefined, budget),
    );
    if (plan.mode === "upgrade")
      await check("compose-upgrade", () => {
        const runtime = resolvedArtifacts.runtime.id;
        return composeContract(
          docker,
          args(),
          { ...options, env: { ...env, HOLOTES_E2E_RUNTIME_ID: runtime } },
          { ...expected, runtime },
          undefined,
          budget,
        );
      });
    if (targets.has("rule-job")) {
      const override = {
        image: resolvedArtifacts["rule-job"].id ?? placeholder("3"),
        directory: join(outputDirectory, "barrier with spaces"),
        user: "10001:10001",
        runId: randomUUID(),
      };
      await check("compose-rule-job", () =>
        composeContract(
          docker,
          args("-f", ruleJobOverride),
          {
            ...options,
            env: {
              ...env,
              HOLOTES_E2E_RULE_JOB_IMAGE: override.image,
              HOLOTES_E2E_RULE_JOB_DIRECTORY: override.directory,
              HOLOTES_E2E_RULE_JOB_USER: override.user,
              HOLOTES_E2E_RULE_JOB_RUN_ID: override.runId,
            },
          },
          expected,
          override,
          budget,
        ),
      );
    }
    if (plan.preflight === "extended") {
      const probe =
        resolvedArtifacts["rule-job"]?.id ??
        resolvedArtifacts.runtime.id ??
        (await pinnedImage(docker, options, compose.databaseImage, budget));
      await check("bind", () => extendedBindCheck(probe));
    }
  }
  if (plan.preflight && plan.preflight !== "extended") return;

  await assertEngine(docker, engine, options, main, 1000);
  for (const [target, artifact] of Object.entries(resolvedArtifacts)) {
    if (artifact.state === "needs-build") {
      if (plan.preflight) continue;
      await assertEngine(docker, engine, options, main, 1000);
      const work = await mkdtemp(join(outputDirectory, "artifact-"));
      const tag = `${id}-${target}:local`;
      temporaryImages.set(tag, work);
      ownership.set(tag, "intent", { type: "image-tag", directory: work });
      let failed = false;
      try {
        resolvedArtifacts[target] = await check(`prepare-${target}`, () =>
          prepareArtifact(
            docker,
            options,
            target,
            snapshot,
            work,
            stage(30 * 60_000, main),
            tag,
            (action) => ownership.mutate("build image", tag, action),
          ),
        );
        ownership.set(tag, "created", {
          type: "image-tag",
          imageId: resolvedArtifacts[target].id,
        });
        resolvedArtifacts[target].ownedTag = tag;
        if (target === "rule-job") {
          await rename(
            join(work, "source-rule-job"),
            join(outputDirectory, "rule-job-source"),
          );
          diagnostic.testSourceSnapshot = "rule-job-source";
        }
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        if (!ownership.unresolved(tag).length) {
          try {
            await rm(work, { recursive: true });
          } catch (error) {
            if (!failed) throw error;
            secondaryErrors.push(error);
          }
        }
      }
    }
    const ready = resolvedArtifacts[target];
    ready.metadata = await check(`verify-${target}`, () =>
      verifyArtifactFiles(target, ready.id, plan, snapshot, imageProbe),
    );
    if (ready.state === "built") {
      await rememberArtifact(artifactDirectory, engine, target, ready);
      temporaryImages.delete(ready.ownedTag);
      ownership.set(ready.ownedTag, "reusable", {
        type: "image-tag",
        imageId: ready.id,
      });
    }
    console.log(`Artifact ${target} ${ready.id} (${ready.state})`);
  }
  if (
    resolvedArtifacts.previous?.metadata?.sourceSetId ===
    snapshot.releaseSourceSet
  )
    throw new Error("Upgrade requires a distinct previous release source set");
  runtimeImage = resolvedArtifacts.runtime?.id;
  webImage = resolvedArtifacts.web?.id;
  if (extended) {
    checkpoint("images");
    const hash = await imageProbe(
      runtimeImage,
      "holotes-server baseline-fingerprint",
    );
    if (hash !== extended.profile.fingerprint)
      throw new Error("Unexpected backend baseline profile");
  }
  ruleJobImage = resolvedArtifacts["rule-job"]?.id;
  if (
    !plan.preflight &&
    !plan.prepare &&
    ruleJobImage &&
    needsRuleBarrier(selection)
  )
    await check("bind", () => extendedBindCheck(ruleJobImage));
}

try {
  diagnostic.currentPhase = "startup";
  await preflight();
  if (!plan.preflight && !plan.prepare && !plan.verifyArtifact) {
    const readLedger = async (target) => {
      const { id: image, metadata } = resolvedArtifacts[target];
      return artifactLedger(
        image,
        metadata.sourceSha256,
        await imageProbe(image, artifactLedgerScript),
      );
    };
    currentLedger = await check("current-migration-ledger", () =>
      readLedger("runtime"),
    );
    if (resolvedArtifacts.previous) {
      previousLedger = await check("previous-migration-ledger", () =>
        readLedger("previous"),
      );
      if (
        previousLedger.rows.some(
          (row, index) => currentLedger.rows[index] !== row,
        )
      )
        throw new Error(
          "Previous migrations are not an unchanged prefix of current migrations",
        );
    }
    await assertEngine(docker, engine, options, main, 1000);
    env.HOLOTES_E2E_RUNTIME_ID = resolvedArtifacts.previous?.id ?? runtimeImage;
    env.HOLOTES_E2E_WEB_ID = webImage;
    await check("compose-pinned", () =>
      composeContract(
        docker,
        args(),
        options,
        {
          runtime: env.HOLOTES_E2E_RUNTIME_ID,
          web: webImage,
        },
        undefined,
        main,
      ),
    );
    if (extended) {
      const current = await collectInputs(
        root,
        new Set(["runtime", "web"]),
        plan,
        engine,
      );
      if (current.releaseSourceSet !== snapshot.releaseSourceSet)
        throw new Error("Baseline source snapshot changed");
      const budget = stage(30_000, main);
      const db = await pinnedImage(
        docker,
        options,
        diagnostic.checks["compose-pinned"].databaseImage,
        budget,
      );
      pinned = {
        db,
        server: runtimeImage,
        migrate: runtimeImage,
        web: webImage,
      };
      await isolation.verify(budget);
    }
    standAttempted = true;
    diagnostic.currentPhase = "startup";
    ownership.set(id, "intent", {
      type: "compose-project",
      label: projectLabel,
    });
    for (const name of ["db", "server", "migrate", "web"])
      ownership.set(`${id}-${name}-1`, "intent", { type: "compose-container" });
    for (const name of ["database", "web"])
      ownership.set(`${id}_${name}`, "intent", { type: "compose-network" });
    for (const name of ["pgdata", "web_tls"])
      ownership.set(`${id}_${name}`, "intent", { type: "compose-volume" });
    let preparedWeb;
    if (extended) {
      await run("up", "--no-deps", "--no-start", "db", "web");
      const budget = stage(30_000, main);
      const { containers } = await isolation.verify(budget, pinned);
      if (!containers.db || !containers.web)
        throw new Error("Missing isolated containers");
      preparedWeb = containers.web;
      await ownership.mutate("start baseline db", id, () =>
        engineCommand(budget, ["start", containers.db], "start baseline db"),
      );
    } else await run("up", "--no-deps", "-d", "db");
    await waitDatabase();
    dbContainer = await run("ps", "--all", "--quiet", "db");
    if (!/^[a-f0-9]{64}$/.test(dbContainer))
      throw new Error("Expected one disposable database container");
    const dbOwnership = await engineCommand(
      stage(4000, main),
      [
        "inspect",
        "--format",
        '{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}',
        dbContainer,
      ],
      "verify PostgreSQL container ownership",
    );
    if (dbOwnership !== `${id} db true`)
      throw new Error("Unexpected PostgreSQL container ownership");
    if (extended) {
      const budget = stage(30_000, main);
      const { containers } = await isolation.verify(budget, pinned);
      if (containers.web !== preparedWeb || containers.db !== dbContainer)
        throw new Error("Baseline containers changed during startup");
      await ownership.mutate("start baseline web", id, () =>
        engineCommand(budget, ["start", preparedWeb], "start baseline web"),
      );
    } else await run("up", "--no-build", "--no-deps", "-d", "web");
    await resolveWebPort(stage(15_000, main));
    const startup = stage(240_000, main);
    startup.infrastructure = true;
    if (
      (await boundedSql(
        startup,
        standDatabase,
        "SELECT to_regclass('holotes._sqlx_migrations') IS NULL",
      )) !== "t"
    )
      throw new Error(
        "The new disposable database already contains a migration ledger",
      );
    await migrateDatabase(
      startup,
      standDatabase,
      previousLedger ?? currentLedger,
    );
    await boundedCompose(startup, [
      "up",
      "--no-build",
      "--no-deps",
      "-d",
      "server",
    ]);
    await resolveWebPort(stage(15_000, main));
    await inspectProject(stage(4000, main));
    for (const service of ["server", "migrate", "web"])
      await assertServiceImage(
        service,
        service === "web" ? webImage : env.HOLOTES_E2E_RUNTIME_ID,
      );
    await waitReady(standDatabase, previousLedger?.image ?? runtimeImage);
    if (
      extended &&
      (await boundedSql(
        startup,
        standDatabase,
        "SELECT current_setting('fsync')='on' AND current_setting('synchronous_commit')='on' AND current_setting('full_page_writes')='on' AND current_setting('wal_level') IN ('replica','logical')",
      )) !== "t"
    )
      throw new Error("Unconfirmed baseline durability");
    diagnostic.currentPhase = "certificate";
    await browserCertificates();
    if (!plan.certificatesOnly) await exerciseUi();
  }
} catch (error) {
  failed = true;
  failure = error;
  diagnostic.failurePhase ??= diagnostic.currentPhase;
} finally {
  diagnostic.currentPhase = "cleanup";
  const cleanupErrors = [...secondaryErrors];
  finalCleanupErrors = cleanupErrors;
  const reportCleanupError = (error) => {
    cleanupErrors.push(error);
    console.error("E2E cleanup failed", describeError(error));
  };
  const cleanup = stage(110_000);
  checkpoint("cleanup");
  let drained = true;
  if (lifecycle) {
    const pending = lifecycle.freeze();
    const closed = control && new Promise((resolve) => control.close(resolve));
    control?.closeAllConnections();
    const drain = new AbortController();
    const drainBudget = stage(2500, cleanup);
    try {
      // The abort above cancels queued operations and terminates running commands.
      // A stalled filesystem operation may still fail to settle.
      await Promise.race([
        Promise.all([
          pending.then(() =>
            drainScenarioSql(scenario ?? {}, drainBudget).catch(
              reportCleanupError,
            ),
          ),
          closed,
        ]),
        delay(2500, undefined, { signal: drain.signal }).then(() => {
          throw new Error("Controller drain timed out");
        }),
      ]);
      if (control)
        ownership.set("control", "removed", { type: "http-listener" });
    } catch (error) {
      drained = false;
      reportCleanupError(error);
    } finally {
      drain.abort();
    }
  }
  if (standAttempted) {
    try {
      await assertEngine(docker, engine, options, stage(4000, cleanup));
      await checkServerLogs(stage(8000, cleanup), "-final");
    } catch (error) {
      reportCleanupError(error);
    }
  }
  let projectIncomplete = !drained;
  if (standAttempted) {
    try {
      if (extended && !drained)
        throw new Error("Unsettled baseline controller");
      await removeProject(stage(65_000, cleanup), cleanupErrors);
    } catch (error) {
      projectIncomplete = true;
      reportCleanupError(error);
    }
  }
  if (!projectIncomplete) {
    try {
      await removeBarrier(scenario);
    } catch (error) {
      projectIncomplete = true;
      reportCleanupError(error);
    }
  }
  if (ruleJobProbeCleanupError) reportCleanupError(ruleJobProbeCleanupError);
  if (pendingRuleJobProbe) {
    try {
      await removeRuleJobProbe(pendingRuleJobProbe, cleanup);
      pendingRuleJobProbe = undefined;
    } catch (error) {
      reportCleanupError(error);
    }
  }
  if (!pendingRuleJobProbe && diagnostic.pendingBindDirectory) {
    try {
      await rm(diagnostic.pendingBindDirectory, {
        recursive: true,
        force: true,
      });
      ownership.set(diagnostic.pendingBindDirectory, "removed", {
        type: "bind-directory",
      });
      delete diagnostic.pendingBindDirectory;
    } catch (error) {
      reportCleanupError(error);
    }
  }
  for (const tag of temporaryImages.keys()) {
    try {
      if (ownership.unresolved(tag).length)
        throw new Error(`Build may still publish ${tag}`);
      const budget = stage(5000, cleanup);
      await assertEngine(docker, engine, options, budget);
      if (extended) {
        const expected = ownership.resources.get(tag)?.imageId;
        if (
          !expected ||
          expected !==
            (await engineCommand(
              budget,
              ["image", "inspect", "--format", "{{.Id}}", tag],
              "verify temporary image",
            ))
        )
          throw new Error("Unconfirmed temporary image tag");
      }
      await engineCommand(
        budget,
        ["image", "rm", tag],
        "remove temporary image tag",
      );
      temporaryImages.delete(tag);
      ownership.set(tag, "removed", { type: "image-tag" });
    } catch (error) {
      reportCleanupError(error);
    }
  }
  try {
    await main.disposeLauncher?.();
  } catch (error) {
    reportCleanupError(
      new Error("Launcher cleanup unconfirmed", { cause: error }),
    );
  }
  try {
    await ownership.flush();
  } catch (error) {
    reportCleanupError(
      new Error("Ownership journal could not be saved", { cause: error }),
    );
  }
  if (diagnostic.processLogWriteFailed)
    reportCleanupError(
      new Error("Some process diagnostics could not be saved"),
    );
  if (ownership.unresolved().length && !cleanupErrors.length)
    reportCleanupError(new Error("Owned operations require reconciliation"));
  if (
    projectIncomplete ||
    pendingRuleJobProbe ||
    diagnostic.pendingBindDirectory ||
    temporaryImages.size ||
    ownership.unresolved().length
  ) {
    try {
      await recordRecovery(cleanupErrors);
    } catch (error) {
      reportCleanupError(error);
    }
  }
  if (main.signal.aborted && !failed) {
    failed = true;
    failure = main.signal.reason;
  }
  if (!failed && firstScenarioLogError) failure = firstScenarioLogError;
  else if (!failed && cleanupErrors.length) {
    failure = new AggregateError(cleanupErrors, "E2E cleanup failed");
    diagnostic.failurePhase ??= "cleanup";
  }
  diagnostic.status = !failed && failure === undefined ? "passed" : "failed";
  diagnostic.exitCode =
    main.signal.reason?.exitCode ?? (diagnostic.status === "passed" ? 0 : 1);
  diagnostic.primaryError =
    failure === undefined ? undefined : describeError(failure);
  diagnostic.cleanupErrors = cleanupErrors.map(describeError);
  diagnostic.controlErrors = controlErrors;
  diagnostic.ownership = ownership.snapshot();
  diagnostic.cleanup = cleanupErrors.length ? "failed" : "passed";
  if (selection) {
    const selected = Object.values(selection.phases).flat();
    const results = diagnostic.results;
    diagnostic.scenarios = {
      requested: selection.requested,
      prerequisites: selection.prerequisites,
      selected,
      executed: selected.filter((id) => results[id]?.executed),
      passed: selected.filter((id) => results[id]?.status === "passed"),
      failed: selected.filter((id) =>
        ["failed", "timedOut", "interrupted"].includes(results[id]?.status),
      ),
      skipped: selected.filter((id) => results[id]?.status === "skipped"),
      started: selected.filter((id) => results[id]?.status === "started"),
      unknown: selected.filter((id) => results[id]?.status === "unknown"),
      notStarted: selected.filter(
        (id) => !results[id] || results[id].status === "not-started",
      ),
    };
  }
  try {
    const report = x1
      ? await (
          await import("./e2e-baseline.mjs")
        ).baseline({
          runId: id,
          outputDirectory,
          eventFile,
          diagnostic,
          extended: Boolean(extended),
          classification,
          images: {
            runtime: runtimeImage,
            web: webImage,
            ruleJob: ruleJobImage,
          },
        })
      : diagnostic;
    if (extended)
      Object.assign(report, extended.profile, {
        sourceSetId: diagnostic.sourceSetId ?? null,
        images: {
          runtime: runtimeImage ?? null,
          web: webImage ?? null,
          db: pinned?.db ?? null,
        },
        sourceHashes: {
          runtime: resolvedArtifacts?.runtime?.metadata?.sourceSha256 ?? null,
          web: resolvedArtifacts?.web?.metadata?.sourceSha256 ?? null,
        },
        engineId: engine?.id,
        observed: isolation.observed,
        cleanupErrorCount: cleanupErrors.length,
        globalTimeoutMs: diagnostic.globalTimeoutMs,
        expired: main.signal.aborted,
        phaseMultiplier: {
          functional: 100,
          import: 100,
          setup: 1,
          "auth-prep": 1,
        },
      });
    await writeFile(
      join(outputDirectory, reportName),
      JSON.stringify(report, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
  } catch (error) {
    if (failure === undefined) failure = error;
    console.error(
      x1
        ? "Diagnostic report could not be saved"
        : "Acceptance report could not be saved",
      describeError(error),
    );
  }
  await savePublicDiagnostic();
  console.log(
    x1
      ? `Diagnostic x${extended ? 100 : 1}. Report: ${outputDirectory}`
      : `Acceptance ${diagnostic.intent}: ${diagnostic.status}. Report: ${outputDirectory}`,
  );
}
if (failure !== undefined) {
  console.error(describeError(failure));
  process.exitCode = diagnostic.exitCode || 1;
}
if (extended && process.connected) process.disconnect();
