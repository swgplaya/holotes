# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya
# Requires a local Docker Desktop Linux engine. Owns only the project created here.
param(
    [string]$Docker = 'docker', [string]$Context = 'desktop-linux',
    [switch]$Rebuild, [string]$VerifyImage, [switch]$OnlyRustPostgres, [string]$BackendImage
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
if ($BackendImage -and $Rebuild) { throw 'Rebuild requires building the backend from source' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$project = 'holotes-check-' + [guid]::NewGuid().ToString('N').Substring(0,12)
$image = if ($BackendImage) { $BackendImage } else { "${project}:local" }
$scratch = Join-Path $root ".test-data/$project"
New-Item -ItemType Directory -Force -Path $scratch | Out-Null
$socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$socket.Start()
try { $port = $socket.LocalEndpoint.Port } finally { $socket.Stop() }
$names = @('HOLOTES_DB_ADMIN_PASSWORD','HOLOTES_DB_RUNTIME_PASSWORD','HOLOTES_DB_MIGRATOR_PASSWORD','HOLOTES_HOST_PORT','HOLOTES_BACKEND_IMAGE','HOLOTES_TLS_FIXTURE')
$saved = @{}
foreach ($key in $names) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key,'Process')
}
$prefix = @('--context',$Context)
$compose = @('compose','--env-file',(Join-Path $root '.env.example'),'-p',$project,'-f',(Join-Path $root 'compose.yaml'))
function Engine([string[]]$Arguments) {
    & $Docker @prefix @Arguments
    if ($LASTEXITCODE) { throw "Docker command failed (exit $LASTEXITCODE)" }
}
function Compose([string[]]$Arguments) { Engine ($compose + $Arguments) }
function Assert([bool]$Condition, [string]$Message) {
    if (!$Condition) { throw $Message }
}
function Wait-Health([string]$Path, [int]$Status, [string]$Text) {
    $deadline = [DateTime]::UtcNow.AddSeconds(35)
    do {
        try {
            $response = Invoke-WebRequest "https://localhost:$port/health/$Path" -SkipCertificateCheck -SkipHttpErrorCheck -TimeoutSec 2
            if ($response.StatusCode -eq $Status -and $response.Content.Contains($Text)) { return }
        } catch { }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "GET /health/$Path did not return HTTP $Status with $Text"
}
function Admin-Sql([string]$Query) {
    Compose @('exec','-T','db','psql','-XAt','-v','ON_ERROR_STOP=1','-U','holotes_bootstrap','-d','holotes_dev','-c',$Query)
}
function Test-RustPostgres([string]$DbContainer) {
    Admin-Sql 'CREATE DATABASE holotes_foundation_test'
    Compose @('exec','-T','db','psql','-XAt','-v','ON_ERROR_STOP=1','-U','holotes_bootstrap','-d','holotes_foundation_test','-c',
        'REVOKE ALL ON DATABASE holotes_foundation_test FROM PUBLIC; REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT CONNECT ON DATABASE holotes_foundation_test TO holotes_migrator, holotes_runtime; CREATE SCHEMA holotes AUTHORIZATION holotes_migrator; GRANT USAGE ON SCHEMA holotes TO holotes_runtime')
    Engine @('run','--rm','--pull','never','--network',"container:$DbContainer",
        '-e','HOLOTES_TEST_DB_PORT=5432','-e','HOLOTES_DB_RUNTIME_PASSWORD','-e','HOLOTES_DB_MIGRATOR_PASSWORD',
        $VerifyImage,'cargo','test','--offline','--locked','-p','holotes-server','--test','postgres','--','--ignored','--nocapture')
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

$started = $false
try {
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
    Assert ($endpoint -match '^npipe:/{4}./pipe/dockerDesktopLinuxEngine$|^unix:///') 'Expected a local Linux engine socket'
    Assert ((Engine @('info','--format','{{.OSType}}')).Trim() -eq 'linux') 'Expected a Linux Docker Engine'
    Compose @('config','--quiet')
    $started = $true
    if ($OnlyRustPostgres) {
        Assert (![string]::IsNullOrWhiteSpace($VerifyImage)) 'OnlyRustPostgres requires VerifyImage'
        Compose @('up','--wait','--wait-timeout','90','db')
        Test-RustPostgres ((Compose @('ps','-q','db')).Trim())
        return
    }
    if ($BackendImage) {
        Compose @('build','web')
        Compose @('up','--no-build','-d')
    } else {
        Compose @('up','--build','-d')
    }
    Wait-Health 'live' 200 'live'
    Wait-Health 'ready' 200 'ready'
    $migrationVersions = (Admin-Sql 'SELECT version FROM holotes._sqlx_migrations WHERE success ORDER BY version') -join ','
    Assert ($migrationVersions -eq '1,2,3') "Expected successful migrations 1,2,3, got $migrationVersions"
    $historyQuery = 'SELECT * FROM holotes._sqlx_migrations ORDER BY version'
    $migrationHistory = (Admin-Sql $historyQuery) -join "`n"
    Compose @('run','--rm','--no-deps','migrate')
    Assert (((Admin-Sql $historyQuery) -join "`n") -ceq $migrationHistory) 'Migration history differs after retry'
    Admin-Sql 'SHOW server_version'
    $marker = (Admin-Sql 'SELECT initialized_at FROM holotes.system_metadata').Trim()
    $server = (Compose @('ps','-q','server')).Trim()
    $db = (Compose @('ps','-q','db')).Trim()
    Assert ((Compose @('exec','-T','server','id','-u')).Trim() -eq '10001') 'Server UID differs'
    Assert ((Engine @('inspect','--format','{{json .NetworkSettings.Ports}}',$db)) -notmatch 'HostPort') 'Database port is published'
    Assert ((Engine @('inspect','--format','{{json .NetworkSettings.Ports}}',$server)) -notmatch 'HostPort') 'Backend port is published'
    Assert ((Engine @('network','inspect','--format','{{.Internal}}',"${project}_database")).Trim() -eq 'true') 'Database network is not internal'
    $dbNetworks = Engine @('inspect','--format','{{len .NetworkSettings.Networks}}',$db)
    Assert ($dbNetworks.Trim() -eq '1') 'Database connected to extra network'
    $dbAddress = (Engine @('inspect','--format','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',$db)).Trim()
    Assert ($dbAddress -match '^\d{1,3}(\.\d{1,3}){3}$') 'Expected a test database IPv4 address'
    $null = & $Docker @prefix run --rm --pull never --network "${project}_web" --entrypoint timeout $image 2 bash -c 'exec 3<>/dev/tcp/$1/5432' sh $dbAddress 2>&1
    Assert ($LASTEXITCODE -in @(1,124)) 'Database reachable from web-only network or the probe failed to run'
    if ($VerifyImage) {
        Test-RustPostgres $db
    }
    $denied = & $Docker @prefix @compose exec -T db sh -ec 'PGPASSWORD="$HOLOTES_DB_RUNTIME_PASSWORD" exec psql -X -h 127.0.0.1 -U holotes_runtime -d holotes_dev -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -c "$1"' sh 'CREATE TABLE holotes.forbidden (id integer)' 2>&1
    Assert ($LASTEXITCODE -ne 0 -and ($denied -join ' ') -match '42501') 'Runtime DDL did not yield insufficient_privilege'
    Admin-Sql 'UPDATE holotes.system_metadata SET schema_version=99'
    Wait-Health 'ready' 503 'schema_incompatible'
    Admin-Sql 'UPDATE holotes.system_metadata SET schema_version=3'
    Wait-Health 'ready' 200 'ready'
    Compose @('stop','db')
    Wait-Health 'live' 200 'live'
    Wait-Health 'ready' 503 'database_unavailable'
    Compose @('start','db')
    Wait-Health 'ready' 200 'ready'
    Assert ((Compose @('ps','-q','server')).Trim() -eq $server) 'Server was replaced during database recovery'
    Engine @('stop','--signal','SIGTERM','--timeout','20',$server)
    Assert ((Engine @('wait',$server)).Trim() -eq '0') 'SIGTERM did not end the server with code 0'
    Compose @('down')
    Compose @('up','--no-build','-d')
    Wait-Health 'ready' 200 'ready'
    Assert ((Admin-Sql 'SELECT initialized_at FROM holotes.system_metadata').Trim() -eq $marker) 'System row was recreated'
    Write-Output 'Compose health, roles, persistence, isolation and SIGTERM checks passed'
    New-TestCertificates
    $compose += @('-f',(Join-Path $PSScriptRoot 'compose.tls-test.yaml'))
    Compose @('config','--quiet')
    Compose @('up','--no-build','-d','db','server')
    Wait-Health 'ready' 200 'ready'
    $encrypted = Admin-Sql "SELECT count(*) FROM pg_stat_ssl JOIN pg_stat_activity USING(pid) WHERE usename='holotes_runtime' AND ssl"
    Assert ([int]$encrypted -gt 0) 'No encrypted runtime connection observed'
    $db = (Compose @('ps','-q','db')).Trim()
    $address = (Engine @('inspect','--format','{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',$db)).Trim()
    $wrongName = (Compose @('run','-d','--no-deps','-e',"HOLOTES_DB_HOST=$address",'server')).Trim()
    try {
        $live = Engine @('exec',$wrongName,'curl','--retry','5','--retry-connrefused','--fail','--silent','--max-time','2','http://127.0.0.1:8080/health/live')
        Assert ($live -match '"live"') 'Negative-case HTTP process did not start'
        $wrong = Engine @('exec',$wrongName,'curl','--silent','--max-time','3','--write-out','%{http_code}','http://127.0.0.1:8080/health/ready')
        Assert ($wrong -match 'database_unavailable.*503$') 'verify-full accepted a host absent from the certificate'
    } finally {
        Engine @('rm','-f',$wrongName)
    }
    Write-Output 'TLS verify-full accepted the test CA and DNS name, and rejected the database IP'
    if ($Rebuild) {
        $expectedHash = (Engine @('run','--rm','--network','none','--entrypoint','sha256sum',$image,'/usr/local/bin/holotes-server')).Trim()
        Engine @('build','--no-cache','-t',$image,'-f',(Join-Path $root 'Dockerfile'),(Split-Path $root))
        $rebuiltHash = (Engine @('run','--rm','--network','none','--entrypoint','sha256sum',$image,'/usr/local/bin/holotes-server')).Trim()
        Assert ($expectedHash -eq $rebuiltHash) 'Release binary hash differs after a clean rebuild'
        Write-Output "Reproducible release executable: $rebuiltHash"
    }
} finally {
    try {
        if ($started) { Compose @('down','--volumes') }
    } finally {
        foreach ($file in @((Join-Path $scratch 'server.key'),(Join-Path $scratch 'server.crt'),(Join-Path $scratch 'ca.crt'))) {
            if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
        }
        foreach ($key in $names) {
            if ($null -eq $saved[$key]) {
                Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue
            } else {
                [Environment]::SetEnvironmentVariable($key,$saved[$key],'Process')
            }
        }
    }
}
