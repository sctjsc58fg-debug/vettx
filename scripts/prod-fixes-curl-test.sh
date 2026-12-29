#!/bin/sh
# Dynamic regression tests for the money-safety fixes (curl, Docker network).
# Run: docker run --rm --network <proj>_default -v "$PWD/scripts:/scripts:ro" \
#        -e API=http://api:3000 -e SIGNER=http://signer:8081 \
#        -e SIGNER_TOKEN=<value> -e SEEDED_DISPUTE=<id> \
#        curlimages/curl:latest sh /scripts/prod-fixes-curl-test.sh
# Prereqs: api started with TOTP_STEP_UP_REQUIRED=false + EMAIL_VERIFICATION_REQUIRED=false;
# users fixbuyer/fixseller/fixmod registered (TestPass1!xyz); prod-fixes-seed.sql applied.
set -u
API=${API:-http://api:3000}
SIGNER=${SIGNER:-http://signer:8081}
SIGNER_TOKEN=${SIGNER_TOKEN:?SIGNER_TOKEN required}
SEEDED_DISPUTE=${SEEDED_DISPUTE:-}
PASS=0; FAIL=0
ok(){ PASS=$((PASS+1)); echo "PASS: $1"; }
bad(){ FAIL=$((FAIL+1)); echo "FAIL: $1 :: $2"; }
assert_eq(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected=[$3] got=[$2] body=$4"; fi; }
assert_in(){ case "$2" in *"$3"*) ok "$1";; *) bad "$1" "want-substr=[$3] in=[$2]";; esac; }

# req METHOD PATH TOKEN BODY ; writes /tmp/resp.json, echoes HTTP status
req(){
  _m=$1; _p=$2; _t=$3; _b=$4
  if [ -n "$_t" ]; then
    curl -s -o /tmp/resp.json -w '%{http_code}' -X "$_m" -H "Authorization: Bearer $_t" -H 'Content-Type: application/json' --data "$_b" "$API$_p"
  else
    curl -s -o /tmp/resp.json -w '%{http_code}' -X "$_m" -H 'Content-Type: application/json' --data "$_b" "$API$_p"
  fi
}
sreq(){ # signer: PATH TOKEN BODY
  curl -s -o /tmp/resp.json -w '%{http_code}' -X POST -H "X-Signer-Token: $2" -H 'Content-Type: application/json' --data "$3" "$SIGNER$1"
}
jqget(){ jq -r "$1" /tmp/resp.json 2>/dev/null || echo ''; }
body(){ cat /tmp/resp.json; }

token_for(){
  req POST /api/auth/login '' "{\"email\":\"$1\",\"password\":\"TestPass1!xyz\"}"
  jqget '.data.accessToken // empty'
}

echo "== setup =="
BUYER=$(token_for fixbuyer@test.local)
SELLER=$(token_for fixseller@test.local)
MOD=$(token_for fixmod@test.local)
if [ -z "$BUYER" ] || [ -z "$SELLER" ] || [ -z "$MOD" ]; then echo "SETUP FAILED (login)"; body; exit 1; fi
ok "users logged in"

echo "== S1/S2: signer guards =="
code=$(sreq /v1/sign-and-broadcast 'wrong-token-wrong-token-wrong-1' '{"correlationId":"fixt1","fromUserId":"u1","network":"SEPOLIA","asset":"ETH","amount":"0.001","toAddress":"0x52908400098527886E0F7030069857D2E4169EE7","fromIndex":0}')
assert_eq "S1 signer rejects bad token" "$code" "401" "$(body)"
code=$(sreq /v1/sign-and-broadcast "$SIGNER_TOKEN" '{"correlationId":"fixbig1","fromUserId":"u1","network":"SEPOLIA","asset":"ETH","amount":"999999999","toAddress":"0x52908400098527886E0F7030069857D2E4169EE7","fromIndex":0}')
assert_eq "S2 signer rejects over-cap amount" "$code" "400" "$(body)"
assert_in "S2 cap error code" "$(body)" "AMOUNT_TOO_LARGE" "$(body)"

echo "== S3: idempotency claim recorded before broadcast attempt =="
# Valid token + small amount + unfunded wallet: broadcast will fail, but the
# claim row must exist (proves claim-before-broadcast). The runner verifies
# the SignerBroadcast row in SQL after this script.
code=$(sreq /v1/sign-and-broadcast "$SIGNER_TOKEN" '{"correlationId":"fixclaim1","fromUserId":"fixseller1","network":"SEPOLIA","asset":"ETH","amount":"0.0001","toAddress":"0x52908400098527886E0F7030069857D2E4169EE7","fromIndex":0}')
echo "S3 first attempt -> $code $(body)"
# Immediate replay with SAME payload while CLAIMED/unexpired must be 409 or completed-hash, never a second broadcast
code2=$(sreq /v1/sign-and-broadcast "$SIGNER_TOKEN" '{"correlationId":"fixclaim1","fromUserId":"fixseller1","network":"SEPOLIA","asset":"ETH","amount":"0.0001","toAddress":"0x52908400098527886E0F7030069857D2E4169EE7","fromIndex":0}')
echo "S3 replay -> $code2 $(body)"
case "$code2" in
  409) ok "S3 replay blocked while in-flight/failed-claim (409)" ;;
  200) ok "S3 replay returned completed hash (idempotent)" ;;
  *) bad "S3 replay must not re-broadcast" "got $code2 $(body)" ;;
