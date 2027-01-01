// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { globSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { run } from "node:test";
import { spec } from "node:test/reporters";
import { fileURLToPath } from "node:url";

const phases = ["test:enqueue", "test:dequeue", "test:pass"];

export async function* requiredTestEvents(events, expected) {
  const ids = Object.entries(expected).flatMap(([file, names]) =>
    names.map((name) => `${file}: ${name}`),
  );
  const progress = new Map(ids.map((id) => [id, 0]));
  if (progress.size !== ids.length || progress.size === 0) {
    throw new Error("Expected test IDs must be unique and nonempty");
  }

  const problems = new Set();
  let summaries = 0;
  for await (const event of events) {
    const { type, data } = event;
    if (type === "test:summary" && !data.file) {
      summaries++;
      if (!data.success || data.counts.passed !== ids.length) {
        problems.add("Unsuccessful or incomplete Node test summary");
      }
    }

    const phase = phases.indexOf(type);
    if (phase !== -1) {
      const file = data.file ? relative(process.cwd(), data.file) : "<unknown>";
      // Node can report a passing file wrapper even if no test matched.
      if (
        data.nesting === 0 &&
        (data.name === file || data.name === data.file)
      ) {
        yield event;
        continue;
      }
      const id = `${file}: ${data.name}`;
      if (!progress.has(id)) {
        problems.add(`Unexpected test ID: ${id}`);
      } else if (data.skip || data.todo) {
        problems.add(`Skipped or todo test: ${id}`);
      } else if (progress.get(id) !== phase) {
        problems.add(`Duplicated or out-of-order ${type}: ${id}`);
      } else {
        progress.set(id, phase + 1);
      }
    }
    yield event;
  }

  if (summaries !== 1) problems.add("Missing or repeated Node test summary");
  for (const [id, phase] of progress) {
    if (phase !== phases.length)
      problems.add(`Missing ${phases[phase]}: ${id}`);
  }
  if (problems.size) {
    throw new Error([...problems].join("\n"));
  }
}

