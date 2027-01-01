// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { readFile } from "node:fs/promises";
import { jobStories } from "./e2e-plan.mjs";

// Descriptive only. No value from this inventory is passed to the product.
/** @type {Record<string,{owner:string,source:string,parent:string|null,expiry:string,
 * scope:string,originalMs:number|null,effectiveMs:number|null,start:string,comparison:string,count?:number}>} */
export const timers = {};
/** @param {string} owner @param {string} source @param {string|null} parent
 * @param {string} expiry @param {Array<[string, number|null, string, string?, number?]>} entries */
function add(owner, source, parent, expiry, entries) {
  for (const [scope, originalMs, start, comparison = "<=", count] of entries) {
    if (Object.hasOwn(timers, scope)) throw new Error("Repeated timer");
    timers[scope] = {
      owner,
      source,
      scope,
      start,
      parent,
      expiry,
      originalMs,
      effectiveMs: originalMs,
      comparison,
      count,
    };
  }
}
const runner = "frontend/scripts/e2e.mjs";
const control = "frontend/scripts/e2e-control.mjs";
const spec = "frontend/e2e/banking.spec.ts";
const fixture = "frontend/e2e/scenario.ts";
const config = "backend/crates/server/src/config.rs";
const server = "backend/crates/server/src/";
const postgres = "backend/crates/postgres/src/";
add("runner", runner, null, "abort stage", [
  ["discovery", 240000, "preflight"],
  ["startup", 240000, "start stack"],
  ["prepare", 1800000, "each image"],
  ["cleanup", 110000, "finally"],
  ["phase", 30000, "browser process", "base + count * perCase"],
  ["functionalCase", 300000, "phase", "perCase"],
  ["benchmarkCase", 600000, "phase", "perCase"],
  ["service15", 15000, "CLI stage"],
  ["service30", 30000, "CLI stage"],
  ["service60", 60000, "CLI stage"],
  ["service90", 90000, "CLI stage"],
  ["service180", 180000, "CLI stage"],
]);
add("runner", runner, "discovery", "stop discovery", [
  ["list", 30000, "each list"],
]);
add("runner", runner, "startup", "fail readiness", [
  ["readyWait", 60000, "waitReady"],
  ["repeat", 30000, "repeat bootstrap"],
]);
add("runner", runner, "cleanup", "report cleanup failure", [
  ["drain", 2500, "drain"],
  ["logs", 8000, "collect"],
  ["remove", 65000, "removeProject"],
]);
add("engine", "frontend/scripts/e2e-platform.mjs", "caller", "refuse command", [
  ["identity", 4000, "verify"],
  ["longIdentity", 6000, "verify minus follow-up and reap"],
  ["reap", 1000, "reserve", "reserve"],
]);
add("PowerShell", "backend/infra/test-compose.ps1", null, "fail command", [
  ["dbProcess", 105000, "start DB command"],
  ["standWait", 35000, "wait"],
  ["serviceSql", 14000, "SQL"],
  ["standCleanup", 105000, "cleanup"],
]);
add("PowerShell", "backend/infra/test-compose.ps1", "dbProcess", "fail wait", [
  ["dbWait", 90000, "DB wait"],
]);
add(
  "runner",
  "frontend/scripts/e2e-infrastructure.mjs",
  "phase",
  "fail check",
  [["isolation", 120000, "C2 clone/bootstrap/close"]],
);
add("Playwright", "frontend/playwright.config.ts", "phase", "fail test", [
  ["test", 30000, "default body"],
  ["visual", 75000, "identity visual"],
  ["functional", 180000, "statement/worker"],
  ["benchmark", 480000, "benchmark body"],
  ["hook", null, "hook", "test slot"],
  ["browserLaunch", 180000, "launch"],
  ["fixture", 60000, "each fixture setup/teardown"],
]);
add("Playwright", "frontend/playwright.config.ts", "test", "fail wait", [
  ["expect", 5000, "async matcher"],
  ["action", null, "default context", "inherited"],
  ["navigation", null, "default context", "inherited"],
  ["request", null, "default context", "inherited"],
  ["response", null, "default context", "inherited"],
  ["ui", 60000, "explicit UI wait"],
  ["filter", 5000, "filter/lock"],
  ["uiReady", 25000, "ready"],
]);
add("fixture", fixture, "fixture", "fail lifecycle", [
  ["open", 57000, "begin"],
  ["stop", 37000, "stop"],
]);
add("runner", control, "open", "reject open", [
  ["controlOpen", 55000, "control"],
]);
add("runner", control, "stop", "fail close", [
  ["controlStop", 35000, "control"],
]);
add("fixture", fixture, "caller", "interrupt helper", [
  ["helper", 45000, "SQL/restart"],
]);
add("psql", "frontend/scripts/e2e-sql-engine.mjs", "helper", "cancel SQL", [
  ["psql", null, "statement", "remaining"],
]);
add("client", spec, "benchmark", "stop observation", [
  ["importRequest", 100000, "POST preview, confirm or apply"],
  ["terminal", 100000, "begin polling"],
  ["observer", 220000, "start collectors"],
  ["observerDrain", 10000, "finish"],
  ["profile", 10000, "import profile"],
  ["csrf", 5000, "auth"],
  ["profilePause", 25, "after response", "interval"],
  ["sample", 500, "after sample", "interval"],
]);
add("client", spec, "terminal", "fail poll", [
  ["clearPoll", 30000, "clear poll"],
  ["rulesPollRequest", null, "rules poll", "remaining"],
]);
add("client", fixture, "observer", "fail read", [["read", 8000, "profile"]]);
add("assertion", spec, "benchmark", "fail performance assertion", [
  ["clearRequest", 5000, "delete or status GET", "<"],
]);
add("probe", "frontend/scripts/import-size-caddy.mjs", null, "abort", [
  ["caddyProbe", 100000, "request"],
]);
add("server", config, null, "504", [["http", 5000, "bounded dispatch"]]);
/** @type {Array<[string,string,number]>} */
const specialRoutes = [
  ["banking", "bank", 90000],
  ["rules", "ruleConfig", 8000],
];
for (const [file, id, ms] of specialRoutes)
  add("server", server + "identity/" + file + ".rs", null, "504", [
    [id, ms, "preview or confirm dispatch"],
  ]);
