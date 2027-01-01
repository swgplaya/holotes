# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
# Windows local profile. Each selected group gets its own fresh cluster.
param(
    [Parameter(Mandatory)][string]$PgBin,
    [string]$Cargo = 'cargo',
    [switch]$Release
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
. (Join-Path $PSScriptRoot 'postgres-test-plan.ps1')
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dataRoot = Join-Path $root '.test-data'
$run = Join-Path $dataRoot ([guid]::NewGuid().ToString('N'))
$variables = @('PGPASSWORD','HOLOTES_DB_RUNTIME_PASSWORD','HOLOTES_DB_MIGRATOR_PASSWORD','HOLOTES_TEST_DB_PORT')
$variables += @(Get-ChildItem Env: | Where-Object Name -Like 'PG*' | Select-Object -ExpandProperty Name)
$variables = $variables | Select-Object -Unique
$previous = @{}
foreach ($key in $variables) { $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process') }

function New-TestPassword {
    [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
}
function Invoke-Checked([string]$File, [string[]]$Arguments) {
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Command failed: $([IO.Path]::GetFileName($File)) (exit $LASTEXITCODE)" }
}

function Invoke-LocalPostgresTest([string]$TestName) {
    $directory = Join-Path $run $TestName
    $cluster = Join-Path $directory 'cluster'
    $adminSecret = Join-Path $directory 'init-password'
    $database = Get-PostgresTestDatabase $TestName
    $started = $false
    $stopFailure = $null
    New-Item -ItemType Directory -Path $directory -Force | Out-Null
    $env:PGPASSWORD = New-TestPassword
    $env:HOLOTES_DB_RUNTIME_PASSWORD = New-TestPassword
    $env:HOLOTES_DB_MIGRATOR_PASSWORD = New-TestPassword
    try {
        [IO.File]::WriteAllText($adminSecret, $env:PGPASSWORD)
        Invoke-Checked (Join-Path $PgBin 'initdb.exe') @('-D',$cluster,'-U','holotes_bootstrap','-A','scram-sha-256','--no-locale','-E','UTF8',"--pwfile=$adminSecret") | Out-Host
        Remove-Item -LiteralPath $adminSecret
        $reservation = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        $reservation.Start()
        try { $port = $reservation.LocalEndpoint.Port } finally { $reservation.Stop() }
        $options = "-h 127.0.0.1 -p $port"
        Invoke-Checked (Join-Path $PgBin 'pg_ctl.exe') @('-D',$cluster,'-l',(Join-Path $directory 'postgres.log'),'-o',$options,'-w','start') | Out-Host
        $started = $true
        $connect = @('-X','-w','-h','127.0.0.1','-p',"$port",'-U','holotes_bootstrap','-v','ON_ERROR_STOP=1')
        Invoke-Checked (Join-Path $PgBin 'psql.exe') ($connect + @('-d','postgres','-c',"CREATE DATABASE $database")) | Out-Host
        Invoke-Checked (Join-Path $PgBin 'psql.exe') ($connect + @('-d',$database,'-1','-f',(Join-Path $PSScriptRoot 'bootstrap.sql'))) | Out-Host
        $env:HOLOTES_TEST_DB_PORT = "$port"
        $arguments = @('test','--locked','-p','holotes-server','--test','postgres')
        if ($Release) { $arguments += '--release' }
        $stderr = Join-Path $directory 'cargo.stderr.log'
        $stdout = @(& $Cargo @arguments $TestName -- --exact --ignored --nocapture 2> $stderr) -join "`n"
        $code = $LASTEXITCODE
        $result = @{
            stdout=$stdout; stderr=[IO.File]::ReadAllText($stderr); code=$code; closed=$true; signal=$null
            outcome=$(if ($code -eq 0) {'passed'} else {'failed'})
        }
        $report = Read-PostgresTestResult $TestName $result
        if (!$report) { throw "Expected one unambiguous Cargo result for $TestName" }
        $results[$TestName] = $report.Status
        if ($report.Status -eq 'failed') {
            Set-Content -LiteralPath (Join-Path $directory 'cargo.stdout.log') -Value $stdout
        }
    } finally {
        if (Test-Path -LiteralPath $adminSecret) { Remove-Item -LiteralPath $adminSecret }
        if ($started -or (Test-Path -LiteralPath (Join-Path $cluster 'postmaster.pid'))) {
            try { Invoke-Checked (Join-Path $PgBin 'pg_ctl.exe') @('-D',$cluster,'-m','fast','-w','stop') | Out-Host }
            catch {
                $stopFailure = $_
                [Console]::Error.WriteLine("PostgreSQL stop unconfirmed for $TestName")
            }
        }
    }
    if ($stopFailure) { throw $stopFailure }
    $report
}

$results = [ordered]@{}
foreach ($test in Get-PostgresTestPlan 'Local') { $results[$test] = $null }
Write-Output 'Local Windows profile excludes paired, time-zone and Unix-only process recovery checks'
Push-Location $root
try {
    foreach ($key in $variables | Where-Object { $_ -like 'PG*' }) {
        [Environment]::SetEnvironmentVariable($key,$null,'Process')
    }
    foreach ($test in @($results.Keys)) {
        $result = Invoke-LocalPostgresTest $test
        Write-Output $result.TestLine
        Write-Output $result.SummaryLine
    }
    if ($results.Values -contains 'failed') { throw 'PostgreSQL test series failed' }
} finally {
    Pop-Location
    foreach ($key in $variables) {
        [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
    }
    $executed = @($results.Values | Where-Object { $_ }).Count
    $failed = @($results.Values | Where-Object { $_ -eq 'failed' }).Count
    Write-Output "PostgreSQL local profile: selected=$($results.Count) executed=$executed failed=$failed without-confirmed-result=$($results.Count - $executed)"
}
