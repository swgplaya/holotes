// SPDX-License-Identifier: AGPL-3.0-only
// SPDX-FileCopyrightText: 2026 swgplaya
// PowerShell integration: argument validation before any Docker mutation.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
const run = promisify(execFile);
const runner = fileURLToPath(
  new URL("../../backend/infra/test-compose.ps1", import.meta.url),
);
const shell = "pwsh";
const immutable = `sha256:${"a".repeat(64)}`;

test("D2-R04 migration cannot start with a live server or a remaining client", async () => {
  // Load only the two checked-in function definitions. No runner top-level code.
  const script = String.raw`
    Set-StrictMode -Version Latest
    $ErrorActionPreference='Stop'
    $tokens=$null
    $errors=$null
    $ast=[System.Management.Automation.Language.Parser]::ParseFile($env:RUNNER_UNDER_TEST,[ref]$tokens,[ref]$errors)
    if ($errors.Count) { throw 'Parser error' }
    foreach ($name in 'Assert','Set-CiPhase','Invoke-Migration') {
      $fn=$ast.EndBlock.Statements | Where-Object { $_ -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $_.Name -eq $name }
      if (@($fn).Count -ne 1) { throw 'Missing runner function' }
      . ([scriptblock]::Create($fn.Extent.Text))
    }
    $runtimeId='synthetic-runtime'
    $project='holotes-check-synthetic'
    function Assert-PinnedEngine {}
    function Compose($Arguments,$Ms) { if ($Arguments -notcontains '--no-start') { throw 'Unexpected start' } }
    function Owned-Container { 'fixture' }
    function Admin-Sql($query) {
      if ($query -match 'pg_stat_activity') { return $clients }
      if ($query -eq 'ledger') { return $actual }
      throw 'Unexpected SQL'
    }
    function Engine($Arguments) {
      switch ($Arguments[0]) {
        'inspect' { if ($script:starts) { 'exited 0 0' } else { 'created ["migrate"] HOLOTES_DB_NAME=holotes_dev HOLOTES_DB_HOST=db' } }
        'ps' { $running }
        'start' { $script:starts++ }
        'wait' { '0' }
        default { throw 'Unexpected engine operation' }
      }
    }
    $contract=@{Query='ledger';Ledger=@{rows=@('1|aa|t','2|bb|t')}}
    foreach ($case in 'server','client','missing','extra','failed','checksum') {
      $script:starts=0
      $running=''
      $clients='0'
      $actual='1|aa|t'
      $expected='Applied migrations differ from the artifact ledger'
      $count=1
      switch ($case) {
        'server' { $running='alive'; $expected='Backend must exit before migration'; $count=0 }
        'client' { $clients='1'; $expected='PostgreSQL still has disposable runtime clients'; $count=0 }
        'extra' { $actual=@('1|aa|t','2|bb|t','3|cc|t') }
        'failed' { $actual=@('1|aa|t','2|bb|f') }
        'checksum' { $actual=@('1|aa|t','2|cc|t') }
      }
      try { Invoke-Migration $contract; throw 'Accepted invalid migration' }
      catch { if ($_.Exception.Message -cne $expected) { throw } }
      if ($script:starts -ne $count) { throw 'Incorrect migrator start count' }
    }
    'guards passed'
  `;
  const result = await run(
    shell,
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, RUNNER_UNDER_TEST: runner },
      windowsHide: true,
      timeout: 15000,
    },
  );
  assert.equal(result.stdout.trim(), "guards passed");
});

test(
  "C2-R22-01 invalid runner options fail before Docker starts",
  { timeout: 20000 },
  async () => {
    for (const [args, expected] of [
      [["-OnlyRustPostgres"], /OnlyRustPostgres requires VerifyImage/],
      [
        ["-BackendImage", "latest"],
        /Prebuilt artifacts require a prepared immutable image ID/,
      ],
      [
        ["-VerifyImage", "latest"],
        /Prebuilt artifacts require a prepared immutable image ID/,
      ],
      [
        ["-VerifyImage", immutable, "-BulkCase", "Contract"],
        /BulkCase requires OnlyRustPostgres/,
      ],
      [
        [
          "-VerifyImage",
          immutable,
          "-OnlyRustPostgres",
          "-BulkCase",
          "Contract",
          "-TimeZoneCase",
          "Fresh",
        ],
        /BulkCase requires OnlyRustPostgres and cannot be combined with/,
      ],
      [
        ["-BackendImage", immutable, "-Rebuild"],
        /Rebuild requires building the backend from source/,
      ],
    ]) {
      await assert.rejects(
        run(
          shell,
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-File",
            runner,
            ...args,
          ],
          { timeout: 4000, windowsHide: true },
        ),
        (error) => {
          assert.notEqual(error.code, 0);
          assert.match(error.stderr, expected);
          return true;
        },
      );
    }
  },
);

test(
  "C2-R22-02 and C2-R25-03 PowerShell fresh/retry lifecycle and PostgreSQL TLS overlay",
  { timeout: 2400000 },
  async () => {
    const runtime = process.env.HOLOTES_C2_RUNTIME_ID;
    const verify = process.env.HOLOTES_C2_VERIFY_ID;
    assert.match(
      runtime ?? "",
      /^sha256:[a-f0-9]{64}$/,
      "A prepared isolated runtime image ID is required",
    );
    assert.match(verify ?? "", /^sha256:[a-f0-9]{64}$/);
    const args = [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-File",
      runner,
      "-BackendImage",
      runtime,
    ];
    args.push("-VerifyImage", verify);
    // test-compose.ps1 creates and labels its own Compose project and performs
    // fresh ledger, retry, stop, TLS verify-full and scoped cleanup assertions.
    const result = await run(shell, args, {
      timeout: 2300000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    assertFoundation(result.stdout);
    assert.match(
      result.stdout,
      /Compose health, roles, persistence, isolation and SIGTERM checks passed/,
    );
    assert.match(
      result.stdout,
      /TLS verify-full accepted the test CA and DNS name, and rejected the database IP/,
    );
  },
);

test(
  "C2-R22-03 PowerShell OnlyRustPostgres remains available",
  { timeout: 1500000 },
  async () => {
    const verify = process.env.HOLOTES_C2_VERIFY_ID;
    assert.match(
      verify ?? "",
      /^sha256:[a-f0-9]{64}$/,
      "A prepared isolated verify image ID is required",
    );
    const result = await run(
      shell,
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-File",
        runner,
        "-VerifyImage",
        verify,
        "-OnlyRustPostgres",
      ],
      { timeout: 1400000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    );
    assertFoundation(result.stdout);
  },
);

function assertFoundation(output) {
  assert.equal(
    output.match(/^test postgres_foundation \.\.\. ok\r?$/gm)?.length,
    1,
  );
  assert.match(output, /^test result: ok\. 1 passed; 0 failed; 0 ignored;/m);
  assert.doesNotMatch(output, /^test .*v9 .*\.\.\. ok/m);
}
