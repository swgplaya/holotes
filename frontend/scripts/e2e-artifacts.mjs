// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { randomUUID } from "node:crypto";
import { capture, execute, processError, stage } from "./e2e-process.mjs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { imageIdPattern } from "./e2e-plan.mjs";
import {
  digest,
  readSourceFile,
  readSourceSet,
  ruleJobInputs,
} from "./corresponding-source.mjs";

const sha = /^[a-f0-9]{64}$/;
const dockerfiles = {
  runtime: "backend/Dockerfile",
  verify: "backend/Dockerfile",
  web: "frontend/Dockerfile",
  "rule-job": ruleJobInputs[0],
};
const inputLabel = "org.holotes.acceptance.inputs";
const targetLabel = "org.holotes.acceptance.target";

export async function collectInputs(root, targets, plan, engine) {
  const {
    files,
    release,
    sourceSetId: releaseSourceSet,
  } = await readSourceSet(root);
  const fileHash = (path) => digest(files.get(path));
  const artifacts = {};
  for (const target of targets) {
    const extended = target === "runtime" && plan.baselineX100;
    const dockerfile = extended
      ? "backend/infra/Dockerfile.baseline"
      : dockerfiles[target];
    if (target === "rule-job") {
      for (const path of ruleJobInputs) {
        files.set(
          path,
          await readSourceFile(root, path).catch((error) => {
            if (error.code !== "ENOENT") throw error;
            throw new Error(
              `Missing internal rule-job input ${path}; use a full checkout`,
              { cause: error },
            );
          }),
        );
      }
    }
    const paths =
      target === "rule-job"
        ? [
            ...release.filter(
              (path) =>
                path.startsWith("backend/crates/") ||
                /^backend\/(Cargo\.(toml|lock)|rust-toolchain\.toml)$/.test(
                  path,
                ) ||
                /^locales\/ru\/(cli|frontend)\.ftl$/.test(path),
            ),
            ...ruleJobInputs,
          ].sort()
        : release;
    if (
      ![
        dockerfile,
        extended
          ? "backend/Dockerfile.dockerignore"
          : `${dockerfile}.dockerignore`,
      ].every((path) => files.has(path))
    )
      throw new Error(`Missing Docker build inputs for ${target}`);
    const stages = new Set();
    const baseImages = [];
    for (const [, image, alias] of files
      .get(dockerfile)
      .toString("utf8")
      .matchAll(/^FROM (\S+)(?: AS (\S+))?/gim)) {
      if (!stages.has(image.toLowerCase())) {
        if (!/@sha256:[a-f0-9]{64}$/.test(image))
          throw new Error(`Expected digest-pinned base image for ${target}`);
        baseImages.push(image);
      }
      if (alias) stages.add(alias.toLowerCase());
    }
    if (!baseImages.length)
      throw new Error(`Missing base images for ${target}`);
    const buildArgs = ["runtime", "web"].includes(target)
      ? { HOLOTES_VERSION: plan.version }
      : {};
    const inputs = {
      schema: 1,
      target,
      kind: extended
        ? "baseline-x100"
        : ["runtime", "web"].includes(target)
          ? "deployable"
          : "test-only",
      platform: engine.platform,
      dockerfile,
      baseImages,
      buildArgs,
      releaseSourceSet,
      files: Object.fromEntries(paths.map((path) => [path, fileHash(path)])),
    };
    // The test executable can be shared across releases with identical Docker
    // inputs. The report binds those files to each run's release set.
    const key = digest(
      JSON.stringify(
        target === "rule-job"
          ? {
              ...inputs,
              releaseSourceSet: undefined,
              files: Object.fromEntries(
                paths
                  .filter((path) => path !== ruleJobInputs[2])
                  .map((path) => [path, fileHash(path)]),
              ),
            }
          : inputs,
      ),
    );
    artifacts[target] = {
      inputs,
      key,
      tag: `holotes-acceptance-${target}:${key}`,
      paths,
    };
  }
  return { files, artifacts, releaseSourceSet };
}

