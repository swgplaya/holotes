// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { timers, classify, scenarios } from "./e2e-budgets.mjs";
import { selectScenarios } from "./e2e-plan.mjs";
import { stage } from "./e2e-process.mjs";

const limit = 14_400_000;
const reserve = 180_000;
const work = limit - reserve;
const ownerKey = "org.holotes.baseline.owner";
const services = ["db", "migrate", "web", "server"];
const overrides = ["bank", "ruleConfig", "phase", "functionalCase"];
const expanded = (name) => timers[name].originalMs * 100;
const fingerprint = createHash("sha256")
  .update(
    [
      "v1",
      100,
      expanded("bank"),
      expanded("ruleConfig"),
      expanded("statement"),
      timers.acquire.originalMs,
      timers.statement.originalMs,
      timers.http.originalMs,
    ].join(":"),
  )
  .digest("hex");
export const profile = {
  diagnostic: true,
  acceptance: false,
  multiplier: 100,
  fingerprint,
  scope: "baseline-only and prerequisites",
  watchdog: { limitMs: limit, reserveMs: reserve, workMs: work },
  timers: {
    ...timers,
    ...Object.fromEntries(
      overrides.map((key) => [
        key,
        { ...timers[key], effectiveMs: expanded(key) },
      ]),
    ),
    bulkStatement: {
      ...timers.statement,
      scope: "validated import facts, conflicts and links",
      effectiveMs: expanded("statement"),
      parent: "bank",
    },
  },
};

export function incomplete() {
  return {
    ...profile,
    sourceSetId: null,
    images: { runtime: null, web: null },
    groups: [],
    unfinished: [],
    overruns: [],
    correctness: "INCONCLUSIVE",
    performance: "INCOMPLETE",
    infrastructure: "FAIL",
    completeness: "INCOMPLETE",
    collector: "NOT RUN",
    cleanup: "NOT RUN",
  };
}

export function selectionFor(plan, inventory) {
  const classification = classify(inventory);
  const baseline = classification.baseline.filter(
    (id) => scenarios[id].kind !== "mixed",
  );
  const selection = selectScenarios(
    plan,
    inventory.filter(({ id }) => baseline.includes(id)),
  );
  if (
    !selection.requested.length ||
    selection.requested.some((id) => scenarios[id].kind !== "baseline") ||
    selection.prerequisites.some((id) => scenarios[id].kind !== "prerequisite")
  )
    throw new Error("Extended run requires baseline-only workload");
  return { classification: { ...classification, baseline }, selection };
}

// Supervise a single workload including its prerequisites. No heartbeat can
// move either deadline. Keep the supervisor alive even if the runner stalls.
export async function supervise(directory, id) {
  const start = process.hrtime.bigint();
  const child = fork(
    new URL("./e2e.mjs", import.meta.url),
    process.argv.slice(2),
    {
      execArgv: [],
      windowsHide: true,
    },
  );
  let expired = false;
  let checkpoint = {};
  const active = new Map();
  const unfinished = () =>
    [...active.values()].map(({ start, ...entry }) => ({
      ...entry,
      observationLowerBoundMs: Math.max(0, Math.floor(elapsed() - start)),
    }));
  const cancel = () => {
    expired = true;
    if (child.connected) child.send("stop", () => {});
  };
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, cancel);
  child.on("message", (state) => {
    if (state.lastOperation) {
      const { sequence, phase, generation } = state.lastOperation;
      if (state.lastOperation.state === "running")
        active.set(sequence, { sequence, phase, generation, start: elapsed() });
      else active.delete(sequence);
    }
    checkpoint = { ...checkpoint, ...state };
  });
  const elapsed = () => Number(process.hrtime.bigint() - start) / 1e6;
  const soft = setTimeout(() => {
    cancel();
    void writeFile(
      join(directory, "watchdog.json"),
      JSON.stringify({
        runId: id,
        elapsedMs: elapsed(),
        ...checkpoint,
        unfinished: unfinished(),
      }) + "\n",
      { flag: "wx", mode: 0o600 },
    ).catch(() => {});
  }, work - elapsed());
  const hard = setTimeout(() => {
    expired = true;
    child.kill("SIGKILL");
  }, limit - elapsed());
  child.send({ id, start: String(start), fingerprint });
  const [code] = await once(child, "exit");
  clearTimeout(soft);
  clearTimeout(hard);
  if (expired || code !== 0) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(
      join(directory, "baseline.json"),
      JSON.stringify({
        ...incomplete(),
        ...checkpoint,
        unfinished: unfinished(),
        runId: id,
        expired,
        elapsedMs: elapsed(),
        cleanup: "UNCONFIRMED",
        collector: "FAIL",
        runnerExit: code,
      }) + "\n",
      { flag: "wx", mode: 0o600 },
    ).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  return expired ? 1 : (code ?? 1);
}

