# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
# Partial evidence only: executes the existing SQLx v9 -> current PostgreSQL test.
# It does not execute the NEW image migrator or constitute a two-image upgrade.
param(
  [Parameter(Mandatory)][string]$Docker,
  [Parameter(Mandatory)][string]$Endpoint,
  [Parameter(Mandatory)][string]$EngineId,
  [Parameter(Mandatory)][string]$EvidenceDirectory
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($EngineId -cnotmatch '^[A-Za-z0-9:-]+$' -or $Endpoint -cnotmatch '^npipe:////\./pipe/(dockerDesktopLinuxEngine|docker_engine)$') { throw 'Expected an explicit local Windows Docker Engine' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '../../backend')).Path
$run = 'holotes-p16-' + [guid]::NewGuid().ToString('N').Substring(0,12)
$network = "$run-net"
$name = "$run-db"
$label = "org.holotes.p16=$run"
$container = $null
$networkId = $null
$primary = $null
$cleanup = [Collections.Generic.List[string]]::new()
$names = @('POSTGRES_PASSWORD','POSTGRES_USER','POSTGRES_DB','HOLOTES_DB_RUNTIME_PASSWORD','HOLOTES_DB_MIGRATOR_PASSWORD','HOLOTES_TEST_DB_PORT')
$previous = @{}
foreach ($key in $names) { $previous[$key] = [Environment]::GetEnvironmentVariable($key,'Process') }
New-Item -ItemType Directory -Force -Path $EvidenceDirectory | Out-Null
function Invoke-Engine([string[]]$Arguments) {
  $output = & $Docker --host $Endpoint @Arguments 2>&1
  if ($LASTEXITCODE -ne 0) {
    $failureExit = $LASTEXITCODE
    $safe = ($output -join "`n")
    foreach ($key in @('POSTGRES_PASSWORD','HOLOTES_DB_RUNTIME_PASSWORD','HOLOTES_DB_MIGRATOR_PASSWORD')) {
      $secret = [Environment]::GetEnvironmentVariable($key,'Process')
      if ($secret) { $safe = $safe.Replace($secret,'[redacted]') }
    }
    Set-Content -LiteralPath (Join-Path $EvidenceDirectory 'docker-error.log') -Value $safe -Encoding utf8
    throw "Docker $($Arguments[0]) failed with exit $failureExit"
  }
  return ($output -join "`n").Trim()
}
function Confirm-Engine {
  if ((Invoke-Engine @('info','--format','{{.ID}}')) -cne $EngineId) { throw 'Docker Engine identity changed' }
}
try {
  $env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
  $env:HOLOTES_DB_RUNTIME_PASSWORD = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
  $env:HOLOTES_DB_MIGRATOR_PASSWORD = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
  $env:POSTGRES_USER = 'holotes_bootstrap'
  $env:POSTGRES_DB = 'holotes_foundation_test'
  Confirm-Engine
  $image='sha256:f8b826440669ad283328d2ac8326682539eddd91867904ad5abf4ec19269d241'
  if ((Invoke-Engine @('image','inspect','--format','{{.Id}}',$image)) -cne $image) { throw 'PostgreSQL image ID mismatch' }
  $networkId = Invoke-Engine @('network','create','--label',$label,$network)
  if ($networkId -cnotmatch '^[a-f0-9]{64}$') { throw 'Network identity unconfirmed' }
  Confirm-Engine
  $container = Invoke-Engine @('create','--name',$name,'--label',$label,'--network',$network,'-p','127.0.0.1::5432','-e','POSTGRES_PASSWORD','-e','POSTGRES_USER','-e','POSTGRES_DB','-e','HOLOTES_DB_RUNTIME_PASSWORD','-e','HOLOTES_DB_MIGRATOR_PASSWORD',$image)
  if ($container -cnotmatch '^[a-f0-9]{64}$') { throw 'Container identity unconfirmed' }
  if ((Invoke-Engine @('inspect','--format','{{.Id}} {{.Image}} {{index .Config.Labels "org.holotes.p16"}}',$container)) -cne "$container $image $run") { throw 'Database ownership or image mismatch' }
  Confirm-Engine
  Invoke-Engine @('start',$container) | Out-Null
  $clock=[Diagnostics.Stopwatch]::StartNew()
  $ready=$false
  while ($clock.Elapsed.TotalSeconds -lt 60) {
    # The entrypoint's temporary initdb server listens on a Unix socket only;
    # the final server must accept TCP before the external test may connect.
    & $Docker --host $Endpoint exec $container pg_isready -h 127.0.0.1 -U holotes_bootstrap -d holotes_foundation_test *> $null
    if ($LASTEXITCODE -eq 0) { $ready=$true; break }
    Start-Sleep -Milliseconds 500
  }
  if (!$ready) { throw 'Isolated PostgreSQL readiness timed out' }
  Confirm-Engine
  Invoke-Engine @('cp',(Join-Path $root 'infra/bootstrap.sql'),"${container}:/tmp/holotes-bootstrap.sql") | Out-Null
  Invoke-Engine @('exec',$container,'psql','-X','-v','ON_ERROR_STOP=1','-U','holotes_bootstrap','-d','holotes_foundation_test','-f','/tmp/holotes-bootstrap.sql') | Out-Null
  $binding=Invoke-Engine @('port',$container,'5432/tcp')
  if ($binding -cnotmatch '^127\.0\.0\.1:(\d{1,5})$') { throw 'Expected an isolated loopback PostgreSQL port' }
  $env:HOLOTES_TEST_DB_PORT=$Matches[1]
  Push-Location $root
  try {
    & cargo test --offline --locked -p holotes-server --test postgres postgres_foundation -- --exact --ignored *> (Join-Path $EvidenceDirectory 'postgres-foundation.log')
    $testExit=$LASTEXITCODE
  } finally { Pop-Location }
  if ($testExit -ne 0) { throw "PostgreSQL integration test failed with exit $testExit" }
  Write-Output "SQLx v9-to-current test passed; run=$run"
} catch { $primary=$_ } finally {
  try {
    Confirm-Engine
    $found = & $Docker --host $Endpoint inspect --format '{{.Id}} {{index .Config.Labels "org.holotes.p16"}}' $name 2>$null
    if ($LASTEXITCODE -eq 0) {
      if ($found.Trim() -cnotmatch "^([a-f0-9]{64}) $run$") { throw 'Container ownership unconfirmed' }
      $owned=$Matches[1]
      if ($container -and $owned -cne $container) { throw 'Container identity changed' }
      Invoke-Engine @('rm','-f','-v',$owned) | Out-Null
    } elseif ($container) { throw 'Known container cannot be inspected' }
  } catch { $cleanup.Add($_.Exception.Message) }
  try {
    Confirm-Engine
    $found = & $Docker --host $Endpoint network inspect --format '{{.Id}} {{index .Labels "org.holotes.p16"}}' $network 2>$null
    if ($LASTEXITCODE -eq 0) {
      if ($found.Trim() -cnotmatch "^([a-f0-9]{64}) $run$") { throw 'Network ownership unconfirmed' }
      $owned=$Matches[1]
      if ($networkId -and $owned -cne $networkId) { throw 'Network identity changed' }
      Invoke-Engine @('network','rm',$owned) | Out-Null
    } elseif ($networkId) { throw 'Known network cannot be inspected' }
  } catch { $cleanup.Add($_.Exception.Message) }
  foreach ($key in $names) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
}
if ($primary) { if ($cleanup.Count) { Write-Warning "Cleanup errors: $($cleanup -join '; ')" }; throw $primary }
if ($cleanup.Count) { throw "Cleanup failed: $($cleanup -join '; ')" }
