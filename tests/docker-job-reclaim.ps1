# Docker end-to-end test for stale PROCESSING BackgroundJob reclaim.
# Starts an isolated stack (builds the api image), pauses api/worker so only the
# test process drives the queue, then runs tests/docker-job-reclaim-inner.ts
# with tsx in the dev image using the api container's own configuration.
# Usage:  pwsh tests/docker-job-reclaim.ps1 [-KeepUp]
param([switch]$KeepUp)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$project = 'p2p-jobreclaim-test'
$compose = @('compose', '-p', $project, '--env-file', '.env.soltest', '-f', 'docker-compose.yml', '-f', 'docker-compose.sweepclaim.yml')
$rc = 1
function Invoke-ComposeDown {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & docker @compose down -v 2>&1 | Out-Null } finally { $ErrorActionPreference = $prev }
}
try {
    Invoke-ComposeDown
    & docker @compose up -d --build api worker signer tron-stub solana-stub
    if ($LASTEXITCODE -ne 0) { throw 'docker compose up failed' }
    $cid = (& docker @compose ps -q api | Select-Object -First 1).Trim()
    if (-not $cid) { throw 'api container not found' }
    $network = $project + '_default'
    # Wait for api to finish migrations and become healthy before pausing it.
    $ready = $false
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    for ($i = 0; $i -lt 60; $i++) {
        & docker run --rm --network $network curlimages/curl:8.12.1 -fsS http://api:3000/health *> $null
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        Start-Sleep -Seconds 2
    }
    $ErrorActionPreference = $prev
    if (-not $ready) { throw 'api never became healthy' }
    $envFile = Join-Path $env:TEMP ('p2p-jobreclaim-env-' + [guid]::NewGuid().ToString('N') + '.env')
    $skip = @('PATH', 'HOSTNAME', 'HOME', 'NODE_VERSION', 'YARN_VERSION', 'PWD')
    $lines = & docker inspect $cid --format '{{range .Config.Env}}{{println .}}{{end}}' | Where-Object { $_ -and (($_.Split('=', 2)[0]) -notin $skip) }
    Set-Content -Path $envFile -Value $lines -Encoding ascii
    # Pause the app containers so the api/worker polling loops do not race the assertions.
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    & docker @compose stop api worker signer 2>&1 | Out-Null
    $ErrorActionPreference = $prev
    try {
        & docker run --rm --network $network --env-file $envFile `
            -v "${root}:/workspaces/p2p-marketplace-api" `
            -v "p2p-marketplace-api_dev_node_modules:/workspaces/p2p-marketplace-api/node_modules" `
            -w /workspaces/p2p-marketplace-api `
            p2p-marketplace-api-dev:latest npx tsx tests/docker-job-reclaim-inner.ts
        $rc = $LASTEXITCODE
    }
    finally { Remove-Item -Force $envFile -ErrorAction SilentlyContinue }
}
catch {
    Write-Host "ERROR: $($_.Exception.Message)"
    $rc = 1
}
finally {
    if (-not $KeepUp) { Invoke-ComposeDown }
}
exit $rc
