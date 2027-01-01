// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { request } from "node:http";
import { isIP } from "node:net";

const limit = 1024 * 1024;
const api = "/v1.47";
const compose = "com.docker.compose.";

export function socketFor(endpoint, platform = process.platform) {
  if (platform === "win32") {
    const pipe =
      /^npipe:\/\/\/\/\.\/pipe\/(dockerDesktopLinuxEngine|docker_engine)$/.exec(
        endpoint,
      );
    if (pipe) return "\\\\.\\pipe\\" + pipe[1];
  } else if (platform === "linux") {
    const path = /^unix:\/\/(\/(?:[^/\s\0]+\/)*[^/\s\0]+\.sock)$/.exec(
      endpoint,
    )?.[1];
    if (
      path &&
      Buffer.byteLength(path) < 108 &&
      !path.split("/").some((part) => part === "." || part === "..")
    )
      return path;
  }
  throw new Error("Unsupported local SQL Engine endpoint");
}

function fullId(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new Error("Invalid SQL Engine object identity");
  return value;
}

function compareVersion(value) {
  if (typeof value !== "string" || !/^\d+\.\d+$/.test(value))
    throw new Error("Missing SQL Engine version");
  const [major, minor] = value.split(".").map(Number);
  if (![major, minor].every(Number.isSafeInteger))
    throw new Error("Invalid SQL Engine version");
  return major - 1 || minor - 47;
}

// Keep stderr separate and discard its contents. Bound cumulative lengths
// before accepting any payload, even when the header spans several reads.
export function multiplexed() {
  const header = Buffer.alloc(8);
  const sizes = [0, 0, 0];
  let used = 0,
    stream,
    left = 0,
    stdout;
  return {
    push(chunk) {
      for (let offset = 0; offset < chunk.length;) {
        if (!left) {
          const n = chunk.copy(header, used, offset, offset + 8 - used);
          used += n;
          offset += n;
          if (used < 8) return;
          used = 0;
          stream = header[0];
          left = header.readUInt32BE(4);
          if (
            (stream !== 1 && stream !== 2) ||
            header[1] ||
            header[2] ||
            header[3] ||
            left > limit - sizes[stream]
          )
            throw new Error("Invalid SQL stream frame");
          continue;
        }
        const n = Math.min(left, chunk.length - offset);
        if (stream === 1) {
          stdout ??= Buffer.alloc(limit);
          chunk.copy(stdout, sizes[1], offset, offset + n);
        }
        sizes[stream] += n;
        offset += n;
        left -= n;
      }
    },
    finish() {
      if (used || left) throw new Error("Incomplete SQL stream");
      return stdout?.subarray(0, sizes[1]) ?? Buffer.alloc(0);
    },
  };
}

function checkBudget({ signal, deadline }) {
  if (signal.aborted || !(performance.now() < deadline))
    throw new Error("SQL Engine operation interrupted");
}

