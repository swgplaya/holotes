// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

export const tabs = "jobs-two-tabs",
  clear = "clear-retry-accepted";
export const jobStories = [tabs, clear];
export const imageIdPattern = /^sha256:[a-f0-9]{64}$/;
const contextPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const idPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const imageRefPattern =
  /^(?:(?:[a-z0-9.-]+(?::[0-9]+)?\/)?(?:[a-z0-9]+(?:[._-]+[a-z0-9]+)*\/)*[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?)$/;
const hostKeys = new Set(
  "PATH PATHEXT SYSTEMROOT WINDIR SYSTEMDRIVE COMSPEC USERPROFILE APPDATA LOCALAPPDATA PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) COMMONPROGRAMFILES HOMEDRIVE HOMEPATH USERNAME USERDOMAIN PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS TEMP TMP TMPDIR HOME USER LOGNAME XDG_RUNTIME_DIR XDG_CACHE_HOME XDG_CONFIG_HOME LANG LC_ALL TZ DOCKER_CONFIG PLAYWRIGHT_BROWSERS_PATH GITHUB_ACTIONS GITHUB_WORKSPACE CI".split(
    " ",
  ),
);

export function childEnvironment(
  parent,
  windows = process.platform === "win32",
) {
  const child = {};
  const seen = new Set();
  for (const [name, value] of Object.entries(parent)) {
    const upper = name.toUpperCase();
    if (!hostKeys.has(upper) || (!windows && name !== upper)) continue;
    if (seen.has(upper)) throw new Error(`Duplicate environment key: ${upper}`);
    seen.add(upper);
    child[upper] = value;
  }
  return child;
}

export function launchPlan(argv, parent) {
  const windows = process.platform === "win32";
  const values = new Map();
  for (const [name, value] of Object.entries(parent)) {
    const key = windows ? name.toUpperCase() : name;
    if (!/^(HOLOTES_|DOCKER_CONTEXT$|DOCKER_HOST$)/.test(key)) continue;
    if (values.has(key)) throw new Error(`Duplicate environment key: ${key}`);
    values.set(key, value);
  }
  const optional = (key, pattern) => {
    const value = values.get(key)?.trim() || undefined;
    if (value !== undefined && pattern && !pattern.test(value))
      throw new Error(`Invalid ${key}`);
    return value;
  };
  const flags = new Map();
  for (const arg of argv) {
    const match =
      /^--(mode|phase|group|scenario|preflight|prepare|verify-artifact)(?:=([a-z0-9-]+))?$/.exec(
        arg,
      );
    if (!match || flags.has(match[1]))
      throw new Error("Invalid or repeated launch option");
    const [, key, value] = match;
    if (value === undefined && key !== "preflight")
      throw new Error(`Missing --${key} value`);
    flags.set(key, value ?? "cheap");
  }
  const current = optional("HOLOTES_E2E_BACKEND_IMAGE", imageRefPattern);
  const previous = optional(
    "HOLOTES_E2E_PREVIOUS_BACKEND_IMAGE",
    imageRefPattern,
  );
  const web = optional("HOLOTES_E2E_WEB_IMAGE", imageRefPattern);
  const ruleJob = optional("HOLOTES_E2E_RULE_JOB_IMAGE", imageRefPattern);
  const verify = optional("HOLOTES_E2E_VERIFY_IMAGE", imageRefPattern);
  const tls = optional("HOLOTES_BROWSER_TLS_IMAGE", imageRefPattern);
  const references = {
    runtime: current,
    previous,
    web,
    "rule-job": ruleJob,
    verify,
    tls,
  };
  const ids = {};
  for (const [target, variable] of Object.entries({
    runtime: "HOLOTES_E2E_BACKEND_ID",
    previous: "HOLOTES_E2E_PREVIOUS_BACKEND_ID",
    web: "HOLOTES_E2E_WEB_ID",
    "rule-job": "HOLOTES_E2E_RULE_JOB_ID",
    verify: "HOLOTES_E2E_VERIFY_ID",
    tls: "HOLOTES_BROWSER_TLS_IMAGE_ID",
  })) {
    const id = optional(variable, imageIdPattern);
    const ref = references[target];
    if (
      (!ref && id) ||
      (ref && !id && !imageIdPattern.test(ref)) ||
      (id && imageIdPattern.test(ref) && id !== ref)
    )
      throw new Error(
        `${variable} requires a matching ref and independently specified expected ID`,
      );
    ids[target] = id ?? ref;
  }
  const envMode = optional("HOLOTES_E2E_MODE", /^(fresh|prebuilt|upgrade)$/);
  const previousSourceSet = optional(
    "HOLOTES_E2E_PREVIOUS_SOURCE_SET",
    /^[a-f0-9]{64}$/,
  );
  const mode =
    flags.get("mode") ??
    envMode ??
    (previous ? "upgrade" : current ? "prebuilt" : "fresh");
  if (
    (envMode && mode !== envMode) ||
    !["fresh", "prebuilt", "upgrade"].includes(mode) ||
    Boolean(current) !== (mode !== "fresh") ||
    Boolean(previous) !== (mode === "upgrade") ||
    Boolean(previousSourceSet) !== (mode === "upgrade") ||
    (previous && ids.previous === ids.runtime)
  )
    throw new Error("Incompatible mode and backend artifacts");

  const bank = optional("HOLOTES_BANK_BENCH", /^(0|1|heavy)$/);
  const rules = optional("HOLOTES_RULE_BENCH", /^[01]$/) === "1";
  const clear = optional("HOLOTES_CLEAR_BENCH", /^[01]$/) === "1";
  const certificatesOnly =
    optional("HOLOTES_BROWSER_TLS_ONLY", /^[01]$/) === "1";
  const selectors = ["phase", "group", "scenario"].filter((key) =>
    flags.has(key),
  );
  const extraActions = ["preflight", "prepare", "verify-artifact"].filter(
    (key) => flags.has(key),
  );
  const selector = selectors[0];
  const value = flags.get(selector);
  const prepare = flags.get("prepare");
  const verifyArtifact = flags.get("verify-artifact");
  const preflight = flags.get("preflight");
  if (
    selectors.length > 1 ||
    extraActions.length > 1 ||
    (preflight && !["cheap", "extended", "discovery"].includes(preflight)) ||
    (prepare && !["runtime", "web", "verify", "rule-job"].includes(prepare)) ||
    (verifyArtifact &&
      (!["verify", "runtime"].includes(verifyArtifact) ||
        !references[verifyArtifact])) ||
    (prepare && mode !== "fresh") ||
    (verifyArtifact &&
      mode !== (verifyArtifact === "runtime" ? "prebuilt" : "fresh")) ||
    ((prepare || verifyArtifact) &&
      (selector ||
        certificatesOnly ||
        bank === "heavy" ||
        bank === "1" ||
        rules ||
        clear)) ||
    (selector &&
      (certificatesOnly ||
        bank === "heavy" ||
        bank === "1" ||
        rules ||
        clear)) ||
    (certificatesOnly && preflight === "discovery") ||
    (certificatesOnly && (!tls || mode === "upgrade")) ||
    (value && !idPattern.test(value)) ||
    (selector === "phase" && value === "upgrade" && mode !== "upgrade") ||
    (mode === "upgrade" &&
      selector &&
      !(selector === "phase" && value === "upgrade"))
  )
    throw new Error("Incompatible launch intent");

  const context = optional("HOLOTES_E2E_DOCKER_CONTEXT", contextPattern);
  const engineId = optional("HOLOTES_E2E_EXPECT_ENGINE_ID", /^[a-zA-Z0-9:-]+$/);
  const ambientContext = optional("DOCKER_CONTEXT", contextPattern);
  if (
    (context && ambientContext && context !== ambientContext) ||
    optional("DOCKER_HOST")
  )
    throw new Error("Choose a local Docker context and clear DOCKER_HOST");
  const platform = optional("HOLOTES_E2E_PLATFORM", /^linux\/(amd64|arm64)$/);
  const browser = optional("HOLOTES_BROWSER_PATH");
  const docker = optional("HOLOTES_DOCKER") ?? "docker";
  const version =
    optional("HOLOTES_VERSION", /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/) ??
    "0.1.0";
  if (
    optional("HOLOTES_SOURCE_REPOSITORY") ||
    optional("HOLOTES_SOURCE_OFFER_URL")
  )
    throw new Error(
      "Acceptance uses the repository and source URLs declared by its Dockerfiles",
    );
  return Object.freeze({
    mode,
    preflight,
    prepare,
    verifyArtifact,
    docker,
    context: context ?? ambientContext,
    engineId,
    platform,
    browser,
    previousSourceSet,
    certificatesOnly,
    selector,
    value,
    references: Object.freeze(references),
    ids: Object.freeze(ids),
    version,
    bank: bank === "heavy" ? bank : "1",
    defaults: Object.freeze([
      "functional",
      ...(["1", "heavy"].includes(bank) ? ["import"] : []),
      ...(rules ? ["rules"] : []),
      ...(clear ? ["clear"] : []),
    ]),
  });
}

export function selectScenarios(plan, inventory) {
  if (plan.certificatesOnly || plan.prepare || plan.verifyArtifact)
    return { requested: [], prerequisites: [], phases: {} };
  const known = new Map();
  for (const { id, phase } of inventory) {
    if (
      !idPattern.test(id ?? "") ||
      known.has(id) ||
      ![
        "setup",
        "auth-prep",
        "functional",
        "import",
        "rules",
        "clear",
      ].includes(phase)
    )
      throw new Error(
        "Playwright discovery requires unique scenario IDs and one valid phase",
      );
    known.set(id, phase);
  }
  const upgradeOnly = plan.selector === "phase" && plan.value === "upgrade";
  const requested = upgradeOnly
    ? []
    : plan.selector === "scenario"
      ? [plan.value]
      : plan.selector
        ? [plan.value].flatMap((phase) =>
            [...known].filter(([, group]) => group === phase).map(([id]) => id),
          )
        : plan.defaults.flatMap((phase) => {
            const ids = [...known]
              .filter(([, group]) => group === phase)
              .map(([id]) => id);
            if (!ids.length) throw new Error(`Empty discovery phase: ${phase}`);
            return ids;
          });
  if (
    (!requested.length && !upgradeOnly) ||
    requested.some((id) => !known.has(id))
  )
    throw new Error("Requested scenario or phase was not discovered");
  const prerequisites = upgradeOnly
    ? ["setup", "auth-prep"]
    : requested.every((id) => known.get(id) === "setup")
      ? []
      : [
          "setup",
          ...(requested.some(
            (id) => !["setup", "auth-prep"].includes(known.get(id)),
          )
            ? ["auth-prep"]
            : []),
        ].filter((id) => !requested.includes(id));
  const selected = new Set([...prerequisites, ...requested]);
  const phases = {};
  for (const phase of [
    "setup",
    "auth-prep",
    "functional",
    "import",
    "rules",
    "clear",
  ]) {
    const ids = [...selected].filter((id) => known.get(id) === phase);
    if (ids.length) phases[phase] = ids;
  }
  if (
    (selected.has("setup") && known.get("setup") !== "setup") ||
    (selected.has("auth-prep") && known.get("auth-prep") !== "auth-prep")
  )
    throw new Error("Missing Playwright prerequisites");
  return { requested, prerequisites, phases };
}

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
export function diagnosticPlan(argv, env) {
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
 * @param {Array<{id:string,phase:string}>} inventory
 * @param {{baseline: string[], temporal: string[]}} classification */
export function diagnosticSelection(plan, inventory, classification) {
  const selection = selectScenarios(
    plan,
    inventory.filter(({ id }) => classification.baseline.includes(id)),
  );
  return { classification, selection };
}
