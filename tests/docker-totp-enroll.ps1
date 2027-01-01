# Docker end-to-end test for the 2FA enrollment password-forwarding fix.
# Builds the current api image, starts an isolated stack with stub RPCs, and
# runs tests/docker-totp-enroll-inner.mjs inside the compose network.
# Usage:  pwsh tests/docker-totp-enroll.ps1 [-KeepUp]
param([switch]$KeepUp)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$project = 'p2p-totp-test'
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
    $dbLine = (& docker inspect $cid --format '{{range .Config.Env}}{{println .}}{{end}}' | Where-Object { $_ -like 'DATABASE_URL=*' } | Select-Object -First 1)
    if (-not $dbLine) { throw 'DATABASE_URL not found on api container' }
    $dbUrl = $dbLine.Substring('DATABASE_URL='.Length)
    $network = $project + '_default'
    & docker run --rm --network $network -v "${root}:/workspaces/p2p-marketplace-api" -v "p2p-marketplace-api_dev_node_modules:/workspaces/p2p-marketplace-api/node_modules" -w /workspaces/p2p-marketplace-api -e "DATABASE_URL=$dbUrl" -e "API_URL=http://api:3000" p2p-marketplace-api-dev:latest node tests/docker-totp-enroll-inner.mjs
    $rc = $LASTEXITCODE
}
catch {
    Write-Host "ERROR: $($_.Exception.Message)"
    $rc = 1
}
finally {
    if (-not $KeepUp) { Invoke-ComposeDown }
}
exit $rc