// A ClientRequest closes at upgrade. Only the IPC socket's close event
// accounts for the entire transfer, including cancellation after hijack.
function exchange(socketPath, budget, path, body, beforeStart, request) {
  const payload = body && Buffer.from(JSON.stringify(body));
  const frames = beforeStart && multiplexed();
  const headers = payload
    ? { "Content-Type": "application/json", "Content-Length": payload.length }
    : {};
  if (frames) Object.assign(headers, { Connection: "Upgrade", Upgrade: "tcp" });
  checkBudget(budget);
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath,
      path,
      method: payload ? "POST" : "GET",
      headers,
      agent: false,
    });
    let socket,
      response,
      failed = false,
      complete = false,
      value;
    const timer = setTimeout(
      fail,
      Math.ceil(budget.deadline - performance.now()),
    );
    function fail() {
      failed = true;
      req.destroy();
      socket?.destroy();
    }
    function closed(hadError) {
      clearTimeout(timer);
      budget.signal.removeEventListener("abort", fail);
      req.off("upgrade", upgrade);
      req.off("response", receive);
      response?.off("data", jsonData);
      response?.off("end", jsonEnd);
      socket?.off("data", data);
      socket?.off("end", eof);
      socket?.off("error", fail);
      if (
        hadError ||
        failed ||
        !complete ||
        budget.signal.aborted ||
        performance.now() >= budget.deadline
      )
        reject(new Error("SQL Engine transfer failed"));
      else resolve(value);
    }
    function data(chunk) {
      try {
        frames.push(chunk);
      } catch {
        fail();
      }
    }
    function eof() {
      try {
        value = frames.finish();
        complete = true;
        socket.destroy();
      } catch {
        fail();
      }
    }
    budget.signal.addEventListener("abort", fail, { once: true });
    req.once("socket", (channel) => {
      socket = channel;
      socket.on("error", fail);
      socket.once("close", closed);
      if (failed) socket.destroy();
    });
    req.once("close", () => {
      if (!socket) closed(true);
    });
    req.on("error", fail);
    req.once("upgrade", upgrade);
    req.once("response", receive);
    function upgrade(reply, channel, head) {
      const h = reply.headers;
      if (
        failed ||
        !frames ||
        channel !== socket ||
        reply.statusCode !== 101 ||
        h.connection?.toLowerCase() !== "upgrade" ||
        h.upgrade?.toLowerCase() !== "tcp" ||
        h["content-type"] !== "application/vnd.docker.multiplexed-stream"
      )
        return fail();
      socket.once("end", eof);
      data(head);
      if (!failed) socket.on("data", data);
    }
    const chunks = [];
    let size = 0;
    function receive(reply) {
      response = reply;
      response.on("error", fail);
      if (frames || response.statusCode !== (payload ? 201 : 200))
        return fail();
      response.on("data", jsonData);
      response.once("end", jsonEnd);
    }
    function jsonData(chunk) {
      size += chunk.length;
      if (size > limit) return fail();
      chunks.push(chunk);
    }
    function jsonEnd() {
      if (failed || !response.complete) return fail();
      try {
        value = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
        complete = true;
        socket.destroy();
      } catch {
        fail();
      }
    }
    try {
      checkBudget(budget);
      beforeStart?.();
      req.end(payload);
    } catch {
      fail();
    }
  });
}

function verifyServer(server, handle, origin, stopped) {
  const labels = server.Config?.Labels;
  if (
    server?.Id !== handle.server ||
    server.Image !== handle.image ||
    labels?.[compose + "project"] !== handle.runId ||
    labels[compose + "service"] !== "server" ||
    typeof labels[compose + "config-hash"] !== "string" ||
    !labels[compose + "config-hash"].trim()
  )
    throw new Error("Unexpected scenario server ownership");
  if (stopped) {
    if (server.State?.Status !== "exited" || server.State.Pid !== 0)
      throw new Error("Scenario backend stop is unconfirmed");
    return;
  }
  const networks = server.NetworkSettings?.Networks;
  const env = server.Config.Env;
  const bound = (name, value) => {
    const matches = env.filter(
      (item) => typeof item === "string" && item.startsWith(name + "="),
    );
    return matches.length === 1 && matches[0] === name + "=" + value;
  };
  if (
    server.State?.Status !== "running" ||
    !isIP(networks?.[handle.runId + "_database"]?.IPAddress) ||
    !Array.isArray(env) ||
    !bound("HOLOTES_DB_NAME", handle.database) ||
    !bound("HOLOTES_DB_HOST", "db") ||
    !bound("HOLOTES_WEB_ORIGIN", origin)
  )
    throw new Error("Unexpected scenario backend binding");
  fullId(networks[handle.runId + "_web"]?.NetworkID);
}

