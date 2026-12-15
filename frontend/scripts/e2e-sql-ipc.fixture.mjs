// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { createServer, isIP } from "node:net";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stage } from "./e2e-process.mjs";
import { declarations } from "./e2e-test-declarations.mjs";

export const execId = "e".repeat(64);
export const origin = "https://example.test";
export const upgrade =
  "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/vnd.docker.multiplexed-stream\r\n\r\n";
export function frame(stream, value, length) {
  const bytes = Buffer.from(value),
    header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(length ?? bytes.length, 4);
  return Buffer.concat([header, bytes]);
}

export function fixtureOwner() {
  const handle = {
    runId: "test-run",
    engineId: "engine",
    generation: randomUUID(),
    epoch: 1,
    database: "holotes_e2e_000000000001",
    server: "a".repeat(64),
    db: "b".repeat(64),
    web: "c".repeat(64),
    image: "sha256:" + "d".repeat(64),
    role: "holotes_e2e_observer",
  };
  return {
    handle,
    generation: handle.generation,
    epoch: 1,
    database: handle.database,
    marker: handle.runId + "/" + handle.generation + "/1",
    ready: true,
    sql: new Set(),
    execs: new Map(),
  };
}

// Never bind or dial the Docker pipe. Substitute the randomly named IPC
// listener only after the actual endpoint validator and request builder.
export async function ipcEngine(t) {
  const name = "holotes-" + randomUUID() + ".sock";
  const path =
    process.platform === "win32"
      ? "\\\\.\\pipe\\" + name
      : join(tmpdir(), name);
  const sockets = new Set(),
    clients = new Set(),
    calls = [],
    paths = [];
  const { handle: h } = fixtureOwner();
  const prefix = "com.docker.compose.";
  const state = {
    calls,
    paths,
    clients,
    sockets,
    diagnostic: {},
    version: { MinAPIVersion: "1.9", ApiVersion: "1.100" },
    info: { ID: "engine" },
    list: [{ Id: h.server, State: "running" }],
    server: {
      Id: h.server,
      Image: h.image,
      Config: {
        Labels: {
          [prefix + "project"]: h.runId,
          [prefix + "service"]: "server",
          [prefix + "config-hash"]: "hash",
        },
        Env: [
          "HOLOTES_DB_NAME=" + h.database,
          "HOLOTES_DB_HOST=db",
          "HOLOTES_WEB_ORIGIN=" + origin,
        ],
      },
      State: { Status: "running", Pid: 12 },
      NetworkSettings: {
        Networks: {
          [h.runId + "_database"]: { IPAddress: "172.20.0.2" },
          [h.runId + "_web"]: { NetworkID: "f".repeat(64) },
        },
      },
    },
    create: { Id: execId },
    inspect: { ID: execId, ContainerID: h.db, Running: false, ExitCode: 0 },
    start: Buffer.concat([Buffer.from(upgrade), frame(1, " ok\n")]),
  };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {}); // cancellation can reset the peer
    socket.once("close", () => sockets.delete(socket));
    let data = Buffer.alloc(0);
    socket.on("data", function receive(chunk) {
      data = Buffer.concat([data, chunk]);
      const split = data.indexOf("\r\n\r\n");
      if (split < 0) return;
      const headers = data.toString("ascii", 0, split);
      const size = Number(/content-length: (\d+)/i.exec(headers)?.[1] ?? 0);
      if (data.length < split + 4 + size) return;
      socket.off("data", receive);
      const [method, url] = headers.split(" ");
      const phase =
        url === "/version"
          ? "version"
          : url.endsWith("/info")
            ? "info"
            : url.includes("/containers/json?")
              ? "list"
              : url.endsWith("/exec")
                ? "create"
                : url.endsWith("/start")
                  ? "start"
                  : url.includes("/exec/")
                    ? "inspect"
                    : "server";
      const call = {
        phase,
        method,
        url,
        headers,
        body: size ? JSON.parse(data.toString("utf8", split + 4)) : undefined,
      };
      calls.push(call);
      if (state.intercept?.(call, socket)) return;
      if (phase === "start") return socket.end(state.start);
      const body = JSON.stringify(state[phase]);
      socket.end(
        "HTTP/1.1 " +
          (phase === "create" ? 201 : 200) +
          " OK\r\nConnection: close\r\nContent-Length: " +
          Buffer.byteLength(body) +
          "\r\n\r\n" +
          body,
      );
    });
  });
  server.listen(path);
  await once(server, "listening");
  t.after(async () => {
    const leaked = clients.size;
    for (const socket of [...clients, ...sockets]) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    assert.equal(leaked, 0, "client sockets at teardown");
  });
  const { prepareSqlEngine, socketFor } = await declarations(
    "./e2e-sql-engine.mjs",
    [
      "api",
      "compose",
      "limit",
      "socketFor",
      "fullId",
      "compareVersion",
      "multiplexed",
      "checkBudget",
      "exchange",
      "verifyServer",
      "prepareSqlEngine",
    ],
    {
      isIP,
      request(options) {
        paths.push(options.socketPath);
        const req = request({ ...options, socketPath: path });
        if (options.path.endsWith("/start"))
          req.once("upgrade", (_reply, _channel, head) =>
            state.onUpgrade?.(head),
          );
        req.once("socket", (socket) => {
          clients.add(socket);
          socket.once("close", () => clients.delete(socket));
        });
        return req;
      },
    },
    "({prepareSqlEngine,socketFor})",
  );
  state.socketFor = socketFor;
  state.engine = {
    id: "engine",
    endpoint:
      process.platform === "win32"
        ? "npipe:////./pipe/dockerDesktopLinuxEngine"
        : "unix:///var/run/docker.sock",
  };
  state.prepare = () =>
    prepareSqlEngine(state.engine, stage(55000), state.diagnostic);
  return state;
}
