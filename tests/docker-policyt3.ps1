# Dynamic checks for: proof-only-on-seller-dispute, full refund on buyer
# cancel, tiered 1%-2% platform fee. Host shell only launches Docker; the
# scenario runs as a node script inside the MAIN-built api image.
# Usage: powershell -ExecutionPolicy Bypass -File .\tests\docker-policyt3.ps1
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$Compose = @('compose', '--env-file', '.env.soltest', '-f', 'docker-compose.yml', '-f', 'docker-compose.trontest.yml')
Write-Host "=== build MAIN Dockerfile images + (re)start stack with Tron stub ==="
$env:GAS_RESERVE_TRX='0'
$env:PLATFORM_FEE_ADDRESSES_JSON='{"SEPOLIA":"0x52908400098527886E0F7030069857D2E4169EE7","TRON":"TN17Pd3duEyfdiys6vQ2FnA1gMfZbaiaVV"}'
& docker @Compose up -d --build tron-stub api worker signer
if ($LASTEXITCODE -ne 0) { throw "compose up failed" }

$kv = @{}
Get-Content .env.soltest | ForEach-Object { if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
$pgUser = if ($kv['POSTGRES_USER']) { $kv['POSTGRES_USER'] } else { 'marketplace' }
$pgDb = if ($kv['POSTGRES_DB']) { $kv['POSTGRES_DB'] } else { 'p2p_marketplace' }
$dbUrl = "postgresql://${pgUser}:$($kv['POSTGRES_PASSWORD'])@db:5432/${pgDb}?schema=public"

$envFile = Join-Path $env:TEMP "policyt3.env"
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
  'PLATFORM_FEE_ADDRESSES_JSON={"SEPOLIA":"0x52908400098527886E0F7030069857D2E4169EE7","TRON":"TN17Pd3duEyfdiys6vQ2FnA1gMfZbaiaVV"}'
)
Set-Content -Path $envFile -Value $lines -Encoding ascii
Write-Host "=== run scenario inside the main-built api image ==="
& docker run --rm --user root --network p2p-marketplace-api_default --env-file $envFile `
  -v p2p-marketplace-api_tron_stubdata:/data `
  -v "${PWD}\tests\docker-policyt3-inner.mjs:/app/docker-policyt3-inner.mjs:ro" `
  --entrypoint node p2p-marketplace-api-api:latest /app/docker-policyt3-inner.mjs
$code = $LASTEXITCODE
Remove-Item $envFile -ErrorAction SilentlyContinue
Write-Host "policyt3-test exit code: $code"
exit $code
