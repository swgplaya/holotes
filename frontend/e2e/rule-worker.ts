// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect } from "@playwright/test";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const uuidPattern = new RegExp(`^${uuid}$`);
const readyPattern = new RegExp(
  `^(${uuid}) (${uuid}) (${uuid}) ([1-9][0-9]{0,9}) ([0-9]{13}) ([0-9]{1,5}) ([0-9]{1,6}) ([0-9]+) ([0-9]+)\\n$`,
);
const ackPattern = new RegExp(
  `^([a-z_]{1,32}) ([0-9]{1,6})(?: (${uuid}))?\\n$`,
);

export type BarrierDirectory = { directory: string; runId: string };
export function ruleJobBarrier(
  { directory, runId }: BarrierDirectory,
  stop: (
    deadline?: number,
    observeSignal?: boolean,
  ) => Promise<{ signalId?: string } | void>,
) {
  let ready: { line: string; waitId: string; budget: number } | undefined;
  let deadline = 0;
  let released = false;
  let rejected = false;
  let releaseSent = false;
  let observedEvidence: string | undefined;
  const reserve = 1000;
  function phase(name: string, extra: Record<string, unknown> = {}) {
    console.log(
      JSON.stringify({
        kind: "rules_barrier",
        runId,
        waitId: ready?.waitId,
        name,
        at: Date.now(),
        remainingMs: Math.floor(deadline - performance.now()),
        ...extra,
      }),
    );
  }
  function remaining(name: string) {
    const ms = Math.floor(deadline - performance.now() - reserve);
    phase(name);
    if (ms <= 0) throw new Error("Rule-job budget exhausted before " + name);
    return ms;
  }
  let cancelled = false;
  let stopped = false;
  async function marker(name: "ready" | "release" | "cancel" | "ack") {
    const path = join(directory, name);
    try {
      // libuv has no O_NOFOLLOW on Windows. Reject links and require the
      // opened file to have the identity observed in the private directory.
      const before =
        process.platform === "win32"
          ? await lstat(path, { bigint: true })
          : undefined;
      if (before && !before.isFile())
        throw new Error(`Invalid rule-job ${name} marker path`);
      const handle = await open(
        path,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      );
      try {
        const metadata = await handle.stat({ bigint: true });
        const after = before ? await lstat(path, { bigint: true }) : undefined;
        if (
          !metadata.isFile() ||
          metadata.size < 111n ||
          metadata.size > 320n ||
          (before &&
            (before.ino === 0n ||
              before.ino !== metadata.ino ||
              before.dev !== metadata.dev)) ||
          (after &&
            (!after.isFile() ||
              after.ino !== metadata.ino ||
              after.dev !== metadata.dev))
        )
          throw new Error(`Invalid rule-job ${name} marker file`);
        const bytes = Buffer.alloc(Number(metadata.size) + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(
            bytes,
            length,
            bytes.length - length,
            length,
          );
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length !== Number(metadata.size))
          throw new Error(`Invalid rule-job ${name} marker length`);
        return bytes.subarray(0, length).toString("utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  async function requireNoAcknowledgement() {
    try {
      await lstat(join(directory, "ack"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new Error("Premature or unordered worker acknowledgement");
  }
  async function publish(
    name: "release" | "cancel",
    signal?: AbortSignal,
    invalidRelease = false,
  ) {
    if (!ready) throw new Error("Missing validated rule-job ready marker");
    const id = randomUUID();
    const temporary = join(
      `${directory}.pending`,
      `${name}.${ready.waitId}.tmp`,
    );
    await writeFile(
      temporary,
      ready.line + `${id} ${invalidRelease ? "invalid" : name}\n`,
      {
        flag: "wx",
        mode: 0o600,
      },
    );
    if (name === "release" && !invalidRelease) {
      if (cancelled || stopped || releaseSent)
        throw new Error("Rule-job release no longer pending");
      remaining("publish_release");
      signal?.throwIfAborted();
    }
    await rename(temporary, join(directory, name));
    return id;
  }
  async function acknowledgement(until: number, evidence?: string) {
    while (performance.now() < until) {
      const ack = await marker("ack");
      if (ack !== undefined) {
        if (!ready || !ack.startsWith(ready.line))
          throw new Error("Unrelated worker acknowledgement");
        const suffix = ack.slice(ready.line.length);
        const match = ackPattern.exec(suffix);
        if (!match || match[0] !== suffix || !match[1])
          throw new Error("Malformed worker acknowledgement");
        if (match[3] !== evidence)
          throw new Error("Unrelated worker acknowledgement evidence");
        const pauseMs = Number(match[2]);
        if (
          match[1] === "timeout" &&
          (pauseMs < ready.budget || performance.now() + 1 < deadline)
        )
          throw new Error("Premature worker timeout");
        phase("ack", { reason: match[1], pauseMs });
        return match[1];
      }
      await delay(25);
    }
    throw new Error("Missing worker acknowledgement");
  }
  return {
    remaining,
    phase,
    directory,
    async stopAndObserve() {
      const observeSignal = !released && !rejected;
      const result = await stop(undefined, observeSignal);
      stopped = true;
      const evidence = observeSignal ? result?.signalId : observedEvidence;
      if (observeSignal && (!evidence || !uuidPattern.test(evidence)))
        throw new Error("Missing rule-job termination signal evidence");
      return acknowledgement(performance.now() + 1000, evidence);
    },
    async rejection(invalidRelease = false) {
      const evidence = invalidRelease
        ? await publish("release", undefined, true)
        : undefined;
      const reason = await acknowledgement(deadline + 1500, evidence);
      observedEvidence = evidence;
      rejected = true;
      return reason;
    },
    get workDeadline() {
      return deadline - reserve;
    },
    async waitReady(
      jobId: string,
      budget?: { deadline: number; signal: AbortSignal },
    ) {
      const readyLimit = Math.min(
        performance.now() + 100_000,
        budget?.deadline ?? Infinity,
      );
      while (performance.now() < readyLimit) {
        budget?.signal.throwIfAborted();
        const line = await marker("ready");
        if (line !== undefined) {
          const match = readyPattern.exec(line);
          const waitId = match?.[3];
          if (
            !match ||
            match[0] !== line ||
            match[1] !== runId ||
            match[2] !== jobId ||
            !waitId ||
            waitId[14] !== "4" ||
            !/[89ab]/.test(waitId[19] ?? "")
          )
            throw new Error(
              "Rule-job ready marker belongs to a different run, job or wait",
            );
          const pid = Number(match[4]),
            published = Number(match[5]),
            budget = Number(match[6]);
          const observed = performance.now();
          const poolSize = Number(match[8]);
          const poolIdle = Number(match[9]);
          expect(poolSize).toBeGreaterThan(0);
          expect(poolIdle).toBeLessThanOrEqual(poolSize);
          const age = Date.now() - published;
          if (pid > 2147483647 || budget > 10000 || age < 0)
            throw new Error("Invalid worker clock or PID");
          deadline = observed + budget - age;
          ready = { line, waitId, budget };
          phase("ready", {
            jobId,
            pid,
            published,
            age,
            budget,
            prepareMs: Number(match[7]),
            poolSize,
            poolIdle,
          });
          remaining("validate_ready");
          await requireNoAcknowledgement();
          expect(await marker("release")).toBeUndefined();
          expect(await marker("cancel")).toBeUndefined();
          return pid;
        }
        const early = await marker("ack");
        if (early?.startsWith(runId + " " + jobId + " ")) {
          const reason = /\n([a-z_]+) \d+\n$/.exec(early)?.[1];
          throw new Error(
            "Worker rejected barrier before ready: " +
              (reason ?? "invalid_ack"),
          );
        }
        await delay(25);
      }
      throw new Error(`Timed out waiting for rule-job ready (${jobId})`);
    },
    async release(signal?: AbortSignal) {
      signal?.throwIfAborted();
      expect(await marker("ready")).toBe(ready?.line);
      expect(await marker("release")).toBeUndefined();
      expect(await marker("cancel")).toBeUndefined();
      const evidence = await publish("release", signal);
      releaseSent = true;
      const outcome = await acknowledgement(deadline, evidence);
      if (
        cancelled ||
        stopped ||
        outcome !== "released" ||
        performance.now() >= deadline
      )
        throw new Error("Worker release failed or late: " + outcome);
      observedEvidence = evidence;
      released = true;
    },
    async verifyReleased() {
      expect(released).toBe(true);
      expect(await marker("ready")).toBe(ready?.line);
      expect(await marker("release")).toBe(
        `${ready?.line}${observedEvidence} release\n`,
      );
      expect(await marker("cancel")).toBeUndefined();
    },
    async cancel(deadlineLimit?: number) {
      if (released || stopped) return;
      const sendCancel = ready && !cancelled && !releaseSent;
      cancelled = true;
      const errors = [];
      try {
        if (sendCancel) {
          phase("cancel");
          const evidence = await publish("cancel");
          const outcome = await acknowledgement(
            Math.min(
              deadline + 250,
              performance.now() + reserve,
              deadlineLimit ?? Infinity,
            ),
            evidence,
          );
          if (outcome !== "cancelled")
            throw new Error("Worker cancellation outcome: " + outcome);
        }
      } catch (error) {
        errors.push(error);
      }
      try {
        // Graceful stop waits for shutdown and the worker's guarded failure.
        // The controller forces termination if graceful shutdown fails.
        await stop(deadlineLimit);
        stopped = true;
      } catch (error) {
        errors.push(error);
      }
      if (errors.length)
        throw new AggregateError(errors, "Rule-job cancellation failed");
    },
    get diagnosticsSafe() {
      return released || stopped;
    },
  };
}

type ReadSql = (statement: string, deadline?: number) => Promise<string>;

export function remaining(deadline: number) {
  const ms = Math.floor(deadline - performance.now());
  if (ms <= 0) throw new Error("Observation window elapsed");
  return ms;
}

export function observationFailure(
  deadline: number,
  status: unknown,
  error: unknown,
): never {
  console.log(
    JSON.stringify({
      kind: "job_observation_failed",
      windowElapsed: performance.now() >= deadline,
      lastObservedStatus:
        typeof status === "string" &&
        /^(queued|running|failed|succeeded)$/.test(status)
          ? status
          : null,
    }),
  );
  throw error;
}

export async function expectCommittedJob(
  read: ReadSql,
  id: string,
  deadline: number,
) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid job ID");
  let status: string | undefined;
  await expect
    .poll(
      async () => {
        status = await read(
          `SELECT status FROM holotes.background_jobs WHERE id='${id}'`,
          deadline,
        );
        return status;
      },
      { timeout: remaining(deadline) },
    )
    .toBe("succeeded")
    .catch((error) => observationFailure(deadline, status, error));
}

// Only per-table digests leave the disposable database. Each row, including
// duplicate rows, contributes a fixed-width digest in deterministic order.
export async function recordScope(read: ReadSql, phase: string) {
  const sources = [
    "e2e_file_fingerprints",
    "classification_rule_applications",
    "classification_rules",
    "categories",
    "bank_transactions",
    "import_batches",
    "import_batch_operations",
    "classifications",
    "bank_import_revision",
    "classification_job_candidates",
    "command_receipts",
    "audit_events",
  ];
  const historyFilter: Record<string, string> = {
    command_receipts: "WHERE operation <> 'clear_bank'",
    audit_events: "WHERE action='bank_import_confirmed'",
  };
  const fields = sources.map(
    (table) => `'${table}',(SELECT json_build_object('rows',count(*)::text,
    'digest',encode(sha256(convert_to(coalesce(string_agg(h,'' ORDER BY h COLLATE "C"),''),'UTF8')),'hex'))
    FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') h FROM holotes.${table} t ${historyFilter[table] ?? ""}) d)`,
  );
  const started = performance.now();
  const scope = await read(
    `SELECT json_build_object(${fields.join(",")},
    'money',(SELECT json_agg(x ORDER BY currency_code) FROM
      (SELECT currency_code,sum(signed_amount_minor)::text AS minor,count(*)::text AS rows
       FROM holotes.bank_transactions GROUP BY currency_code) x),
    'rules_audit',(SELECT count(*) FROM holotes.audit_events WHERE action='rules_applied'))`,
  );
  console.log(
    JSON.stringify({
      kind: "scope_observation",
      phase,
      observerMs: performance.now() - started,
      scope: JSON.parse(scope),
    }),
  );
  return JSON.parse(scope) as Record<
    string,
    { rows: string; digest: string }
  > & {
    money: unknown;
    rules_audit: number;
  };
}
