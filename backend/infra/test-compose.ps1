# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
# Requires a local Docker Desktop Linux engine. Owns only the project created here.
param(
    [string]$Docker = 'docker', [string]$Context = 'desktop-linux',
    [switch]$Rebuild, [string]$VerifyImage, [switch]$OnlyRustPostgres, [string]$BackendImage,
    [ValidateSet('Fresh','Upgrade')][string]$TimeZoneCase
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($BackendImage -and $Rebuild) { throw 'Rebuild requires building the backend from source' }
if ($OnlyRustPostgres -and [string]::IsNullOrWhiteSpace($VerifyImage)) { throw 'OnlyRustPostgres requires VerifyImage' }
if ($TimeZoneCase -and !$OnlyRustPostgres) { throw 'TimeZoneCase requires OnlyRustPostgres' }
foreach ($ref in @($VerifyImage,$BackendImage)) {
    if ($ref -and $ref -cnotmatch '^sha256:[a-f0-9]{64}$') { throw 'Prebuilt artifacts require a prepared immutable image ID' }
}
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$project = 'holotes-check-' + [guid]::NewGuid().ToString('N').Substring(0,12)
$image = if ($BackendImage) { $BackendImage } else { "${project}:local" }
$scratch = Join-Path $root ".test-data/$project"
New-Item -ItemType Directory -Force -Path $scratch | Out-Null
$port = 18080
$names = @('HOLOTES_DB_ADMIN_PASSWORD','HOLOTES_DB_RUNTIME_PASSWORD','HOLOTES_DB_MIGRATOR_PASSWORD','HOLOTES_HOST_PORT','HOLOTES_BACKEND_IMAGE','HOLOTES_TLS_FIXTURE')
$saved = @{}
foreach ($key in $names) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$dockerEnvironment = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
$prefix = @('--context',$Context)
$compose = @('compose','--env-file',(Join-Path $root '.env.example'),'-p',$project,'-f',(Join-Path $root 'compose.yaml'),
    '-f',(Join-Path $PSScriptRoot 'compose.test-port.yaml'))
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$bridge = Join-Path (Split-Path $root) 'frontend/scripts/e2e-process-cli.mjs'
$ledgerTool = Join-Path (Split-Path $root) 'frontend/scripts/e2e-postgres.mjs'
$db = $null
$web = $null
$runtimeId = $null
$webCa = Join-Path $scratch 'web-ca.crt'
$runLabel = "org.holotes.compose-check=$project"
$operations = [Collections.Generic.List[object]]::new()
$owned = [Collections.Generic.List[object]]::new()
$cleanupErrors = [Collections.Generic.List[string]]::new()
$primary = $null
$cleanupClock = $null
$engineId = $null
$endpoint = $null
$state = @{ LastInventory = $null; Inventory = $null }
$script:ciPhase = 'engine'
$script:ciPrimary = $null
$script:ciPrimaryProcess = $null
$script:lastResult = $null
$script:ciFailurePhase = $null
$script:ciReport = $null
$script:ciWriteFailed = $false
$script:ciExpectedStatus = $null
$script:ciActualStatus = $null
$script:ciHealth = $null

function Set-CiPhase([string]$Phase) {
    if ($Phase -in @('engine','artifact','db-start','migration','ledger','isolation','foundation','health','roles','persistence','sigterm','tls-positive','tls-negative','cleanup')) {
        $script:ciPhase = $Phase
        if ($Phase -ne 'health') { $script:ciExpectedStatus=$null; $script:ciActualStatus=$null; $script:ciHealth=$null }
    } else { $script:ciPhase = 'unknown' }
}
function Get-CiPhase([string]$Name) {
    if ($Name -match '^Cargo test (postgres_foundation|paired_session_isolation|tz_fresh|tz_miss|tz_success|tz_refresh|tz_empty_upgrade)$') { return 'foundation' }
    if ($Name -match '^HTTPS probe ') { return 'health' }
    if ($Name -match '^artifact ') { return 'artifact' }
    if ($Name -match '^docker ') { if ($script:ciPhase -in @('engine','artifact','db-start','migration','ledger','isolation','foundation','health','roles','persistence','sigterm','tls-positive','tls-negative')) { return $script:ciPhase }; return 'engine' }
    if ($Name -match '^compose ') { if ($script:ciPhase -in @('engine','artifact','db-start','migration','ledger','isolation','foundation','health','roles','persistence','sigterm','tls-positive','tls-negative')) { return $script:ciPhase }; return 'isolation' }
    if ($Name -match 'migration ledger|migration archive|validate migration ledger') { return 'ledger' }
    if ($Name -match 'migration|migrator') { return 'migration' }
    if ($Name -match 'TLS|CA|certificate|HTTPS') { return 'tls-positive' }
    if ($Name -match 'database|PostgreSQL|psql') { return 'db-start' }
    if ($Name -match 'ownership|inventory|label') { return 'isolation' }
    return 'engine'
}
function New-CiPrimary([string]$Kind, [string]$Name, $Result, [string]$TestName) {
    $phaseForFailure = $script:ciPhase
    $exitCode = if ($Result -and $Result.code -is [ValueType] -and $Result.code -isnot [bool] -and $Result.code -isnot [double] -and $Result.code -isnot [decimal] -and $Result.code -ge 0 -and $Result.code -le 255) { [int]$Result.code } else { $null }
    $location = $null
    if ($Result -and $TestName -in @('postgres_foundation','paired_session_isolation','tz_fresh','tz_miss','tz_success','tz_refresh','tz_empty_upgrade')) {
        $text = ([string]$Result.stdout) + "`n" + ([string]$Result.stderr)
        $match = [regex]::Match($text, '(?m)^(?:thread ''[^'']+''(?: \(\d+\))? panicked at |[ \t]*at )(?:(?:[^ \r\n]*[\\/])?(?:backend[\\/])?crates[\\/]server[\\/]tests[\\/]postgres\.rs):(\d+):(\d+):?\s*$')
        [int]$line = 0
        [int]$column = 0
        if ($match.Success -and [int]::TryParse($match.Groups[1].Value,[ref]$line) -and [int]::TryParse($match.Groups[2].Value,[ref]$column) -and $line -ge 1 -and $line -le 1000000 -and $column -ge 1 -and $column -le 100000) { $location = @{ file='backend/crates/server/tests/postgres.rs'; line=$line; column=$column; source='cargo' } }
    }
    $script:ciPrimary = [ordered]@{
        kind=$Kind; id=$null; retry=$null; status=$null; matcher=$null
        file=$(if ($location) {$location.file} else {$null}); line=$(if ($location) {$location.line} else {$null}); column=$(if ($location) {$location.column} else {$null})
        source=$(if ($location) {$location.source} else {$null}); operation=$(if ($Kind -eq 'cargo') { if ($TestName) {'cargo-test'} else {'cargo'} } elseif ($script:ciPhase -eq 'health') {'https-probe'} elseif ($Name -match '^compose (up|start|stop|restart|down|ps|logs|exec|run|build|config)$') { 'compose-' + $Matches[1] } elseif ($Name -match '^docker (info|context|inspect|image|build|run|exec|logs|ps|network|volume|rm|stop|start|wait|kill|update)$') { 'docker-' + $Matches[1] } else {$null}); service=$(if ($script:ciPhase -eq 'db-start') {'db'} elseif ($script:ciPhase -eq 'health') {'server'} else {$null}); exit=$exitCode
        code=$(if ($Result -and $Result.outcome -eq 'timeout') {'timeout'} elseif ($Result -and $Result.outcome -eq 'output-limit') {'output-limit'} elseif ($Result -and $Result.outcome -eq 'spawn-error') {'spawn-error'} else {$null})
        sqlState=$null; health=$script:ciHealth; oomKilled=$null; expectedStatus=$script:ciExpectedStatus; actualStatus=$script:ciActualStatus
        test=$(if ($TestName -in @('postgres_foundation','paired_session_isolation','tz_fresh','tz_miss','tz_success','tz_refresh','tz_empty_upgrade')) {$TestName} else {$null})
    }
    $script:ciFailurePhase = $phaseForFailure
    $script:ciPrimaryProcess = $Result
    if ($Kind -eq 'cargo' -and $Result) {
        $text = ([string]$Result.stdout) + "`n" + ([string]$Result.stderr)
        if ($text -match '(?m)^assertion `[^`]+` failed') { $script:ciPrimary.operation = 'rust-assertion' }
        $sqlStates = [regex]::Matches($text,'(?im)^\s*(?:SQLSTATE|sqlstate)[: =]+([0-9A-Z]{5})(?:\s|$)')
        if ($sqlStates.Count -eq 1) { $script:ciPrimary.sqlState = $sqlStates[0].Groups[1].Value.ToUpperInvariant() }
    }
    if ($TestName) {
        $summary = [regex]::Match(([string]$Result.stdout + "`n" + [string]$Result.stderr), '(?m)^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored;')
        $script:ciReport = [ordered]@{
            state=$(if ($summary.Success) {'valid'} else {'invalid-schema'}); status=$(if ($summary.Success -and $summary.Groups[1].Value -eq 'ok') {'passed'} elseif ($summary.Success) {'failed'} else {'unknown'})
            selected=1; executed=$(if ($summary.Success) {[int]$summary.Groups[2].Value + [int]$summary.Groups[3].Value} else {$null})
            passed=$(if ($summary.Success) {[int]$summary.Groups[2].Value} else {$null}); failed=$(if ($summary.Success) {[int]$summary.Groups[3].Value} else {$null})
            skipped=$(if ($summary.Success) {[int]$summary.Groups[4].Value} else {$null}); unexecuted=$(if ($summary.Success) {0} else {$null}); unexecutedIds=@($(if ($summary.Success) {@()} else {@($TestName)})); lastStarted=$(if ($text -match "(?m)^test $([regex]::Escape($TestName)) \.\.\.") {$TestName} else {$null}); extra=0
            failures=@($(if ($Kind -eq 'cargo' -and $summary.Success -and $summary.Groups[3].Value -ne '0') {@(@{id=$TestName;attempts=1;status='failed';executed=$true;retry=0;durationMs=$(if ($Result.durationMs -is [ValueType] -and $Result.durationMs -isnot [bool] -and $Result.durationMs -isnot [double] -and $Result.durationMs -isnot [decimal]) {[Math]::Min([long]86400000,[Math]::Max([long]0,[long]$Result.durationMs))} else {$null})})} else {@()}))
        }
    }
    [Console]::Error.WriteLine("$($script:ciPhase) failed kind=$Kind$(if ($TestName) {" test=$TestName"})$(if ($location) {" $($location.file):$($location.line):$($location.column)"})$(if ($null -ne $exitCode) {" exit=$exitCode"})")
}
function Write-CiDiagnostic {
    $targetName = if ($env:GITHUB_ACTIONS -ceq 'true') { 'compose.json' } else { 'diagnostics-v1.json' }
    $targetDirectory = if ($env:GITHUB_ACTIONS -ceq 'true' -and $env:RUNNER_TEMP) { Join-Path $env:RUNNER_TEMP 'holotes-public' } else { $scratch }
    try {
        $directoryInfo = [IO.DirectoryInfo]::new($targetDirectory)
        if (!$directoryInfo.Exists -or ($directoryInfo.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'diagnostics-write-failed' }
        $process = $null
        $processResult = $script:ciPrimaryProcess
        if ($processResult -and $script:ciPrimary) {
            $knownSignals = @('SIGTERM','SIGKILL','SIGINT','SIGHUP','SIGQUIT','SIGABRT','SIGSEGV')
            $signal = if ($processResult.signal -in $knownSignals) {$processResult.signal} elseif ($processResult.signal) {'unknown'} else {$null}
            $outcome = if ($processResult.outcome -in @('passed','failed','timeout','output-limit','process-error','termination-unconfirmed')) {$processResult.outcome} elseif ($signal) {'signaled'} else {'unknown'}
            $duration = if ($processResult.durationMs -is [ValueType] -and $processResult.durationMs -isnot [bool] -and $processResult.durationMs -isnot [double] -and $processResult.durationMs -isnot [decimal] -and $processResult.durationMs -ge 0) {[Math]::Min([long]86400000,[long]$processResult.durationMs)} else {0}
            $process = [ordered]@{ outcome=$outcome; code=$(if ($signal) {$null} else {$script:ciPrimary.exit}); signal=$signal; durationMs=$duration; closed=($processResult.closed -eq $true); firstFailure=$(if ($processResult.outcome -in @('timeout','output-limit','spawn-error','process-error','termination-unconfirmed')) {'process'} else {$script:ciPrimary.kind}); interruption=$(if ($processResult.outcome -eq 'timeout') {'timeout'} elseif ($processResult.outcome -eq 'output-limit') {'output-limit'} elseif ($signal) {'signal'} elseif ($processResult.outcome -eq 'termination-unconfirmed') {'unknown'} else {$null}) }
        }
        $report = $script:ciReport
        $unknownOperationCount = @($operations | Where-Object { $_.State -ne 'acknowledged' }).Count
        $remaining = $null
        if ($state.Inventory -and $state.Inventory.Count -eq 4 -and $state.Inventory.Contains('containers') -and $state.Inventory.Contains('probes') -and $state.Inventory.Contains('networks') -and $state.Inventory.Contains('volumes') -and $state.Inventory.containers.Contains('Resources') -and $state.Inventory.probes.Contains('Resources') -and $state.Inventory.networks.Contains('Resources') -and $state.Inventory.volumes.Contains('Resources')) {
            $remaining = [ordered]@{ containers=@($state.Inventory.containers.Resources).Count + @($state.Inventory.probes.Resources).Count; networks=@($state.Inventory.networks.Resources).Count; volumes=@($state.Inventory.volumes.Resources).Count; images=@($owned | Where-Object { $_.Type -eq 'image-tag' -and $_.State -ne 'removed' }).Count }
        }
        $inventoryEmpty = $remaining -and !$remaining.containers -and !$remaining.networks -and !$remaining.volumes -and !$remaining.images
        $cleanupStatus = if ($cleanupErrors.Count -gt 0) {'failed'} elseif (!$started -and $operations.Count -eq 0) {'not-run'} elseif ($verified -and $inventoryEmpty -and $unknownOperationCount -eq 0) {'passed'} else {'unknown'}
        if (!$script:ciPrimary -and $cleanupStatus -eq 'failed') {
            $script:ciPrimary = [ordered]@{ kind='cleanup'; id=$null; retry=$null; status=$null; matcher=$null; file=$null; line=$null; column=$null; source=$null; operation='cleanup'; service=$null; exit=$null; code=$null; sqlState=$null; health=$null; oomKilled=$null; expectedStatus=$null; actualStatus=$null; test=$null }
            $script:ciFailurePhase = 'cleanup'
        }
        [string[]]$cleanupErrorCodes = @()
        if ($cleanupErrors.Count -gt 0) { $cleanupErrorCodes = [string[]]@('docker-error') }
        $cleanup = [ordered]@{ status=$cleanupStatus; confirmed=($cleanupStatus -eq 'passed'); remaining=$remaining; unknownOperations=$unknownOperationCount; errors=$cleanupErrorCodes }
        $phaseValue = if ($script:ciPrimary -and $script:ciFailurePhase) {$script:ciFailurePhase} else {'cleanup'}
        $evidence = [ordered]@{complete=($cleanupStatus -eq 'passed' -and (!$report -or $report.state -eq 'valid'));truncated=$false}
        if ($report -and $report.state -ne 'valid') {$evidence.code='report-invalid'}
        elseif ($script:ciPrimary -and !$report -and !$process) {$evidence.code='diagnostics-incomplete'}
        $value = [ordered]@{ schema=1; stage='compose'; status=$(if (!$script:ciPrimary -and $cleanupStatus -eq 'passed') {'passed'} elseif ($script:ciPrimary) {'failed'} else {'incomplete'}); phase=$phaseValue; process=$process; report=$report; primary=$script:ciPrimary; secondary=@(); cleanup=$cleanup; evidence=$evidence; images=@{verify=$(if ($VerifyImage) {$VerifyImage} else {$null});runtime=$(if ($BackendImage) {$BackendImage} else {$null})} }
        if ($env:GITHUB_SHA -cmatch '^[a-f0-9]{40}$') { $value.commit=$env:GITHUB_SHA }
        if ($env:GITHUB_ACTIONS -ceq 'true') {
            $diagnosticModule = Join-Path (Split-Path $root) 'frontend/scripts/e2e-diagnostics.mjs'
            $verifyPath = Join-Path $env:RUNNER_TEMP 'holotes-public/verify.json'
            $runtimePath = Join-Path $env:RUNNER_TEMP 'holotes-public/runtime.json'
            if ((Test-Path -LiteralPath $verifyPath) -and (Test-Path -LiteralPath $runtimePath)) {
                $verifySource = (& $node $diagnosticModule --source-set-id $verifyPath verify 2>$null | Select-Object -First 1)
                $verifyCode = $LASTEXITCODE
                $runtimeSource = (& $node $diagnosticModule --source-set-id $runtimePath runtime 2>$null | Select-Object -First 1)
                $runtimeCode = $LASTEXITCODE
                if ($verifyCode -eq 0 -and $runtimeCode -eq 0 -and $verifySource -cmatch '^[a-f0-9]{64}$' -and $verifySource -ceq $runtimeSource) { $value.sourceSetId=$verifySource }
            }
        }
        $value.runId=$project.Substring($project.Length - 12)
        $json = ConvertTo-Json -InputObject $value -Depth 10 -Compress
        if ([Text.Encoding]::UTF8.GetByteCount($json) -gt 262144) { throw 'diagnostics-too-large' }
        $path = Join-Path $targetDirectory $targetName
        $temp = Join-Path $targetDirectory ('.compose-' + [guid]::NewGuid().ToString('N') + '.tmp')
        $stream = [IO.FileStream]::new($temp,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
        try { $bytes=[Text.UTF8Encoding]::new($false).GetBytes($json + "`n"); $stream.Write($bytes,0,$bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
        if ($IsLinux) { [IO.File]::SetUnixFileMode($temp,[IO.UnixFileMode]::UserRead -bor [IO.UnixFileMode]::UserWrite) }
        [IO.File]::Move($temp,$path)
    } catch {
        $script:ciWriteFailed = $true
        [Console]::Error.WriteLine('diagnostics-write-failed')
    }
}

function Safe-Text([string]$Text) {
    foreach ($key in $names) {
        if ($key -notmatch 'PASSWORD') { continue }
        $secret = [Environment]::GetEnvironmentVariable($key,'Process')
        if ($secret) { $Text = $Text.Replace($secret, '[redacted]') }
    }
    $Text -replace '(?im)^.*(?:__Host-holotes_|\$argon2id|authorization:|set-cookie:).*$', '[redacted]'
}
function Write-Ownership([System.Collections.IDictionary]$Record) {
    Add-Content -LiteralPath (Join-Path $scratch 'ownership.jsonl') -Value ($Record | ConvertTo-Json -Compress -Depth 7)
}
function Invoke-Bounded([string]$Executable, [string[]]$Arguments, [string]$Phase, [int]$Ms, [string]$InputText) {
    $script:ciPhase = Get-CiPhase $Phase
    if ($cleanupClock) { $Ms = [int][Math]::Min($Ms, 105000 - $cleanupClock.ElapsedMilliseconds) }
    if ($Ms -le 0) { throw "Deadline elapsed for $Phase" }
    $request = @{ executable = $Executable; args = @($Arguments); cwd = $root; ms = $Ms; phase = $Phase }
    if ($InputText) { $request.input = $InputText }
    $old = [Environment]::GetEnvironmentVariable('HOLOTES_PROCESS_REQUEST','Process')
    try {
        $env:HOLOTES_PROCESS_REQUEST = ConvertTo-Json $request -Compress -Depth 4
        $bridgeErrorFile = Join-Path $scratch ('.bridge-' + [guid]::NewGuid().ToString('N') + '.stderr')
        $bridgeOutput = @(& $node $bridge 2> $bridgeErrorFile)
        $bridgeCode = $LASTEXITCODE
        Remove-Item -LiteralPath $bridgeErrorFile -Force -ErrorAction SilentlyContinue
        $responseText = @($bridgeOutput | ForEach-Object { [string]$_ }) -join "`n"
        if ($bridgeCode -ne 0 -or !$responseText) { throw "Process bridge failed for $Phase" }
        try { $response = $responseText | ConvertFrom-Json -ErrorAction Stop }
        catch { throw "Process bridge response failed for $Phase" }
    } finally {
        [Environment]::SetEnvironmentVariable('HOLOTES_PROCESS_REQUEST',$old,'Process')
    }
    $script:lastResult = $response
    $metrics = $response | Select-Object phase,outcome,code,signal,closed,durationMs
    try {
        Add-Content -LiteralPath (Join-Path $scratch 'processes.jsonl') -Value ($metrics | ConvertTo-Json -Compress)
        if ($response.outcome -ne 'passed' -and $Phase -notmatch 'config|inspect') {
            if ($response.stdout) { Add-Content -LiteralPath (Join-Path $scratch 'process-stdout.log') -Value "[$Phase]`n$(Safe-Text $response.stdout)" }
            if ($response.stderr) { Add-Content -LiteralPath (Join-Path $scratch 'process-stderr.log') -Value "[$Phase]`n$(Safe-Text $response.stderr)" }
        }
    } catch { $cleanupErrors.Add("Process diagnostics could not be saved for $Phase") }
    $response
}
function Engine([string[]]$Arguments, [int]$Ms = 15000, [int[]]$Allowed = @(0), [switch]$Raw,
                [string]$Mutation, [string]$Resource = $project, [string]$Phase) {
    if (!$Phase) { $Phase = "docker $($Arguments[0])" }
    if (!$Mutation -and $Arguments[0] -in @('build','run','create','start')) { $Mutation = $Phase }
    $operation = $null
    if ($Mutation) {
        $operation = [ordered]@{ Sequence = $operations.Count + 1; Phase = $Mutation; Resource = $Resource; State = 'pending' }
        $operations.Add($operation)
        Write-Ownership $operation
    }
    $script:ciPhase = Get-CiPhase $Phase
    $result = Invoke-Bounded $Docker ($prefix + $Arguments) $Phase $Ms
    if ($result.outcome -notin @('passed','failed') -or $result.code -notin $Allowed) {
        if ($operation) {
            $operation.State = 'unknown'
            try { Write-Ownership $operation } catch { $cleanupErrors.Add("Ownership diagnostics could not be saved for $Phase") }
        }
        if ($script:ciPrimary -eq $null) {
            $kind = if ($Phase -match '^Cargo test ') {'cargo'} elseif ($Phase -match '^compose ') {'compose'} elseif ($Phase -match 'HTTPS probe|TLS') {'tls'} elseif ($Phase -match 'health|ready') {'readiness'} else {'process'}
            $testName = if ($Phase -match '^Cargo test (postgres_foundation|paired_session_isolation|tz_fresh|tz_miss|tz_success|tz_refresh|tz_empty_upgrade)$') {$Matches[1]} else {$null}
            New-CiPrimary $kind $Phase $result $testName
        }
        throw "$Phase failed ($($result.outcome), exit $($result.code))"
    }
    if ($operation) {
        $operation.State = 'acknowledged'
        Write-Ownership $operation
    }
    if ($Raw) { return $result }
    $result.stdout.TrimEnd()
}
function Compose([string[]]$Arguments, [int]$Ms = 15000, [int[]]$Allowed = @(0), [switch]$Raw) {
    $operation = $Arguments[0]
    $phase = "compose $operation"
    $mutation = if ($operation -in @('up','run','start','build','restart')) { $phase }
    Engine ($compose + $Arguments) -Ms $Ms -Allowed $Allowed -Raw:$Raw -Mutation $mutation -Phase $phase
}
function Invoke-Probe([string[]]$Arguments, [int]$Ms = 15000, [int[]]$Allowed = @(0), [string]$FailureName) {
    $name = "$project-probe-$([guid]::NewGuid().ToString('N'))"
    $owned.Add([ordered]@{ Type = 'container'; Name = $name; State = 'intent'; Label = $runLabel })
    Write-Ownership $owned[$owned.Count - 1]
    $phase = if ($FailureName) { "Cargo test $FailureName" } else { $null }
    try {
        Engine (@('run','--rm','--name',$name,'--label',$runLabel) + $Arguments) -Ms $Ms -Allowed $Allowed -Resource $name -Phase $phase
    } catch {
        if ($FailureName) {
            if ($script:ciPrimary -eq $null) { New-CiPrimary 'cargo' $phase $script:lastResult $FailureName }
        }
        throw
    }
}
function Use-Artifact([string]$Target, [string]$Image, [string]$EngineId) {
    $vars = @{
        HOLOTES_DOCKER = $Docker
        HOLOTES_E2E_DOCKER_CONTEXT = $Context
        HOLOTES_E2E_EXPECT_ENGINE_ID = $EngineId
    }
    if ($Image) {
        if ($Target -eq 'verify') { $vars.HOLOTES_E2E_VERIFY_IMAGE = $Image }
        else { $vars.HOLOTES_E2E_BACKEND_IMAGE = $Image }
    }
    $savedVerifier = @{}
    try {
        $savedVerifier['RUNNER_TEMP'] = [Environment]::GetEnvironmentVariable('RUNNER_TEMP','Process')
        [Environment]::SetEnvironmentVariable('RUNNER_TEMP',$null,'Process')
        foreach ($entry in Get-ChildItem Env:) {
            if ($entry.Name -match '^HOLOTES_(E2E_|BROWSER_TLS_|BANK_BENCH$|RULE_BENCH$|CLEAR_BENCH$)') {
                $savedVerifier[$entry.Name] = $entry.Value
                [Environment]::SetEnvironmentVariable($entry.Name,$null,'Process')
            }
        }
        foreach ($name in $vars.Keys) {
            if (!$savedVerifier.ContainsKey($name)) {
                $savedVerifier[$name] = [Environment]::GetEnvironmentVariable($name,'Process')
            }
            [Environment]::SetEnvironmentVariable($name,$vars[$name],'Process')
        }
        $action = if ($Image) { 'verify-artifact' } else { 'prepare' }
        $ms = if ($Image) { 240000 } else { 1800000 }
        $result = Invoke-Bounded $node @((Join-Path (Split-Path $root) 'frontend/scripts/e2e.mjs'), "--$action=$Target") "artifact $action $Target" $ms
        if ($result.outcome -ne 'passed') { throw "Artifact $action failed ($($result.outcome), exit $($result.code))" }
        $allArtifactLines = @([regex]::Matches($result.stdout, '(?m)^Artifact\s.*$'))
        $match = [regex]::Matches($result.stdout, "(?m)^Artifact $Target (sha256:[a-f0-9]{64}) \((built|available)\)$")
        Assert ($allArtifactLines.Count -eq 1 -and $match.Count -eq 1 -and (!$Image -or ($match[0].Groups[1].Value -ceq $Image -and $match[0].Groups[2].Value -ceq 'available')) -and ($Image -or $match[0].Groups[2].Value -ceq 'built')) 'Artifact confirmation did not return the expected ID'
        $match[0].Groups[1].Value
    } finally {
        foreach ($name in $savedVerifier.Keys) {
            [Environment]::SetEnvironmentVariable($name,$savedVerifier[$name],'Process')
        }
    }
}
function Assert([bool]$Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function Wait-Health([string]$Path, [int]$Status, [string]$Text) {
    $primaryBefore = $script:ciPrimary
    $processBefore = $script:ciPrimaryProcess
    $failurePhaseBefore = $script:ciFailurePhase
    Set-CiPhase 'health'
    $script:ciExpectedStatus = $Status
    $script:ciActualStatus = $null
    $script:ciHealth = 'unknown'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $stage = 'CA acquisition'
        try {
            if (!(Test-Path -LiteralPath $webCa)) {
                $certificate = Engine @('exec',$web,'cat','/data/caddy/pki/authorities/local/root.crt') -Ms 2000
                Assert ($certificate -cmatch '^-----BEGIN CERTIFICATE-----') 'Invalid stand CA'
                Set-Content -LiteralPath $webCa -Value $certificate -Encoding ascii
            }
            $stage = 'TLS or HTTPS probe'
            $response = Invoke-Bounded $node @($ledgerTool,'health',"https://localhost:$port/health/$Path",$webCa) "HTTPS probe $Path" 3000
            if ($response.outcome -cne 'passed') {
                $code = [regex]::Match([string]$response.stderr, "(?m)code: '([A-Z][A-Z0-9_]{1,63})'").Groups[1].Value
                if (!$code -and $response.stderr -match 'HTTPS readiness timeout|AbortError') { $code = 'TIMEOUT' }
                $stage = "TLS or HTTPS probe ($($response.outcome), exit $($response.code), $code)"
                Set-CiPhase 'health'
                throw 'Probe failed'
            }
            $stage = 'invalid probe JSON'
            $evidence = $response.stdout | ConvertFrom-Json
            if ($evidence.status -is [ValueType] -and $evidence.status -isnot [bool] -and $evidence.status -isnot [double] -and $evidence.status -isnot [decimal] -and $evidence.status -ge 100 -and $evidence.status -le 599) {
                $script:ciActualStatus = $evidence.status
                $script:ciHealth = if ($evidence.status -eq $Status -and $evidence.body.Contains($Text)) {'healthy'} else {'unhealthy'}
            }
            $stage = "HTTP $([int]$evidence.status), body or request ID mismatch"
            if ($evidence.status -eq $Status -and $evidence.body.Contains($Text) -and
                $evidence.requestId -cmatch '^[a-f0-9]{32}$') {
                $stage = 'engine or container identity'
                $request = $evidence.requestId
                Assert-PinnedEngine
                $stage = 'web identity'
                Assert ((Owned-Container 'web') -ceq $web) 'Web container changed during readiness'
                $stage = 'server identity or image'
                $backend = Owned-Container 'server' $runtimeId
                $stage = 'backend log correlation'
                $logs = Engine @('logs','--tail','200',$backend) -Ms 2500 -Raw
                foreach ($line in (($logs.stdout + "`n" + $logs.stderr) -split '\r?\n')) {
                    if ($line -notmatch [regex]::Escape($request)) { continue }
                    $event = $line | ConvertFrom-Json -AsHashtable
                    if ($event.fields.message -cne 'http response' -or $event.fields.status -ne $Status -or
                        ($event.span.request_id -cne $request -and !@($event.spans | Where-Object request_id -CEQ $request).Count)) { continue }
                    if ($Path -ceq 'ready' -and $Status -eq 200) {
                        $stage = 'database network identity'
                        $network = (Engine @('inspect','--format','{{json .NetworkSettings.Networks}}',$backend) -Ms 2500) | ConvertFrom-Json -AsHashtable
                        $address = $network["${project}_database"].IPAddress
                        Assert ($address -cmatch '^\d{1,3}(\.\d{1,3}){3}$' -and (Owned-Container 'db') -ceq $script:db) 'Unexpected backend database network'
                        $stage = 'runtime SQL peer lookup'
                        $peer = Admin-Sql "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND usename='holotes_runtime' AND client_addr='$address'::inet AND backend_type='client backend')"
                        $stage = 'missing runtime SQL peer'
                        Assert ($peer -ceq 't') 'Backend has no matching runtime connection'
                    }
                    $script:ciPrimary = $primaryBefore
                    $script:ciPrimaryProcess = $processBefore
                    $script:ciFailurePhase = $failurePhaseBefore
                    return
                }
            }
            $reason = $stage
        } catch {
            Set-CiPhase 'health'
            # Never include raw command output, response bodies or credentials.
            $reason = "$stage ($($_.Exception.GetType().Name), line $($_.InvocationInfo.ScriptLineNumber))"
            if ($_.Exception.Message -cmatch '^docker [a-z]+ failed \([a-z_-]+, exit [0-9-]+\)$') {
                $reason += " $($_.Exception.Message)"
            }
        }
        Start-Sleep -Milliseconds 250
    } while ($clock.ElapsedMilliseconds -lt 35000)
    throw "GET /health/$Path did not return HTTP $Status with $Text. Last failure at $reason"
}
function Admin-Sql([string]$Query) {
    Db-Sql 'holotes_dev' $Query
}
function Db-Sql([string]$Database, [string]$Query) {
    Assert-PinnedEngine
    Assert ($script:db -cmatch '^[a-f0-9]{64}$' -and $Database -cin @('holotes_dev','holotes_foundation_test')) 'Missing disposable PostgreSQL identity'
    $guard = "DO 'BEGIN IF current_database() <> ''$Database'' OR current_user <> ''holotes_bootstrap'' OR session_user <> ''holotes_bootstrap'' THEN RAISE EXCEPTION ''Unexpected disposable SQL connection''; END IF; END'"
    Engine @('exec','-e','PGOPTIONS=-c statement_timeout=14000',$script:db,'psql','-XqAt','-h','/var/run/postgresql','-v','ON_ERROR_STOP=1','-U','holotes_bootstrap','-d',$Database,'-c',$guard,'-c',$Query)
}
function Owned-Container([string]$Service, [string]$ImageId) {
    $container = (Compose @('ps','--all','--quiet',$Service)).Trim()
    Assert ($container -cmatch '^[a-f0-9]{64}$') "Expected one $Service container"
    $observed = (Engine @('inspect','--format','{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.Image}}',$container)).Trim()
    Assert ($observed -cmatch "^$project $Service sha256:[a-f0-9]{64}$" -and (!$ImageId -or $observed -ceq "$project $Service $ImageId")) "Unexpected $Service ownership or image"
    $container
}
function Read-Ledger {
    Set-CiPhase 'ledger'
    $scriptResult = Invoke-Bounded $node @($ledgerTool,'script') 'migration ledger script' 5000
    Assert ($scriptResult.outcome -ceq 'passed') 'Could not load migration ledger script'
    $queryResult = Invoke-Bounded $node @($ledgerTool,'query') 'migration ledger query' 5000
    Assert ($queryResult.outcome -ceq 'passed') 'Could not load migration ledger query'
    $sourceHash = ((Invoke-Probe @('--pull','never','--network','none','--read-only','--cap-drop','ALL',
        '--entrypoint','cat',$runtimeId,'/usr/share/doc/holotes/backend-build-info.json')) | ConvertFrom-Json).sourceSha256
    $output = Invoke-Probe @('--pull','never','--network','none','--read-only','--cap-drop','ALL',
        '--entrypoint','/bin/sh',$runtimeId,'-ec',$scriptResult.stdout)
    $request = @{ image = $runtimeId; sourceHash = $sourceHash; output = $output } | ConvertTo-Json -Compress
    $result = Invoke-Bounded $node @($ledgerTool,'validate') 'validate migration ledger' 5000 $request
    Assert ($result.outcome -ceq 'passed') 'Migration archive does not match the confirmed artifact'
    $ledger = $result.stdout | ConvertFrom-Json
    Write-Ownership ([ordered]@{ Type = 'migration-ledger'; Image = $ledger.image; Archive = $ledger.sourceHash; Versions = $ledger.rows.Count })
    @{ Ledger = $ledger; Query = $queryResult.stdout }
}
function Invoke-Migration($Contract) {
    Set-CiPhase 'migration'
    Assert-PinnedEngine
    Compose @('up','--no-deps','--no-build','--force-recreate','--no-start','migrate') -Ms 60000 | Out-Null
    $migrator = Owned-Container 'migrate' $runtimeId
    $migrationConfig = (Engine @('inspect','--format','{{.State.Status}} {{json .Config.Cmd}}{{range .Config.Env}}{{if or (eq . "HOLOTES_DB_NAME=holotes_dev") (eq . "HOLOTES_DB_HOST=db")}} {{.}}{{end}}{{end}}',$migrator)) -split ' '
    Assert ($migrationConfig[0] -ceq 'created' -and $migrationConfig[1] -ceq '["migrate"]' -and
        $migrationConfig -ccontains 'HOLOTES_DB_NAME=holotes_dev' -and $migrationConfig -ccontains 'HOLOTES_DB_HOST=db') 'Unexpected prepared migrator command or database binding'
    $running = Engine @('ps','-q','--no-trunc','--filter',"label=com.docker.compose.project=$project",'--filter','label=com.docker.compose.service=server')
    Assert (!$running) 'Backend must exit before migration'
    Assert ((Admin-Sql "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid()") -ceq '0') 'PostgreSQL still has disposable runtime clients'
    Engine @('start',$migrator) | Out-Null
    $migrationExit = Engine @('wait',$migrator) -Ms 60000
    Assert ($migrationExit -ceq '0') "Migrator exited with code $migrationExit"
    Assert ((Engine @('inspect','--format','{{.State.Status}} {{.State.ExitCode}} {{.State.Pid}}',$migrator)) -ceq 'exited 0 0') 'Migrator exit is unconfirmed'
    Assert ((((Admin-Sql $Contract.Query) -split '\r?\n') -join "`n") -ceq ($Contract.Ledger.rows -join "`n")) 'Applied migrations differ from the artifact ledger'
    Assert ((Admin-Sql 'SELECT schema_version FROM holotes.system_metadata WHERE singleton') -ceq $Contract.Ledger.version) 'Schema marker differs from the artifact ledger'
}
function Start-Database {
    Set-CiPhase 'db-start'
    Compose @('up','--wait','--wait-timeout','90','--no-deps','db') -Ms 105000 | Out-Null
    $script:db = Owned-Container 'db'
}
function Set-PublishedPort {
    Compose @('up','--no-build','--no-deps','-d','web') -Ms 60000 | Out-Null
    $web = (Compose @('ps','-q','web')).Trim()
    Assert ($web -cmatch '^[a-f0-9]{64}$') 'Expected one web container'
    $result = Engine @('inspect','--format','{{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{json .NetworkSettings.Ports}}',$web)
    $expected = "$project web "
    Assert ($result.StartsWith($expected, [StringComparison]::Ordinal)) 'Published port belongs to a different project'
    $bindings = $result.Substring($expected.Length) | ConvertFrom-Json -AsHashtable
    $https = $bindings['443/tcp']
    $number = 0
    Assert ($https.Count -eq 1 -and $https[0].HostIp -ceq '127.0.0.1' -and [int]::TryParse($https[0].HostPort,[ref]$number) -and
        $number -ge 1 -and $number -le 65535 -and @($bindings.Keys | Where-Object { $_ -ne '443/tcp' -and $bindings[$_] }).Count -eq 0) 'Expected one ephemeral loopback HTTPS binding'
    $script:port = $number
    $script:web = $web
    if (Test-Path -LiteralPath $webCa) { Remove-Item -LiteralPath $webCa }
    $env:HOLOTES_HOST_PORT = [string]$number
}
function Test-RustPostgres([string]$DbContainer) {
    Set-CiPhase 'foundation'
    Assert ($DbContainer -ceq $script:db) 'Unexpected integration database container'
    $owned.Add([ordered]@{ Type = 'database'; Name = 'holotes_foundation_test'; State = 'intent' })
    Admin-Sql 'CREATE DATABASE holotes_foundation_test OWNER holotes_bootstrap TEMPLATE template0 ALLOW_CONNECTIONS false'
    Admin-Sql 'REVOKE ALL ON DATABASE holotes_foundation_test FROM PUBLIC; ALTER DATABASE holotes_foundation_test ALLOW_CONNECTIONS true'
    Db-Sql 'holotes_foundation_test' 'REVOKE ALL ON SCHEMA public FROM PUBLIC; CREATE SCHEMA holotes AUTHORIZATION holotes_migrator; GRANT USAGE ON SCHEMA holotes TO holotes_runtime'
    Admin-Sql 'GRANT CONNECT ON DATABASE holotes_foundation_test TO holotes_migrator, holotes_runtime'
    $tests = @('postgres_foundation','paired_session_isolation')
    if ($TimeZoneCase -eq 'Fresh') { $tests = @('tz_fresh','tz_miss','tz_success','tz_refresh') }
    if ($TimeZoneCase -eq 'Upgrade') { $tests = @('tz_empty_upgrade') }
    foreach ($test in $tests) {
        if ($test -in @('tz_miss','tz_success','tz_refresh')) {
            Compose @('restart','db') -Ms 105000 | Out-Null
            Start-Database
            Assert ($script:db -ceq $DbContainer) 'Database container changed during restart'
        }
        $paired = $test -eq 'paired_session_isolation'
        $dbPort = if ($paired) { 5433 } else { 5432 }
        # Two fresh clusters on loopback inside the disposable DB container.
        # Neither the installed application nor the foundation test DB is reused.
        if ($paired) {
            Assert-PinnedEngine
            $startPair = @'
for port in 5433 5434; do
    data="/tmp/paired-$port"
    mkdir -m 700 "$data"
    initdb -D "$data" -U holotes_bootstrap --auth-local=trust --auth-host=scram-sha-256
    pg_ctl -D "$data" -l "$data/server.log" -o "-h 127.0.0.1 -k $data -p $port" -w start
    export PGHOST="$data" PGPORT="$port" PGUSER=holotes_bootstrap
    createdb holotes_foundation_test
    psql -X -v ON_ERROR_STOP=1 -d holotes_foundation_test -f /opt/holotes/bootstrap.sql
done
'@
            Engine @('exec','--user','postgres',$DbContainer,'sh','-ec',$startPair.Replace("`r","")) -Ms 90000 | Out-Null
        }
        try {
            $output = Invoke-Probe @('--pull','never','--network',"container:$DbContainer",
                '-e',"HOLOTES_TEST_DB_PORT=$dbPort",'-e','HOLOTES_TEST_PEER_PORT=5434','-e','HOLOTES_DB_RUNTIME_PASSWORD','-e','HOLOTES_DB_MIGRATOR_PASSWORD',
                $VerifyImage,'cargo','test','--offline','--locked','-p','holotes-server','--test','postgres',$test,'--','--exact','--ignored','--nocapture') -Ms 1200000 -FailureName $test
        } finally {
            if ($paired) {
                foreach ($portNumber in 5433,5434) {
                    Engine @('exec','--user','postgres',$DbContainer,'pg_ctl','-D',"/tmp/paired-$portNumber",'-w','stop') -Ms 35000 | Out-Null
                }
            }
        }
        if ($output -cnotmatch '(?m)^test result: ok\. 1 passed; 0 failed;') {
            if ($script:ciPrimary -eq $null) {
                New-CiPrimary 'cargo' "Cargo test $test" $script:lastResult $test
                $script:ciPrimary.operation = 'cargo-result-mismatch'
                $script:ciReport.state = 'invalid-schema'
                $script:ciReport.status = 'failed'
            }
            throw "Expected exactly one successful test for $test"
        }
        $testLines = @([regex]::Matches($output, "(?m)^test $([regex]::Escape($test)) \.\.\. ok\s*$"))
        $summaryLines = @([regex]::Matches($output, '(?m)^test result: ok\. 1 passed; 0 failed; (\d+) ignored; (\d+) measured; (\d+) filtered out; finished in ([0-9.]+s)$'))
        if ($testLines.Count -ne 1 -or $summaryLines.Count -ne 1) {
            if ($script:ciPrimary -eq $null) {
                New-CiPrimary 'cargo' "Cargo test $test" $script:lastResult $test
                $script:ciPrimary.operation = 'cargo-result-mismatch'
                $script:ciReport.state = 'invalid-schema'
                $script:ciReport.status = 'failed'
            }
            throw "Expected one unambiguous Cargo result for $test"
        }
        Write-Output $testLines[0].Value
        Write-Output $summaryLines[0].Value
        if ($TimeZoneCase) {
            Set-Content -LiteralPath (Join-Path $scratch "$test.log") -Value (Safe-Text $output)
        }
        $script:ciReport = [ordered]@{ state='valid'; status='passed'; selected=1; executed=1; passed=1; failed=0; skipped=0; unexecuted=0; unexecutedIds=@(); lastStarted=$test; extra=0; failures=@() }
    }
}
function New-TestCertificates {
    $caKey = [Security.Cryptography.RSA]::Create(2048)
    $serverKey = [Security.Cryptography.RSA]::Create(2048)
    $ca = $null
    $cert = $null
    try {
        $sha = [Security.Cryptography.HashAlgorithmName]::SHA256
        $padding = [Security.Cryptography.RSASignaturePadding]::Pkcs1
        $now = [DateTimeOffset]::UtcNow
        $issuer = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=Holotes test CA',$caKey,$sha,$padding)
        $issuer.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true,$false,0,$true))
        $issuer.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign,$true))
        $ca = $issuer.CreateSelfSigned($now.AddMinutes(-5),$now.AddDays(1))
        $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=db',$serverKey,$sha,$padding)
        $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
        $san.AddDnsName('db')
        $request.CertificateExtensions.Add($san.Build())
        $serial = [Security.Cryptography.RandomNumberGenerator]::GetBytes(16)
        $cert = $request.Create($ca,$now.AddMinutes(-1),$now.AddHours(2),$serial)
        [IO.File]::WriteAllText((Join-Path $scratch 'ca.crt'),$ca.ExportCertificatePem() + "`n")
        [IO.File]::WriteAllText((Join-Path $scratch 'server.crt'),$cert.ExportCertificatePem() + "`n")
        [IO.File]::WriteAllText((Join-Path $scratch 'server.key'),$serverKey.ExportPkcs8PrivateKeyPem() + "`n")
    } finally {
        if ($cert) { $cert.Dispose() }
        if ($ca) { $ca.Dispose() }
        $serverKey.Dispose()
        $caKey.Dispose()
    }
}

$resourceKinds = @(
    @{ Name = 'containers'; List = @('ps','-aq','--no-trunc'); Remove = @('rm','-f','-v'); Label = "com.docker.compose.project=$project"; Pattern = '^[a-f0-9]{64}$' },
    @{ Name = 'probes'; List = @('ps','-aq','--no-trunc'); Remove = @('rm','-f','-v'); Label = $runLabel; Pattern = '^[a-f0-9]{64}$' },
    @{ Name = 'networks'; List = @('network','ls','-q','--no-trunc'); Remove = @('network','rm'); Label = "com.docker.compose.project=$project"; Pattern = '^[a-f0-9]{64}$' },
    @{ Name = 'volumes'; List = @('volume','ls','-q'); Remove = @('volume','rm'); Label = "com.docker.compose.project=$project"; Pattern = '^[A-Za-z0-9][A-Za-z0-9_.-]*$' }
)
function Assert-PinnedEngine {
    Assert ($engineId -and (Engine @('info','--format','{{.ID}}') -Ms 4000).Trim() -ceq $engineId) 'Docker Engine identity could not be confirmed'
}
function Read-OwnedInventory {
    $inventory = [ordered]@{}
    $complete = $true
    foreach ($kind in $resourceKinds) {
        try {
            $raw = Engine ($kind.List + @('--filter',"label=$($kind.Label)")) -Ms 3500
            $ids = @($raw -split '\s+' | Where-Object { $_ })
            Assert (!@($ids | Where-Object { $_ -cnotmatch $kind.Pattern }).Count) "Invalid $($kind.Name) inventory"
            $inventory[$kind.Name] = @{ Resources = $ids }
        } catch {
            $complete = $false
            $inventory[$kind.Name] = @{ Error = Safe-Text $_.Exception.Message }
        }
    }
    $state.Inventory = $inventory
    if ($complete) { $state.LastInventory = $inventory }
    $inventory
}
function Remove-OwnedResources {
    Assert-PinnedEngine
    foreach ($service in @('server','db','web','migrate')) {
        try {
            $result = Compose @('logs','--no-color','--tail','2000',$service) -Ms 2500 -Raw
            if ($result.stdout) { Set-Content -LiteralPath (Join-Path $scratch "$service.stdout.log") -Value (Safe-Text $result.stdout) }
            if ($result.stderr) { Set-Content -LiteralPath (Join-Path $scratch "$service.stderr.log") -Value (Safe-Text $result.stderr) }
        } catch { $cleanupErrors.Add((Safe-Text $_.Exception.Message)) }
    }
    try { Compose @('down','--volumes','--remove-orphans') -Ms 35000 | Out-Null }
    catch { $cleanupErrors.Add((Safe-Text $_.Exception.Message)) }
    for ($pass = 0; $pass -lt 2; $pass++) {
        Assert-PinnedEngine
        $inventory = Read-OwnedInventory
        foreach ($kind in $resourceKinds) {
            $ids = $inventory[$kind.Name]['Resources']
            if (!$ids) { continue }
            try { Engine ($kind.Remove + $ids) -Ms 3500 | Out-Null }
            catch { $cleanupErrors.Add((Safe-Text $_.Exception.Message)) }
        }
        Start-Sleep -Milliseconds 250
    }
    Assert-PinnedEngine
    $inventory = Read-OwnedInventory
    $unresolved = @($operations | Where-Object { $_.State -ne 'acknowledged' })
    foreach ($resource in $owned | Where-Object { $_.Type -eq 'image-tag' }) {
        if (@($unresolved | Where-Object { $_.Phase -match 'build' }).Count) { continue }
        $found = Engine @('image','ls','-q','--no-trunc','--filter',"reference=$($resource.Name)") -Ms 3500
        if ($found) {
            Assert ($found -cmatch '^sha256:[a-f0-9]{64}$') 'Invalid temporary image ID'
            Engine @('image','rm',$resource.Name) -Ms 3500 | Out-Null
        }
        $resource.State = 'removed'
    }
    $remaining = @($inventory.Values | Where-Object { $_.ContainsKey('Error') -or $_.Resources.Count })
    if ($remaining.Count -or $unresolved.Count) { throw 'Cleanup unconfirmed: resources or late operations remain unresolved' }
    foreach ($resource in $owned) { $resource.State = 'removed' }
}

$started = $false
try {
    $dockerKeys = '^(DOCKER_(HOST|CONTEXT|TLS|TLS_VERIFY|CERT_PATH|API_VERSION|DEFAULT_PLATFORM|BUILDKIT)|BUILDX_.*|COMPOSE_.*)$'
    foreach ($entry in Get-ChildItem Env:) {
        if ($entry.Name -cmatch $dockerKeys -or ($IsWindows -and $entry.Name -match $dockerKeys)) {
            $dockerEnvironment[$entry.Name] = $entry.Value
            [Environment]::SetEnvironmentVariable($entry.Name,$null,'Process')
        }
    }
    foreach ($key in $names) {
        $value = switch ($key) {
            HOLOTES_HOST_PORT { [string]$port }
            HOLOTES_BACKEND_IMAGE { $image }
            HOLOTES_TLS_FIXTURE { $scratch.Replace('\','/') }
            default { [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24)) }
        }
        [Environment]::SetEnvironmentVariable($key,$value,'Process')
    }
    $endpoint = (Engine @('context','inspect',$Context,'--format','{{.Endpoints.docker.Host}}')).Trim()
    Assert ($endpoint -cmatch '^npipe:/{4}\./pipe/(dockerDesktopLinuxEngine|docker_engine)$|^unix:///(?:[^/\s]+/)*[^/\s]+\.sock$') 'Expected a local Linux engine socket'
    $engineId = (Engine @('info','--format','{{.ID}}')).Trim()
    $prefix = @('--host',$endpoint)
    Assert ($engineId -cmatch '^[a-zA-Z0-9:-]+$' -and (Engine @('info','--format','{{.ID}}')).Trim() -ceq $engineId) 'Docker context and endpoint identify different engines'
    Assert ((Engine @('info','--format','{{.OSType}}')).Trim() -eq 'linux') 'Expected a Linux Docker Engine'
    Write-Ownership ([ordered]@{ RunId = $project; EngineId = $engineId; Endpoint = $endpoint })
    Set-CiPhase 'artifact'
    Compose @('config','--quiet')
    if ($VerifyImage) { Use-Artifact 'verify' $VerifyImage $engineId | Out-Null }
    if (!$OnlyRustPostgres) { $runtimeId = Use-Artifact 'runtime' $BackendImage $engineId }
    Assert ((Engine @('info','--format','{{.ID}}')).Trim() -ceq $engineId) 'Docker Engine changed after preflight'
    $owned.Add([ordered]@{ Type = 'project'; Name = $project; State = 'intent' })
    $started = $true
    if ($OnlyRustPostgres) {
        Start-Database
        Test-RustPostgres $db
        return
    }
    $owned.Add([ordered]@{ Type = 'image-tag'; Name = "${project}-web:latest"; State = 'intent' })
    if ($Rebuild) { $owned.Add([ordered]@{ Type = 'image-tag'; Name = $image; State = 'intent' }) }
    $env:HOLOTES_BACKEND_IMAGE = $runtimeId
    Compose @('build','web') -Ms 1800000
    $contract = Read-Ledger
    Start-Database
    Assert ((Admin-Sql "SELECT to_regclass('holotes._sqlx_migrations') IS NULL") -ceq 't') 'Fresh PostgreSQL already contains a migration ledger'
    Invoke-Migration $contract
    Set-PublishedPort
    Compose @('up','--no-build','--no-deps','-d','server') -Ms 240000
    Wait-Health 'live' 200 'live'
    Wait-Health 'ready' 200 'ready'
    $historyQuery = 'SELECT * FROM holotes._sqlx_migrations ORDER BY version'
    $migrationHistory = (Admin-Sql $historyQuery) -join "`n"
    $oldServer = Owned-Container 'server' $runtimeId
    Set-CiPhase 'persistence'
    Compose @('stop','--timeout','25','server') -Ms 35000 | Out-Null
    Assert ((Engine @('inspect','--format','{{.State.Status}} {{.State.Pid}}',$oldServer)) -ceq 'exited 0') 'Previous backend stop is unconfirmed'
    Invoke-Migration $contract
    Assert (((Admin-Sql $historyQuery) -join "`n") -ceq $migrationHistory) 'Migration history differs after retry'
    Compose @('start','server') | Out-Null
    Wait-Health 'ready' 200 'ready'
    Admin-Sql 'SHOW server_version'
    $marker = (Admin-Sql 'SELECT initialized_at FROM holotes.system_metadata').Trim()
    $server = Owned-Container 'server' $runtimeId
    Assert ((Compose @('exec','-T','server','id','-u')).Trim() -eq '10001') 'Server UID differs'
    Assert ((Engine @('inspect','--format','{{json .NetworkSettings.Ports}}',$db)) -notmatch 'HostPort') 'Database port is published'
    Assert ((Engine @('inspect','--format','{{json .NetworkSettings.Ports}}',$server)) -notmatch 'HostPort') 'Backend port is published'
    Assert ((Engine @('network','inspect','--format','{{.Internal}}',"${project}_database")).Trim() -eq 'true') 'Database network is not internal'
    $dbNetworks = Engine @('inspect','--format','{{len .NetworkSettings.Networks}}',$db)
    Assert ($dbNetworks.Trim() -eq '1') 'Database connected to extra network'
    $dbAddress = (Engine @('inspect','--format','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',$db)).Trim()
    Assert ($dbAddress -match '^\d{1,3}(\.\d{1,3}){3}$') 'Expected a test database IPv4 address'
    $null = Invoke-Probe @('--pull','never','--network',"${project}_web",'--entrypoint','timeout',$runtimeId,'2','bash','-c','exec 3<>/dev/tcp/$1/5432','sh',$dbAddress) -Allowed @(1,124)
    if ($VerifyImage) {
        Test-RustPostgres $db
    }
    Set-CiPhase 'roles'
    $denied = Engine @('exec',$db,'sh','-ec','PGPASSWORD="$HOLOTES_DB_RUNTIME_PASSWORD" exec psql -X -h 127.0.0.1 -U holotes_runtime -d holotes_dev -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -c "$1"','sh','CREATE TABLE holotes.forbidden (id integer)') -Allowed @(1,2,3) -Raw
    Assert (($denied.stdout + $denied.stderr) -match '42501') 'Runtime DDL did not yield insufficient_privilege'
    Admin-Sql 'UPDATE holotes.system_metadata SET schema_version=99'
    Wait-Health 'ready' 503 'schema_incompatible'
    Admin-Sql "UPDATE holotes.system_metadata SET schema_version=$($contract.Ledger.version)"
    Wait-Health 'ready' 200 'ready'
    Compose @('stop','db') -Ms 35000
    Wait-Health 'live' 200 'live'
    Wait-Health 'ready' 503 'database_unavailable'
    Compose @('start','db')
    Wait-Health 'ready' 200 'ready'
    Assert ((Compose @('ps','-q','server')).Trim() -eq $server) 'Server was replaced during database recovery'
    Set-CiPhase 'sigterm'
    Engine @('stop','--signal','SIGTERM','--timeout','20',$server) -Ms 25000
    Assert ((Engine @('wait',$server)).Trim() -eq '0') 'SIGTERM did not end the server with code 0'
    Compose @('down') -Ms 35000
    Start-Database
    Set-PublishedPort
    Compose @('up','--no-build','--no-deps','-d','server') -Ms 240000
    Wait-Health 'ready' 200 'ready'
    Assert ((Admin-Sql 'SELECT initialized_at FROM holotes.system_metadata').Trim() -eq $marker) 'System row was recreated'
    Write-Output 'Compose health, roles, persistence, isolation and SIGTERM checks passed'
    Set-CiPhase 'tls-positive'
    $owned.Add([ordered]@{ Type = 'bind-directory'; Name = $scratch; State = 'intent' })
    New-TestCertificates
    $compose += @('-f',(Join-Path $PSScriptRoot 'compose.tls-test.yaml'))
    Compose @('config','--quiet')
    Start-Database
    Compose @('up','--no-build','--no-deps','-d','server') -Ms 240000
    Wait-Health 'ready' 200 'ready'
    $encrypted = Admin-Sql "SELECT count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid) WHERE usename='holotes_runtime' AND ssl"
    Assert ([int]$encrypted -gt 0) 'No encrypted runtime connection observed'
    $db = (Compose @('ps','-q','db')).Trim()
    $address = (Engine @('inspect','--format','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',$db)).Trim()
    Set-CiPhase 'tls-negative'
    $wrongContainer = "$project-tls-negative"
    $owned.Add([ordered]@{ Type = 'container'; Name = $wrongContainer; State = 'intent' })
    $wrongName = (Compose @('run','--name',$wrongContainer,'-d','--no-deps','-e',"HOLOTES_DB_HOST=$address",'server')).Trim()
    Assert ($wrongName -cmatch '^[a-f0-9]{64}$') 'Expected one TLS negative probe container'
        $live = Engine @('exec',$wrongName,'curl','--retry','5','--retry-connrefused','--fail','--silent','--max-time','2','http://127.0.0.1:8080/health/live')
        Assert ($live -match '"live"') 'Negative-case HTTP process did not start'
        $wrong = Engine @('exec',$wrongName,'curl','--silent','--max-time','3','--write-out','%{http_code}','http://127.0.0.1:8080/health/ready')
        Assert ($wrong -match 'database_unavailable.*503$') 'verify-full accepted a host absent from the certificate'
    Engine @('rm','-f',$wrongName)
    Write-Output 'TLS verify-full accepted the test CA and DNS name, and rejected the database IP'
    if ($Rebuild) {
        $expectedHash = (Invoke-Probe @('--network','none','--entrypoint','sha256sum',$runtimeId,'/usr/local/bin/holotes-server')).Trim()
        Engine @('build','--no-cache','-t',$image,'-f',(Join-Path $root 'Dockerfile'),(Split-Path $root)) -Ms 1800000 -Resource $image
        $rebuiltHash = (Invoke-Probe @('--network','none','--entrypoint','sha256sum',$image,'/usr/local/bin/holotes-server')).Trim()
        Assert ($expectedHash -eq $rebuiltHash) 'Release binary hash differs after a clean rebuild'
        Write-Output "Reproducible release executable: $rebuiltHash"
    }
} catch {
    $primary = $_
    if ($script:ciPrimary -eq $null) {
        $kind = if ($script:ciPhase -eq 'migration' -or $script:ciPhase -eq 'ledger') {'postgres'} elseif ($script:ciPhase -eq 'health') {'readiness'} elseif ($script:ciPhase -like 'tls-*') {'tls'} elseif ($script:ciPhase -eq 'isolation') {'compose'} else {'unknown'}
        $script:ciPrimary = [ordered]@{ kind=$kind; id=$null; retry=$null; status=$null; matcher=$null; file=$null; line=$null; column=$null; source=$null; operation=$(if ($script:ciPhase -eq 'health') {'https-probe'} else {$null}); service=$(if ($script:ciPhase -eq 'health') {'server'} elseif ($script:ciPhase -eq 'db-start') {'db'} else {$null}); exit=$null; code=$null; sqlState=$null; health=$script:ciHealth; oomKilled=$null; expectedStatus=$script:ciExpectedStatus; actualStatus=$script:ciActualStatus; test=$null }
        [Console]::Error.WriteLine("$script:ciPhase failed kind=$kind")
    }
    $script:ciFailurePhase = $script:ciPhase
    throw
} finally {
    Set-CiPhase 'cleanup'
    $verified = !$started
    $cleanupClock = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($started) {
            try {
                Remove-OwnedResources
                $verified = $true
            } catch {
                $cleanupErrors.Add((Safe-Text $_.Exception.Message))
            }
        }
        if ($verified) {
            foreach ($file in @((Join-Path $scratch 'server.key'),(Join-Path $scratch 'server.crt'),(Join-Path $scratch 'ca.crt'),$webCa)) {
                try {
                    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
                } catch {
                    $verified = $false
                    $cleanupErrors.Add((Safe-Text $_.Exception.Message))
                }
            }
        }
        if (!$verified -or $cleanupErrors.Count -or $primary) {
            try {
                $report = [ordered]@{
                    RunId = $project; EngineId = $engineId; Endpoint = $endpoint
                    PrimaryError = $(if ($primary) { Safe-Text $primary.Exception.Message })
                    CleanupErrors = @($cleanupErrors.ToArray())
                    LastKnownInventory = $state.LastInventory; Inventory = $state.Inventory
                    Resources = @($owned.ToArray()); Operations = @($operations.ToArray())
                    RemovalConfirmed = $verified
                    Recovery = 'Verify the exact Engine ID at the pinned endpoint. Check listed labels and temporary tags after outstanding operations settle. Keep the bind directory until all owning containers are confirmed gone.'
                    Selectors = $resourceKinds
                }
                $report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $scratch 'cleanup-recovery.json')
            } catch { $cleanupErrors.Add('Recovery diagnostics could not be saved') }
        }
    } finally {
        foreach ($key in $names) {
            if ($null -eq $saved[$key]) {
                Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue
            } else {
                [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process')
            }
        }
        foreach ($entry in $dockerEnvironment.GetEnumerator()) {
            [Environment]::SetEnvironmentVariable($entry.Key,$entry.Value,'Process')
        }
    }
    Write-CiDiagnostic
    foreach ($message in $cleanupErrors) { [Console]::Error.WriteLine($message) }
    if (!$primary -and !$cleanupErrors.Count -and $script:ciWriteFailed) { throw 'diagnostics-write-failed' }
    if (!$primary -and $cleanupErrors.Count) { throw "Compose runner cleanup failed. See $scratch" }
}
