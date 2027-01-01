// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readSourceSet } from "./corresponding-source.mjs";
import { collectInputs, verifyArtifactFiles } from "./e2e-artifacts.mjs";
import { verifyBudgets } from "./e2e-budgets.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const run = promisify(execFile);
const manifestName = "SOURCE_FILES.txt";
const script = "frontend/scripts/corresponding-source.mjs";
const required = [
  "LICENSE",
  "THIRD_PARTY_NOTICES.md",
  "frontend/public/fonts/LICENSE.txt",
  "frontend/e2e/rules.spec.ts",
  "frontend/scripts/import-size-caddy.mjs",
  "frontend/scripts/e2e-diagnostics.test.mjs",
];
const internalRuleJob = [
  "backend/infra/Dockerfile.rule-job-test",
  "backend/infra/Dockerfile.rule-job-test.dockerignore",
  "backend/infra/compose.e2e.rule-job.yaml",
];
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const engine = { platform: "linux/amd64" };
const plan = { version: "0.1.0" };

async function copy(t, source = root, parent = tmpdir()) {
  const { files } = await readSourceSet(source);
  const directory = await mkdtemp(join(parent, "holotes-source-contract-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [file, bytes] of files) {
    const destination = join(directory, file);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }
  await mkdir(join(directory, "frontend/dist"));
  await writeFile(
    join(directory, "frontend/dist/index.html"),
    "synthetic build",
  );
  return { directory, manifest: files.get(manifestName).toString("utf8") };
}

const cli = (directory, ...args) =>
  run(process.execPath, [script, ...args], { cwd: directory });

async function linkE2eDirectory(directory) {
  const original = join(directory, "frontend/e2e");
  const linkTarget = join(directory, "substituted-e2e");
  await rename(original, linkTarget);
  await symlink(
    linkTarget,
    original,
    process.platform === "win32" ? "junction" : "dir",
  );
}

test("fixture copy rejects unsafe source paths before creating a destination", async (t) => {
  for (const [name, change, reason] of [
    [
      "manifest traversal",
      (source) => appendFile(join(source, manifestName), "../outside.txt\n"),
      /Invalid source manifest path/,
    ],
    [
      "file symlink",
      async (source, marker) => {
        const file = join(source, "README.md");
        await rm(file);
        await symlink(marker, file, "file");
      },
      /symlink in source offer: README\.md/,
    ],
    ["directory symlink", linkE2eDirectory, /symlink in source offer/],
  ]) {
    await t.test(name, async (subtest) => {
      const stand = await mkdtemp(join(tmpdir(), "holotes-source-input-"));
      subtest.after(() => rm(stand, { recursive: true, force: true }));
      const inputs = join(stand, "inputs");
      await mkdir(inputs);
      const { directory: source } = await copy(subtest, root, inputs);
      const marker = join(stand, "outside.txt");
      const contents = "synthetic control marker";
      await writeFile(marker, contents);
      await change(source, marker);

      await assert.rejects(copy(subtest, source, stand), reason);
      assert.deepEqual((await readdir(stand)).sort(), [
        "inputs",
        "outside.txt",
      ]);
      assert.equal(await readFile(marker, "utf8"), contents);
    });
  }
});

test("the exact public archive contains the required paths and matches the offer", async (t) => {
  const { directory, manifest } = await copy(t);
  const secret = "frontend/scripts/unlisted-secret-marker.txt";
  await writeFile(join(directory, secret), "synthetic unpublished marker");
  await cli(directory);
  const archive = join(directory, "frontend/dist/source.tar.gz");
  const build = JSON.parse(
    await readFile(join(directory, "frontend/dist/build-info.json"), "utf8"),
  );
  assert.equal(
    build.sourceUrl,
    process.env.HOLOTES_SOURCE_OFFER_URL || "/source.tar.gz",
  );
  assert.equal(build.sourceSha256, hash(await readFile(archive)));
  assert.equal(build.buildId, hash("synthetic build"));
  const { stdout } = await run("tar", ["-tzf", archive]);
  const listed = stdout.trimEnd().split(/\r?\n/);
  assert.deepEqual(listed, manifest.trimEnd().split("\n"));
  for (const file of required) assert.ok(listed.includes(file), file);
  for (const file of [...internalRuleJob, secret])
    assert.ok(!listed.includes(file), file);

  const extracted = join(directory, "extracted");
  await mkdir(extracted);
  await run("tar", ["-xzf", archive, "-C", extracted]);
  const ledger = [];
  for (const file of listed) {
    const bytes = await readFile(join(extracted, file));
    assert.deepEqual(bytes, await readFile(join(directory, file)), file);
    ledger.push(`${hash(bytes)}  ${file}\n`);
  }
  assert.equal(build.sourceSetId, hash(ledger.join("")));
  await cli(extracted, "--check");
  await assert.rejects(
    collectInputs(extracted, new Set(["rule-job"]), plan, engine),
    /Missing internal rule-job input/,
  );
  await appendFile(join(extracted, "README.md"), "\nsynthetic substitution\n");
  assert.notEqual(
    (await readSourceSet(extracted)).sourceSetId,
    build.sourceSetId,
  );
});

test("a community locale needs one manifest edit and regenerated filters", async (t) => {
  const { directory } = await copy(t);
  const locale = "locales/community/en";
  await mkdir(join(directory, locale));
  await writeFile(
    join(directory, locale, "manifest.json"),
    '{"author":"Fixture","sources":{}}',
  );
  await writeFile(
    join(directory, locale, "frontend.ftl"),
    "fixture-label = Fixture\n",
  );
  await assert.rejects(
    readSourceSet(directory),
    /missing from SOURCE_FILES.txt/,
  );
  await appendFile(
    join(directory, manifestName),
    `${locale}/manifest.json\n${locale}/frontend.ftl\n`,
  );
  await assert.rejects(readSourceSet(directory), /dockerignore is stale/);
  await cli(directory, "--write-dockerignore");
  const { files, sourceSetId } = await readSourceSet(directory);
  assert.ok(files.has(`${locale}/frontend.ftl`));
  assert.deepEqual(
    files.get("backend/Dockerfile.dockerignore"),
    files.get("frontend/Dockerfile.dockerignore"),
  );
  await cli(directory, "--write-dockerignore");
  assert.equal((await readSourceSet(directory)).sourceSetId, sourceSetId);
});

test("backend packaging shares the source validation and joins the compiled binary", async (t) => {
  const { directory, manifest } = await copy(t);
  const output = join(directory, "offer");
  await cli(directory, "--backend-source", output);
  const archive = join(output, "holotes-corresponding-source.tar.gz");
  const { stdout } = await run("tar", ["-tzf", archive]);
  assert.deepEqual(
    stdout.trimEnd().split(/\r?\n/),
    manifest.trimEnd().split("\n"),
  );
  const binary = "synthetic backend build";
  await writeFile(join(output, "holotes-server"), binary);
  await run(process.execPath, [script, "--backend-info", output], {
    cwd: directory,
    env: { ...process.env, HOLOTES_VERSION: "1.2.3" },
  });
  assert.deepEqual(
    JSON.parse(await readFile(join(output, "backend-build-info.json"), "utf8")),
    {
      version: "1.2.3",
      buildId: hash(binary),
      sourceSetId: (await readSourceSet(directory)).sourceSetId,
      sourceSha256: hash(await readFile(archive)),
      sourceUrl: "/backend-source.tar.gz",
      license: "AGPL-3.0-only",
    },
  );
  await rm(join(directory, "README.md"));
  await mkdir(join(directory, "README.md"));
  await writeFile(join(directory, "README.md/private.txt"), "synthetic marker");
  const rejected = join(directory, "rejected");
  await assert.rejects(
    cli(directory, "--backend-source", rejected),
    /Expected regular source path: README\.md/,
  );
  await assert.rejects(lstat(rejected), { code: "ENOENT" });
});

test("current image verification checks the packaged files and exact Rust channel", async () => {
  const { files, artifacts, releaseSourceSet } = await collectInputs(
    root,
    ["verify", "runtime"],
    plan,
    engine,
  );
  const paths = artifacts.verify.paths;
  const listing = paths.join("\n") + "\n";
  const ledger = paths.map((file) => `${hash(files.get(file))}  -\n`).join("");
  const snapshot = { files, artifacts, releaseSourceSet };
  const archive = hash("synthetic archive");
  const build = hash("synthetic compiled binary");
  const metadata = {
    version: plan.version,
    sourceSetId: releaseSourceSet,
    sourceSha256: archive,
    buildId: build,
    license: "AGPL-3.0-only",
    sourceUrl: "/backend-source.tar.gz",
  };
  const info = JSON.stringify(metadata);
  const probe =
    (output, archived = ledger) =>
    async (_id, _script, _extra, options) => {
      assert.equal(options.input, listing);
      return listing + archived + output;
    };
  const toolchain = "rustc 1.100.1 (synthetic)";
  const verify = `${releaseSourceSet}\n${archive}  archive\n`;
  assert.equal(
    (
      await verifyArtifactFiles(
        "verify",
        "fixture",
        plan,
        snapshot,
        probe(verify + toolchain),
      )
    ).toolchain,
    toolchain,
  );
  await assert.rejects(
    verifyArtifactFiles(
      "verify",
      "fixture",
      plan,
      snapshot,
      probe(verify + "rustc 1.100.0 (synthetic)"),
    ),
    /source set or toolchain mismatch/,
  );
  const runtime = `${archive}  archive\n${build}  binary\n${info}`;
  assert.equal(
    (
      await verifyArtifactFiles(
        "runtime",
        "fixture",
        plan,
        snapshot,
        probe(runtime),
      )
    ).sourceSha256,
    archive,
  );
  await assert.rejects(
    verifyArtifactFiles(
      "runtime",
      "fixture",
      plan,
      snapshot,
      probe(runtime, hash("foreign source") + ledger.slice(64)),
    ),
    /Unconfirmed runtime archive contents/,
  );
  await assert.rejects(
    verifyArtifactFiles(
      "runtime",
      "fixture",
      plan,
      snapshot,
      probe(`${archive}  archive\n${hash("foreign binary")}  binary\n${info}`),
    ),
    /Unconfirmed runtime source offer or executable/,
  );
  await assert.rejects(
    verifyArtifactFiles(
      "runtime",
      "fixture",
      plan,
      snapshot,
      probe(
        runtime.replace(
          info,
          JSON.stringify({ ...metadata, version: "0.1.1" }),
        ),
      ),
    ),
    /Unconfirmed runtime source offer or executable/,
  );
});

test(
  "OCI archive verification bounds compressed passes and rejects changed entries",
  {
    skip:
      process.platform !== "linux" && "OCI probe shell tools are Linux-only",
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "holotes-oci-archive-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const toolchain = "backend/rust-toolchain.toml";
    await mkdir(join(directory, "backend"));
    const archive = "./fixture.tar.gz";
    const pack = (paths) =>
      run("tar", ["-czf", archive, "--", ...paths], { cwd: directory });
    const passes = [];

    for (const count of [4, 12]) {
      const entries = Array.from({ length: count - 1 }, (_, index) => [
        `fixture-${index}.txt`,
        Buffer.from(`synthetic archive entry ${index}\n`),
      ]);
      const files = new Map([
        [toolchain, Buffer.from('[toolchain]\nchannel = "1.100.1"\n')],
        ...entries,
      ]);
      const paths = [...files.keys()];
      const input = paths.join("\n") + "\n";
      const releaseSourceSet = hash(
        paths.map((file) => `${hash(files.get(file))}  ${file}\n`).join(""),
      );
      for (const [file, bytes] of files) {
        await writeFile(join(directory, file), bytes);
      }
      await writeFile(join(directory, "paths"), input);
      await writeFile(join(directory, "source-set"), releaseSourceSet + "\n");
      const snapshot = {
        files,
        releaseSourceSet,
        artifacts: { verify: { paths } },
      };
      const verify = (shellSetup = "") =>
        verifyArtifactFiles(
          "verify",
          "fixture",
          plan,
          snapshot,
          async (_image, script, _extra, options) => {
            assert.equal(options.input, input);
            const command = script
              .replaceAll("/tmp/holotes-corresponding-source.tar.gz", archive)
              .replaceAll("/tmp/holotes-source-set.sha256", "./source-set");
            const { stdout } = await run(
              "sh",
              [
                "-ec",
                `
exec < ./paths 3> ./compressed-passes
tar() {
  for argument do
    if [ "$argument" = ${archive} ]; then printf . >&3; break; fi
  done
  command tar "$@"
}
gzip() { printf . >&3; command gzip "$@"; }
rustc() { printf '%s\\n' 'rustc 1.100.1 (synthetic)'; }
${shellSetup}
${command}
`,
              ],
              { cwd: directory },
            );
            return stdout;
          },
        );

      await pack(paths);
      const expected = {
        sourceSetId: releaseSourceSet,
        sourceSha256: hash(await readFile(join(directory, archive))),
        toolchain: "rustc 1.100.1 (synthetic)",
      };
      assert.deepEqual(await verify(), expected);
      passes.push(
        (await readFile(join(directory, "compressed-passes"))).length,
      );

      if (count === 12) {
        await t.test("file boundaries with pipe read-ahead", async () => {
          // Model BusyBox head reading a block larger than the requested slice.
          const bufferedHead = `head() {
  dd bs=4096 count=1 iflag=fullblock 2>/dev/null | command head "$@"
}`;
          assert.deepEqual(await verify(bufferedHead), expected);
        });
        await t.test("archive order", async () => {
          await pack([...paths].reverse());
          await assert.rejects(verify(), /Unconfirmed verify archive contents/);
        });
        await t.test("substituted bytes at an expected path", async () => {
          const file = entries[0][0];
          await writeFile(join(directory, file), "synthetic substitution\n");
          await pack(paths);
          await assert.rejects(verify(), /Unconfirmed verify archive contents/);
        });
        await t.test(
          "non-regular archive entry at an expected path",
          async () => {
            const file = entries[0][0];
            await rm(join(directory, file));
            await symlink(entries[1][0], join(directory, file));
            await pack(paths);
            await assert.rejects(
              verify(),
              (error) =>
                error.code === 1 ||
                /Unconfirmed verify archive contents/.test(error.message),
            );
          },
        );
      }
    }

    assert.ok(
      passes.every((count) => count >= 1 && count <= 3),
      `Compressed archive passes for 4 and 12 entries: ${passes.join(", ")} (expected at most 3 each)`,
    );
  },
);

test("public source checks reject missing, duplicate, traversing and substituted inputs", async (t) => {
  for (const [name, change, reason] of [
    ["missing dependency", (dir) => rm(join(dir, required[4])), /ENOENT/],
    [
      "duplicate",
      (dir) => appendFile(join(dir, manifestName), "LICENSE\n"),
      /Duplicate path/,
    ],
    [
      "traversal",
      (dir) => appendFile(join(dir, manifestName), "../LICENSE\n"),
      /Invalid source manifest path/,
    ],
    [
      "filter substitution",
      (dir) =>
        appendFile(
          join(dir, "backend/Dockerfile.dockerignore"),
          "!unlisted-secret-marker\n",
        ),
      /dockerignore is stale/,
    ],
    [
      "unlisted public asset",
      (dir) =>
        writeFile(
          join(dir, "frontend/public/unlisted-secret-marker.txt"),
          "synthetic unpublished marker",
        ),
      /missing from SOURCE_FILES.txt/,
    ],
    [
      "internal input",
      (dir) => appendFile(join(dir, manifestName), `${internalRuleJob[0]}\n`),
      /Internal rule-job input/,
    ],
    ["symlink", linkE2eDirectory, /symlink in source offer/],
  ]) {
    await t.test(name, async (subtest) => {
      const { directory } = await copy(subtest);
      await change(directory);
      await assert.rejects(readSourceSet(directory), reason);
    });
  }
});

test("internal commands and rule-job report inputs match the checkout", async () => {
  const checkout = await lstat(join(root, ".git")).then(
    () => true,
    (error) => {
      assert.equal(error.code, "ENOENT");
      return false;
    },
  );
  const { scripts } = JSON.parse(
    await readFile(join(root, "frontend/package.json"), "utf8"),
  );
  const internal = Object.entries(scripts).filter(([name]) =>
    name.startsWith("test:c2:"),
  );
  assert.equal(internal.length, 7);
  for (const [, command] of internal) {
    const [, target] =
      /^node --test (scripts\/[^ ]+\.mjs)$/.exec(command) ?? [];
    assert.ok(target, command);
    const file = join(root, "frontend", target);
    if (checkout) assert.ok((await lstat(file)).isFile(), target);
    else await assert.rejects(lstat(file), { code: "ENOENT" });
  }
  if (checkout) {
    const snapshot = await collectInputs(
      root,
      new Set(["runtime", "web", "rule-job"]),
      plan,
      engine,
    );
    const { inputs } = snapshot.artifacts["rule-job"];
    assert.equal(inputs.releaseSourceSet, snapshot.releaseSourceSet);
    assert.equal(inputs.kind, "test-only");
    for (const file of internalRuleJob) {
      assert.equal(
        inputs.files[file],
        hash(await readFile(join(root, file))),
        file,
      );
      assert.ok(
        !Object.hasOwn(snapshot.artifacts.web.inputs.files, file),
        file,
      );
    }
  } else {
    for (const file of internalRuleJob)
      await assert.rejects(lstat(join(root, file)), { code: "ENOENT" });
  }
  await verifyBudgets();
});
