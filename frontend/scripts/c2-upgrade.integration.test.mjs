// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Integration fallback: v9 via SQLx -> current image migrator -> current runtime.
// This does not claim an OLD runtime or two-image lifecycle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { collectInputs } from "./e2e-artifacts.mjs";
import { runV9Upgrade } from "./c2-upgrade-harness.mjs";
const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));

test(
  "C2-R04-08 actual SQLx v9 to pinned NEW migrator and runtime",
  { timeout: 900000 },
  async () => {
    const runtime = process.env.HOLOTES_C2_RUNTIME_ID;
    const engine = process.env.HOLOTES_C2_ENGINE_ID;
    const endpoint = process.env.HOLOTES_C2_DOCKER_ENDPOINT;
    const sourceSet = process.env.HOLOTES_C2_SOURCE_SET;
    const docker = process.env.HOLOTES_DOCKER;
    assert.match(runtime ?? "", /^sha256:[a-f0-9]{64}$/);
    assert.match(sourceSet ?? "", /^[a-f0-9]{64}$/);
    assert.ok(engine && endpoint && docker);
    const source = await collectInputs(
      root,
      new Set(["runtime"]),
      { version: "0.1.0" },
      { platform: "linux/amd64" },
    );
    assert.equal(
      source.releaseSourceSet,
      sourceSet,
      "Runtime must match the current build context",
    );
    const artifact = fileURLToPath(
      new URL("./e2e-c2-p1-artifact.integration.test.mjs", import.meta.url),
    );
    const manifest = fileURLToPath(
      new URL("./c2-migration-manifest.json", import.meta.url),
    );
    await exec(process.execPath, ["--test", artifact], {
      env: { ...process.env, HOLOTES_C2_MIGRATION_MANIFEST: manifest },
      timeout: 200000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const result = await runV9Upgrade({
      runtime,
      engine,
      endpoint,
      sourceSet,
      docker,
    });
    assert.match(result.project, /^holotes-e2e-[a-f0-9]{12}$/);
    assert.ok(result.output);
  },
);

test(
  "C2-R04 two-image v9 runtime stop before NEW migration",
  {
    timeout: 900000,
    skip: !process.env.HOLOTES_C2_OLD_ID && "OLD image not supplied",
  },
  async () => {
    const runtime = process.env.HOLOTES_C2_RUNTIME_ID;
    const old = process.env.HOLOTES_C2_OLD_ID;
    const oldSourceSet = process.env.HOLOTES_C2_OLD_SOURCE_SET;
    const engine = process.env.HOLOTES_C2_ENGINE_ID;
    const endpoint = process.env.HOLOTES_C2_DOCKER_ENDPOINT;
    const sourceSet = process.env.HOLOTES_C2_SOURCE_SET;
    const docker = process.env.HOLOTES_DOCKER;
    const oldManifest = process.env.HOLOTES_C2_OLD_MANIFEST;
    assert.match(old ?? "", /^sha256:[a-f0-9]{64}$/);
    assert.match(runtime ?? "", /^sha256:[a-f0-9]{64}$/);
    assert.notEqual(old, runtime);
    assert.match(oldSourceSet ?? "", /^[a-f0-9]{64}$/);
    assert.match(sourceSet ?? "", /^[a-f0-9]{64}$/);
    assert.ok(engine && endpoint && docker && oldManifest);
    const source = await collectInputs(
      root,
      new Set(["runtime"]),
      { version: "0.1.0" },
      { platform: "linux/amd64" },
    );
    assert.equal(source.releaseSourceSet, sourceSet);
    const artifact = fileURLToPath(
      new URL("./e2e-c2-p1-artifact.integration.test.mjs", import.meta.url),
    );
    for (const [image, set, manifest] of [
      [old, oldSourceSet, oldManifest],
      [
        runtime,
        sourceSet,
        fileURLToPath(new URL("./c2-migration-manifest.json", import.meta.url)),
      ],
    ]) {
      await exec(process.execPath, ["--test", artifact], {
        env: {
          ...process.env,
          HOLOTES_C2_RUNTIME_ID: image,
          HOLOTES_C2_SOURCE_SET: set,
          HOLOTES_C2_MIGRATION_MANIFEST: manifest,
        },
        timeout: 200000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
    }
    const result = await runV9Upgrade({
      runtime,
      old,
      engine,
      endpoint,
      sourceSet,
      docker,
    });
    assert.match(result.project, /^holotes-e2e-[a-f0-9]{12}$/);
    assert.ok(result.output);
  },
);