// Declared cases, including named subtests. IDs are the file and exact title.
const groups = {
  unit: {
    "src/format.test.ts": [
      "exact bigint formatting including the negative sub-ruble case",
      "Russian fallback, parameter and plural forms",
      "broken or excluded translation uses canonical Russian",
    ],
    "src/source-info.test.ts": [
      "accepts a same-origin source offer and its exact digest",
      "accepts an HTTPS source offer selected by the image owner",
      "rejects malformed or mismatched build metadata",
    ],
  },
  source: {
    "scripts/corresponding-source.test.mjs": [
      "fixture copy rejects unsafe source paths before creating a destination",
      "manifest traversal",
      "file symlink",
      "directory symlink",
      "the exact public archive contains the required paths and matches the offer",
      "a community locale needs one manifest edit and regenerated filters",
      "backend packaging shares the source validation and joins the compiled binary",
      "current image verification checks the packaged files and exact Rust channel",
      "OCI archive verification bounds compressed passes and rejects changed entries",
      "file boundaries with pipe read-ahead",
      "archive order",
      "substituted bytes at an expected path",
      "non-regular archive entry at an expected path",
      "public source checks reject missing, duplicate, traversing and substituted inputs",
      "missing dependency",
      "duplicate",
      "traversal",
      "filter substitution",
      "unlisted public asset",
      "internal input",
      "symlink",
      "internal commands and rule-job report inputs match the checkout",
    ],
    "scripts/e2e-budget6-discovery.test.mjs": [
      "declared scenario inventory rejects missing, duplicate, foreign and moved IDs",
      "browser and direct discovery are disjoint, complete and phase-correct",
    ],
  },
  contracts: {
    "pilot/checks.test.mjs": [
      "one complete result per story in the requested order",
      "second up is never repeated after an observation failure",
      "a later flush cannot repair a missing ownership record",
      "barrier and responses share five seconds",
      "cleanup requires the exact recorded inventory and resolved operations",
      "terminal effect and ownership cannot be inferred from UI",
    ],
    "scripts/e2e-budget6-financial.test.mjs": [
      "both import scenarios supply financial expectations to the shared assertion",
      "a later import tracks batch counts independently of cumulative facts",
      "synthetic financial fixture passes and each financial invariant rejects an isolated mutation",
    ],
    "scripts/e2e-diagnostics.test.mjs": [
      "CI9 R3 request mount ends on unmount or new document",
      "abort signal after JSON differs from a rejected fetch",
      "buffered profile B (200) survives earlier abort and later profile C",
      "buffered profile B (401) survives earlier abort and later profile C",
      "CI9 R3 Banking keeps the action preceding PUT",
      "queue refresh retains its HTTP and JSON after truncation",
      "queue refresh keeps its own JSON error after an earlier error and tail eviction",
      "overlapping actions use timestamps and distinguish failed from pending",
      "timeout keeps safe steps and browser failure code",
      "CI9 R3 observation phase matches failure ID",
      "C1: nested verify-artifact cannot overwrite the prepare record",
      "C2/C3: finalizer CLI accepts the workflow stage manifest",
      "C2/C3/A6: finalization failure preserves independently valid neighbors",
      "C3: unstarted stages may be absent; unexpected stage files are rejected",
      "C2/C3: Linux CI preparation loads the real runner for verify and runtime",
      "verify",
      "runtime",
      "C2/C3/C4: Linux workflow binds the executable and fails on upload errors",
      "C1: structured artifact results reject invalid files and preserve private stdout",
      "C2/C3/C4: executable records failures, finalizes safe files and fails if output cannot be published",
      "F1: frontend CI keeps the new diagnostic contract suite in the frontend job",
      "Required Node tests reject changes to the execution inventory",
      "C4/A6: validator rejects unknown keys, types, paths, IDs and status contradictions",
      "A4: terminal expect correlation uses identity and nested step order",
      "CI9: observation is bounded, reporter-projected, runner-validated, and finalized",
      "A1/A3/A4/A5: reporter callbacks preserve retries, globals and failure ordering",
      "A6: reporter sidecar stays within 1 MiB and marks truncation",
      "A6: excess failures retain a bounded prefix in the report and journal",
      "A3: reporter discovery and run contracts pass through the real runner validator",
      "A2: actual process runner retains child exit, signal, output limit and cancellation",
      "process CLI preserves the child error and POSIX signal",
      "contract modules import without starting or writing a stand",
      "C4/A6: safe files reject symlinks, oversized input and stale destinations",
      "B2: PowerShell clamps Int64 process duration without Int32 overflow",
      "B1/B2/B3/B4: PowerShell projection preserves process snapshot, arrays, SHA and cleanup state",
      "B1/B3: empty image inventory, unfinished tags and incomplete inventory stay distinct",
      "B3: PowerShell bridge parses JSON stdout while retaining child stderr and restoring environment",
      "C1: PowerShell receives only the verified artifact ID through the process bridge",
      "Required bulk profiles list and run exactly one full Rust ID on a fresh database",
      "Required CI runs the two bulk and two time-zone profiles once and stops on failure",
      "PostgreSQL profiles select independent databases, paired and ordered time-zone phases",
      "PostgreSQL rejects empty, duplicate, foreign and contradictory Cargo results",
      "PostgreSQL records middle failures and only continues independent groups",
      "PostgreSQL stops for unavailable databases, unknown Docker operations and failed cluster stops",
      "Runner evidence D1: successful stop command cannot hide an abnormal exit",
      "Runner evidence D2: loss of primary report preserves completed and unfinished attempts",
      "Runner evidence D2: SIGKILL before the reporter finalizes retains the committed journal prefix",
      "Runner evidence D2: import requires a matching, intact attempt",
      "wrong phase",
      "null test",
      "null attempt",
      "Runner evidence D4: workload phase and counts survive public save",
      "functional",
      "import",
      "rules",
      "clear",
      "Runner evidence D3: HTTP 200 and matching backend evidence still require ready JSON",
      "Runner evidence R2: transient refusal before response can recover",
      "Runner evidence R2: identity, cancellation and attempt cap are hard limits",
      "ARCH 14: Linux pending shares the existing readiness loop on open and same-ID restart",
      "ARCH 14: invalid or changed Linux readiness and pending exhaustion deny admission",
      "Runner evidence R3: optional account setup shares the deadline and retains independent cleanup",
    ],
    "scripts/e2e-c2.contract.test.mjs": [
      "ARCH 14: IPv6 readiness is scoped to the two reciprocally bound bridge peers",
      "D2-R07/R16 one deadline, cancellation reserve and marker identity",
      "D2-R16 a matching acknowledgement cannot precede release",
      "worker decision order: timeout",
      "worker decision order: stop",
      "worker decision order: cancel",
      "worker decision order: invalid-release",
      "worker decision order: abort",
      "worker decision order: abort-during-write",
      "HOL-122 rejects a matching ack before cancel publication",
      "HOL-122 rejects a matching ack before invalid release publication",
      "HOL-122 rejects a matching ack before stop request",
      "HOL-122 rejects a matching ack before the stop signal",
      "HOL-125 verifies evidence for release",
      "HOL-125 verifies evidence for invalid",
      "HOL-125 verifies evidence for cancel",
      "HOL-125 verifies evidence for stop",
      "HOL-125 verifies evidence for release with a foreign ID",
      "HOL-125 verifies evidence for stop without a signal",
      "HOL-125 binds stop evidence to the log of the pinned server",
      "D2-R18 missing, rejected and hung collectors invalidate observations",
      "D2-R06 abort reaps a real descendant after its PID is observed",
      "D2-R08 unknown mutation, late resource and incomplete inventory require reconciliation",
      "C2-R05-01: ledger is ordered numerically and binds image and source",
      "C2-R05-02: ledger rejects unconfirmed artifacts and malformed entries",
      "C2-R24-01: controller rejects wrong run, stale epoch and closed generation",
      "C2-R24-02: failed open preserves primary error after compensation failure",
      "C2-R24-05: failed close retains ownership and blocks another generation",
      "C2-R24-06: closed generation cannot issue SQL and close is idempotent",
      "C2-R24-07: freeze rejects subsequent lifecycle operations",
      "C2-R04-01 upgrade plan binds distinct immutable image IDs and previous source set",
      "C2-R24-08: freeze propagates cancellation to registered SQL",
      "C2-R21-02 published HTTPS binding rejects foreign and non-loopback routes",
      "C2-R05-04 ledger parser preserves independently hashed migration bytes",
      "R3.LC.3: slow open leaves an independent owner budget shared by all teardown steps",
      "INFRA.5 queued SQL consumes the same deadline and expires before dispatch",
      "INFRA.5 local cap interrupts a process under a live parent and preserves the first failure",
      "INFRA.10 no SQL spawn after Engine rejection or exhausted identity budget",
      "INFRA.5 HTTP disconnect cancels SQL, records correlation and leaves no pending reader",
      "INFRA.5 readiness retries only a correlated transient failure and rechecks the route and backend",
      "INFRA.5 delayed down leaves a fresh Engine check and all three final lists, retaining the original error",
      "INFRA.5 short parent skips fallback but still verifies after down",
      "INFRA.5 cleanup unconfirmed after delayed down: missing",
      "INFRA.5 cleanup unconfirmed after delayed down: residual",
      "INFRA.5 cleanup unconfirmed after delayed down: unknown",
      "INFRA.5 cleanup unconfirmed after delayed down: engine",
      "INFRA.5 cleanup unconfirmed after delayed down: late",
      "INFRA.5 initial inventory error survives an empty final inventory",
      "direct lifecycle freezes and drains without a listener or bearer",
      "R3.SQL.2: controller dispatches SQL, audit, restart and observed stop for their owner",
      "R3.LC.6: first generation log failure survives successful final logs and cleanup",
      "R3.LC.3: HTTP disconnect during inspect keeps one close and isolates the next generation",
      "R3.LC.3: close cancels registered SQL and waits for settlement before stop",
      "R3.LC.3: abandoned worker, replacement=false, recovery remains a phase failure",
      "R3.LC.3: abandoned worker, replacement=true, recovery remains a phase failure",
      "R3.LC.3: exited foreign backend cannot confirm stop, no DROP, retry or cascading open",
      "direct worker rejects missing barrier and closes the clone",
      "direct stop failure cannot be hidden by a matching ack",
      "release still requires independent visibility of succeeded",
      "direct handle requires a working HTTP control after all conflicts",
      "direct bootstrap cleanup survives cancellation and preserves primary failure",
      "direct close failure is reported separately from the original error",
      "direct SQL checks the original database after restart and closes on failure",
      "R3.LC.3: phase failure interrupts the browser and cleanup retains the primary failure",
      "LOAD.4 close drains IPC before stop, lost start=false",
      "LOAD.4 close drains IPC before stop, lost start=true",
      "LOAD.4 HTTP disconnect after EOF discards stdout and reconciles before DROP",
    ],
    "scripts/e2e-sql-engine.contract.mjs": [
      "LOAD.4 local endpoint allowlist on both hosts",
      "LOAD.4 incompatible or malformed version fails without negotiation or retry",
      "LOAD.4 direct attached exec protocol, guard, fresh identity and original deadline",
      "LOAD.4 stale or altered handle, invalid database and fifth SQL never reach transport",
      "LOAD.4 identity, bindings and SQL validation fail before any POST",
      "LOAD.4 deterministic frame boundaries including partial upgrade head and cumulative stream caps",
      "LOAD.4 real upgrade head, glued frames, stderr and UTF-8 trim",
      "LOAD.4 rejects redirect",
      "LOAD.4 rejects oversize JSON",
      "LOAD.4 rejects create status",
      "LOAD.4 rejects short exec",
      "LOAD.4 rejects missing upgrade",
      "LOAD.4 rejects wrong protocol",
      "LOAD.4 rejects wrong type",
      "LOAD.4 rejects frame 0",
      "LOAD.4 rejects frame 1",
      "LOAD.4 rejects frame 2",
      "LOAD.4 rejects frame 3",
      "LOAD.4 rejects frame 4",
      "LOAD.4 rejects frame 5",
      "LOAD.4 rejects wrong exec",
      "LOAD.4 rejects wrong DB",
      "LOAD.4 rejects still running",
      "LOAD.4 rejects no exit",
      "LOAD.4 rejects psql failure",
      "LOAD.4 expired absolute deadline during info suppresses next step and late success",
      "LOAD.4 expired absolute deadline during create suppresses next step and late success",
      "LOAD.4 expired absolute deadline during start suppresses next step and late success",
      "LOAD.4 expired absolute deadline during inspect suppresses next step and late success",
      "LOAD.4 stalled create cancelled",
      "LOAD.4 stalled create times out",
      "LOAD.4 stalled start cancelled",
      "LOAD.4 stalled start times out",
      "LOAD.4 reconciliation pins Engine and requires evidence of launch followed by exit",
      "LOAD.4 local 4000 ms cap preserves the longer parent budget",
      "LOAD.4 infrastructure boundedSql keeps pinned CLI and the same guarded command",
    ],
    "scripts/c2-upgrade-observer.test.mjs": [
      "C2-R04-05 business observer reuses existing SQL and accounts for v9 request_id",
      "C2-R04-06 observer rejects unbound or nonlocal identities",
    ],
  },
  tls: {
    "scripts/e2e-c2-tls.integration.test.mjs": [
      "C2-R25-01 TLS validates CA and hostname on loopback",
    ],
  },
  "powershell-cli": {
    "scripts/e2e-c2-powershell.integration.test.mjs": [
      "D2-R04 migration cannot start with a live server or a remaining client",
      "C2-R22-01 invalid runner options fail before Docker starts",
    ],
  },
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [group, ...extra] = process.argv.slice(2);
  if (!Object.hasOwn(groups, group) || extra.length) {
    throw new Error(
      `Expected one Node test group: ${Object.keys(groups).join(", ")}`,
    );
  }

  const expected = groups[group];
  // The C2 test file imports and registers the SQL contracts.
  const files =
    group === "unit"
      ? globSync("src/*.test.ts")
      : Object.keys(expected).filter(
          (file) => file !== "scripts/e2e-sql-engine.contract.mjs",
        );
  const options = { files };
  if (group === "contracts") {
    options.testSkipPatterns = [
      /^INFRA\.5 pinned Windows launcher reaps descendants and refuses invalid pins and replaced bytes$/,
    ];
  }
  if (group === "powershell-cli") {
    options.testNamePatterns = Object.values(expected)
      .flat()
      .map((name) => new RegExp(`^${RegExp.escape(name)}$`));
  }
  await pipeline(
    run(options),
    (events) => requiredTestEvents(events, expected),
    new spec(),
    process.stdout,
  );
}
