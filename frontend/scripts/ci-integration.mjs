// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { spawn } from "node:child_process";
import { lstat, mkdir, open, appendFile } from "node:fs/promises";
import { constants } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  artifactChannel,
  finalizePublicDiagnostics,
  withArtifactResult,
} from "./e2e-diagnostics.mjs";
import { imageIdPattern } from "./e2e-plan.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const env = { ...process.env };
for (const name of [
  "GITHUB_OUTPUT",
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
  artifactChannel,
])
  delete env[name];

function run(executable, args, cwd, childEnv) {
  return new Promise((resolve) => {
    const child = spawn(executable, args, {
      cwd,
      env: childEnv,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.once("close", (code, signal) =>
      resolve({
        outcome: code === 0 && !signal ? "passed" : "failed",
        code:
          code >= 0 && code !== null
            ? code
            : constants.signals[signal]
              ? 128 + constants.signals[signal]
              : 1,
      }),
    );
  });
}

function requireSuccess(label, result) {
  if (result.outcome !== "passed")
    throw new Error(`${label} failed exit=${result.code}`, {
      cause: result.code,
    });
}

function imageId(value) {
  if (value?.length !== 71 || !imageIdPattern.test(value))
    throw new Error("invalid-image-id");
  return value;
}

async function marked(directory, stage, child) {
  const marker = await open(join(directory, stage + ".json"), "wx", 0o600);
  try {
    await marker.writeFile('{"state":"started"}\n');
    const result = await child();
    await marker.truncate(0);
    await marker.write(
      JSON.stringify({ state: "finished", exit: result.code }) + "\n",
      0,
    );
    return result;
  } finally {
    await marker.close();
  }
}

const [action, ...extra] = process.argv.slice(2);
try {
  if (extra.length || !process.env.RUNNER_TEMP)
    throw new Error("invalid-ci-integration-invocation");
  const temporary = process.env.RUNNER_TEMP;
  const incoming = join(temporary, "holotes-public");
  const stages = join(temporary, "holotes-stages");
  const upload = join(temporary, "holotes-upload");
  const compose = [
    "-NoLogo",
    "-NoProfile",
    "-File",
    "./backend/infra/test-compose.ps1",
    "-Context",
    "default",
  ];
  switch (action) {
    case "init":
      await lstat(upload).then(
        () => {
          throw new Error("diagnostics-write-failed");
        },
        (error) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
      await mkdir(incoming, { mode: 0o700 });
      await mkdir(stages, { mode: 0o700 });
      break;
    case "prepare": {
      const outputs = [];
      for (const target of ["verify", "runtime"]) {
        const result = await withArtifactResult(
          temporary,
          target,
          {},
          (directory) =>
            marked(stages, target, () =>
              run(
                process.execPath,
                ["frontend/scripts/e2e.mjs", `--prepare=${target}`],
                root,
                {
                  ...env,
                  [artifactChannel]: directory,
                },
              ),
            ),
        );
        requireSuccess(
          result.stderr ? `${target} artifact result` : `${target} prepare`,
          result,
        );
        outputs.push(`${target}=${result.artifact}\n`);
      }
      await appendFile(process.env.GITHUB_OUTPUT, outputs.join(""));
      break;
    }
    case "postgres": {
      const verify = imageId(env.HOLOTES_CI_VERIFY_ID);
      for (const [option, profile] of [
        ["BulkCase", "Contract"],
        ["BulkCase", "Rollback"],
        ["TimeZoneCase", "Fresh"],
        ["TimeZoneCase", "Upgrade"],
      ]) {
        const name = `${option} ${profile}`;
        const result = await run(
          "pwsh",
          [
            ...compose,
            "-VerifyImage",
            verify,
            "-OnlyRustPostgres",
            `-${option}`,
            profile,
          ],
          root,
          { ...env, GITHUB_ACTIONS: "false" },
        );
        requireSuccess(name, result);
        console.log(`${name} passed`);
      }
      break;
    }
    case "compose": {
      const verify = imageId(env.HOLOTES_CI_VERIFY_ID);
      const runtime = imageId(env.HOLOTES_CI_RUNTIME_ID);
      requireSuccess(
        "compose runner",
        await marked(stages, "compose", () =>
          run(
            "pwsh",
            [...compose, "-VerifyImage", verify, "-BackendImage", runtime],
            root,
            env,
          ),
        ),
      );
      break;
    }
    case "browser":
      imageId(env.HOLOTES_E2E_BACKEND_IMAGE);
      requireSuccess(
        "e2e runner",
        await marked(stages, "e2e", () =>
          run("npm", ["run", "test:compose"], join(root, "frontend"), env),
        ),
      );
      break;
    case "finalize":
      await finalizePublicDiagnostics(incoming, upload, true, stages);
      await appendFile(process.env.GITHUB_OUTPUT, "ready=true\n");
      break;
    default:
      throw new Error("invalid-ci-integration-invocation");
  }
} catch (error) {
  const childExit = Number.isInteger(error.cause);
  console.error(
    childExit
      ? error.message
      : `${action === "finalize" ? "diagnostics-finalization" : "ci-integration"}-failed exit=1`,
  );
  process.exitCode = childExit ? error.cause : 1;
}
