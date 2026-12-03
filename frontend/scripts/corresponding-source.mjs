// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const sourceRoot = path.resolve(scriptDirectory, "../..");
const outputDirectory = path.resolve(scriptDirectory, "../dist");
const archivePath = path.join(outputDirectory, "source.tar.gz");
const files = (
  await readFile(path.join(sourceRoot, "SOURCE_FILES.txt"), "utf8")
)
  .trimEnd()
  .split(/\r?\n/);
const sourceSet = createHash("sha256");
for (const file of files) {
  if (
    !/^[a-zA-Z0-9._/-]+$/.test(file) ||
    file
      .split("/")
      .some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid source manifest path: ${file}`);
  }
  let absolute = sourceRoot;
  for (const segment of file.split("/")) {
    absolute = path.join(absolute, segment);
    if ((await lstat(absolute)).isSymbolicLink()) {
      throw new Error(`Refusing symlink in source offer: ${file}`);
    }
  }
  if (!(await lstat(absolute)).isFile()) {
    throw new Error(`Expected source file: ${file}`);
  }
  const hash = createHash("sha256")
    .update(await readFile(absolute))
    .digest("hex");
  sourceSet.update(`${hash}  ${file}\n`);
}
await mkdir(outputDirectory, { recursive: true });
await rm(archivePath, { force: true });
await new Promise((resolve, reject) => {
  const child = spawn(
    "tar",
    ["-czf", archivePath, "-C", sourceRoot, ...files],
    { shell: false, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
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

const archive = await readFile(archivePath);
const sourceSha256 = createHash("sha256").update(archive).digest("hex");
const packageJson = JSON.parse(
  await readFile(path.join(scriptDirectory, "../package.json"), "utf8"),
);
const version = process.env.HOLOTES_VERSION || packageJson.version;
if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/.test(version)) {
  throw new Error("HOLOTES_VERSION must be a non-empty version identifier");
}

const sourceUrl = process.env.HOLOTES_SOURCE_OFFER_URL || "/source.tar.gz";
if (!sourceUrl.startsWith("/") || sourceUrl.startsWith("//")) {
  let parsed;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    throw new Error(
      "HOLOTES_SOURCE_OFFER_URL must be a root path or HTTPS URL",
    );
  }
  if (
    parsed.protocol !== "https:" ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error(
      "HOLOTES_SOURCE_OFFER_URL must be a root path or HTTPS URL",
    );
  }
}

await writeFile(
  path.join(outputDirectory, "build-info.json"),
  `${JSON.stringify(
    {
      version,
      buildId: createHash("sha256")
        .update(await readFile(path.join(outputDirectory, "index.html")))
        .digest("hex"),
      sourceSetId: sourceSet.digest("hex"),
      sourceSha256,
      license: "AGPL-3.0-only",
      sourceUrl,
    },
    null,
    2,
  )}\n`,
);
console.log(
  `Corresponding Source: ${files.length} files, SHA-256 ${sourceSha256}`,
);
