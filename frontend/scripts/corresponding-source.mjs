// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const sourceRoot = path.resolve(scriptDirectory, "../..");
const manifestName = "SOURCE_FILES.txt";
const filters = ["backend", "frontend"].map(
  (target) => `${target}/Dockerfile.dockerignore`,
);
const ruleJobDockerfile = "backend/infra/Dockerfile.rule-job-test";
export const ruleJobInputs = [
  ruleJobDockerfile,
  `${ruleJobDockerfile}.dockerignore`,
  "backend/infra/compose.e2e.rule-job.yaml",
];
export const digest = (data) => createHash("sha256").update(data).digest("hex");

function pathParts(file) {
  const parts = file.split("/");
  if (
    !/^[a-zA-Z0-9._/-]+$/.test(file) ||
    parts.some((part) => !part || part === "." || part === "..")
  ) {
    throw new Error(`Invalid source manifest path: ${file}`);
  }
  return parts;
}

export async function readSourceFile(root, file) {
  let absolute = root;
  const parts = pathParts(file);
  for (const [index, part] of parts.entries()) {
    absolute = path.join(absolute, part);
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in source offer: ${file}`);
    }
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`Expected regular source path: ${file}`);
    }
  }
  return readFile(absolute);
}

async function manifest(root) {
  const bytes = await readSourceFile(root, manifestName);
  const text = bytes.toString("utf8");
  if (!text.endsWith("\n") || text.includes("\r")) {
    throw new Error(`${manifestName} must use LF line endings`);
  }
  const release = text.slice(0, -1).split("\n");
  for (const file of release) pathParts(file);
  if (
    new Set(release.map((file) => file.toLowerCase())).size !== release.length
  ) {
    throw new Error(`Duplicate path in ${manifestName}`);
  }
  if (ruleJobInputs.some((file) => release.includes(file))) {
    throw new Error(`Internal rule-job input in ${manifestName}`);
  }
  for (const required of [manifestName, ...filters]) {
    if (!release.includes(required)) {
      throw new Error(`${required} missing from ${manifestName}`);
    }
  }
  return { bytes, release };
}

function dockerignore(release) {
  return [
    "# Generated from SOURCE_FILES.txt. Run npm run source:filters in frontend/.",
    "**",
    ...release.map((file) => `!${file}`),
    "",
  ].join("\n");
}

// Docker copies crates, Vite copies public assets and loads Fluent catalogs.
async function checkBuildInputs(root, files) {
  for (const [directory, includes] of [
    ["backend/crates", () => true],
    ["frontend/public", () => true],
    ["locales", (name) => name.endsWith(".ftl") || name === "manifest.json"],
  ]) {
    const entries = await readdir(path.join(root, directory), {
      recursive: true,
      withFileTypes: true,
    });
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const file = path
        .relative(root, path.join(entry.parentPath, entry.name))
        .split(path.sep)
        .join("/");
      if (!entry.isFile()) {
        throw new Error(`Expected regular build input: ${file}`);
      }
      if (includes(entry.name) && !files.has(file)) {
        throw new Error(`${file} missing from ${manifestName}`);
      }
    }
  }
}

export async function readSourceSet(root) {
  const { bytes, release } = await manifest(root);
  const files = new Map(
    await Promise.all(
      release.map(async (file) => [file, await readSourceFile(root, file)]),
    ),
  );
  if (!files.get(manifestName).equals(bytes)) {
    throw new Error("Source manifest changed during snapshot");
  }
  const expected = dockerignore(release);
  for (const filter of filters) {
    if (
      files.get(filter).toString("utf8").replaceAll("\r\n", "\n") !== expected
    ) {
      throw new Error(`${filter} is stale; run npm run source:filters`);
    }
  }
  await checkBuildInputs(root, files);
  const sourceSetId = digest(
    release.map((file) => `${digest(files.get(file))}  ${file}\n`).join(""),
  );
  return { files, release, sourceSetId };
}

function tar(archivePath, directory, files) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.TAR_OPTIONS;
    const child = spawn(
      "tar",
      ["-czf", archivePath, "-C", directory, "--", ...files],
      {
        env,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let diagnostics = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      diagnostics += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`tar exited with ${code}: ${diagnostics.trim()}`));
    });
  });
}

async function packSource({ files, release }, archive) {
  const output = path.dirname(archive);
  await mkdir(output, { recursive: true });
  const temporary = await mkdtemp(path.join(output, ".source-"));
  try {
    const directory = path.join(temporary, "input");
    // Archive the bytes already hashed, even if a checkout file changes afterwards.
    for (const [file, bytes] of files) {
      const destination = path.join(directory, file);
      await mkdir(path.dirname(destination), { recursive: true });
      const { mode } = await lstat(path.join(sourceRoot, file));
      await writeFile(destination, bytes, { flag: "wx", mode: mode & 0o777 });
    }
    const archivePath = path.join(temporary, "source.tar.gz");
    await tar(archivePath, directory, release);
    const sourceSha256 = digest(await readFile(archivePath));
    await rename(archivePath, archive);
    console.log(
      `Corresponding Source: ${release.length} files, SHA-256 ${sourceSha256}`,
    );
    return sourceSha256;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function checkVersion(version) {
  if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/.test(version)) {
    throw new Error("HOLOTES_VERSION must be a non-empty version identifier");
  }
}

async function writeBuildInfo(file, info) {
  await writeFile(
    file,
    `${JSON.stringify({ ...info, license: "AGPL-3.0-only" }, null, 2)}\n`,
  );
}

async function packWebSource(snapshot) {
  const output = path.resolve(scriptDirectory, "../dist");
  const packageJson = JSON.parse(snapshot.files.get("frontend/package.json"));
  const version = process.env.HOLOTES_VERSION || packageJson.version;
  checkVersion(version);
  const sourceUrl = process.env.HOLOTES_SOURCE_OFFER_URL || "/source.tar.gz";
  if (!sourceUrl.startsWith("/") || sourceUrl.startsWith("//")) {
    const parsed = URL.parse(sourceUrl);
    if (
      parsed?.protocol !== "https:" ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error(
        "HOLOTES_SOURCE_OFFER_URL must be a root path or HTTPS URL",
      );
    }
  }

  const buildId = digest(await readFile(path.join(output, "index.html")));
  const sourceSha256 = await packSource(
    snapshot,
    path.join(output, "source.tar.gz"),
  );
  await writeBuildInfo(path.join(output, "build-info.json"), {
    version,
    buildId,
    sourceSetId: snapshot.sourceSetId,
    sourceSha256,
    sourceUrl,
  });
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--write-dockerignore") {
    const { release } = await manifest(sourceRoot);
    const contents = dockerignore(release);
    for (const filter of filters) {
      await readSourceFile(sourceRoot, filter);
      await writeFile(path.join(sourceRoot, filter), contents);
    }
  } else if (args.length === 1 && args[0] === "--check") {
    await readSourceSet(sourceRoot);
  } else if (args.length === 2 && args[0] === "--backend-source") {
    const snapshot = await readSourceSet(sourceRoot);
    await packSource(
      snapshot,
      path.join(args[1], "holotes-corresponding-source.tar.gz"),
    );
    await writeFile(
      path.join(args[1], "holotes-source-set.sha256"),
      `${snapshot.sourceSetId}\n`,
    );
  } else if (args.length === 2 && args[0] === "--backend-info") {
    const version = process.env.HOLOTES_VERSION;
    checkVersion(version ?? "");
    const directory = args[1];
    await writeBuildInfo(path.join(directory, "backend-build-info.json"), {
      version,
      buildId: digest(await readFile(path.join(directory, "holotes-server"))),
      sourceSetId: (
        await readFile(
          path.join(directory, "holotes-source-set.sha256"),
          "utf8",
        )
      ).trim(),
      sourceSha256: digest(
        await readFile(
          path.join(directory, "holotes-corresponding-source.tar.gz"),
        ),
      ),
      sourceUrl: "/backend-source.tar.gz",
    });
  } else if (args.length === 0) {
    await packWebSource(await readSourceSet(sourceRoot));
  } else {
    throw new Error("Invalid corresponding-source arguments");
  }
}
