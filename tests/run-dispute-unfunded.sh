#!/bin/sh
# Runs tests/dispute-unfunded-inner.ts against an isolated Postgres schema
# (derived from DATABASE_URL by replacing schema=public) and cleans it up.
set -eu
TEST_URL="$(printf '%s' "$DATABASE_URL" | sed 's/schema=public/schema=dispute_unfunded_test/')"
export DATABASE_URL="$TEST_URL"
# No Redis needed for the inner test: keep the in-memory discussion store.
export DISCUSSION_STORE=memory
npx prisma db push --skip-generate >/tmp/dispute-unfunded-push.log 2>&1 || { cat /tmp/dispute-unfunded-push.log; exit 1; }
RC=0
npx tsx tests/dispute-unfunded-inner.ts || RC=$?
npx prisma db execute --schema prisma/schema.prisma --stdin >/dev/null 2>&1 <<'SQL' || true
DROP SCHEMA IF EXISTS dispute_unfunded_test CASCADE;
SQL
exit $RC