add("server", config, "http", "unready", [["ready", 1000, "schema probe"]]);
add("SQLx", config, "caller", "pool timeout", [
  ["acquire", 500, "pool acquire"],
]);
add("PostgreSQL", config, "caller", "cancel statement", [
  ["statement", 3000, "each statement including lock"],
]);
add(
  "server",
  config,
  "grace",
  "stop waiting / abort worker",
  ["httpDrain", "workerJoin", "poolClose"].map((k) => [
    k,
    10000,
    "enter stage",
  ]),
);
add("Compose", "backend/compose.yaml", null, "kill", [
  ["grace", 25000, "stop"],
]);
add("Compose", "backend/compose.yaml", null, "unhealthy after retries", [
  ["health", 3000, "curl", "<=", 5],
  ["pgReady", 2000, "pg_isready", "<=", 20],
  ["healthInterval", 5000, "health", "interval"],
  ["pgInterval", 3000, "postgres", "interval"],
]);
add("curl", "backend/compose.yaml", "health", "fail probe", [
  ["curl", 2000, "connect"],
]);
add("identity", config, null, "expire session", [
  ["absolute", 43200000, "login"],
  ["idle", 1800000, "last touch"],
]);
add("identity", server + "identity.rs", null, "expire cookie", [
  ["csrfCookie", 900000, "issue"],
]);
add("identity", postgres + "identity.rs", null, "reset window", [
  ["loginWindow", 60000, "first reservation"],
]);
for (const [file, id] of [
  ["0003_banking", "importPreview"],
  ["0007_rule_config_previews", "configPreview"],
])
  add(
    "PostgreSQL",
    "backend/crates/postgres/migrations/" + file + ".sql",
    null,
    "reject expired preview",
    [[id, 1800000, "creation"]],
  );
