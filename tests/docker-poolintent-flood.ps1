# Docker end-to-end test for the pool-intent starvation fix (100 open intents
# blocked deposit recognition; pool intents never expired).
# Builds the current api image, starts an isolated stack with stub RPCs, and
# runs tests/docker-poolintent-flood-inner.ts with tsx in the dev image using
# the api container's own configuration.
# Usage:  pwsh tests/docker-poolintent-flood.ps1 [-KeepUp]
param([switch]$KeepUp)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$project = 'p2p-poolintent-test'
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
    $signerReady = $false
    $ErrorActionPreference = 'Continue'
    for ($i = 0; $i -lt 60; $i++) {
        & docker run --rm --network $network curlimages/curl:8.12.1 -fsS http://api:3000/health *> $null
        if ($LASTEXITCODE -eq 0) { $signerReady = $true; break }
        Start-Sleep -Seconds 2
    }
    $ErrorActionPreference = 'Stop'
    if (-not $signerReady) { throw 'api never became healthy' }
    $envFile = Join-Path $env:TEMP ('p2p-poolintent-env-' + [guid]::NewGuid().ToString('N') + '.env')
    $skip = @('PATH', 'HOSTNAME', 'HOME', 'NODE_VERSION', 'YARN_VERSION', 'PWD')
    $lines = & docker inspect $cid --format '{{range .Config.Env}}{{println .}}{{end}}' | Where-Object { $_ -and (($_.Split('=', 2)[0]) -notin $skip) }
    Set-Content -Path $envFile -Value $lines -Encoding ascii
    try {
        & docker run --rm --network $network --env-file $envFile `
            -v "${root}:/workspaces/p2p-marketplace-api" `
            -v "p2p-marketplace-api_dev_node_modules:/workspaces/p2p-marketplace-api/node_modules" `
            -v "p2p-sweepclaim-trondata:/tron-data" `
            -w /workspaces/p2p-marketplace-api `
            -e "API_URL=http://api:3000" `
            p2p-marketplace-api-dev:latest npx tsx tests/docker-poolintent-flood-inner.ts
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