export async function receive(parent) {
  const cancel = new AbortController();
  process.once("disconnect", () => cancel.abort());
  const handshake = once(process, "message", {
    signal: AbortSignal.timeout(5000),
  });
  process.on("message", (msg) => {
    if (msg === "stop") cancel.abort();
  });
  const [message] = await handshake;
  const left =
    work -
    Math.ceil(Number(process.hrtime.bigint() - BigInt(message.start)) / 1e6);
  if (
    message.fingerprint !== fingerprint ||
    !/^holotes-e2e-[a-f0-9]{12}$/.test(message.id) ||
    !(left > 0 && left <= work)
  )
    throw new Error("Invalid supervisor");
  const main = stage(left, {
    ...parent,
    signal: AbortSignal.any([parent.signal, cancel.signal]),
  });
  return { id: message.id, main, stop: String(Date.now() + left) };
}

function requireMatch(ok) {
  if (!ok) throw new Error("Unconfirmed disposable baseline project");
}

// Keep secrets out of inspect output. Bind names to immutable IDs (and
// creation times for volumes, for which Engine exposes no separate ID).
export function guard(env, command, inventory, verifyEngine) {
  const project = env.HOLOTES_E2E_PROJECT;
  const owner = env.HOLOTES_BASELINE_OWNER;
  const known = new Map();
  const observed = [];
  const checkLabels = (labels) =>
    requireMatch(
      labels?.[ownerKey] === owner &&
        labels["com.docker.compose.project"] === project,
    );
  const pin = (name, value) => {
    requireMatch(value && (!known.has(name) || known.get(name) === value));
    known.set(name, value);
  };
  let lost = false;
  let removedContainers = false;
  let removedNetworks = false;
  async function inspect(budget, images, ready, replacing) {
    requireMatch(!lost);
    await verifyEngine(budget);
    const list = await inventory(budget);
    const ids = list.containers.resources;
    const networks = list.networks.resources;
    const volumes = list.volumes.resources;
    requireMatch(ids && networks && volumes);
    if (!images) {
      requireMatch(!ids.length && !networks.length && !volumes.length);
      // An unlabelled volume with a colliding name must never be attached.
      for (const list of [
        ["volume", "ls", "-q"],
        ["network", "ls", "--format", "{{.Name}}"],
        ["ps", "-a", "--format", "{{.Names}}"],
      ]) {
        const found = await command(
          budget,
          [...list, "--filter", "name=" + project],
          "check disposable names",
        );
        requireMatch(!found);
      }
      return;
    }
    const names = new Set();
    const inspectItems = async (type, items, format) => {
      if (!items.length) return [];
      const result = await command(
        budget,
        [type, "inspect", "--format", format, ...items],
        "verify baseline " + type,
      );
      const lines = result.split(/\r?\n/);
      requireMatch(lines.length === items.length);
      return lines.map((line) => JSON.parse(line));
    };
    const data = await inspectItems(
      "container",
      ids,
      '[{{json .Id}},{{json .Name}},{{json .Image}},{{json .Config.Labels}},{{json .Mounts}},{{json .HostConfig.PortBindings}},{{json .NetworkSettings.Networks}},{{json .State.Status}},[{{range .Config.Env}}{{if or (eq . "HOLOTES_BASELINE_PROFILE=' +
        fingerprint +
        '") (eq . "HOLOTES_BASELINE_STOP_MS=' +
        env.HOLOTES_BASELINE_STOP_MS +
        '")}}{{json .}},{{end}}{{end}}null]]',
    );
    const containers = {};
    for (const [
      id,
      name,
      image,
      labels,
      mounts,
      ports,
      nets,
      status,
      bindings,
    ] of data) {
      checkLabels(labels);
      const key = labels["com.docker.compose.service"];
      requireMatch(
        services.includes(key) &&
          ids.includes(id) &&
          name === "/" + project + "-" + key + "-1" &&
          image === images[key] &&
          !names.has(key) &&
          labels["com.docker.compose.config-hash"],
      );
      if (key === "server" && replacing === id) known.delete(key);
      pin(key, id);
      names.add(key);
      containers[key] = id;
      if (key === "server") requireMatch(bindings.length === 3);
      if (key === "db" || key === "web")
        requireMatch(mounts.filter((m) => m.Type === "volume").length === 1);
      if (ready)
        requireMatch(status === (key === "migrate" ? "exited" : "running"));
      for (const [port, values] of Object.entries(ports ?? {}))
        requireMatch(
          key === "web" &&
            port === "443/tcp" &&
            values.length === 1 &&
            values[0].HostIp === "127.0.0.1",
        );
      for (const network of Object.keys(nets ?? {}))
        requireMatch(
          network === project + "_database" || network === project + "_web",
        );
      for (const m of mounts ?? []) {
        requireMatch(
          (m.Type === "volume" &&
            volumes.includes(m.Name) &&
            ((key === "db" &&
              m.Name === project + "_pgdata" &&
              m.Destination === "/var/lib/postgresql") ||
              (key === "web" &&
                m.Name === project + "_web_tls" &&
                m.Destination === "/data"))) ||
            (key === "web" &&
              m.Type === "tmpfs" &&
              m.Destination === "/config") ||
            (key === "db" &&
              !m.RW &&
              m.Type === "bind" &&
              [
                "/docker-entrypoint-initdb.d/10-holotes.sh",
                "/opt/holotes/bootstrap.sql",
              ].includes(m.Destination)),
        );
      }
    }
    for (const n of await inspectItems("network", networks, "{{json .}}")) {
      checkLabels(n.Labels);
      requireMatch(
        networks.includes(n.Id) &&
          ["database", "web"].some((s) => n.Name === project + "_" + s) &&
          Object.keys(n.Containers ?? {}).every((id) => ids.includes(id)),
      );
      pin(n.Name, n.Id);
    }
    for (const v of await inspectItems("volume", volumes, "{{json .}}")) {
      checkLabels(v.Labels);
      requireMatch(
        volumes.includes(v.Name) &&
          ["pgdata", "web_tls"].some((s) => v.Name === project + "_" + s) &&
          v.Driver === "local" &&
          !Object.keys(v.Options ?? {}).length,
      );
      pin(v.Name, v.CreatedAt);
    }
    // Missing labels must not turn a previously observed resource into
    // apparent successful cleanup or authorize removal of its dependencies.
    for (const [name, value] of known) {
      if (services.includes(name))
        requireMatch(
          removedContainers ? !ids.includes(value) : ids.includes(value),
        );
      else if (name === project + "_database" || name === project + "_web")
        requireMatch(
          removedNetworks
            ? !networks.includes(value)
            : networks.includes(value),
        );
      else requireMatch(volumes.includes(name));
    }
    if (ready) {
      requireMatch(
        names.size === 4 &&
          volumes.length === 2 &&
          networks.length === 2 &&
          containers.server === ready.server &&
          containers.web === ready.web &&
          containers.db === ready.db,
      );
      observed.push(containers);
    }
    return { containers, networks, volumes };
  }
  async function verify(...args) {
    try {
      return await inspect(...args);
    } catch (error) {
      lost = true;
      throw error;
    }
  }
  async function remove(budget, images) {
    const { containers } = await verify(budget, images);
    const ids = Object.values(containers);
    if (ids.length) {
      await verifyEngine(budget);
      if (containers.server)
        await command(
          budget,
          ["stop", "--time", "25", containers.server],
          "stop baseline server",
        );
      const others = ids.filter((id) => id !== containers.server);
      if (others.length)
        await command(budget, ["stop", ...others], "stop baseline containers");
      await verify(budget, images);
      await command(budget, ["rm", ...ids], "remove baseline containers");
      removedContainers = true;
    }
    const { networks } = await verify(budget, images);
    if (networks.length) {
      await command(
        budget,
        ["network", "rm", ...networks],
        "remove baseline networks",
      );
      removedNetworks = true;
    }
    const { volumes } = await verify(budget, images);
    if (volumes.length)
      await command(
        budget,
        ["volume", "rm", ...volumes],
        "remove baseline volumes",
      );
    await verify(budget);
  }
  return { verify, remove, observed };
}

