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

echo "Running migrations..."
npx prisma migrate deploy

# Optional first-admin bootstrap. Guarded: only when SEED_ON_START=true and
# no admin exists yet. Never creates demo/mod/seller/buyer accounts.
if [ "${SEED_ON_START:-false}" = "true" ]; then
  echo "Seeding first admin (if none exists)..."
  node ./scripts/seed-admin.mjs
fi

echo "Starting server..."
exec "$@"