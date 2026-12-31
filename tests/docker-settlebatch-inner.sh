#!/bin/sh
# Dynamic regression (curl + psql fixture seeding, inside Docker):
# staff settleBatch must NOT reverse a withdrawal debit on an unknown-outcome
# broadcast error (timeout/unknown AFTER the tx landed). Mirrors
# broadcastWithdrawal: discover on-chain first; reverse ONLY on a signer
# definite no-broadcast refusal; otherwise leave BROADCAST (no reversal).
#   EXPECT=vuln  (pre-fix): unknown-after-landing still reverses -> refunded
#     balance + FAILED withdrawal despite the broadcast landing on the stub.
#   EXPECT=fixed: unknown-after-landing -> NO reversal (still BROADCAST,
#     balance still debited); a later DEFINITE refusal still reverses once.
# Runs in a postgres:16-alpine container (apk curl installed at start) on the
# compose network; /data = tron_stubdata volume shared with tron-stub.
set -u
API="http://api:3000"
EXPECT="${1:-fixed}"
FAILED=0
note(){ echo "[settle-test] $*"; }
fail(){ echo "FAIL: $*"; FAILED=1; }
pass(){ echo "PASS: $*"; }
apk add --no-cache -q curl >/dev/null 2>&1 || { echo "apk add curl failed"; exit 1; }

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
q(){ psql -h db -U "$PGUSER" -d "$PGDB" -Atc "$1"; }

note "=== wait for api health ==="
i=0
until curl -s -o /dev/null -w '%{http_code}' "$API/health" | grep -q '^200$'; do
  i=$((i+1)); [ $i -gt 24 ] && fail "api never became healthy" && break
  sleep 5
done
curl -s "$API/health"; echo

ATTACKER_HEX="41aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
SUF=$(date +%s)
SIG=$(printf '%064x' "$SUF")
WIDA=$(printf 'c%023d1' "$SUF")
WIDB=$(printf 'c%023d2' "$SUF")

note "=== register user, fund 20 TRX balance via honest top-up claim ==="
E1="settlefail$SUF@example.com"; PW="Str0ng${SUF}Passw0rd!"
api_post /api/auth/register - "{\"email\":\"$E1\",\"password\":\"$PW\"}" >/dev/null
T1=$(jf "$(last)" accessToken)
UID1=$(jf "$(last)" id)
# Stack requires email verification -> register returns no token. Verify in DB then login.
if [ -n "$UID1" ]; then q "UPDATE \"User\" SET \"emailVerifiedAt\"=now() WHERE id='$UID1';" >/dev/null; fi
if [ -z "$T1" ]; then api_post /api/auth/login - "{\"email\":\"$E1\",\"password\":\"$PW\"}" >/dev/null; T1=$(jf "$(last)" accessToken); fi
[ -n "$T1" ] && pass "registered" || fail "register failed: $(cat $(last))"
api_post /api/escrow/wallet/top-up-intent "$T1" '{"network":"TRON","asset":"TRX"}' >/dev/null
USER_ADDR=$(jf "$(last)" depositAddress); INTENT=$(jf "$(last)" intentId)
printf '{"result":{"txID":"%s","raw_data":{"contract":[{"type":"TransferContract","parameter":{"value":{"owner_address":"%s","to_address":"%s","amount":20000000}}}],"blockNumber":100}}}' "$SIG" "$ATTACKER_HEX" "$USER_ADDR" > "/data/tx_$SIG.json"
printf '{"result":{"id":"%s","blockNumber":100,"contractRet":"SUCCESS"}}' "$SIG" > "/data/info_$SIG.json"
api_post /api/escrow/wallet/claim-deposit "$T1" "{\"txHash\":\"$SIG\",\"network\":\"TRON\",\"asset\":\"TRX\",\"intentId\":\"$INTENT\"}" >/dev/null
note "claim-deposit: $(lastcode) $(cat $(last))"
USERID=$(jf "$(last)" userId)
[ -z "$USERID" ] && USERID="$UID1"
# Plain top-up claim fails without an order fiatPriceSnapshot (pre-existing quirk, unrelated to settleBatch). Seed balance via ledger fixture instead, like docker-poolwithdraw-inner.
q "INSERT INTO \"EscrowLedgerEntry\" (id,\"userId\",\"entryType\",account,\"counterAccount\",amount,asset,network,\"txRef\",\"idempotencyKey\",memo) VALUES ('settlepreload${SUF}','$USERID','DEPOSIT_CREDIT','user:$USERID:available','deposit:fixture-${SUF}',20,'TRX','TRON','fixture','settle-preload-${SUF}','fixture preload');" >/dev/null
BAL0=$(balance_of "$T1")
note "userId=$USERID balance=$BAL0 (top-up claim may credit 20; fixture preload adds 20 more)"
# Current prod behavior: a plain top-up claim credits the balance (no order fee
# snapshot needed), so this may already be 20 before the fixture preload. Accept
# either 20 (claim credited) or 40 (claim + preload) -- the money-moving checks
# below read BAL1/BAL2 relative to reality, not an assumed starting point.
case "$BAL0" in 20|20.0|40|40.0) pass "balance funded ($BAL0)" ;; *) fail "unexpected balance $BAL0" ;; esac

