#!/bin/sh
# Runs tests/account-lockout-inner.ts against an isolated Postgres schema
# (derived from DATABASE_URL by replacing schema=public) and cleans it up.
set -eu
TEST_URL="$(printf '%s' "$DATABASE_URL" | sed 's/schema=public/schema=account_lockout_test/')"
export DATABASE_URL="$TEST_URL"
npx prisma db push --skip-generate >/tmp/account-lockout-push.log 2>&1 || { cat /tmp/account-lockout-push.log; exit 1; }
RC=0
npx tsx tests/account-lockout-inner.ts || RC=$?
npx prisma db execute --schema prisma/schema.prisma --stdin >/dev/null 2>&1 <<'SQL' || true
DROP SCHEMA IF EXISTS account_lockout_test CASCADE;
SQL
exit $RC