export async function prepareSqlEngine(
  engine,
  parent,
  diagnostic,
  connect = request,
) {
  const socketPath = socketFor(engine.endpoint);
  function session(owner, budget) {
    async function call(phase, path, body, beforeStart) {
      const start = performance.now();
      const deadline = beforeStart
        ? budget.deadline
        : Math.min(start + 4000, budget.deadline);
      let state = "failed";
      try {
        const result = await exchange(
          socketPath,
          { signal: budget.signal, deadline },
          path,
          body,
          beforeStart,
          connect,
        );
        checkBudget({ signal: budget.signal, deadline });
        state = "passed";
        return result;
      } catch {
        if (budget.signal.aborted) state = "cancelled";
        else if (performance.now() >= deadline) state = "timeout";
        throw new Error("SQL Engine " + phase + " " + state);
      } finally {
        const now = performance.now();
        (diagnostic.sqlEngine ??= []).push({
          correlation: budget.trace?.correlation,
          epoch: owner?.epoch,
          phase,
          state,
          durationMs: Math.round(now - start),
          remainingMs: Math.max(0, Math.floor(budget.deadline - now)),
        });
      }
    }
    async function identity() {
      if ((await call("info", api + "/info"))?.ID !== engine.id)
        throw new Error("SQL Engine identity changed");
    }
    async function inspect(exec) {
      const status = await call(
        "inspect",
        api + "/exec/" + fullId(exec) + "/json",
      );
      if (status?.ID !== exec || status.ContainerID !== owner.handle.db)
        throw new Error("Unexpected scenario exec identity");
      const record = owner.execs.get(exec);
      if (status.Running === true) record.started = true;
      // Upgrade precedes process launch. Without a completed stream or
      // observed running process even an idle exec could still start later.
      if (
        !record.started ||
        status.Running !== false ||
        !Number.isInteger(status.ExitCode)
      )
        throw new Error("Scenario SQL completion unconfirmed");
      owner.execs.delete(exec);
      return status.ExitCode;
    }
    return { call, identity, inspect };
  }
  const version = await session(null, parent).call("version", "/version");
  if (
    compareVersion(version?.MinAPIVersion) > 0 ||
    compareVersion(version?.ApiVersion) < 0
  )
    throw new Error("Unsupported SQL Engine API version");
  return {
    async execute(owner, budget, origin, command) {
      const { handle } = owner;
      const db = fullId(handle.db);
      const { call, identity, inspect } = session(owner, budget);
      await identity();
      const filters = {
        label: [
          compose + "project=" + handle.runId,
          compose + "service=server",
          compose + "config-hash",
        ],
      };
      const list = await call(
        "list",
        api +
          "/containers/json?all=1&filters=" +
          encodeURIComponent(JSON.stringify(filters)),
      );
      if (
        !Array.isArray(list) ||
        list.length !== 1 ||
        fullId(list[0]?.Id) !== handle.server
      )
        throw new Error("Expected one bound scenario server");
      const server = await call(
        "server",
        api + "/containers/" + handle.server + "/json",
      );
      (diagnostic.observedImages ??= []).push({
        service: "server",
        container: handle.server,
        expected: handle.image,
        actual: /^sha256:[a-f0-9]{64}$/.test(server?.Image)
          ? server.Image
          : null,
      });
      verifyServer(server, handle, origin, owner.stopped);
      await identity();
      checkBudget(budget);
      const { argv, pgOptions } = command();
      const created = await call(
        "create",
        api + "/containers/" + db + "/exec",
        {
          AttachStdout: true,
          AttachStderr: true,
          AttachStdin: false,
          Tty: false,
          Privileged: false,
          Cmd: argv,
          Env: [pgOptions],
        },
      );
      const exec = fullId(created?.Id);
      const record = { started: false };
      try {
        const stdout = await call(
          "start",
          api + "/exec/" + exec + "/start",
          { Detach: false, Tty: false },
          () => {
            if (owner.sqlUnconfirmed || owner.execs.has(exec))
              throw new Error("Scenario exec unavailable");
            owner.execs.set(exec, record);
          },
        );
        record.started = true;
        if ((await inspect(exec)) !== 0) throw new Error("Scenario SQL failed");
        const result = stdout.toString("utf8").trim();
        checkBudget(budget);
        return result;
      } catch (error) {
        if (owner.execs.get(exec) === record) owner.sqlUnconfirmed ??= error;
        throw error;
      }
    },
    async reconcile(owner, budget) {
      const { identity, inspect } = session(owner, budget);
      await Promise.allSettled(
        [...owner.execs.keys()].map(async (exec) => {
          await identity();
          await inspect(exec);
        }),
      );
    },
  };
}