# $1=wid suffix(a|b) $2=wid $3=idempotencyKey — legacy non-mixed fixture:
# PENDING withdrawal + exactly the debit requestWithdrawal would book.
seed_withdrawal2(){
  q "UPDATE \"User\" SET role='ADMIN' WHERE id='$USERID';
     INSERT INTO \"Withdrawal\" (id,\"userId\",\"walletAccountId\",network,asset,amount,\"toAddress\",status,mixed,\"mixingPoolPayoutIds\",\"mixingPoolNoteIds\",\"idempotencyKey\",\"createdAt\",\"updatedAt\")
     SELECT '$2','$USERID',id,'TRON','TRX',10,'$USER_ADDR','PENDING',false,'{}','{}','$3',now(),now() FROM \"WalletAccount\" WHERE \"userId\"='$USERID';
     INSERT INTO \"EscrowLedgerEntry\" (id,\"userId\",\"entryType\",account,\"counterAccount\",amount,asset,network,\"txRef\",\"idempotencyKey\",memo)
     VALUES ('settleled${SUF}$1','$USERID','WITHDRAWAL','user:$USERID:available','withdrawal:$2',10,'TRX','TRON','$2','withdraw:$3','fixture legacy withdrawal debit');
     UPDATE \"WalletAccount\" SET \"dailyWithdrawn\"=\"dailyWithdrawn\"+10 WHERE \"userId\"='$USERID';" >/dev/null \
    || fail "seed $2 failed"
}

note "=== seed legacy non-mixed PENDING withdrawal A (10 TRX debit) + promote staff ==="
seed_withdrawal2 a "$WIDA" "settle-fix-$SUF-a"
BAL1=$(balance_of "$T1")
note "balance after fixture debit: $BAL1 (expect BAL0-10)"
EXPECTED_BAL1=$(awk "BEGIN {print $BAL0 - 10}")
case "$BAL1" in "$EXPECTED_BAL1"|"$EXPECTED_BAL1.0") pass "fixture debit booked ($BAL1)" ;; *) fail "unexpected balance $BAL1 (expected $EXPECTED_BAL1)" ;; esac

note "=== phase 1: staff settleBatch; stub broadcasts (lands) but signer outcome UNKNOWN (mock_ txid after landing) ==="
printf '{"txID":"%064x","raw_data_hex":"deadbeefcafebabe00112233445566778899aabbccddeeff"}' "$SUF" > /data/createtransaction.json
printf '{"result":true,"txid":"mock_landed_%s"}' "$SUF" > /data/broadcasttransaction.json
api_post /api/escrow/admin/settlement-batches "$T1" "{\"network\":\"TRON\",\"asset\":\"TRX\",\"withdrawalIds\":[\"$WIDA\"]}" >/dev/null
note "settleBatch#1: $(lastcode) $(cat $(last))"
sleep 2
ST_A=$(q "SELECT status FROM \"Withdrawal\" WHERE id='$WIDA';")
REV_A=$(q "SELECT count(*) FROM \"EscrowLedgerEntry\" WHERE \"idempotencyKey\"='withdrawal-reversal:$WIDA';")
BAL2=$(balance_of "$T1")
note "withdrawalA=$ST_A reversal_entries=$REV_A balance=$BAL2"

