// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { execute, interrupted, stage } from "./e2e-process.mjs";
import { artifactChannel, withArtifactResult } from "./e2e-diagnostics.mjs";

try {
  const { executable, args, cwd, ms, phase, input, artifact } = JSON.parse(
    process.env.HOLOTES_PROCESS_REQUEST,
  );
  delete process.env.HOLOTES_PROCESS_REQUEST;
  const main = interrupted();
  const budget = stage(ms, main);
  const run = (env) =>
    execute(
      executable,
      args,
      { cwd, input, env, limit: 8 * 1024 * 1024 },
      budget,
      phase,
    );
  const result = artifact
    ? await withArtifactResult(
        artifact.directory,
        artifact.target,
        { id: artifact.id, state: artifact.id ? "available" : "built" },
        (directory) => run({ ...process.env, [artifactChannel]: directory }),
      )
    : await run();
  console.log(JSON.stringify(result));
} catch {
  console.log(
    JSON.stringify({
      outcome: "bridge-error",
      code: null,
      stdout: "",
      stderr: "",
      closed: false,
    }),
  );
}