async function inspectImage(docker, options, ref, budget, optional = false) {
  const result = await execute(
    docker,
    ["image", "inspect", ref],
    options,
    stage(15_000, budget),
    "inspect artifact image",
  );
  if (
    result.outcome === "failed" &&
    result.code === 1 &&
    /^(?:Error(?: response from daemon)?): No such image\b/i.test(result.stderr)
  ) {
    if (optional) return undefined;
    throw new Error("Requested artifact is not present in the pinned Engine");
  }
  if (result.outcome !== "passed") throw processError(result);
  const [image] = JSON.parse(result.stdout);
  if (!imageIdPattern.test(image?.Id ?? "") || !image.Config)
    throw new Error("Docker returned an invalid image ID");
  return {
    id: image.Id,
    platform: `${image.Os}/${image.Architecture}`,
    inputKey: image.Config.Labels?.[inputLabel],
    target: image.Config.Labels?.[targetLabel],
    entry: image.Config.Entrypoint,
    cmd: image.Config.Cmd,
    user: image.Config.User,
  };
}

function imageContract(target, image) {
  const entry = image.entry?.join(" ");
  if (
    (["runtime", "previous"].includes(target) &&
      (entry !== "/usr/local/bin/holotes-server" ||
        image.cmd?.join(" ") !== "serve" ||
        image.user !== "10001:10001")) ||
    (target === "rule-job" &&
      (entry !== "/usr/local/bin/holotes-server-test" ||
        image.user !== "10001:10001")) ||
    (target === "web" && !image.cmd?.includes("caddy"))
  )
    throw new Error(`Unexpected ${target} image executable or user`);
}

const receiptPath = (directory, engine, key) =>
  join(directory, `${digest(engine.id)}-${key}.json`);

export async function resolveArtifacts(
  docker,
  options,
  plan,
  engine,
  snapshot,
  directory,
  budget,
) {
  const resolved = {};
  for (const target of new Set([
    ...Object.keys(snapshot.artifacts),
    ...Object.keys(plan.references).filter((target) => plan.references[target]),
  ])) {
    const expected = snapshot.artifacts[target];
    const requested = plan.references[target];
    const receipt = requested
      ? undefined
      : await readFile(
          receiptPath(directory, engine, expected.key),
          "utf8",
        ).then(JSON.parse, (error) => {
          if (error.code !== "ENOENT") throw error;
        });
    if (
      receipt &&
      (receipt.target !== target ||
        receipt.key !== expected.key ||
        receipt.engine !== engine.id ||
        !imageIdPattern.test(receipt.id))
    )
      throw new Error(`Invalid local artifact receipt for ${target}`);
    const ref = requested ?? receipt?.id;
    const image = ref
      ? await inspectImage(docker, options, ref, budget, !requested)
      : undefined;
    if (!image) {
      resolved[target] = { state: "needs-build", key: expected.key };
      continue;
    }
    if (
      image.platform !== engine.platform ||
      image.id !== (plan.ids[target] ?? receipt?.id) ||
      (expected && (expected.key !== image.inputKey || target !== image.target))
    )
      throw new Error(
        `Unconfirmed ${target} image ID, platform or build inputs`,
      );
    imageContract(target, image);
    resolved[target] = { state: "available", id: image.id, key: expected?.key };
  }
  return resolved;
}

