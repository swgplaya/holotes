// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya

import { execute, interrupted, stage } from "./e2e-process.mjs";

try {
  const { executable, args, cwd, ms, phase, input } = JSON.parse(
    process.env.HOLOTES_PROCESS_REQUEST,
  );
  delete process.env.HOLOTES_PROCESS_REQUEST;
  const main = interrupted();
  const result = await execute(
    executable,
    args,
    { cwd, input, limit: 8 * 1024 * 1024 },
    stage(ms, main),
    phase,
  );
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
