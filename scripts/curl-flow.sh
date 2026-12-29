set -u
B=http://api:3000/api
S=$(date +%s)
pw='TestPass1!xyz'
uidof(){ python3 -c "import sys,json;d=json.load(sys.stdin);print(d['data']['user']['id'])"; }
tokof(){ python3 -c "import sys,json;d=json.load(sys.stdin);print(d['data']['accessToken'])"; }
field(){ python3 -c "import sys,json;d=json.load(sys.stdin);print(eval(sys.argv[1]))" "$1"; }
req(){ m=$1; p=$2; t=${3:-}; b=${4:-};
  set -- curl -s -X "$m" "$B$p" -H 'Content-Type: application/json'
  if [ -n "$t" ]; then set -- "$@" -H "Authorization: Bearer $t"; fi
  if [ -n "$b" ]; then set -- "$@" -d "$b"; fi
  "$@"; }
show(){ echo "--- $1"; echo "$2"; }
SE="seller.$S@test.local"; BE="buyer.$S@test.local"; OE="outsider.$S@test.local"
R=$(req POST /auth/register "" "{\"email\":\"$SE\",\"password\":\"$pw\",\"firstName\":\"Seller\"}"); SID=$(echo "$R"|uidof); show "1 register seller $SID" "$R"
R=$(req POST /auth/register "" "{\"email\":\"$BE\",\"password\":\"$pw\",\"firstName\":\"Buyer\"}"); BID=$(echo "$R"|uidof); show "2 register buyer $BID" "$R"
R=$(req POST /auth/register "" "{\"email\":\"$OE\",\"password\":\"$pw\",\"firstName\":\"Out\"}"); OID=$(echo "$R"|uidof); show "3 register outsider $OID" "$R"
node -e "
const {PrismaClient}=require('@prisma/client'); const p=new PrismaClient();
(async()=>{ await p.user.updateMany({where:{email:{in:['$SE','$BE','$OE']}},data:{emailVerifiedAt:new Date()}}); console.log('emails verified (dev shortcut)'); await p.\$disconnect(); })();
"
ST=$(req POST /auth/login "" "{\"email\":\"$SE\",\"password\":\"$pw\"}" | tokof); echo "seller token len ${#ST}"
BT=$(req POST /auth/login "" "{\"email\":\"$BE\",\"password\":\"$pw\"}" | tokof); echo "buyer token len ${#BT}"
OT=$(req POST /auth/login "" "{\"email\":\"$OE\",\"password\":\"$pw\"}" | tokof); echo "outsider token len ${#OT}"
CAT=$(req GET /admin/categories "" "" | field "d['data'][0]['id']"); echo "category=$CAT"
BP='0x1111111111111111111111111111111111111111'
R=$(req POST /listings "$ST" "{\"title\":\"Flow USDT listing\",\"description\":\"Curl end to end flow listing description text.\",\"price\":100,\"currency\":\"USD\",\"asset\":\"USDT\",\"minAmount\":1,\"maxAmount\":1000,\"categoryId\":\"$CAT\",\"status\":\"ACTIVE\"}"); LID=$(echo "$R"|field "d['data']['id']"); show "4 seller creates ACTIVE listing $LID" "$R"
R=$(req POST /messages/conversations "$BT" "{\"participantId\":\"$SID\",\"listingId\":\"$LID\",\"initialMessage\":\"Hi, is 200 USDT available?\"}"); CID=$(echo "$R"|field "d['data']['id']"); show "5 buyer opens chat conv=$CID" "$R"
R=$(req POST "/messages/conversations/$CID/messages" "$ST" '{"content":"Yes, happy to escrow it."}'); show "6 seller replies in chat" "$R"
R=$(req POST /orders "$BT" "{\"listingId\":\"$LID\",\"message\":\"I would like to buy 200\"}"); ORD=$(echo "$R"|field "d['data']['id']"); show "7 buyer creates order $ORD status=$(echo "$R"|field "d['data']['status']")" "$R"
R=$(req PATCH "/orders/$ORD/status" "$BT" '{"status":"ACCEPTED"}'); show "8a NEG buyer self-accept (expect 403)" "$R"
R=$(req PATCH "/orders/$ORD/status" "$OT" '{"status":"ACCEPTED"}'); show "8b NEG outsider accept (expect 403)" "$R"
R=$(req PATCH "/orders/$ORD/status" "$ST" '{"status":"ACCEPTED"}'); show "9 seller approves order (expect ACCEPTED)" "$R"
R=$(req POST /escrow/payout-address "$BT" "{\"network\":\"SEPOLIA\",\"asset\":\"USDT\",\"address\":\"$BP\"}"); show "10 buyer preregisters payout address" "$R"
R=$(req POST "/escrow/orders/$ORD/setup" "$BT" "{\"network\":\"SEPOLIA\",\"asset\":\"USDT\",\"amount\":\"200\",\"payoutAddress\":\"$BP\"}"); show "11a NEG buyer setup (expect 403 seller-only)" "$R"
R=$(req POST "/escrow/orders/$ORD/setup" "$ST" "{\"network\":\"SEPOLIA\",\"asset\":\"USDT\",\"amount\":\"200\",\"payoutAddress\":\"$BP\"}"); show "11b seller setup P2P (expect AWAITING_DEPOSIT, no bank step)" "$R"
TI=$(req POST /escrow/wallet/top-up-intent "$ST" '{"network":"SEPOLIA","asset":"USDT"}'); TINT=$(echo "$TI"|field "d['data']['intentId']"); TADDR=$(echo "$TI"|field "d['data']['depositAddress']")
PAYLOAD=$(SID="$SID" TINT="$TINT" TADDR="$TADDR" S="$S" python3 -c "import json,os;print(json.dumps({'topic':'deposit.detected','userId':os.environ['SID'],'intentId':os.environ['TINT'],'txHash':'0xflow_'+os.environ['S'],'network':'SEPOLIA','asset':'USDT','receivedAmount':'200','confirmations':12,'toAddress':os.environ['TADDR']},separators=(',',':')))")
 echo "payload=$PAYLOAD"