export async function rememberArtifact(directory, engine, target, artifact) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = receiptPath(directory, engine, artifact.key);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      temporary,
      JSON.stringify({
        target,
        engine: engine.id,
        key: artifact.key,
        id: artifact.id,
      }) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function prepareArtifact(
  docker,
  options,
  target,
  snapshot,
  directory,
  budget,
  tag,
  mutate,
) {
  const { inputs, paths, key } = snapshot.artifacts[target];
  const context = join(directory, `source-${target}`);
  await mkdir(context, { mode: 0o700 });
  for (const path of paths) {
    const destination = join(context, path);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, snapshot.files.get(path), {
      flag: "wx",
      mode: 0o644,
    });
  }
  if (inputs.kind === "baseline-x100")
    await writeFile(
      join(context, inputs.dockerfile + ".dockerignore"),
      snapshot.files.get("backend/Dockerfile.dockerignore"),
      { flag: "wx" },
    );
  const iidfile = join(directory, `${target}.iid`);
  await mutate(async () => {
    const result = await execute(
      docker,
      [
        "build",
        "--platform",
        inputs.platform,
        "--iidfile",
        iidfile,
        "--tag",
        tag,
        "--label",
        `${inputLabel}=${key}`,
        "--label",
        `${targetLabel}=${target}`,
        ...(target === "verify" ? ["--target", "verify"] : []),
        ...Object.entries(inputs.buildArgs).flatMap(([name, value]) => [
          "--build-arg",
          `${name}=${value}`,
        ]),
        "-f",
        join(context, inputs.dockerfile),
        context,
      ],
      {
        ...options,
        env: { ...options.env, DOCKER_BUILDKIT: "1" },
        limit: 8 * 1024 * 1024,
      },
      budget,
      `build ${target}`,
    );
    if (result.outcome !== "passed") throw processError(result);
  });
  // Resolve by the build's recorded ID and cross-check the cache tag.
  const id = (await readFile(iidfile, "utf8")).trim();
  if (!imageIdPattern.test(id))
    throw new Error(`Missing build output ID for ${target}`);
  const image = await inspectImage(docker, options, id, budget);
  if (
    image.id !== id ||
    (await inspectImage(docker, options, tag, budget)).id !== id ||
    image.platform !== inputs.platform ||
    image.inputKey !== key ||
    image.target !== target
  )
    throw new Error(`Build output differs from the ${target} artifact plan`);
  imageContract(target, image);
  return { state: "built", id, key };
}

async function probeSourceArchive(
  target,
  image,
  archive,
  script,
  snapshot,
  probe,
) {
  // Historical images have only their own recorded source set and immutable ID.
  if (target === "previous") return probe(image, script);
  const { paths } = snapshot.artifacts[target];
  // Tar writes file bytes in archive order. Split that stream at the listed
  // sizes to hash entries separately without unpacking to the filesystem.
  // Byte-counted reads keep the next entry in the pipe, even on BusyBox.
  const output = await probe(
    image,
    `archive=${archive}
tar -tzf "$archive"
entries=$(LC_ALL=C tar -tvzf "$archive")
sizes=$(printf '%s\\n' "$entries" | awk '$1 !~ /^-/ || $3 !~ /^[0-9]+$/ {exit 1} {print $3}')
{ tar -xOzf "$archive" -T - && printf '%s\\n' complete; } | {
  for size in $sizes; do
    dd bs=64K iflag=count_bytes,fullblock count="$size" status=none | sha256sum
  done
  IFS= read -r end
  [ "$end" = complete ]
  [ "$(wc -c)" -eq 0 ]
}
${script}`,
    [],
    { input: paths.join("\n") + "\n" },
  );
  const ledger = paths
    .map((file) => `${digest(snapshot.files.get(file))}  -\n`)
    .join("");
  const prefix = paths.join("\n") + "\n" + ledger;
  if (!output.startsWith(prefix))
    throw new Error(`Unconfirmed ${target} archive contents`);
  return output.slice(prefix.length);
}

