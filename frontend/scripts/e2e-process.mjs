// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { appendFile, readFile, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const windows = process.platform === "win32";
const encode = (script) => Buffer.from(script, "utf16le").toString("base64");
let launcherSource;
let cache;
const reapMs = 1000;
const digestPattern = /^[A-Za-z0-9+/]{43}=$/;

// Only the runner supplies this pin to its Playwright workers. Never accept
// an executable path or an alternative workspace from the environment.
export function launcherEnvironment() {
  return cache
    ? { HOLOTES_E2E_JOB_PIN: basename(cache.directory) + ":" + cache.digest }
    : {};
}

function workerLauncher(env) {
  const project = env.HOLOTES_E2E_PROJECT;
  const [name, digest, extra] = (env.HOLOTES_E2E_JOB_PIN ?? "").split(":");
  if (
    !/^holotes-e2e-[a-f0-9]{12}$/.test(project ?? "") ||
    !/^permissions-[a-zA-Z0-9]{6}$/.test(name) ||
    !digestPattern.test(digest ?? "") ||
    extra !== undefined
  )
    throw new Error("Missing or invalid worker launcher pin");
  const directory = join(
    fileURLToPath(new URL("../../backend/.test-data/", import.meta.url)),
    project,
    name,
  );
  return { directory, path: join(directory, "job.dll"), digest };
}

export async function prepareLauncher(directory, acl, env, budget, onResult) {
  const path = join(directory, "job.dll");
  const result = await execute(
    null,
    [],
    { env, onResult, prepare: path, acl },
    budget,
    "workspace ACL and Windows launcher",
  );
  if (result.outcome !== "passed") throw processError(result);
  const [proof, digest, extra] = result.stdout.trim().split(/\r?\n/);
  if (extra !== undefined || !digestPattern.test(digest ?? ""))
    throw new Error("Missing launcher digest");
  cache = { directory, path, digest };
  return proof;
}

function remaining(deadline, now) {
  if (Number.isFinite(deadline)) return Math.max(0, Math.floor(deadline - now));
}

export function stage(ms, parent) {
  const capDeadline = performance.now() + ms;
  const deadline = Math.min(capDeadline, parent?.deadline ?? Infinity);
  const remaining = Math.floor(deadline - performance.now());
  const timeout =
    remaining > 0
      ? AbortSignal.timeout(remaining)
      : AbortSignal.abort(new DOMException("Deadline elapsed", "TimeoutError"));
  return {
    deadline,
    capDeadline,
    parentDeadline: parent?.deadline,
    trace: parent?.trace,
    signal: parent ? AbortSignal.any([parent.signal, timeout]) : timeout,
  };
}

export function interrupted() {
  const controller = new AbortController();
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ...(windows ? [["SIGBREAK", 131]] : []),
  ]) {
    process.on(signal, () =>
      controller.abort(Object.assign(new Error(signal), { exitCode: code })),
    );
  }
  return { deadline: Infinity, signal: controller.signal };
}

export function processError(result) {
  return new Error(
    `${result.phase}: ${result.outcome}${result.code === null ? "" : ` (exit ${result.code})`}${result.signal ? ` (${result.signal})` : ""}`,
    { cause: result.event },
  );
}

