# Dynamic regression for F-05/F-06/F-07 (see inner script header).
# Host shell only launches Docker; the scenario runs as a node script inside
# the MAIN-built api image on the compose network.
# Usage: powershell -ExecutionPolicy Bypass -File .\tests\docker-findings567.ps1 [vuln|fixed]
param([string]$Mode = 'fixed')
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$Compose = @('compose', '--env-file', '.env.soltest', '-f', 'docker-compose.yml', '-f', 'docker-compose.trontest.yml')
Write-Host "=== build MAIN Dockerfile images + (re)start stack with Tron stub ==="
$env:ADDRESS_BLOCKLIST='000000000000000000000000000000000000dead,411111111111111111111111111111111111111111'
& docker @Compose up -d --build tron-stub api worker signer
if ($LASTEXITCODE -ne 0) { throw "compose up failed" }

$kv = @{}
Get-Content .env.soltest | ForEach-Object { if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
$pgUser = if ($kv['POSTGRES_USER']) { $kv['POSTGRES_USER'] } else { 'marketplace' }
$pgDb = if ($kv['POSTGRES_DB']) { $kv['POSTGRES_DB'] } else { 'p2p_marketplace' }
$dbUrl = "postgresql://${pgUser}:$($kv['POSTGRES_PASSWORD'])@db:5432/${pgDb}?schema=public"

# JSON-valued env vars mangle through PowerShell native-arg quoting; pass
# everything via a generated --env-file instead.
$envFile = Join-Path $env:TEMP "findings567.env"
$lines = @(
  "DATABASE_URL=$dbUrl",
  "API_BASE=http://api:3000",
  "SIGNER_ENABLED=true",
  "SIGNER_URL=http://signer:8081",
  "SIGNER_SHARED_SECRET=$($kv['SIGNER_SHARED_SECRET'])",
  "JWT_ACCESS_SECRET=$($kv['JWT_ACCESS_SECRET'])",
  "JWT_REFRESH_SECRET=$($kv['JWT_REFRESH_SECRET'])",
  "TOTP_ENC_KEY=$($kv['TOTP_ENC_KEY'])",
  "WALLET_MASTER_SECRET=$($kv['WALLET_MASTER_SECRET'])",
  "WEBHOOK_SECRET=$($kv['WEBHOOK_SECRET'])",
  "PAYMENT_DETAILS_ENC_KEY=$($kv['PAYMENT_DETAILS_ENC_KEY'])",
  "ADDRESS_BLOCKLIST=000000000000000000000000000000000000dead,411111111111111111111111111111111111111111",
  'PLATFORM_FEE_ADDRESSES_JSON={"SEPOLIA":"0x52908400098527886E0F7030069857D2E4169EE7","TRON":"TN17Pd3duEyfdiys6vQ2FnA1gMfZbaiaVV"}'
)
Set-Content -Path $envFile -Value $lines -Encoding ascii
Write-Host "=== run scenario inside the main-built api image ==="
& docker run --rm --user root --network p2p-marketplace-api_default --env-file $envFile `
  -v p2p-marketplace-api_tron_stubdata:/data `
  -v "${PWD}\tests\docker-findings567-inner.mjs:/app/docker-findings567-inner.mjs:ro" `
  --entrypoint node p2p-marketplace-api-api:latest /app/docker-findings567-inner.mjs $Mode
$code = $LASTEXITCODE
Remove-Item $envFile -ErrorAction SilentlyContinue
Write-Host "findings567-test exit code: $code"
exit $code
