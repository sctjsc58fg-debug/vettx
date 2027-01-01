#!/bin/sh
# Runs tests/withdrawal-idempotency-inner.ts against an isolated Postgres schema
# (derived from DATABASE_URL by replacing schema=public) and cleans it up.
set -eu
TEST_URL="$(printf '%s' "$DATABASE_URL" | sed 's/schema=public/schema=withdrawal_idempotency_test/')"
export DATABASE_URL="$TEST_URL"
# Fixture user has no TOTP; price TRX so USD velocity caps can value the withdrawal.
export TOTP_STEP_UP_REQUIRED=false
export ASSET_USD_PRICES_JSON='{"TRX":0.1}'
npx prisma db execute --schema prisma/schema.prisma --stdin >/dev/null 2>&1 <<'SQL' || true
DROP SCHEMA IF EXISTS withdrawal_idempotency_test CASCADE;
SQL
npx prisma db push --skip-generate >/tmp/withdrawal-idem-push.log 2>&1 || { cat /tmp/withdrawal-idem-push.log; exit 1; }
RC=0
npx tsx tests/withdrawal-idempotency-inner.ts || RC=$?
npx prisma db execute --schema prisma/schema.prisma --stdin >/dev/null 2>&1 <<'SQL' || true
DROP SCHEMA IF EXISTS withdrawal_idempotency_test CASCADE;
SQL
exit $RC
