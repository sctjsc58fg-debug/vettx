# Docker end-to-end test for the pool sweep-claim vulnerability
# (claimDepositByTxHash -> creditTopUp TOPUP fallback).
#
# Builds the current api/worker/signer images, starts stub TRON + Solana RPCs
# in an isolated compose project, seeds SignerBroadcast rows via the test
# script, and runs the scenarios inside the compose network.
# Usage:  pwsh tests/docker-sweepclaim.ps1 [-KeepUp]
param([switch]$KeepUp)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$project = 'p2p-sweepclaim-test'
$compose = @('compose', '-p', $project, '--env-file', '.env.soltest', '-f', 'docker-compose.yml', '-f', 'docker-compose.sweepclaim.yml')
$rc = 1
function Invoke-ComposeDown {
    # docker compose writes progress to stderr; do not let that become a terminating error.
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & docker @compose down -v 2>&1 | Out-Null } finally { $ErrorActionPreference = $prev }
}
try {
    # Always start from a clean project so reruns do not hit stale state/rate limits.
    Invoke-ComposeDown
    & docker @compose up -d --build api worker signer tron-stub solana-stub
    if ($LASTEXITCODE -ne 0) { throw 'docker compose up failed' }
    # The fixture seeds a SignerBroadcast row, so it needs the admin role from
    # .env.soltest: the API container's own role cannot write signer tables.
    $kv = @{}
    Get-Content .env.soltest | ForEach-Object { if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
    $pgUser = if ($kv['POSTGRES_USER']) { $kv['POSTGRES_USER'] } else { 'marketplace' }
    $pgDb = if ($kv['POSTGRES_DB']) { $kv['POSTGRES_DB'] } else { 'p2p_marketplace' }
    $dbUrl = "postgresql://${pgUser}:$($kv['POSTGRES_PASSWORD'])@db:5432/${pgDb}?schema=public"
    $network = $project + '_default'
    # api depends_on signer: service_started only; wait until the signer is actually listening.
    $signerReady = $false
    $ErrorActionPreference = 'Continue'
    for ($i = 0; $i -lt 60; $i++) {
        & docker run --rm --network $network curlimages/curl:8.12.1 -fsS http://signer:8081/health *> $null
        if ($LASTEXITCODE -eq 0) { $signerReady = $true; break }
        Start-Sleep -Seconds 2
    }
    $ErrorActionPreference = 'Stop'
    if (-not $signerReady) { throw 'signer never became healthy' }
    & docker run --rm --network $network `
        -v "${root}:/workspaces/p2p-marketplace-api" `
        -v "p2p-marketplace-api_dev_node_modules:/workspaces/p2p-marketplace-api/node_modules" `
        -v "p2p-sweepclaim-trondata:/tron-data" `
        -v "p2p-sweepclaim-soldata:/sol-data" `
        -w /workspaces/p2p-marketplace-api `
        -e "DATABASE_URL=$dbUrl" `
        -e "API_URL=http://api:3000" `
        p2p-marketplace-api-dev:latest node tests/docker-sweepclaim-inner.mjs
    $rc = $LASTEXITCODE
}
catch {
    Write-Host "ERROR: $($_.Exception.Message)"
    $rc = 1
}
finally {
    if (-not $KeepUp) {
        Invoke-ComposeDown
    }
}
exit $rc
