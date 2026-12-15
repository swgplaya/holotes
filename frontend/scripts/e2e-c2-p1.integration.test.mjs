// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// C2-R05-05: full CI-equivalent integration path; never uses OnlyRustPostgres.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const execute = promisify(execFile);
const runner = fileURLToPath(
  new URL("../../backend/infra/test-compose.ps1", import.meta.url),
);

test(
  "C2-R05-05 full fresh migration and Verify path",
  { timeout: 2400000 },
  async () => {
    const runtime = process.env.HOLOTES_C2_RUNTIME_ID;
    const verify = process.env.HOLOTES_C2_VERIFY_ID;
    assert.match(
      runtime ?? "",
      /^sha256:[a-f0-9]{64}$/,
      "Prepared runtime image ID required",
    );
    assert.match(
      verify ?? "",
      /^sha256:[a-f0-9]{64}$/,
      "Prepared Verify image ID required",
    );
    const context =
      process.env.HOLOTES_C2_DOCKER_CONTEXT ??
      (process.platform === "win32" ? "desktop-linux" : "default");
    assert.match(context, /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
    const { stdout } = await execute(
      "pwsh",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        runner,
        "-Context",
        context,
        "-BackendImage",
        runtime,
        "-VerifyImage",
        verify,
      ],
      { timeout: 2300000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    assert.match(stdout, /^test postgres_foundation \.\.\. ok\r?$/m);
    assert.match(stdout, /^test result: ok\. 1 passed; 0 failed; 0 ignored;/m);
    assert.match(
      stdout,
      /Compose health, roles, persistence, isolation and SIGTERM checks passed/,
    );
  },
);
