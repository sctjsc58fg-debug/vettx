# Dynamic regression for settleBatch reversal-on-unknown (escrow.service.ts).
# Host shell only launches Docker; ALL HTTP + fixture seeding happens inside
# containers on the compose network. App images are the MAIN Dockerfile.
# Usage: .\tests\docker-settlebatch.ps1 [vuln|fixed]   (default: fixed)
param([string]$Mode = 'fixed')
$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '..')
$Compose = @('compose', '--env-file', '.env.soltest', '-f', 'docker-compose.yml', '-f', 'docker-compose.trontest.yml')
Write-Host "=== build MAIN Dockerfile images + (re)start stack with Tron stub ==="
& docker @Compose up -d --build tron-stub api worker signer
if ($LASTEXITCODE -ne 0) { throw "compose up failed" }

# DB credentials for the in-container psql client, read from .env.soltest
# (values are passed via env, never printed).
$kv = @{}
Get-Content .env.soltest | ForEach-Object { if ($_ -match '^\s*([A-Za-z0-9_]+)\s*=(.*)$') { $kv[$matches[1]] = $matches[2].Trim() } }
$pgUser = if ($kv['POSTGRES_USER']) { $kv['POSTGRES_USER'] } else { 'marketplace' }
$pgDb = if ($kv['POSTGRES_DB']) { $kv['POSTGRES_DB'] } else { 'p2p_marketplace' }

Write-Host "=== run scenario inside a postgres client container (curl via apk) ==="
& docker run --rm --network p2p-marketplace-api_default `
  -e "PGPASSWORD=$($kv['POSTGRES_PASSWORD'])" -e "PGUSER=$pgUser" -e "PGDB=$pgDb" `
  -v p2p-marketplace-api_tron_stubdata:/data `
  -v "${PWD}\tests\docker-settlebatch-inner.sh:/inner.sh:ro" `
  --entrypoint sh postgres:16-alpine /inner.sh $Mode
Write-Host "settlebatch-curl-test exit code: $LASTEXITCODE"
exit $LASTEXITCODE
