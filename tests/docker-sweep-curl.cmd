@echo off
REM Dynamic regression for SWEEP_FAILED resurrection (pool.service.ts).
REM Host shell only launches Docker; ALL HTTP happens with curl inside a
REM container on the compose network. App images are the MAIN Dockerfile.
REM Usage: docker-sweep-curl.cmd [vuln|fixed]   (default: fixed)
setlocal
cd /d %~dp0..
set COMPOSE=docker compose --env-file .env.soltest -f docker-compose.yml -f docker-compose.trontest.yml
echo === build MAIN Dockerfile images + (re)start stack with Tron stub ===
%COMPOSE% up -d --build tron-stub api worker signer || exit /b 1
echo === run curl scenarios inside a curl container ===
docker run --rm --user root --network p2p-marketplace-api_default ^
  -v p2p-marketplace-api_tron_stubdata:/data ^
  -v "%CD%\tests\docker-sweeptest-inner.sh:/inner.sh:ro" ^
  --entrypoint sh curlimages/curl:8.12.1 /inner.sh %1
set RC=%ERRORLEVEL%
echo sweep-curl-test exit code: %RC%
exit /b %RC%