export function model(config, env) {
  const id = env.HOLOTES_E2E_PROJECT;
  requireMatch(config.name === id && Object.keys(config.services).length === 4);
  for (const name of services) {
    const service = config.services[name];
    requireMatch(
      service.labels[ownerKey] === env.HOLOTES_BASELINE_OWNER &&
        !service.network_mode &&
        !service.external_links &&
        !service.extra_hosts &&
        !service.privileged &&
        (name === "web" || !service.ports?.length),
    );
    const bindings = service.environment ?? {};
    if (name !== "server")
      requireMatch(
        !Object.keys(bindings).some((k) => k.startsWith("HOLOTES_BASELINE_")),
      );
    if (name === "db")
      requireMatch(
        bindings.POSTGRES_DB === "holotes_dev" &&
          bindings.POSTGRES_USER === "holotes_bootstrap" &&
          bindings.POSTGRES_PASSWORD === env.HOLOTES_DB_ADMIN_PASSWORD &&
          bindings.HOLOTES_DB_RUNTIME_PASSWORD ===
            env.HOLOTES_DB_RUNTIME_PASSWORD &&
          bindings.HOLOTES_DB_MIGRATOR_PASSWORD ===
            env.HOLOTES_DB_MIGRATOR_PASSWORD,
      );
    if (name === "server" || name === "migrate")
      requireMatch(bindings.HOLOTES_DB_HOST === "db");
    if (name === "server")
      requireMatch(
        bindings.HOLOTES_BASELINE_PROFILE === fingerprint &&
          bindings.HOLOTES_SESSION_ABSOLUTE_SECONDS === "43200" &&
          bindings.HOLOTES_SESSION_IDLE_SECONDS === "1800" &&
          bindings.HOLOTES_ARGON2_PARALLELISM === "2" &&
          bindings.HOLOTES_DB_RUNTIME_PASSWORD ===
            env.HOLOTES_DB_RUNTIME_PASSWORD &&
          bindings.HOLOTES_BASELINE_STOP_MS === env.HOLOTES_BASELINE_STOP_MS &&
          bindings.HOLOTES_WEB_ORIGIN === env.HOLOTES_E2E_URL,
      );
    for (const mount of service.volumes ?? []) {
      requireMatch(
        (mount.type === "volume" &&
          ((name === "db" &&
            mount.source === "pgdata" &&
            mount.target === "/var/lib/postgresql") ||
            (name === "web" &&
              mount.source === "web_tls" &&
              mount.target === "/data"))) ||
          (name === "db" &&
            mount.type === "bind" &&
            mount.read_only &&
            [
              "/docker-entrypoint-initdb.d/10-holotes.sh",
              "/opt/holotes/bootstrap.sql",
            ].includes(mount.target)),
      );
    }
  }
  for (const [resources, names] of [
    [config.volumes, ["pgdata", "web_tls"]],
    [config.networks, ["database", "web"]],
  ]) {
    requireMatch(Object.keys(resources).length === names.length);
    for (const name of names) {
      const item = resources[name];
      requireMatch(
        item.name === id + "_" + name &&
          !item.external &&
          !item.driver &&
          !Object.keys(item.driver_opts ?? {}).length &&
          item.labels[ownerKey] === env.HOLOTES_BASELINE_OWNER,
      );
    }
  }
}
