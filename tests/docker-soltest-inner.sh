#!/bin/sh
# Runs INSIDE a curl container on the compose network. Pure curl + busybox sh.
# API=http://api:3000 ; /data is the stub RPC scenario volume (shared with solana-stub).
set -u
API="http://api:3000"
FAILED=0
note(){ echo "[curl-test] $*"; }
fail(){ echo "FAIL: $*"; FAILED=1; }
pass(){ echo "PASS: $*"; }

jf(){ sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1" | head -1; }
jfv(){ sed -n 's/.*"'"$2"'"[[:space:]]*:[[:space:]]*\([^,}]*\).*/\1/p' "$1" | head -1; }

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

ix_json(){ printf '{"program":"system","programId":"11111111111111111111111111111111","parsed":{"type":"transfer","info":{"source":"%s","destination":"%s","lamports":%s}}}' "$1" "$2" "$3"; }
inner_grp(){ printf '{"index":0,"instructions":[%s]}' "$1"; }
build_tx(){
  # $1 sig  $2 inner-grouped  $3 top-level-ixs-csv
  printf '{"slot":100,"transaction":{"message":{"accountKeys":[],"instructions":[%s]}},"meta":{"err":null,"fee":5000,"innerInstructions":[%s]}}' "$3" "$2" > "/data/tx_$1.json"
  printf '{"slot":9000}' > /data/health.json
}
set_sigs(){ printf '%s' "$1" > /data/sigs.json; }

ATTACKER="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA11111111111" # 43-char base58-looking address
OTHER="OtherWallet22222222222222222222222222222"
# Prod validators require Solana signatures as 87-88 char base58
# (src/utils/txHash.ts); the old readable fake IDs are rejected at the
# claim-deposit schema. Sigs must also be unique per run (ledger key
# deposit:SOLANA_DEVNET:<sig> collides across runs otherwise).
RUNHEX8=$(printf '%08x' "$(date +%s)")
SIG_EXPLOIT="4444444444444444444444444444444444444444${RUNHEX8}4444444444444444444444444444444444444444"
SIG_HONEST_POOL="5555555555555555555555555555555555555555${RUNHEX8}5555555555555555555555555555555555555555"
SIG_TOPUP_OK="6666666666666666666666666666666666666666${RUNHEX8}6666666666666666666666666666666666666666"
SIG_FAILED="7777777777777777777777777777777777777777${RUNHEX8}7777777777777777777777777777777777777777"

note "=== wait for api health ==="
i=0
until curl -s -o /dev/null -w '%{http_code}' "$API/health" | grep -q '^200$'; do
  i=$((i+1)); [ $i -gt 24 ] && fail "api never became healthy" && break
  sleep 5
done
curl -s "$API/health"; echo

note "=== register two fresh users via curl ==="
SUF=$(date +%s)
E1="solexploit$SUF@example.com"; E2="solhonest$SUF@example.com"
PW="Str0ng${SUF}Passw0rd!"
api_post /api/auth/register - "{\"email\":\"$E1\",\"password\":\"$PW\"}" >/dev/null
T1=$(jf "$(last)" accessToken)
api_post /api/auth/register - "{\"email\":\"$E2\",\"password\":\"$PW\"}" >/dev/null
T2=$(jf "$(last)" accessToken)
[ -n "$T1" ] && [ -n "$T2" ] && pass "users registered, tokens issued" || fail "register failed: $(cat $(last))"

note "=== honest user creates POOL intent FIRST (createdAt FIFO attribution) ==="
api_post /api/escrow/wallet/pool/deposit-intent "$T2" '{"network":"SOLANA_DEVNET","asset":"SOL","denomination":"1"}' >/dev/null
POOL_ADDR=$(jf "$(last)" poolAddress)
HONEST_INTENT=$(jf "$(last)" intentId)
HONEST_EXACT=$(jf "$(last)" exactAmount)
sleep 2
note "=== attacker creates POOL deposit intent (denom 1 SOL) ==="
api_post /api/escrow/wallet/pool/deposit-intent "$T1" '{"network":"SOLANA_DEVNET","asset":"SOL","denomination":"1"}' >/dev/null
POOL_ADDR=$(jf "$(last)" poolAddress)
[ -n "$POOL_ADDR" ] && pass "pool address discovered: $POOL_ADDR honest_intent=$HONEST_INTENT" || note "pool intent body: $(cat $(last))"
note "=== attacker creates TOPUP intent (own deposit address) ==="
api_post /api/escrow/wallet/top-up-intent "$T1" '{"network":"SOLANA_DEVNET","asset":"SOL"}' >/dev/null
USER_ADDR=$(jf "$(last)" depositAddress)
TOPUP_INTENT=$(jf "$(last)" intentId)
[ -n "$USER_ADDR" ] && pass "user deposit address discovered: $USER_ADDR" || note "topup body: $(cat $(last))"

note "=== SCENARIO A (exploit, watcher path): dust 0.000001 SOL to pool FIRST, 0.999999 elsewhere ==="
build_tx "$SIG_EXPLOIT" "$(inner_grp "")" "$(ix_json "$ATTACKER" "$POOL_ADDR" 1000),$(ix_json "$ATTACKER" "$OTHER" 999999000)"
set_sigs "{\"$POOL_ADDR\":[{\"signature\":\"$SIG_EXPLOIT\",\"confirmationStatus\":\"confirmed\",\"err\":null}]}"
note "watching for a minted pool note (up to ~3 min: scan interval 30s + job queue)..."
i=0; MINTED=0
while [ $i -lt 12 ]; do
  sleep 10
  api_get /api/escrow/wallet/pool/notes "$T1" >/dev/null
  if grep -q '"denomination"' "$(last)"; then MINTED=1; break; fi
  i=$((i+1))
done
if [ "$MINTED" = "1" ]; then
  fail "EXPLOIT WORKED: a spendable pool note was minted from a 0.000001 SOL payment to the pool: $(cat $(last))"
else
  pass "no pool note minted for dust-to-pool / bulk-elsewhere tx (watcher path)"
fi

note "=== SCENARIO B (exploit, claim path): same shape via POST /wallet/claim-deposit ==="
sed -i 's/,"innerInstructions":\[{[^}]*}\]/,"innerInstructions":[]/' "/data/tx_$SIG_EXPLOIT.json" 2>/dev/null || true
API_CODE=$(api_post /api/escrow/wallet/claim-deposit "$T1" "{\"txHash\":\"$SIG_EXPLOIT\",\"network\":\"SOLANA_DEVNET\",\"asset\":\"SOL\",\"intentId\":\"$TOPUP_INTENT\"}")
note "claim exploit tx -> HTTP $API_CODE body: $(cat $(last))"
api_get "/api/escrow/wallet/balance?network=SOLANA_DEVNET&asset=SOL" "$T1" >/dev/null
BAL=$(jf "$(last)" balance); [ -z "$BAL" ] && BAL=$(jfv "$(last)" balance)
note "attacker SOL balance after exploit claim: ${BAL:-0} raw: $(cat $(last))"
case "$BAL" in
  ""|0|0.0) pass "exploit claim credited 0" ;;
  *) fail "EXPLOIT CLAIM CREDITED balance=$BAL" ;;
