#!/bin/sh
# POSIX sh entrypoint: wait for DB, apply migrations, optionally seed admin.
set -eu

echo "Waiting for database..."
# Connectivity probe: prisma db execute needs --schema (it does not read
# DATABASE_URL env on its own when no datasource url is configured in CLI).
ATTEMPTS=0
until npx prisma db execute --schema prisma/schema.prisma --stdin >/dev/null 2>&1 <<SQL || [ "$ATTEMPTS" -ge 30 ]
SELECT 1;
SQL
do
  ATTEMPTS=$((ATTEMPTS + 1))
  echo "  Database not ready ($ATTEMPTS/30), retrying in 2s..."
  sleep 2
done

if [ "$ATTEMPTS" -ge 30 ]; then
  echo "ERROR: database did not become ready in time" >&2
  exit 1
fi

echo "Applying database schema..."
# NEVER --accept-data-loss on every boot: that silently drops columns/tables
# on any schema drift. Prefer real migrations when they exist; fall back to
# a lossless db push (fails closed on destructive drift instead of dropping
# data). Generate migrations with: npx prisma migrate dev --name <change>
if [ -d prisma/migrations ] && [ -n "$(ls -A prisma/migrations 2>/dev/null | grep -v migration_lock)" ]; then
  echo "Running prisma migrate deploy..."
  # NOTE: `migrate deploy` has no --skip-generate flag (removed in Prisma 6.19;
  # passing it made deploy fail on EVERY boot and silently fall back to db push,
  # leaving no migration history). Deploy never generates a client; db push keeps
  # --skip-generate (valid there) for the legacy no-history fallback.
  npx prisma migrate deploy || npx prisma db push --skip-generate
else
  echo "No migrations directory yet; using lossless db push (add migrations before production)."
  npx prisma db push --skip-generate
fi

# Partial indexes / DDL Prisma cannot express in schema.prisma (idempotent).
if [ -f scripts/schema-extra.sql ]; then
  echo "Applying extra schema DDL (scripts/schema-extra.sql)..."
  npx prisma db execute --schema prisma/schema.prisma --file scripts/schema-extra.sql
fi

# Optional first-admin bootstrap. Guarded: only when SEED_ON_START=true and
# no admin exists yet. Never creates demo/mod/seller/buyer accounts.
if [ "${SEED_ON_START:-false}" = "true" ]; then
  echo "Seeding first admin (if none exists)..."
  node ./scripts/seed-admin.mjs
fi

echo "Starting server..."
exec "$@"