for (const file of ["banking", "rules"]) {
  add("UI", "frontend/src/" + file + ".tsx", null, "stop observation", [
    [file + "Watch", 600000, "effect"],
    [file + "Call", 10000, "fetch through JSON"],
    [file + "Pause", 5000, "after poll", "interval"],
  ]);
  add("UI", "frontend/src/" + file + ".tsx", file + "Watch", "abort poll", [
    [file + "Poll", 10000, "request"],
  ]);
}
add("jobs", postgres + "rules.rs", null, "expire job", [
  ["job", 600000, "enqueue including queue"],
]);
add("jobs", postgres + "rules.rs", "job", "fence owner", [
  ["lease", 120000, "claim"],
]);
add("worker", server + "main.rs", "caller", "abort execute", [
  ["execute", 110000, "after claim"],
  ["idlePoll", 1000, "empty/error", "interval"],
]);
add("jobs", postgres + "rules.rs", "execute", "stop at checkpoint", [
  ["attempt", 105000, "Rules/Clear start", "<=", 3],
]);
add("test worker", server + "main.rs", "attempt", "abort barrier", [
  ["barrier", 10000, "pause"],
  ["barrierStep", 25, "check", "interval"],
  ["barrierReserve", 1000, "finish", "reserve"],
]);
add(
  "test store",
  "backend/crates/server/tests/postgres.rs",
  null,
  "test timeout",
  [
    ["testAcquire", 2000, "acquire"],
    ["testStatement", 2000, "statement"],
    ["testHttp", 8000, "dispatch"],
    ["testReady", 3000, "probe"],
    ["testShutdown", 1000, "shutdown"],
  ],
);
add(
  "test",
  "backend/crates/server/tests/support/bulk_import.rs",
  null,
  "fail wait",
  [["blocked", 2000, "blocked"]],
);
add("test", "backend/crates/server/tests/postgres.rs", null, "test timeout", [
  ["testLock", 250, "lock"],
  ["fixtureLease", 60000, "lease"],
]);
add("test", server + "identity/banking.rs", null, "check permit", [
  ["permit", 5, "cancel"],
  ["permitWait", 2000, "wait"],
]);
add("infra", "backend/infra/test-compose.ps1", null, "fail stop", [
  ["sigterm", 20000, "signal"],
]);

/** @type {Record<string,string[]>} */
export const routes = {
  bank: [
    "POST /api/v1/imports/previews",
    "POST /api/v1/imports/previews/{id}/confirm",
  ],
  ruleConfig: [
    "POST /api/v1/rules/config/previews",
    "POST /api/v1/rules/config/previews/{id}/confirm",
  ],
  outside: ["GET /backend-build-info.json", "GET /backend-source.tar.gz"],
  http: ["remaining API routes", "health", "internal fallback"],
};
export const unresolved = [
  "CI outer job",
  "Caddy connect/TLS/header/body/idle",
  "generic fetch",
  "source endpoints outside bounded",
  "SQLx connect/lifetime/idle",
  "PostgreSQL effective lock/transaction/idle-in-transaction",
  "host scheduling",
];

/** @type {Record<string,{phase:string,kind:string,body:string}>} */
export const scenarios = {};
/** @param {string} phase @param {string} kind @param {string} ids */
function group(phase, kind, ids, body = "test") {
  for (const id of ids.split(" ")) {
    if (Object.hasOwn(scenarios, id))
      throw new Error("Duplicate scenario policy");
    scenarios[id] = { phase, kind, body };
  }
}
group("setup", "prerequisite", "setup");
group("auth-prep", "prerequisite", "auth-prep");
group(
  "functional",
  "temporal",
  "identity-password-list identity-password-stale identity-password-current",
);
group(
  "functional",
  "temporal",
  "identity-rotate-focus-late identity-rotate-focus-denied identity-rotate-focus-new identity-rotate-focus-error " +
    "identity-rotate-storage-late identity-rotate-storage-denied identity-rotate-storage-new identity-rotate-storage-error",
);
group("functional", "baseline", "identity-visual", "visual");
group(
  "functional",
  "temporal",
  "identity-recheck-focus-login identity-recheck-focus-replacement " +
    "identity-recheck-storage-login identity-recheck-storage-replacement",
);
group(
  "functional",
  "baseline",
  "c2-acl c2-insert-columns c2-handle c2-sql c2-template c2-bootstrap-state c2-role-isolation identity-admin jobs-unavailable-locks jobs-unavailable-storage jobs-post-failure jobs-submit-forbidden",
);
group(
  "functional",
  "baseline",
  "c2-clone-isolation c2-bootstrap-errors c2-close",
  "isolation",
);
group("functional", "mixed", jobStories.join(" "));
group("functional", "mixed", "banking-statement", "functional");
group(
  "functional",
  "mixed",
  "identity-two-devices jobs-terminal jobs-retry-accepted jobs-session-reuse jobs-poll-forbidden jobs-poll-invalid jobs-restore-outside-rules clear-cross-tab-retry clear-conflict clear-storage-navigation",
);
group(
  "functional",
  "temporal",
  "identity-presubmit-focus identity-focus-success identity-focus-failure identity-profile-focus identity-replaced-session identity-logout-csrf identity-logout-204 identity-revoke-focus identity-revoke-stale identity-revoke-current identity-mobile rules-late-accepted jobs-post-408 jobs-post-409 jobs-post-429 jobs-post-503 jobs-poll-404 jobs-poll-429 jobs-poll-503 jobs-poll-deadline jobs-poll-timeout jobs-late-401 jobs-late-202 jobs-stale-profile jobs-navigation-cancel clear-late-accepted clear-session-switch-scope clear-session-switch-csrf clear-session-switch-poll c2-readiness c2-readiness-negative",
);
group(
  "functional",
  "temporal",
  "c2-worker-cancel c2-worker-stop c2-worker-timeout c2-worker-invalid-release c2-worker-release-stop",
  "functional",
);
group("import", "mixed", "import-measurements", "benchmark");
group("import", "baseline", "import-performance-standard", "benchmark");
group(
  "rules",
  "mixed",
  "rules-boundary rules-concurrent rules-capacity",
  "benchmark",
);
group(
  "clear",
  "mixed",
  "clear-unclassified clear-classified clear-after-capacity",
  "benchmark",
);