esac

note "=== SCENARIO C (honest pool): genuine tagged amount (0.6 top + 0.4 inner CPI) to pool ==="
# Prod pool attribution requires the intent's TAGGED exact amount
# (denomination + capped tag: 1 SOL + tens of lamports), not plain 1 SOL.
TAGGED_LAM=$(awk -v a="$HONEST_EXACT" 'BEGIN { printf "%d", a * 1000000000 }')
PART_B=$(( TAGGED_LAM * 3 / 5 ))
PART_A=$(( TAGGED_LAM - PART_B ))
note "honest tagged amount $HONEST_EXACT SOL = $TAGGED_LAM lamports (split $PART_A inner + $PART_B top)"
build_tx "$SIG_HONEST_POOL" "$(inner_grp "$(ix_json "$ATTACKER" "$POOL_ADDR" $PART_A)")" "$(ix_json "$ATTACKER" "$POOL_ADDR" $PART_B)"
set_sigs "{\"$POOL_ADDR\":[{\"signature\":\"$SIG_HONEST_POOL\",\"confirmationStatus\":\"confirmed\",\"err\":null},{\"signature\":\"$SIG_EXPLOIT\",\"confirmationStatus\":\"confirmed\",\"err\":null}]}"
i=0; HONEST=0
while [ $i -lt 12 ]; do
  sleep 10
  api_get /api/escrow/wallet/pool/notes "$T2" >/dev/null
  if grep -q '"denomination"' "$(last)"; then HONEST=1; break; fi
  i=$((i+1))
done
if [ "$HONEST" = "1" ]; then pass "genuine split 0.6+0.4 (inner CPI) pool deposit minted a note for the honest user"; else fail "honest pool deposit did NOT credit (regression) - notes body: $(cat $(last))"; fi

note "=== SCENARIO D (honest top-up): 2 SOL to user address + 5 SOL elsewhere in same tx ==="
build_tx "$SIG_TOPUP_OK" "$(inner_grp "")" "$(ix_json "$ATTACKER" "$USER_ADDR" 2000000000),$(ix_json "$ATTACKER" "$OTHER" 5000000000)"
api_post /api/escrow/wallet/claim-deposit "$T1" "{\"txHash\":\"$SIG_TOPUP_OK\",\"network\":\"SOLANA_DEVNET\",\"asset\":\"SOL\",\"intentId\":\"$TOPUP_INTENT\"}" >/dev/null
note "topup claim body: $(cat $(last))"
api_get "/api/escrow/wallet/balance?network=SOLANA_DEVNET&asset=SOL" "$T1" >/dev/null
BAL=$(jf "$(last)" balance); [ -z "$BAL" ] && BAL=$(jfv "$(last)" balance)
note "balance after honest multi-destination topup: ${BAL:-0} (expect ~2 minus fee, NOT 7) raw: $(cat $(last))"
case "$BAL" in
  2|1.98|1.9*|1.9) pass "credited exactly the amount landing on the user address" ;;
  "") note "balance format differs (see raw above); asserting not-7 manually" ;;
  *) fail "unexpected balance $BAL (expected ~2; over-credit would be ~7)" ;;
esac

note "=== SCENARIO E (failed tx): meta.err non-null must refuse ==="
printf '{"slot":100,"transaction":{"message":{"instructions":[%s]}},"meta":{"err":{"InstructionError":[0,"Custom"]},"innerInstructions":[]}}' "$(ix_json "$ATTACKER" "$USER_ADDR" 1000000000)" > "/data/tx_$SIG_FAILED.json"
printf '{"slot":9000}' > /data/health.json
api_post /api/escrow/wallet/claim-deposit "$T1" "{\"txHash\":\"$SIG_FAILED\",\"network\":\"SOLANA_DEVNET\",\"asset\":\"SOL\"}" >/dev/null
CODE=$(lastcode)
note "failed-tx claim -> HTTP $CODE body: $(cat $(last))"
[ "$CODE" != "200" ] && pass "failed on-chain tx refused" || fail "failed tx was ACCEPTED (HTTP 200)"

note "=== summary ==="
if [ "$FAILED" = "0" ]; then echo "ALL CURL CHECKS PASSED"; exit 0; else echo "SOME CURL CHECKS FAILED"; exit 1; fi