export async function execute(
  executable,
  args,
  options,
  budget,
  phase,
  spawnProcess = spawn,
) {
  budget.signal.throwIfAborted();
  const {
    env = process.env,
    input,
    onOutput,
    onResult,
    limit = 1024 * 1024,
    joinedGroup = false,
    prepare,
    acl,
    ...spawnOptions
  } = options;
  const started = performance.now();
  const job = windows && joinedGroup ? workerLauncher(env) : cache;
  const timing = job && join(job.directory, randomUUID());
  const times = {
    correlation: budget.trace?.correlation,
    epoch: budget.trace?.epoch,
    queueMs: budget.trace?.queueMs,
    startedMs: Math.round(started),
    parentStartMs: remaining(budget.parentDeadline, started),
    capStartMs: remaining(budget.capDeadline, started),
    budgetStartMs: remaining(budget.deadline, started),
  };
  if (windows)
    launcherSource ??= readFileSync(
      new URL("./e2e-process-win.ps1", import.meta.url),
      "utf8",
    );
  const command = windows
    ? [
        join(
          env.SYSTEMROOT ??
            env.SystemRoot ??
            process.env.SystemRoot ??
            "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          encode(prepare ? acl + "\n" + launcherSource : launcherSource),
        ],
        {
          ...env,
          HOLOTES_PROCESS_REQUEST: JSON.stringify({
            executable,
            args,
            parent: process.pid,
            prepare,
            cache: job,
            timing,
          }),
        },
      ]
    : [executable, args, env];
  if (windows && joinedGroup) delete command[2].HOLOTES_E2E_JOB_PIN;
  if (performance.now() >= budget.deadline)
    throw new DOMException("Deadline elapsed before spawn", "TimeoutError");
  const child = spawnProcess(command[0], command[1], {
    ...spawnOptions,
    env: command[2],
    windowsHide: true,
    detached: !windows && !joinedGroup,
    stdio: [
      input !== undefined || onOutput ? "pipe" : "ignore",
      "pipe",
      "pipe",
    ],
  });
  return new Promise((resolve) => {
    const stream = {
      stdout: { chunks: [], size: 0 },
      stderr: { chunks: [], size: 0 },
    };
    let event;
    let cause;
    let terminationError;
    let timer;
    let finished = false;
    const ended = { code: null, signal: null };
    function kill() {
      try {
        if (child.pid && !windows && !joinedGroup)
          process.kill(-child.pid, "SIGKILL");
        else if (
          child.pid &&
          child.exitCode === null &&
          child.signalCode === null
        )
          child.kill("SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH")
          terminationError = error.code ?? "kill-failed";
      }
    }
    function finish(closed) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      budget.signal.removeEventListener("abort", abort);
      // Reap descendants which have closed or redirected all inherited pipes.
      if (!windows && !joinedGroup) kill();
      const now = performance.now();
      const result = {
        ...times,
        parentRemainingMs: remaining(budget.parentDeadline, now),
        capRemainingMs: remaining(budget.capDeadline, now),
        remainingMs: remaining(budget.deadline, now),
        interruption:
          cause === "timeout" || cause === "cancelled" ? cause : undefined,
        phase,
        ...ended,
        closed,
        event,
        terminationError,
        durationMs: Math.round(now - started),
        outcome:
          terminationError || !closed
            ? "termination-unconfirmed"
            : (cause ??
              (event
                ? "process-error"
                : ended.signal
                  ? "signaled"
                  : ended.code === 0
                    ? "passed"
                    : "failed")),
        stdout: Buffer.concat(stream.stdout.chunks).toString("utf8"),
        stderr: Buffer.concat(stream.stderr.chunks).toString("utf8"),
      };
      if (result.outcome !== "passed")
        result.firstFailure =
          times.firstFailure ?? event ?? cause ?? result.outcome;
      resolve(result);
    }
    function stop(reason) {
      if (cause || finished) return;
      cause = reason;
      times.firstFailure ??= event ?? reason;
      kill();
      timer = setTimeout(() => {
        child.stdin?.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(false);
      }, reapMs);
    }
    function abort() {
      stop(
        budget.signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled",
      );
    }
    child.once("error", (error) => {
      event = error.code ?? "spawn";
      times.firstFailure ??= event;
    });
    child.once("spawn", () => {
      times[windows ? "launcherSpawnMs" : "childSpawnMs"] = Math.round(
        performance.now() - started,
      );
    });
    child.once("exit", (code, signal) => {
      times.exitOffsetMs = Math.round(performance.now() - started);
      if (!windows && times.childSpawnMs !== undefined)
        times.childRunMs = times.exitOffsetMs - times.childSpawnMs;
      if (signal || code !== 0)
        times.firstFailure ??= signal ? "signaled" : "failed";
      Object.assign(ended, { code, signal });
    });
    child.once("close", () => finish(true));
    for (const [name, buffer] of Object.entries(stream)) {
      child[name].on("error", (error) => {
        event = error.code ?? name;
        stop("process-error");
      });
      child[name].on("data", (chunk) => {
        if (cause) return;
        if (buffer.size + chunk.length > limit) {
          stop("output-limit");
          return;
        }
        buffer.size += chunk.length;
        buffer.chunks.push(chunk);
        try {
          onOutput?.(name, chunk, child.stdin);
        } catch {
          stop("output-handler-error");
        }
      });
    }
    child.stdin?.on("error", (error) => {
      if (error.code !== "EPIPE") {
        event = error.code ?? "stdin";
        stop("process-error");
      }
    });
    if (input !== undefined) child.stdin.end(input);
    budget.signal.addEventListener("abort", abort, { once: true });
    if (budget.signal.aborted) abort();
  }).then(async (result) => {
    if (timing) {
      try {
        const row = (await readFile(timing, "utf8")).trim();
        if (!/^\d+ \d+(?:\r?\n\d+)?$/.test(row)) throw new Error();
        const [before, start, end] = row.split(/\s+/).map(Number);
        result.launcherSetupMs = before;
        result.childSpawnMs = start - before;
        if (end !== undefined) result.childRunMs = end - start;
        else result.timingIncomplete = true;
        await unlink(timing);
      } catch {
        result.timingIncomplete = true;
      }
    }
    if (result.exitOffsetMs !== undefined)
      result.drainMs = result.durationMs - result.exitOffsetMs;
    if (result.outcome !== "passed" && budget.trace)
      budget.trace.firstFailure ??= {
        phase,
        reason: result.firstFailure,
        elapsedMs: result.durationMs,
      };
    await onResult?.(result);
    return result;
  });
}

export async function capture(
  executable,
  args,
  options,
  phase,
  parent,
  ms = 15_000,
) {
  const result = await execute(
    executable,
    args,
    options,
    stage(ms, parent),
    phase,
  );
  if (result.outcome !== "passed") throw processError(result);
  return result.stdout.trim();
}

export async function recordProcess(
  { stdout, stderr, ...result },
  { x1, id, outputDirectory, diagnostic, redact },
) {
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
