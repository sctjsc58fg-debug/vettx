# Dynamic regression for Monero subaddress-0 pool theft. Host shell only
# launches Docker; the scenario runs inside the MAIN-built api image.
# Usage: powershell -ExecutionPolicy Bypass -File .\tests\docker-xmrpool.ps1 [vuln|fixed]
param([string]$Mode = 'fixed')
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$Compose = @('compose', '--env-file', '.env.soltest', '-f', 'docker-compose.yml', '-f', 'docker-compose.trontest.yml')
Write-Host "=== build MAIN Dockerfile images + (re)start stack with Tron/XMR stubs ==="
& docker @Compose up -d --build tron-stub xmr-stub api worker signer
if ($LASTEXITCODE -ne 0) { throw "compose up failed" }

$kv = @{}
Get-Content .env.soltest | ForEach-Object { if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
$pgUser = if ($kv['POSTGRES_USER']) { $kv['POSTGRES_USER'] } else { 'marketplace' }
$pgDb = if ($kv['POSTGRES_DB']) { $kv['POSTGRES_DB'] } else { 'p2p_marketplace' }
$dbUrl = "postgresql://${pgUser}:$($kv['POSTGRES_PASSWORD'])@db:5432/${pgDb}?schema=public"

$envFile = Join-Path $env:TEMP "xmrpool.env"
$lines = @(
  "DATABASE_URL=$dbUrl",
  "API_BASE=http://api:3000",
  "TRON_RPC_URL=http://tron-stub:8090",
  "XMR_WALLET_RPC_URL=http://xmr-stub:8091",
  "SIGNER_ENABLED=true",
  "SIGNER_URL=http://signer:8081",
  "SIGNER_SHARED_SECRET=$($kv['SIGNER_SHARED_SECRET'])",
  "JWT_ACCESS_SECRET=$($kv['JWT_ACCESS_SECRET'])",
  "JWT_REFRESH_SECRET=$($kv['JWT_REFRESH_SECRET'])",
  "TOTP_ENC_KEY=$($kv['TOTP_ENC_KEY'])",
  "WALLET_MASTER_SECRET=$($kv['WALLET_MASTER_SECRET'])",
  "WEBHOOK_SECRET=$($kv['WEBHOOK_SECRET'])",
  "PAYMENT_DETAILS_ENC_KEY=$($kv['PAYMENT_DETAILS_ENC_KEY'])"
)
Set-Content -Path $envFile -Value $lines -Encoding ascii
Write-Host "=== run scenario inside the main-built api image ==="
& docker run --rm --user root --network p2p-marketplace-api_default --env-file $envFile `
  -v p2p-marketplace-api_tron_stubdata:/data `
  -v "${PWD}\tests\docker-xmrpool-inner.mjs:/app/docker-xmrpool-inner.mjs:ro" `
  --entrypoint node p2p-marketplace-api-api:latest /app/docker-xmrpool-inner.mjs $Mode
$code = $LASTEXITCODE
Remove-Item $envFile -ErrorAction SilentlyContinue
Write-Host "xmrpool-test exit code: $code"
exit $code