esac
# Same correlationId, DIFFERENT payload must be 409 payload-mismatch (or completed mismatch)
code3=$(sreq /v1/sign-and-broadcast "$SIGNER_TOKEN" '{"correlationId":"fixclaim1","fromUserId":"fixseller1","network":"SEPOLIA","asset":"ETH","amount":"0.0002","toAddress":"0x52908400098527886E0F7030069857D2E4169EE7","fromIndex":0}')
echo "S3 mismatch -> $code3 $(body)"
assert_eq "S3 correlationId reuse with different payload -> 409" "$code3" "409" "$(body)"

echo "== M2/M1: generic status endpoint =="
code=$(req POST /api/listings "$SELLER" '{"title":"Fix test listing","description":"Listing used by prod-fixes dynamic tests.","price":50,"currency":"USD","asset":"ETH","status":"ACTIVE","categoryId":"fixcat00000000000000001"}')
LISTING=$(jqget '.data.id // empty')
echo "listing create -> $code id=$LISTING $(body)"
if [ -n "$LISTING" ]; then
  code=$(req POST /api/orders "$BUYER" "{\"listingId\":\"$LISTING\"}")
  ORDER=$(jqget '.data.id // empty')
  echo "order create -> $code id=$ORDER"
  code=$(req PATCH "/api/orders/$ORDER/status" "$SELLER" '{"status":"ACCEPTED"}')
  assert_eq "M2 seller INTEREST->ACCEPTED allowed" "$code" "200" "$(body)"
  code=$(req PATCH "/api/orders/$ORDER/status" "$SELLER" '{"status":"COMPLETED"}')
  assert_eq "M1 ACCEPTED->COMPLETED via generic rejected" "$code" "400" "$(body)"
  code=$(req PATCH "/api/orders/$ORDER/status" "$SELLER" '{"status":"CRYPTO_LOCKED"}')
  assert_eq "M1 ACCEPTED->CRYPTO_LOCKED via generic rejected" "$code" "400" "$(body)"
  code=$(req PATCH "/api/orders/$ORDER/status" "$SELLER" '{"status":"FIAT_SENT"}')
  assert_eq "M1 ->FIAT_SENT via generic rejected" "$code" "400" "$(body)"
else
  bad "listing setup" "$(body)"
fi

echo "== M3: dispute outcome required =="
if [ -n "$SEEDED_DISPUTE" ]; then
  code=$(req POST "/api/escrow/disputes/$SEEDED_DISPUTE/resolve" "$MOD" '{"status":"RESOLVED","resolution":"test"}')
  assert_eq "M3 resolve without outcome -> 400" "$code" "400" "$(body)"
  assert_in "M3 error mentions outcome" "$(body)" "outcome" "$(body)"
else
  echo "SKIP M3 (SEEDED_DISPUTE not provided)"
fi

echo "== M7: fund-from-balance insufficient -> 400 =="
# Seeded order is DISPUTED; use a fresh ACCEPTED order via API instead:
# seller balance is 90 available, order needs 10 -> fund would pass checks
# except status. Use huge-amount order instead: skip here, covered in SQL phase.
echo "SKIP M7 in curl phase (covered by seeded insufficient-balance check in SQL phase)"

echo ""
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" = "0" ]
