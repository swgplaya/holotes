# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
# Windows integration test. Start a fresh cluster using installed PostgreSQL binaries.
param(
    [Parameter(Mandatory)][string]$PgBin,
    [string]$Cargo = 'cargo',
    [switch]$Release
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$dataRoot = Join-Path $root '.test-data'
$run = Join-Path $dataRoot ([guid]::NewGuid().ToString('N'))
$cluster = Join-Path $run 'cluster'
$adminSecret = Join-Path $run 'init-password'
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

$started = $false
New-Item -ItemType Directory -Path $run -Force | Out-Null
try {
    foreach ($key in $variables | Where-Object { $_ -like 'PG*' }) {
        [Environment]::SetEnvironmentVariable($key,$null,'Process')
    }
    $env:PGPASSWORD = New-TestPassword
    $env:HOLOTES_DB_RUNTIME_PASSWORD = New-TestPassword
    $env:HOLOTES_DB_MIGRATOR_PASSWORD = New-TestPassword
    [IO.File]::WriteAllText($adminSecret, $env:PGPASSWORD)
    Invoke-Checked (Join-Path $PgBin 'initdb.exe') @('-D',$cluster,'-U','holotes_bootstrap','-A','scram-sha-256','--no-locale','-E','UTF8',"--pwfile=$adminSecret")
    Remove-Item -LiteralPath $adminSecret
    $reservation = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $reservation.Start()
    try { $port = $reservation.LocalEndpoint.Port } finally { $reservation.Stop() }
    $options = "-h 127.0.0.1 -p $port"
    Invoke-Checked (Join-Path $PgBin 'pg_ctl.exe') @('-D',$cluster,'-l',(Join-Path $run 'postgres.log'),'-o',$options,'-w','start')
    $started = $true
    $connect = @('-X','-w','-h','127.0.0.1','-p',"$port",'-U','holotes_bootstrap','-v','ON_ERROR_STOP=1')
    Invoke-Checked (Join-Path $PgBin 'psql.exe') ($connect + @('-d','postgres','-c','CREATE DATABASE holotes_foundation_test'))
    Invoke-Checked (Join-Path $PgBin 'psql.exe') ($connect + @('-d','holotes_foundation_test','-1','-f',(Join-Path $PSScriptRoot 'bootstrap.sql')))
    $env:HOLOTES_TEST_DB_PORT = "$port"
    Push-Location $root
    try {
        $arguments = @('test','--locked','-p','holotes-server','--test','postgres')
        if ($Release) { $arguments += '--release' }
        Invoke-Checked $Cargo ($arguments + @('postgres_foundation','--','--exact','--ignored','--nocapture'))
    } finally { Pop-Location }
} finally {
    try {
        if (Test-Path -LiteralPath $adminSecret) { Remove-Item -LiteralPath $adminSecret }
        if ($started -or (Test-Path -LiteralPath (Join-Path $cluster 'postmaster.pid'))) {
            Invoke-Checked (Join-Path $PgBin 'pg_ctl.exe') @('-D',$cluster,'-m','fast','-w','stop')
        }
    } finally {
        foreach ($key in $variables) {
            [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process')
        }
    }
}
