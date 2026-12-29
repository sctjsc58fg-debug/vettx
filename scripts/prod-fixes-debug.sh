#!/bin/sh
set -u
API=http://api:3000
curl -s -X POST -H 'Content-Type: application/json' --data '{"email":"fixseller@test.local","password":"TestPass1!xyz"}' "$API/api/auth/login" -o /tmp/login.json -w 'login=%{http_code}\n'
head -c 400 /tmp/login.json; echo
TOK=$(jq -r '.data.accessToken // empty' /tmp/login.json)
echo token_len=${#TOK}
code=$(curl -s -o /tmp/r.json -w '%{http_code}' -X POST -H "Authorization: Bearer $TOK" -H 'Content-Type: application/json' --data '{"title":"Fix test listing","description":"Listing used by prod-fixes dynamic tests.","price":50,"currency":"USD","asset":"ETH","status":"ACTIVE","categoryId":"fixcat00000000000000001"}' "$API/api/listings")
echo listing=$code; cat /tmp/r.json; echo
code=$(curl -s -o /tmp/r2.json -w '%{http_code}' "$API/api/escrow/wallet/balance?network=SEPOLIA&asset=ETH" -H "Authorization: Bearer $TOK")
echo balance=$code; cat /tmp/r2.json; echo