if [ "$EXPECT" = "vuln" ]; then
  if [ "$ST_A" = "FAILED" ] && [ "$REV_A" = "1" ] && { [ "$BAL2" = "20" ] || [ "$BAL2" = "20.0" ]; }; then
    note "VULNERABLE CONFIRMED: tx landed (stub broadcast) yet settleBatch reversed -> FAILED + refunded balance $BAL2"
  else
    fail "expected vulnerable unconditional reversal (status=$ST_A rev=$REV_A bal=$BAL2)"
  fi
else
  # Prod behavior: settleBatch discovers the landed tx on error and marks the
  # withdrawal CONFIRMED (line ~617); if discovery is inconclusive it stays
  # BROADCAST. Either way: NO reversal and the debit stays booked.
  case "$ST_A" in BROADCAST|CONFIRMED) pass "unknown-after-landing left withdrawal $ST_A (no reversal)" ;; *) fail "withdrawalA=$ST_A (expected BROADCAST or CONFIRMED)" ;; esac
  [ "$REV_A" = "0" ] && pass "no reversal ledger entry booked" || fail "reversal booked despite unknown outcome (count=$REV_A)"
  case "$BAL2" in "$EXPECTED_BAL1"|"$EXPECTED_BAL1.0") pass "balance still debited, not refunded ($BAL2)" ;; *) fail "balance moved: $BAL2 (expected $EXPECTED_BAL1)" ;; esac
  grep -q '"status":"OPEN"\|"status": "OPEN"' "$(last)" && pass "batch stays OPEN for reconciliation" || note "batch status in body above"

  note "=== phase 2: DEFINITE signer refusal must still reverse exactly once ==="
  seed_withdrawal2 b "$WIDB" "settle-fix-$SUF-b"
  BAL3=$(balance_of "$T1")
  EXPECTED_BAL3=$(awk "BEGIN {print $EXPECTED_BAL1 - 10}")
  case "$BAL3" in "$EXPECTED_BAL3"|"$EXPECTED_BAL3.0") pass "second fixture debit booked (balance $BAL3)" ;; *) fail "unexpected balance $BAL3 before phase2 (expected $EXPECTED_BAL3)" ;; esac
  printf '{"Error":"insufficient balance"}' > /data/createtransaction.json
  rm -f /data/broadcasttransaction.json
  api_post /api/escrow/admin/settlement-batches "$T1" "{\"network\":\"TRON\",\"asset\":\"TRX\",\"withdrawalIds\":[\"$WIDB\"]}" >/dev/null
  note "settleBatch#2: $(lastcode) $(cat $(last))"
  sleep 2
  ST_B=$(q "SELECT status FROM \"Withdrawal\" WHERE id='$WIDB';")
  REV_B=$(q "SELECT count(*) FROM \"EscrowLedgerEntry\" WHERE \"idempotencyKey\"='withdrawal-reversal:$WIDB';")
  BAL4=$(balance_of "$T1")
  note "withdrawalB=$ST_B reversal_entries=$REV_B balance=$BAL4"
  [ "$ST_B" = "FAILED" ] && pass "definite refusal marks withdrawal FAILED" || fail "withdrawalB=$ST_B (expected FAILED)"
  [ "$REV_B" = "1" ] && pass "definite refusal reversed exactly once" || fail "reversal count=$REV_B (expected 1)"
  case "$BAL4" in "$EXPECTED_BAL1"|"$EXPECTED_BAL1.0") pass "definite refusal refunded the debit (balance $BAL4)" ;; *) fail "unexpected balance $BAL4 after definite reversal (expected $EXPECTED_BAL1)" ;; esac
fi

note "=== summary (EXPECT=$EXPECT) ==="
if [ "$FAILED" = "0" ]; then echo "ALL SETTLEBATCH-REPLAY CHECKS PASSED"; exit 0; else echo "SOME SETTLEBATCH CHECKS FAILED"; exit 1; fi