export async function verifyArtifactFiles(
  target,
  image,
  plan,
  snapshot,
  probe,
) {
  if (target === "tls") return undefined;
  if (target === "rule-job") {
    const output = await probe(
      image,
      "sha256sum -c /opt/holotes/holotes-server-test.sha256; cat /opt/holotes/holotes-server-test.sha256; exec /usr/local/bin/holotes-server-test --ignored --exact rule_job_test_server::serve_with_rule_job_barrier --list",
    );
    const lines = output.split(/\r?\n/);
    const executableSha256 = lines[1]?.split(" ")[0];
    if (
      !sha.test(executableSha256 ?? "") ||
      lines.filter((line) => /: (test|benchmark)$/.test(line)).join("\n") !==
        "rule_job_test_server::serve_with_rule_job_barrier: test" ||
      lines.at(-1) !== "1 test, 0 benchmarks"
    )
      throw new Error("Unexpected rule-job test executable metadata");
    return { executableSha256 };
  }
  if (target === "verify") {
    const output = await probeSourceArchive(
      target,
      image,
      "/tmp/holotes-corresponding-source.tar.gz",
      "cat /tmp/holotes-source-set.sha256; sha256sum /tmp/holotes-corresponding-source.tar.gz; rustc --version",
      snapshot,
      probe,
    );
    const [set, archive, toolchain] = output.split(/\r?\n/);
    const channel = snapshot.files
      .get("backend/rust-toolchain.toml")
      .toString("utf8")
      .match(/^channel\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m)?.[1];
    if (
      set !== snapshot.releaseSourceSet ||
      !sha.test(archive?.split(" ")[0] ?? "") ||
      !channel ||
      !/^rustc \d+\.\d+\.\d+ [\w ().-]+$/.test(toolchain ?? "") ||
      toolchain.split(" ")[1] !== channel
    )
      throw new Error("Verify image source set or toolchain mismatch");
    return { sourceSetId: set, sourceSha256: archive.split(" ")[0], toolchain };
  }
  const [metadata, archive, build] =
    target === "web"
      ? [
          "/srv/holotes/build-info.json",
          "/srv/holotes/source.tar.gz",
          "/srv/holotes/index.html",
        ]
      : [
          "/usr/share/doc/holotes/backend-build-info.json",
          "/usr/share/doc/holotes/holotes-corresponding-source.tar.gz",
          "/usr/local/bin/holotes-server",
        ];
  const output = await probeSourceArchive(
    target,
    image,
    archive,
    `sha256sum ${archive} ${build}${target === "web" ? " /usr/bin/caddy" : ""}; cat ${metadata}`,
    snapshot,
    probe,
  );
  const lines = output.split(/\r?\n/);
  const sourceSha256 = lines.shift()?.split(" ")[0];
  const buildId = lines.shift()?.split(" ")[0];
  const executableSha256 =
    target === "web" ? lines.shift()?.split(" ")[0] : buildId;
  let info;
  try {
    info = JSON.parse(lines.join("\n"));
  } catch {
    throw new Error(`Invalid ${target} build metadata`);
  }
  if (
    !sha.test(buildId ?? "") ||
    !sha.test(sourceSha256 ?? "") ||
    !sha.test(executableSha256 ?? "") ||
    info?.buildId !== buildId ||
    info?.sourceSha256 !== sourceSha256 ||
    info.license !== "AGPL-3.0-only" ||
    !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/.test(info.version ?? "") ||
    info.sourceUrl !==
      (target === "web" ? "/source.tar.gz" : "/backend-source.tar.gz") ||
    (target === "previous"
      ? info.sourceSetId !== plan.previousSourceSet
      : info.sourceSetId !== snapshot.releaseSourceSet ||
        info.version !== plan.version)
  )
    throw new Error(`Unconfirmed ${target} source offer or executable`);
  return {
    sourceSetId: info.sourceSetId,
    sourceSha256,
    buildId,
    executableSha256,
    version: info.version,
  };
}

export async function pinnedImage(docker, options, ref, budget) {
  // Compose's tag@digest and the Engine's RepoDigests reference the same
  // manifest. The local tag may be absent from the containerd image store.
  const digestRef = ref.replace(/:[^/:@]+(?=@sha256:[a-f0-9]{64}$)/, "");
  const id = await capture(
    docker,
    ["image", "inspect", "--format", "{{.Id}}", digestRef],
    options,
    "Inspect pinned image",
    budget,
  );
  if (!imageIdPattern.test(id)) throw new Error("Invalid pinned image ID");
  return id;
}
