@echo off
REM Live Docker curl test for the Tron multi-contract over-credit fix.
REM Host shell only launches Docker; ALL HTTP + scenario writes happen with
REM curl inside containers. Needs .env.soltest (captured stack env) - if
REM missing, recreate it as in tests/docker-solana-curl.ps1 notes.
setlocal
cd /d %~dp0..
set COMPOSE=docker compose --env-file .env.soltest -f docker-compose.yml -f docker-compose.trontest.yml
echo === rebuild api/worker/signer with the Tron fix + start stub Tron RPC ===
%COMPOSE% up -d --build tron-stub api worker signer || exit /b 1
echo === discover pool/user TRON addresses via curl (hex pairs for scenario H) ===
docker run --rm --network p2p-marketplace-api_default -v p2p-marketplace-api_tron_stubdata:/data --entrypoint sh curlimages/curl:8.12.1 -c "curl -s http://api:3000/health"
echo === run curl scenarios inside a curl container ===
docker run --rm --user root --network p2p-marketplace-api_default ^
  -v p2p-marketplace-api_tron_stubdata:/data ^
  -v "%CD%\tests\docker-trontest-inner.sh:/inner.sh:ro" ^
  -v "%CD%\tests\docker-tron-hexpair.mjs:/hexpair.mjs:ro" ^
  --entrypoint sh curlimages/curl:8.12.1 /inner.sh %*
set RC=%ERRORLEVEL%
echo tron-curl-test exit code: %RC%
exit /b %RC%