// Outside Playwright discovery. This runner cannot certify these contracts.
export const externalTemporal = {
  session_job_contract: ["idle", "absolute", "revocation", "touch"],
  postgres_foundation: ["readiness"],
  postgres_identity: ["CSRF", "rate limit"],
  postgres_banking: ["preview"],
  bootstrap_timeout_contract: ["SQL timeout"],
  bulk_rollback: ["lock", "rollback"],
  canceled_wait_does_not_release_running_import_slot: ["permit"],
  clear_job_contract: ["capacity", "lease", "reclaim"],
  snapshot_job_contract: ["fencing", "deadline"],
  "test-compose.ps1": ["shutdown"],
};

/** @param {Array<{id:string,phase:string}>} inventory */
export function classify(inventory) {
  const seen = new Set();
  for (const { id, phase } of inventory) {
    if (
      !Object.hasOwn(scenarios, id) ||
      scenarios[id].phase !== phase ||
      seen.has(id)
    )
      throw new Error("Unknown, duplicate or moved diagnostic scenario");
    seen.add(id);
  }
  if (seen.size !== Object.keys(scenarios).length)
    throw new Error("Incomplete diagnostic discovery");
  const ids = Object.keys(scenarios);
  return {
    baseline: ids.filter((id) => scenarios[id].kind !== "temporal"),
    temporal: ids.filter((id) => scenarios[id].kind !== "baseline"),
  };
}

