# Dynamic regression for pool withdraw guards (pool.service.ts withdraw):
# ban + TOTP step-up + USD caps, mirroring escrow requestWithdrawal.
# Host shell only launches Docker; the scenario runs as a node script inside
# the MAIN-built api image on the compose network.
# Usage: powershell -ExecutionPolicy Bypass -File .\tests\docker-poolwithdraw.ps1 [vuln|fixed]
param([string]$Mode = 'fixed')
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$Compose = @('compose', '--env-file', '.env.soltest', '-f', 'docker-compose.yml', '-f', 'docker-compose.trontest.yml')
Write-Host "=== build MAIN Dockerfile images + (re)start stack with Tron stub ==="
& docker @Compose up -d --build tron-stub api worker signer
if ($LASTEXITCODE -ne 0) { throw "compose up failed" }

$kv = @{}
Get-Content .env.soltest | ForEach-Object { if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
$pgUser = if ($kv['POSTGRES_USER']) { $kv['POSTGRES_USER'] } else { 'marketplace' }
$pgDb = if ($kv['POSTGRES_DB']) { $kv['POSTGRES_DB'] } else { 'p2p_marketplace' }
$dbUrl = "postgresql://${pgUser}:$($kv['POSTGRES_PASSWORD'])@db:5432/${pgDb}?schema=public"

Write-Host "=== run scenario inside the main-built api image ==="
& docker run --rm --user root --network p2p-marketplace-api_default `
  -e "DATABASE_URL=$dbUrl" -e "API_BASE=http://api:3000" `
  -e "JWT_ACCESS_SECRET=$($kv['JWT_ACCESS_SECRET'])" -e "JWT_REFRESH_SECRET=$($kv['JWT_REFRESH_SECRET'])" -e "TOTP_ENC_KEY=$($kv['TOTP_ENC_KEY'])" `
  -e "WALLET_MASTER_SECRET=$($kv['WALLET_MASTER_SECRET'])" -e "WEBHOOK_SECRET=$($kv['WEBHOOK_SECRET'])" -e "PAYMENT_DETAILS_ENC_KEY=$($kv['PAYMENT_DETAILS_ENC_KEY'])" `
  -e "ASSET_USD_PRICES_JSON=$($kv['ASSET_USD_PRICES_JSON'])" -e "WITHDRAW_DAILY_USD_CAP=$($kv['WITHDRAW_DAILY_USD_CAP'])" `
  -e "WITHDRAW_TXN_USD_CAP=$($kv['WITHDRAW_TXN_USD_CAP'])" `
  -v p2p-marketplace-api_tron_stubdata:/data `
  -v "${PWD}\tests\docker-poolwithdraw-inner.mjs:/app/docker-poolwithdraw-inner.mjs:ro" `
  --entrypoint node p2p-marketplace-api-api:latest /app/docker-poolwithdraw-inner.mjs $Mode
Write-Host "poolwithdraw-test exit code: $LASTEXITCODE"
exit $LASTEXITCODE
