@echo off
REM Live Docker curl test for the Solana multi-destination over-credit fix.
REM Host shell only launches Docker; ALL HTTP + scenario writes happen with
REM curl inside containers. Needs .env.soltest (see tests/docker-solana-curl.ps1
REM for how the current stack env was captured) or a filled .env.
setlocal
cd /d %~dp0..
set COMPOSE=docker compose --env-file .env.soltest -f docker-compose.yml -f docker-compose.soltest.yml
echo === rebuild api/worker/signer with the fix + start stub Solana RPC ===
%COMPOSE% up -d --build solana-stub api worker signer || exit /b 1
echo === run curl scenarios inside a curl container on the compose network ===
docker run --rm --user root --network p2p-marketplace-api_default ^
  -v p2p-marketplace-api_sol_stubdata:/data ^
  -v "%CD%\tests\docker-soltest-inner.sh:/inner.sh:ro" ^
  --entrypoint sh curlimages/curl:8.12.1 /inner.sh %*
set RC=%ERRORLEVEL%
echo curl-test exit code: %RC%
exit /b %RC%