export async function verifyBudgets() {
  /** @type {Map<string,string>} */
  const files = new Map();
  /** @param {string} path */
  async function source(path) {
    if (!files.has(path))
      files.set(
        path,
        await readFile(new URL("../../" + path, import.meta.url), "utf8"),
      );
    return files.get(path) ?? "";
  }
  for (const t of Object.values(timers)) {
    if (
      (t.parent && t.parent !== "caller" && !Object.hasOwn(timers, t.parent)) ||
      (t.originalMs !== null &&
        (!Number.isSafeInteger(t.originalMs) || t.originalMs <= 0)) ||
      t.originalMs !== t.effectiveMs
    )
      throw new Error("Invalid timer " + t.scope);
    await source(t.source);
  }
  /** @type {Array<[string, string, number?, string?]>} */
  const checks = [
    ["http", 'ms("HOLOTES_REQUEST_TIMEOUT_MS", '],
    ["ready", 'ms("HOLOTES_READY_TIMEOUT_MS", '],
    ["acquire", 'ms("HOLOTES_DB_ACQUIRE_MS", '],
    ["statement", 'ms("HOLOTES_DB_STATEMENT_MS", '],
    ["httpDrain", 'ms("HOLOTES_SHUTDOWN_MS", '],
    ["bank", "Duration::from_secs(", 1000],
    ["ruleConfig", "Duration::from_secs(", 1000],
    ["execute", "Duration::from_secs(", 1000],
    ["attempt", "Duration::from_secs(", 1000],
    ["attempt", "Duration::from_secs(", 1000, postgres + "clear_jobs.rs"],
    ["job", "interval '", 60000],
    ["job", "interval '", 60000, postgres + "clear_jobs.rs"],
    ["lease", "interval '", 60000],
    ["importPreview", "interval '", 60000],
    ["configPreview", "interval '", 60000],
    ["clearRequest", "request.ms < "],
    ["importRequest", "timeout: "],
    ["benchmark", "test.setTimeout(", 1, spec],
    ["controlOpen", "const controlBudgetMs = "],
    ["controlStop", "const stopBudgetMs = "],
    ["cleanup", "const cleanup = stage("],
    ["csrfCookie", "CSRF, &nonce, ", 1000],
    ["loginWindow", "interval '", 60000],
    ["dbWait", "'--wait-timeout','", 1000],
    ["dbProcess", "-Ms "],
    ["serviceSql", "statement_timeout="],
    ["sigterm", "'--timeout','", 1000],
    ["testAcquire", "acquire_timeout: Duration::from_secs(", 1000],
    ["testStatement", "statement_timeout: Duration::from_secs(", 1000],
    ["testLock", "lock_timeout='"],
    ["fixtureLease", "interval '", 60000],
    ["testReady", "readiness_timeout: Duration::from_secs(", 1000],
    ["testHttp", "request_timeout: Duration::from_secs(", 1000],
    ["testShutdown", "shutdown_timeout: Duration::from_secs(", 1000],
    ["clearPoll", "Math.min("],
    ["read", "const observerTimeout = "],
    ["sample", "const sampleIntervalMs = ", 1, fixture],
    ["open", "const deadline = start + "],
    ["stop", "stop ? "],
    ["barrier", "MAX_WAIT: Duration = Duration::from_secs(", 1000],
    ["healthInterval", "interval: ", 1000],
    ["pgInterval", "interval: ", 1000],
    ["health", "timeout: ", 1000],
    ["pgReady", "timeout: ", 1000],
    ["observer", "performance.now() + ", 1, fixture],
    ["fixture", "timeout: ", 1, fixture],
    ["helper", "performance.now() + "],
    ["grace", "stop_grace_period: ", 1000],
    ["bankingWatch", "Date.now() + "],
    ["rulesWatch", "Date.now() + "],
    ["bankingPoll", "Math.min("],
    ["rulesPoll", "Math.min("],
  ];
  for (const [id, token, unit = 1, path = timers[id].source] of checks) {
    const code = (await source(path)).replace(/(?<=\d)_(?=\d)/g, "");
    const expected = token + Number(timers[id].originalMs) / unit;
    if (
      !code
        .split(expected)
        .slice(1)
        .some((rest) => !/^\d/.test(rest))
    )
      throw new Error("Timer source mismatch: " + id);
  }
  for (const id of ["bank", "ruleConfig", "outside"]) {
    const router = await source(
      id === "outside" ? server + "lib.rs" : timers[id].source,
    );
    for (const route of routes[id]) {
      if (
        !router.includes('"' + route.split(" ")[1].replace("/api/v1", "") + '"')
      )
        throw new Error("Route budget drift: " + id);
    }
  }
  for (const [id, path] of [
    ["absolute", config],
    ["idle", config],
    ["functional", spec],
    ["visual", "frontend/e2e/identity.spec.ts"],
  ]) {
    const code = (await source(path)).replace(/(?<=\d)_(?=\d)/g, "");
    const token =
      path === config
        ? Number(timers[id].originalMs) / 1000 + "_i64"
        : "test.setTimeout(" + timers[id].originalMs + ")";
    if (!code.includes(token)) throw new Error("Timer source mismatch: " + id);
  }
  const pw = "frontend/node_modules/playwright";
  for (const [path, needle] of [
    [pw + "/package.json", '"version": "1.65.1"'],
    [pw + "/lib/common/index.js", "var defaultTimeout = 3e4;"],
    [pw + "/lib/index.js", "actionTimeout: [0,"],
    [pw + "/lib/index.js", "navigationTimeout: [0,"],
    [
      pw + "-core/lib/coreBundle.js",
      "DEFAULT_PLAYWRIGHT_LAUNCH_TIMEOUT = 3 * 60 * 1e3;",
    ],
    [pw + "/types/test.d.ts", "defaults to 5000ms."],
    [
      "frontend/scripts/e2e-reporter.mjs",
      'expected.length * (phase === "functional" ? 300 : 600) + 30',
    ],
  ])
    if (!(await source(path)).includes(needle))
      throw new Error("Implicit or phase budget drift: " + path);
  if (
    /\b(?:timeout|globalTimeout|actionTimeout|navigationTimeout)\s*:/.test(
      await source("frontend/playwright.config.ts"),
    )
  )
    throw new Error("Recheck Playwright overrides");
}
