// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// Docker artifact integration: container is created but never started.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
const exec = promisify(execFile);
const hash = (algorithm, bytes) =>
  createHash(algorithm).update(bytes).digest("hex");

test(
  "C2-R05-06 pinned image source archive and migration bytes",
  { timeout: 180000 },
  async () => {
    const image = process.env.HOLOTES_C2_RUNTIME_ID;
    const endpoint = process.env.HOLOTES_C2_DOCKER_ENDPOINT;
    const engine = process.env.HOLOTES_C2_ENGINE_ID;
    const sourceSet = process.env.HOLOTES_C2_SOURCE_SET;
    const expectedManifest = process.env.HOLOTES_C2_MIGRATION_MANIFEST;
    assert.match(image ?? "", /^sha256:[a-f0-9]{64}$/);
    assert.match(engine ?? "", /^[a-zA-Z0-9:-]+$/);
    assert.match(sourceSet ?? "", /^[a-f0-9]{64}$/);
    assert.ok(
      expectedManifest,
      "Independent expected migration manifest is required",
    );
    assert.ok(
      endpoint &&
        (/^npipe:\/\/\/\/\.\/pipe\/(dockerDesktopLinuxEngine|docker_engine)$/.test(
          endpoint,
        ) ||
          /^unix:\/\/\/(?:[^/\s]+\/)*[^/\s]+\.sock$/.test(endpoint)),
    );
    const dir = await mkdtemp(join(tmpdir(), "holotes-c2-artifact-"));
    const token = randomUUID();
    const name = `holotes-c2-artifact-${token}`;
    const docker = async (...args) =>
      exec(
        process.env.HOLOTES_DOCKER || "docker",
        ["--host", endpoint, ...args],
        { timeout: 20000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      );
    const confirmEngine = async () =>
      assert.equal(
        (await docker("info", "--format", "{{.ID}}")).stdout.trim(),
        engine,
      );
    const files = {
      archive: join(dir, "source.tar.gz"),
      metadata: join(dir, "build-info.json"),
      binary: join(dir, "server"),
    };
    let primary;
    try {
      await confirmEngine();
      assert.equal(
        (
          await docker("image", "inspect", "--format", "{{.Id}}", image)
        ).stdout.trim(),
        image,
      );
      const created = (
        await docker(
          "create",
          "--name",
          name,
          "--label",
          `org.holotes.c2-artifact=${token}`,
          "--network",
          "none",
          image,
        )
      ).stdout.trim();
      assert.match(created, /^[a-f0-9]{64}$/);
      const observed = (
        await docker(
          "inspect",
          "--format",
          '{{.Id}} {{.Image}} {{.State.Status}} {{index .Config.Labels "org.holotes.c2-artifact"}}',
          created,
        )
      ).stdout.trim();
      assert.equal(observed, `${created} ${image} created ${token}`);
      for (const [source, dest] of [
        [
          "/usr/share/doc/holotes/holotes-corresponding-source.tar.gz",
          files.archive,
        ],
        ["/usr/share/doc/holotes/backend-build-info.json", files.metadata],
        ["/usr/local/bin/holotes-server", files.binary],
      ])
        await docker("cp", `${created}:${source}`, dest);
      const metadata = JSON.parse(await readFile(files.metadata, "utf8"));
      assert.equal(metadata.sourceSetId, sourceSet);
      assert.equal(
        metadata.sourceSha256,
        hash("sha256", await readFile(files.archive)),
      );
      assert.equal(
        metadata.buildId,
        hash("sha256", await readFile(files.binary)),
      );
      const tar = async (...args) =>
        (
          await exec("tar", args, {
            encoding: "buffer",
            timeout: 10000,
            maxBuffer: 128 * 1024 * 1024,
            windowsHide: true,
          })
        ).stdout;
      const names = (await tar("-tzf", files.archive))
        .toString("utf8")
        .trimEnd()
        .split(/\r?\n/);
      assert.equal(new Set(names).size, names.length);
      const manifest = (await tar("-xOzf", files.archive, "SOURCE_FILES.txt"))
        .toString("utf8")
        .trimEnd()
        .split("\n");
      assert.ok(
        manifest.every(
          (path) =>
            /^[a-zA-Z0-9._/-]+$/.test(path) &&
            !path.split("/").some((part) => ["", ".", ".."].includes(part)),
        ),
      );
      assert.deepEqual([...names].sort(), [...manifest].sort());
      const checksums = [];
      const migrationFiles = [];
      for (const path of manifest) {
        const bytes = await tar("-xOzf", files.archive, path);
        checksums.push(`${hash("sha256", bytes)}  ${path}\n`);
        if (
          /^backend\/crates\/postgres\/migrations\/\d+_[^/]+\.sql$/.test(
            path,
          ) &&
          !path.endsWith(".down.sql")
        )
          migrationFiles.push({ path, checksum: hash("sha384", bytes) });
      }
      assert.equal(hash("sha256", checksums.join("")), sourceSet);
      assert.ok(migrationFiles.length > 0);
      assert.deepEqual(
        migrationFiles,
        JSON.parse(await readFile(expectedManifest, "utf8")),
      );
      const versions = migrationFiles.map(({ path }) =>
        BigInt(path.split("/").at(-1).split("_")[0]),
      );
      assert.equal(new Set(versions.map(String)).size, versions.length);
      assert.deepEqual(
        versions,
        [...versions].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      );
      const migrator = (
        await tar("-xOzf", files.archive, "backend/crates/postgres/src/lib.rs")
      ).toString("utf8");
      assert.match(migrator, /sqlx::migrate!\("\.\/migrations"\)/);
      assert.ok(
        migrationFiles.every((entry) => /^[a-f0-9]{96}$/.test(entry.checksum)),
      );
    } catch (error) {
      primary = error;
    }
    let cleanup;
    try {
      await confirmEngine();
      const observed = await docker(
        "inspect",
        "--format",
        '{{.Id}} {{.Image}} {{index .Config.Labels "org.holotes.c2-artifact"}}',
        name,
      ).catch((error) => {
        if (
          typeof error.stderr === "string" &&
          /No such (object|container)/i.test(error.stderr)
        )
          return undefined;
        throw error;
      });
      if (observed) {
        const [id, actualImage, label] = observed.stdout.trim().split(" ");
        if (
          !/^[a-f0-9]{64}$/.test(id ?? "") ||
          actualImage !== image ||
          label !== token
        )
          throw new Error("Artifact container ownership unconfirmed");
        await docker("rm", id);
      }
      await rm(dir, { recursive: true, force: true });
    } catch (error) {
      cleanup = error;
    }
    if (primary && cleanup)
      throw new AggregateError(
        [primary, cleanup],
        "Artifact probe and cleanup failed",
      );
    if (primary) throw primary;
    if (cleanup) throw cleanup;
  },
);
