#!/bin/sh
# Dynamic regression (curl, inside Docker): SWEEP_FAILED resurrection.
# Force a DEFINITE sweep failure (signer INSUFFICIENT_FUNDS via stub
# createtransaction) -> debit refunded, note parked SWEEP_FAILED. Then make
# the sweep able to SUCCEED and replay fundFromBalance with the SAME
# idempotencyKey.
#   EXPECT=fixed (post-fix): replay refused, note stays SWEEP_FAILED,
#     balance unchanged; a FRESH key then debits+mint+sweeps normally.
#   EXPECT=vuln (pre-fix): replay resurrects the refunded note to UNSPENT
#     while the refunded balance remains (double-spend).
# Runs INSIDE a curl container on the compose network; /data = tron_stubdata.
set -u
API="http://api:3000"
EXPECT="${1:-fixed}"
FAILED=0
note(){ echo "[sweep-test] $*"; }
fail(){ echo "FAIL: $*"; FAILED=1; }
pass(){ echo "PASS: $*"; }

jf(){ sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -1; }
api_post(){
  _f=$(mktemp)
  if [ "$2" = "-" ]; then
    _code=$(curl -s -o "$_f" -w '%{http_code}' -X POST "$API$1" -H 'Content-Type: application/json' -d "$3")
  else
    _code=$(curl -s -o "$_f" -w '%{http_code}' -X POST "$API$1" -H "Authorization: Bearer $2" -H 'Content-Type: application/json' -d "$3")
  fi
  echo "$_code" > /tmp/last_code; echo "$_f" > /tmp/last_file; echo "$_code"
}
api_get(){
  _f=$(mktemp)
  _code=$(curl -s -o "$_f" -w '%{http_code}' -X GET "$API$1" -H "Authorization: Bearer $2")
  echo "$_code" > /tmp/last_code; echo "$_f" > /tmp/last_file; echo "$_code"
}
last(){ cat /tmp/last_file; }
lastcode(){ cat /tmp/last_code; }
balance_of(){
  api_get "/api/escrow/wallet/balance?network=TRON&asset=TRX" "$1" >/dev/null
  jf "$(last)" balance
}
note "=== wait for api health ==="
i=0
until curl -s -o /dev/null -w '%{http_code}' "$API/health" | grep -q '^200$'; do
  i=$((i+1)); [ $i -gt 24 ] && fail "api never became healthy" && break
  sleep 5
done
curl -s "$API/health"; echo

ATTACKER_HEX="41aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
SUF=$(date +%s)
SIG=$(printf '%064x' "$SUF") # prod requires TRON 64-hex txHash
KEY1="sweepfail-$SUF-key1"
KEY2="sweepfail-$SUF-key2"

note "=== register user + fund balance with honest 20 TRX top-up (stub RPC tx) ==="
E1="sweepfail$SUF@example.com"; PW="Str0ng${SUF}Passw0rd!"
api_post /api/auth/register - "{\"email\":\"$E1\",\"password\":\"$PW\"}" >/dev/null
T1=$(jf "$(last)" accessToken)
[ -n "$T1" ] && pass "registered" || fail "register failed: $(cat $(last))"
api_post /api/escrow/wallet/top-up-intent "$T1" '{"network":"TRON","asset":"TRX"}' >/dev/null
USER_ADDR=$(jf "$(last)" depositAddress); INTENT=$(jf "$(last)" intentId)
printf '{"result":{"txID":"%s","raw_data":{"contract":[{"type":"TransferContract","parameter":{"value":{"owner_address":"%s","to_address":"%s","amount":20000000}}}],"blockNumber":100}}}' "$SIG" "$ATTACKER_HEX" "$USER_ADDR" > "/data/tx_$SIG.json"
printf '{"result":{"id":"%s","blockNumber":100,"contractRet":"SUCCESS"}}' "$SIG" > "/data/info_$SIG.json"
api_post /api/escrow/wallet/claim-deposit "$T1" "{\"txHash\":\"$SIG\",\"network\":\"TRON\",\"asset\":\"TRX\",\"intentId\":\"$INTENT\"}" >/dev/null
note "claim: $(lastcode) $(cat $(last))"
BAL0=$(balance_of "$T1")
note "balance after topup: $BAL0 (expect 20)"
case "$BAL0" in 20|20.0) pass "balance funded" ;; *) fail "unexpected balance $BAL0" ;; esac