EXP=$(PAYLOAD="$PAYLOAD" python3 -c "
import hashlib,hmac,time,os
body=os.environ['PAYLOAD']; ts=str(int(time.time()))
sig=hmac.new(os.environ['WEBHOOK_SECRET'].encode(), (ts+'.'+body).encode(), hashlib.sha256).hexdigest()
print(ts+' '+sig)")
TS=$(echo $EXP|cut -d' ' -f1); SIG=$(echo $EXP|cut -d' ' -f2)
R=$(curl -s -X POST "$B/escrow/webhooks/mock" -H 'Content-Type: application/json' -H "x-webhook-signature: $SIG" -H "x-webhook-timestamp: $TS" -H "x-webhook-event-id: ev_flow_$S" -d "$PAYLOAD"); show "12 seller preloads 200 (signed webhook)" "$R"
sleep 4
R=$(req GET '/escrow/wallet/balance?network=SEPOLIA&asset=USDT' "$ST" ""); show "13 seller balance (expect 200)" "$R"
R=$(req POST "/escrow/orders/$ORD/payment-details" "$ST" '{"method":"BANK_TRANSFER","accountHolder":"Seller Flow","bankName":"TestBank","accountNumber":"9876543210","currency":"USD"}'); show "14 P2P: bank-details submission rejected (fiat off-platform, expect 400)" "$R"
R=$(req POST "/escrow/orders/$ORD/payment-details/confirm" "$BT" '{}'); show "15 P2P confirm ack (already AWAITING_DEPOSIT)" "$R"
R=$(req POST "/escrow/orders/$ORD/fiat-sent" "$BT" '{"amount":200,"reference":"early"}'); show "16a NEG fiat-sent before lock (expect 400)" "$R"
R=$(req POST "/escrow/orders/$ORD/fund-from-balance" "$BT" '{}'); show "16b NEG buyer fund-from-balance (expect 403)" "$R"
R=$(req POST "/escrow/orders/$ORD/fund-from-balance" "$ST" '{}'); show "17 seller locks 200 (expect CRYPTO_LOCKED)" "$R"
R=$(req GET '/escrow/wallet/balance?network=SEPOLIA&asset=USDT' "$ST" ""); show "17b seller balance after lock (expect 0)" "$R"
R=$(req POST "/escrow/orders/$ORD/fiat-sent" "$BT" '{"amount":200,"reference":"BANKFLOW123"}'); show "18 buyer paid fiat off-platform (expect FIAT_SENT)" "$R"
R=$(req POST "/escrow/orders/$ORD/confirm-fiat" "$BT" "{\"payoutAddress\":\"$BP\"}"); show "19a NEG buyer confirm-fiat (expect 403 seller-only)" "$R"
R=$(req POST "/escrow/orders/$ORD/confirm-fiat" "$ST" "{\"payoutAddress\":\"$BP\"}"); show "20 seller confirms cash received -> COMPLETED, buyer net 198 after 1pct fee" "$R"
R=$(req GET '/escrow/wallet/balance?network=SEPOLIA&asset=USDT' "$BT" ""); show "21 buyer balance (expect 198)" "$R"
R=$(req GET "/orders/$ORD" "$BT" ""); show "22 order final (expect COMPLETED + releasedTxHash)" "$R"
R=$(req GET "/listings/$LID" "" ""); show "23 listing (expect SOLD)" "$R"
echo "--- 24 DB ledger (expect LOCK 200 / RELEASE 198 / FEE 2) + autoclean"
ORD=$ORD node -e "
const {PrismaClient}=require('@prisma/client'); const p=new PrismaClient();
(async()=>{ const rows=await p.escrowLedgerEntry.findMany({where:{orderId:process.env.ORD},orderBy:{createdAt:'asc'}});
 rows.forEach(r=>console.log(r.entryType, r.account, '->', r.counterAccount, r.amount.toString(), r.idempotencyKey));
 const pd=await p.orderPaymentDetails.findUnique({where:{orderId:process.env.ORD}});
 console.log('P2P payment details stored? =', !!pd, '(expect false)');
 await p.\$disconnect(); })();
"