note "=== phase 1: fundFromBalance 10 TRX with signer forced DEFINITE failure ==="
printf '{"Error":"insufficient balance"}' > /data/createtransaction.json
rm -f /data/broadcasttransaction.json
api_post /api/escrow/wallet/pool/fund-from-balance "$T1" "{\"network\":\"TRON\",\"asset\":\"TRX\",\"denomination\":\"10\",\"idempotencyKey\":\"$KEY1\"}" >/dev/null
note "fund#1: $(lastcode) $(cat $(last))"
grep -q 'SWEEP_FAILED' "$(last)" && pass "definitive failure parked note SWEEP_FAILED" || fail "fund#1 did not park SWEEP_FAILED"
BAL1=$(balance_of "$T1")
note "balance after refund: $BAL1 (expect 20 = restored)"
case "$BAL1" in 20|20.0) pass "refund restored balance" ;; *) fail "balance not restored: $BAL1" ;; esac
api_get /api/escrow/wallet/pool/notes "$T1" >/dev/null
grep -q '"denomination"' "$(last)" && fail "spendable note exists after failed sweep!" || pass "no spendable note after failed sweep"

note "=== phase 2: sweep would now SUCCEED; replay SAME idempotencyKey ==="
printf '{"txID":"StubSweepCreateTx00000000000000001","raw_data_hex":"deadbeefcafebabe00112233445566778899aabbccddeeff"}' > /data/createtransaction.json
printf '{"result":true,"txid":"StubSweepBroadcastTx00000000000001"}' > /data/broadcasttransaction.json
api_post /api/escrow/wallet/pool/fund-from-balance "$T1" "{\"network\":\"TRON\",\"asset\":\"TRX\",\"denomination\":\"10\",\"idempotencyKey\":\"$KEY1\"}" >/dev/null
CODE=$(lastcode); note "replay: $CODE $(cat $(last))"
BAL2=$(balance_of "$T1")
api_get /api/escrow/wallet/pool/notes "$T1" >/dev/null
NOTES=$(cat $(last)); note "notes after replay: $NOTES ; balance: $BAL2"
# hand the DB-side assertion the userId (register response id may be nested)
jf /dev/null x >/dev/null 2>&1 || true
printf 'EXPECT=%s\nBAL2=%s\n' "$EXPECT" "$BAL2" > /data/sweeptest_result.txt

if [ "$EXPECT" = "vuln" ]; then
  if [ "$CODE" = "201" ] && printf '%s' "$NOTES" | grep -q '"denomination"' && { [ "$BAL2" = "20" ] || [ "$BAL2" = "20.0" ]; }; then
    note "VULNERABLE CONFIRMED: refunded note resurrected to UNSPENT while balance $BAL2 retained (double-spend)"
  else
    fail "expected vulnerable resurrection on pre-fix code (code=$CODE bal=$BAL2 notes=$NOTES)"
  fi
else
  [ "$CODE" != "201" ] && pass "same-key replay refused (HTTP $CODE)" || fail "same-key replay ACCEPTED: $(cat $(last))"
  grep -qi 'SWEEP_FAILED\|fresh idempotencyKey' "$(last)" && pass "refusal names SWEEP_FAILED/fresh key" || note "refusal body above (check wording)"
  case "$BAL2" in 20|20.0) pass "balance unchanged after replay ($BAL2)" ;; *) fail "balance moved on replay: $BAL2 (expected 20)" ;; esac
  printf '%s' "$NOTES" | grep -q '"denomination"' && fail "spendable note resurrected on replay!" || pass "no spendable note after replay (note stays SWEEP_FAILED)"
  note "=== phase 3: FRESH idempotencyKey debits, mints and sweeps normally ==="
  api_post /api/escrow/wallet/pool/fund-from-balance "$T1" "{\"network\":\"TRON\",\"asset\":\"TRX\",\"denomination\":\"10\",\"idempotencyKey\":\"$KEY2\"}" >/dev/null
  note "fresh fund: $(lastcode) $(cat $(last))"
  [ "$(lastcode)" = "201" ] && pass "fresh-key fund succeeded" || fail "fresh-key fund failed"
  BAL3=$(balance_of "$T1")
  # 20 - (10 denomination + 0.3 explicit pool network fee + 1 TRX sweep gas
  # reserve from GAS_RESERVE_TRX) = 8.7. With the reserve disabled it is 9.7.
  case "$BAL3" in 8.7|8.70|8.700) pass "fresh fund debited once incl. fee + sweep gas reserve (balance $BAL3)" ;; 9.7|9.70|9.700) pass "fresh fund debited once incl. fee, gas reserve disabled (balance $BAL3)" ;; *) fail "fresh fund balance $BAL3 (expected 8.7 with gas reserve, 9.7 without)" ;; esac
  api_get /api/escrow/wallet/pool/notes "$T1" >/dev/null
  grep -q '"denomination"' "$(last)" && pass "fresh fund produced spendable note" || fail "fresh fund produced no note: $(cat $(last))"
fi

note "=== summary (EXPECT=$EXPECT) ==="
if [ "$FAILED" = "0" ]; then echo "ALL SWEEP-FAILED-REPLAY CHECKS PASSED"; exit 0; else echo "SOME SWEEP-FAILED-REPLAY CHECKS FAILED"; exit 1; fi
